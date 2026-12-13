import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentCommand, ModelInfo, PermissionOption, ReasoningLevel, UsageLimit } from "@teacode/protocol";
import { AgentCommandCatalog, claudeCommands, leadingSlashCommand } from "./command-catalog.ts";
import type { ProviderSpec } from "../../providers/catalog.ts";
import { getDefaultStoragePaths, getSessionTmpDir, resolveCwd } from "../../storage/paths.ts";
import { inlineImagesNote, latestUserImages, prepareImageForModel } from "../image-prep.ts";
import { inferModelModalities } from "../modalities.ts";
import type { CanonicalMessage, ModelProviderAdapter, StreamChunk, StreamRequest } from "../types.ts";
import {
  buildDiff,
  ChunkQueue,
  isTeacodeBashTool,
  NATIVE_AGENT_INSTRUCTIONS,
  NativeSessionBindings,
  oneLine,
  promptForTurn,
  reasoningFromVendor,
  isInterruptRejection,
  sameCwd,
  surfaceChangeNote,
  surfaceKey,
  teacodeMcpServer,
  vendorInstructionsFor,
  isSessionKeyOf,
} from "./common.ts";
import { JsonlProcess, lastLines } from "./jsonl-process.ts";
import { writePrivateFileAtomic } from "../../auth/tokens.ts";
import type { PermissionBroker } from "./permissions.ts";
import { claudeApprovalLaunch, writeClaudeSettingsFile, type ClaudeApprovalLaunch } from "../../approvals/claude-launch.ts";
import type { ClaudeSandboxHook, ClaudeSandboxLaunch } from "../../sandbox/vendor-host.ts";

const IDLE_PROCESS_MS = 20 * 60_000;

/**
 * The newest user message's attached images as Anthropic `image` blocks
 * (stream-json user messages take the Messages API content shape).
 */
export async function claudeImageBlocks(messages: CanonicalMessage[]): Promise<Array<Record<string, unknown>>> {
  const blocks: Array<Record<string, unknown>> = [];
  for (const media of latestUserImages(messages)) {
    const prepared = await prepareImageForModel(media.path, media.mimeType);
    if (!prepared) continue;
    blocks.push({
      type: "image",
      source: { type: "base64", media_type: prepared.mimeType, data: Buffer.from(prepared.bytes).toString("base64") },
    });
  }
  return blocks;
}

const REASONING_ORDER: ReasoningLevel[] = ["none", "low", "medium", "high", "xhigh"];

export interface ClaudeProbeResult {
  models: ModelInfo[];
  signedIn: boolean;
  account?: { email?: string; plan?: string };
  version?: string;
  /** Slash commands and skills from the handshake (bounded). */
  commands: AgentCommand[];
}

interface ModelRow {
  value?: string;
  displayName?: string;
  description?: string;
  resolvedModel?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
  disabled?: boolean;
}

/** Maps Claude Code's `list_models` rows onto TeaCode model rows (default first). */
export function claudeModelsFromRows(spec: ProviderSpec, rows: ModelRow[], applied?: { model?: string; effort?: string }): ModelInfo[] {
  const usable = rows.filter((r) => r && typeof r.value === "string" && !r.disabled);
  const defaultRow = usable.find((r) => r.value === "default");
  const defaultResolved = applied?.model ?? defaultRow?.resolvedModel;
  const out: ModelInfo[] = [];
  for (const r of usable) {
    if (r.value === "default") continue;
    const levels = new Set<ReasoningLevel>();
    if (r.supportsEffort) {
      for (const e of r.supportedEffortLevels ?? []) {
        const lvl = reasoningFromVendor(e);
        if (lvl && lvl !== "none") levels.add(lvl);
      }
    }
    const supported = REASONING_ORDER.filter((l) => levels.has(l));
    const appliedEffort = applied?.effort ? reasoningFromVendor(applied.effort) : null;
    const id = r.value!;
    out.push({
      id,
      provider: spec.id,
      transport: "claude-code",
      displayName: r.displayName || id,
      agentAlias: spec.agentAlias,
      contextWindow: /\[1m\]/i.test(id) || /1m/i.test(r.displayName ?? "") ? 1_000_000 : (spec.contextWindow ?? 200_000),
      supportsReasoning: supported.length > 0,
      defaultReasoning:
        appliedEffort && levels.has(appliedEffort) ? appliedEffort : supported.includes("medium") ? "medium" : (supported[0] ?? "none"),
      supportedReasoningLevels: supported,
      supportsPromptCache: true,
      inputModalities: inferModelModalities({ id: r.resolvedModel ?? id, provider: "anthropic", transport: "claude-code", agentAlias: "Claude" }),
      description: r.description,
    });
  }
  // The configured default model goes first so `@ClaudeCode` resolves to it.
  if (defaultResolved) {
    const ix = out.findIndex((m) => usable.find((r) => r.value === m.id)?.resolvedModel === defaultResolved);
    if (ix > 0) out.unshift(...out.splice(ix, 1));
  }
  if (out.length === 0) {
    out.push({
      id: "default",
      provider: spec.id,
      transport: "claude-code",
      displayName: "Claude (default)",
      agentAlias: spec.agentAlias,
      contextWindow: spec.contextWindow ?? 200_000,
      supportsReasoning: true,
      defaultReasoning: "medium",
      supportedReasoningLevels: ["low", "medium", "high", "xhigh"],
      supportsPromptCache: true,
      inputModalities: ["text", "image"],
    });
  }
  return out;
}

/** Signed out = no subscription, no email and no API key source. */
export function claudeSignedIn(account: Record<string, unknown> | undefined): boolean {
  if (!account) return false;
  if (account.email || account.subscriptionType) return true;
  const apiKeySource = account.apiKeySource;
  if (typeof apiKeySource === "string" && apiKeySource !== "none") return true;
  const tokenSource = account.tokenSource;
  if (typeof tokenSource === "string" && tokenSource !== "none") return true;
  return false;
}

/** Runs Claude Code briefly to read models, settings and the account; no API turn is spent. */
export async function probeClaudeCode(spec: ProviderSpec, binaryPath: string): Promise<ClaudeProbeResult> {
  const responses = new Map<string, Record<string, unknown>>();
  const proc = new JsonlProcess({
    argv: [binaryPath, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
    cwd: resolveCwd(undefined),
    onMessage: (msg) => {
      if (msg.type !== "control_response") return;
      const r = msg.response as { request_id?: string; response?: Record<string, unknown>; subtype?: string } | undefined;
      if (r?.request_id) responses.set(r.request_id, r.subtype === "error" ? {} : (r.response ?? {}));
      if (responses.size === 3) proc.endInput();
    },
  });
  for (const subtype of ["initialize", "list_models", "get_settings"]) {
    proc.send({ type: "control_request", request_id: `teacode-${subtype}`, request: { subtype } });
  }
  const timer = setTimeout(() => proc.kill(), 45_000);
  await proc.exited;
  clearTimeout(timer);
  const init = responses.get("teacode-initialize");
  if (!init) {
    throw new Error(`Claude Code did not answer its startup handshake${proc.stderr ? `: ${lastLines(proc.stderr, 4)}` : ""}`);
  }
  const listed = responses.get("teacode-list_models")?.models;
  const rows = (Array.isArray(listed) ? listed : Array.isArray(init.models) ? init.models : []) as ModelRow[];
  const settings = responses.get("teacode-get_settings") as { applied?: { model?: string; effort?: string } } | undefined;
  const account = init.account as Record<string, unknown> | undefined;
  return {
    models: claudeModelsFromRows(spec, rows, settings?.applied),
    signedIn: claudeSignedIn(account) || Boolean(process.env.ANTHROPIC_API_KEY),
    account: account
      ? { email: typeof account.email === "string" ? account.email : undefined, plan: typeof account.subscriptionType === "string" ? account.subscriptionType : undefined }
      : undefined,
    version: typeof init.claude_code_version === "string" ? init.claude_code_version : undefined,
    commands: claudeCommands(init.commands),
  };
}

/** Claude Code's guess at the user's next prompt, for the session's empty composer. */
export interface ClaudePromptSuggestion {
  sessionId: string;
  suggestion: string;
}

/** Turns `rate_limit_event` windows into TeaCode usage bars. */
export function claudeUsageLimits(info: Record<string, unknown>): UsageLimit[] {
  const windows = (info.unifiedWindows ?? {}) as Record<string, { utilization?: number; resetsAt?: number; status?: string }>;
  const labels: Record<string, string> = {
    five_hour: "Claude · 5-hour",
    seven_day: "Claude · weekly",
    seven_day_opus: "Claude · weekly Opus",
    seven_day_sonnet: "Claude · weekly Sonnet",
  };
  const out: UsageLimit[] = [];
  for (const [key, w] of Object.entries(windows)) {
    if (!w || typeof w !== "object") continue;
    const used = typeof w.utilization === "number" ? (w.utilization <= 1 ? w.utilization * 100 : w.utilization) : w.status === "rejected" ? 100 : undefined;
    out.push({
      label: labels[key] ?? `Claude · ${key.replace(/_/g, " ")}`,
      remainingPercent: used === undefined ? undefined : Math.max(0, Math.min(100, Math.round((100 - used) * 100) / 100)),
      resetsAt: typeof w.resetsAt === "number" ? new Date(w.resetsAt * 1000).toISOString() : undefined,
    });
  }
  if (out.length === 0 && typeof info.rateLimitType === "string") {
    out.push({
      label: labels[info.rateLimitType] ?? `Claude · ${info.rateLimitType}`,
      remainingPercent: info.status === "rejected" ? 0 : undefined,
      resetsAt: typeof info.resetsAt === "number" ? new Date(info.resetsAt * 1000).toISOString() : undefined,
    });
  }
  return out;
}

interface ToolCard {
  name: string;
  title: string;
  command?: string;
  path?: string;
  diff?: { diff: string; addedLines: number; removedLines: number };
  output?: string;
  /** A picture the tool showed: a file on disk, or the image itself. */
  imagePath?: string;
  imageData?: { base64: string; mimeType: string };
  status: "running" | "completed" | "failed" | "interrupted";
}

function s(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** Describes a Claude Code `tool_use` block as a TeaCode tool card. */
export function claudeToolCard(name: string, input: Record<string, unknown>, cwd: string): ToolCard {
  const abs = (p?: string) => (p ? (isAbsolute(p) ? p : resolve(cwd, p)) : undefined);
  const file = abs(s(input.file_path) ?? s(input.notebook_path) ?? s(input.path));
  const short = file ? file.split(/[\\/]/).slice(-2).join("/") : undefined;
  switch (name) {
    case "Bash":
    case "PowerShell":
      return { name: "bash", title: s(input.description) ?? oneLine(String(input.command ?? "Run command")), command: s(input.command), status: "running" };
    case "Read":
      return { name: "read", title: `Read ${short ?? "file"}`, path: file, status: "running" };
    case "Write":
      return {
        name: "write",
        title: `Write ${short ?? "file"}`,
        path: file,
        diff: typeof input.content === "string" ? buildDiff("", input.content) : undefined,
        status: "running",
      };
    case "Edit":
    case "MultiEdit": {
      const edits = Array.isArray(input.edits)
        ? (input.edits as Array<{ old_string?: string; new_string?: string }>)
        : [{ old_string: s(input.old_string) ?? "", new_string: String(input.new_string ?? "") }];
      const parts = edits.map((e) => buildDiff(e.old_string ?? "", e.new_string ?? ""));
      return {
        name: "edit",
        title: `Edit ${short ?? "file"}`,
        path: file,
        diff: {
          diff: parts.map((p) => p.diff).join("\n"),
          addedLines: parts.reduce((n, p) => n + p.addedLines, 0),
          removedLines: parts.reduce((n, p) => n + p.removedLines, 0),
        },
        status: "running",
      };
    }
    case "Grep":
    case "Glob":
      return { name: "search", title: `${name} ${oneLine(String(input.pattern ?? ""), 60)}`, command: s(input.path), status: "running" };
    case "WebFetch":
      return { name: "fetch", title: `Fetch ${oneLine(String(input.url ?? ""), 70)}`, status: "running" };
    case "WebSearch":
      return { name: "fetch", title: `Search the web: ${oneLine(String(input.query ?? ""), 60)}`, status: "running" };
    case "Task":
    case "Agent":
      return { name: "delegate", title: s(input.description) ?? "Run subagent", status: "running" };
    case "TodoWrite": {
      const todos = Array.isArray(input.todos) ? (input.todos as Array<{ content?: string; status?: string }>) : [];
      const done = todos.filter((t) => t.status === "completed").length;
      return {
        name: "plan",
        title: `Plan · ${done}/${todos.length} done`,
        output: todos
          .map((t) => `- ${t.status === "completed" ? "[x]" : t.status === "in_progress" ? "[~]" : "[ ]"} ${t.content ?? ""}`)
          .join("\n"),
        status: "running",
      };
    }
    default: {
      const pretty = name.startsWith("mcp__") ? name.split("__").slice(1).join(" · ") : name;
      return { name: name.toLowerCase(), title: pretty, path: file, status: "running" };
    }
  }
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
/** The line Claude Code adds under an MCP tool's image: where it saved it. */
const IMAGE_SOURCE_LINE = /^\[Image: source: (.+)\]$/;

/** A tool result's text, and the first picture in it (as Claude Code passes them on). */
export function toolResultParts(content: unknown): { text: string; image?: { base64: string; mimeType: string }; imageFile?: string } {
  if (typeof content === "string") return { text: content };
  if (!Array.isArray(content)) return { text: "" };
  const lines: string[] = [];
  let image: { base64: string; mimeType: string } | undefined;
  let imageFile: string | undefined;
  for (const c of content) {
    if (!c || typeof c !== "object") continue;
    const block = c as { type?: string; text?: unknown; source?: { type?: string; data?: unknown; media_type?: unknown } };
    if (block.type === "text" && typeof block.text === "string") {
      const saved = IMAGE_SOURCE_LINE.exec(block.text.trim());
      if (saved) {
        imageFile ??= saved[1]!.trim();
        continue;
      }
      if (block.text) lines.push(block.text);
    } else if (block.type === "image" && block.source?.type === "base64" && typeof block.source.data === "string" && !image) {
      image = { base64: block.source.data, mimeType: typeof block.source.media_type === "string" ? block.source.media_type : "image/png" };
    }
  }
  return { text: lines.join("\n"), ...(image ? { image } : {}), ...(imageFile ? { imageFile } : {}) };
}

/** Puts a tool result's picture on its card: the file it read or saved when it is there, else the image itself. */
function attachResultImage(card: ToolCard, parts: ReturnType<typeof toolResultParts>): void {
  if (card.imagePath || card.imageData) return;
  const file =
    card.name === "read" && card.path && IMAGE_FILE.test(card.path) && existsSync(card.path)
      ? card.path
      : parts.imageFile && IMAGE_FILE.test(parts.imageFile) && existsSync(parts.imageFile)
        ? parts.imageFile
        : undefined;
  if (file) card.imagePath = file;
  else if (parts.image) card.imageData = parts.image;
}

interface TurnSink {
  queue: ChunkQueue;
  req: StreamRequest;
  cwd: string;
  tools: Map<string, ToolCard>;
  limits: UsageLimit[];
  /** Set once the turn is interrupted (stop, or a message sent now). */
  interrupted: boolean;
  /** The context's size after the last main-thread API call. */
  contextTokens?: number;
  /** A compact_boundary seen, held until its summary (the next user message) arrives. */
  compaction?: Extract<StreamChunk, { type: "compaction" }>;
  /** Text was streamed since the last `text_break`. */
  textOpen?: boolean;
}

/** Context tokens one main-thread API call used (Orca's claudeTokenUsage, output included). */
function claudeContextTokens(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const u = usage as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const total = n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens) + n(u.output_tokens);
  return total > 0 ? total : undefined;
}

/** The main model's window from a result's `modelUsage` (the largest when unsure, as Orca does). */
function claudeResultWindow(result: Record<string, unknown>, model: string): number | undefined {
  const mu = result.modelUsage;
  if (!mu || typeof mu !== "object") return undefined;
  let best: number | undefined;
  let named: number | undefined;
  const base = model.replace(/\[1m\]$/i, "");
  for (const [key, v] of Object.entries(mu as Record<string, unknown>)) {
    const w = (v as { contextWindow?: unknown } | null)?.contextWindow;
    if (typeof w !== "number" || w <= 0) continue;
    if (best === undefined || w > best) best = w;
    if (base !== "default" && key.startsWith(base)) named = Math.max(named ?? 0, w);
  }
  return named ?? best;
}

/** Claude Code's post-compaction summary, sent back as a user message. */
function compactSummaryText(msg: Record<string, unknown>): string | null {
  const content = (msg.message as { content?: unknown } | undefined)?.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((b) => (b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : "")).join("")
        : "";
  if (msg.isCompactSummary === true || /^This session is being continued from a previous conversation/.test(text)) return text;
  return null;
}

/**
 * One long-lived `claude -p --input-format stream-json` process per TeaCode
 * session, so Claude keeps its own context, caches and todo state between
 * turns exactly as it does in the terminal.
 */
/**
 * How Claude Code treats teacode's MCP calls (code.claude.com/docs/en/mcp):
 * - no idle timeout: a stdio call with no reply or progress for 30 min is
 *   aborted otherwise, which would cut off a long `tc ask`, `tc delegate` or
 *   a command's 30 min wait (the bash server also sends progress);
 * - no automatic backgrounding of MCP calls: teacode's bash backgrounds its
 *   own commands and tells the model about them.
 */
export const CLAUDE_MCP_ENV: Record<string, string> = {
  CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
  CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
};

class ClaudeCodeSession {
  readonly proc: JsonlProcess;
  /** The folder the process runs in; Claude can't change it mid-session. */
  readonly cwd: string;
  /** The command line Claude was started with (no secrets: see writeMcpConfigFile). */
  readonly argv: string[];
  vendorSessionId?: string;
  model: string;
  effort?: string;
  private turn: TurnSink | null = null;
  private readonly controlWaiters = new Map<string, (ok: boolean, response?: Record<string, unknown>) => void>();
  /** Whether prompt suggestions are paused now (no client shows them). */
  suggestionsPaused = false;
  /** The teacode session whose main chat this serves, when it predicts prompts. */
  readonly suggestFor?: string;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  exitedEarly: string | null = null;
  /** The permission mode asked for (see claudeApprovalLaunch); null: the user's own default. */
  permissionMode: "auto" | "default" | null;
  /** The env key of the teacode `--settings` file it started with. */
  readonly approvalKey: string;
  /** What it appends to Claude Code's own system prompt (`--append-system-prompt`). */
  readonly appendedPrompt: string;
  /** The teacode session whose approval mode this follows. */
  private readonly approvalSessionId: string;
  /** The session surface its system prompt was written for ("" for TeaCode alone; see surfaceKey). */
  readonly surface: string;
  /** The sandbox it runs in (a sandboxed session), else null. */
  readonly sandbox: ClaudeSandboxLaunch | null;
  /** Sandboxed: the file its MCP server reads the current turn's token from (rewritten each turn). */
  tokenFile?: string;

  constructor(
    private readonly spec: ProviderSpec,
    private readonly permissions: PermissionBroker,
    opts: {
      binaryPath: string;
      cwd: string;
      model: string;
      effort?: string;
      resume?: string;
      /** With `resume`: copy that conversation, up to this message (`--resume-session-at`), under a new id. */
      fork?: { at?: string };
      mcpConfig?: string;
      systemPrompt?: string;
      /** Read instead of `systemPrompt` (`--append-system-prompt-file`): a long prompt stays off the command line. */
      systemPromptFile?: string;
      /** The session surface the system prompt is written for (see surfaceKey). */
      surface?: string;
      onSessionId: (id: string) => void;
      onExit: () => void;
      /** The teacode session whose main chat this process serves; only those predict prompts. */
      suggestFor?: string;
      /** Start with prompt suggestions paused (nobody is watching the composer). */
      suggestionsPaused?: boolean;
      onCommands?: (commands: AgentCommand[]) => void;
      onSuggestion?: (suggestion: string) => void;
      /** How approvals run (`--permission-mode`, the teacode `--settings` file). */
      approval?: { launch: ClaudeApprovalLaunch; settingsFile?: string; sessionId: string };
      /** A sandboxed session's: the whole process runs inside its sandbox. */
      sandbox?: ClaudeSandboxLaunch | null;
    },
  ) {
    this.sandbox = opts.sandbox ?? null;
    this.model = opts.model;
    this.permissionMode = opts.approval?.launch.permissionMode ?? null;
    this.approvalKey = opts.approval?.launch.key ?? "";
    this.appendedPrompt = opts.systemPrompt ?? NATIVE_AGENT_INSTRUCTIONS;
    this.approvalSessionId = opts.approval?.sessionId ?? "";
    this.effort = opts.effort;
    this.cwd = opts.cwd;
    this.suggestFor = opts.suggestFor;
    this.surface = opts.surface ?? "";
    const argv = [
      this.sandbox ? this.sandbox.binaryPath : opts.binaryPath,
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool",
      "stdio",
      "--setting-sources",
      "user,project,local",
      ...(opts.systemPromptFile
        ? ["--append-system-prompt-file", opts.systemPromptFile]
        : ["--append-system-prompt", opts.systemPrompt ?? NATIVE_AGENT_INSTRUCTIONS]),
    ];
    if (opts.model !== "default") argv.push("--model", opts.model);
    if (opts.effort) argv.push("--effort", opts.effort);
    // Strict: only teacode's server, which carries every MCP server the user turned on in /mcp
    // (Claude's own ~/.claude.json and .mcp.json servers included, imported by the daemon).
    if (opts.mcpConfig) argv.push("--mcp-config", opts.mcpConfig, "--strict-mcp-config");
    if (opts.resume) argv.push("--resume", opts.resume);
    if (opts.resume && opts.fork) {
      if (opts.fork.at) argv.push("--resume-session-at", opts.fork.at);
      argv.push("--fork-session");
    }
    if (this.permissionMode) argv.push("--permission-mode", this.permissionMode);
    // Layered over the user's own settings for this process only; their files stay untouched.
    if (opts.approval?.settingsFile) argv.push("--settings", opts.approval.settingsFile);
    this.argv = argv;
    const sandbox = this.sandbox;
    this.proc = new JsonlProcess({
      argv,
      cwd: opts.cwd,
      // Sandboxed: only the sandbox's environment (no daemon variables, and no credential but srt's sentinel).
      env: sandbox ? { ...sandbox.env, ...CLAUDE_MCP_ENV } : CLAUDE_MCP_ENV,
      ...(sandbox ? { spawn: (a: string[], o: { cwd?: string; env: Record<string, string> }) => sandbox.spawn(a, o) } : {}),
      onMessage: (msg) => this.onMessage(msg, opts),
      onExit: (code, stderr) => {
        for (const [, w] of this.controlWaiters) w(false);
        this.controlWaiters.clear();
        if (this.turn) {
          const why = stderr ? lastLines(stderr, 6) : `exit code ${code ?? "?"}`;
          this.exitedEarly = why;
          this.turn.queue.push({ type: "error", message: `Claude Code stopped unexpectedly: ${why}` });
          this.turn.queue.close();
          this.turn = null;
        }
        sandbox?.release();
        opts.onExit();
      },
    });
    // The handshake the SDK sends: the commands for this folder (project
    // skills included) and, for a main chat, prompt suggestions after each turn.
    const suggest = Boolean(opts.suggestFor);
    void this.controlResponse({ subtype: "initialize", ...(suggest ? { promptSuggestions: true } : {}) }).then((res) => {
      if (res && Array.isArray(res.commands)) opts.onCommands?.(claudeCommands(res.commands));
    });
    if (suggest && opts.suggestionsPaused) this.setSuggestionsPaused(true);
  }

  get busy(): boolean {
    return this.turn !== null;
  }

  /** Pause or resume prompt suggestions (Claude only predicts while someone watches). */
  setSuggestionsPaused(paused: boolean): void {
    if (this.suggestionsPaused === paused) return;
    this.suggestionsPaused = paused;
    void this.control({ subtype: "set_prompt_suggestions_paused", paused }, 5_000);
  }

  /** Switches a live process's permission mode (the approval mode changed between turns). */
  setPermissionMode(mode: "auto" | "default"): void {
    if (this.permissionMode === mode) return;
    this.permissionMode = mode;
    void this.control({ subtype: "set_permission_mode", mode }, 10_000).then((ok) => {
      if (!ok && mode === "auto") this.autoRefused("Claude Code wouldn't switch to auto mode");
    });
  }

  /** Claude's auto mode didn't start (plan, account or model): teacode's reviewer stands in. */
  private autoRefused(reason: string): void {
    if (this.approvalSessionId) this.permissions.ownReviewerUnavailable(this.approvalSessionId, this.spec.id, reason);
  }

  control(request: Record<string, unknown>, timeoutMs = 15_000): Promise<boolean> {
    return this.controlResponse(request, timeoutMs).then((r) => r !== null);
  }

  /** A control request's response body, or null when it failed or timed out. */
  controlResponse(request: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown> | null> {
    const id = randomBytes(8).toString("hex");
    return new Promise((done) => {
      const timer = setTimeout(() => {
        this.controlWaiters.delete(id);
        done(null);
      }, timeoutMs);
      this.controlWaiters.set(id, (ok, response) => {
        clearTimeout(timer);
        done(ok ? (response ?? {}) : null);
      });
      if (!this.proc.send({ type: "control_request", request_id: id, request })) {
        clearTimeout(timer);
        this.controlWaiters.delete(id);
        done(null);
      }
    });
  }

  runTurn(req: StreamRequest, queue: ChunkQueue, text: string, images: Array<Record<string, unknown>> = []): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.turn = { queue, req, cwd: resolveCwd(req.cwd), tools: new Map(), limits: [], interrupted: false };
    const fullText = images.length > 0 ? `${text}\n\n${inlineImagesNote(images.length)}` : text;
    this.proc.send({
      type: "user",
      session_id: this.vendorSessionId ?? "",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text: fullText }, ...images] },
    });
  }

  interrupt(): void {
    if (this.turn) this.turn.interrupted = true;
    void this.control({ subtype: "interrupt" }, 5_000);
  }

  /** Lets an idle process finish and exit (its transcript is flushed on the way out). */
  retire(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.proc.endInput();
  }

  scheduleIdleExit(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.proc.endInput(), IDLE_PROCESS_MS);
  }

  private onMessage(
    msg: Record<string, unknown>,
    opts: {
      onSessionId: (id: string) => void;
      onCommands?: (commands: AgentCommand[]) => void;
      onSuggestion?: (suggestion: string) => void;
    },
  ): void {
    const type = msg.type;
    if (typeof msg.session_id === "string" && msg.session_id && msg.session_id !== this.vendorSessionId) {
      this.vendorSessionId = msg.session_id;
      opts.onSessionId(msg.session_id);
    }
    if (type === "control_response") {
      const r = msg.response as { request_id?: string; subtype?: string; response?: Record<string, unknown> } | undefined;
      const w = r?.request_id ? this.controlWaiters.get(r.request_id) : undefined;
      if (w && r?.request_id) {
        this.controlWaiters.delete(r.request_id);
        w(r.subtype !== "error", r.response);
      }
      return;
    }
    if (type === "control_request") {
      void this.onControlRequest(String(msg.request_id ?? ""), (msg.request ?? {}) as Record<string, unknown>);
      return;
    }
    // These two come between turns as well.
    if (type === "system" && msg.subtype === "commands_changed") {
      if (Array.isArray(msg.commands)) opts.onCommands?.(claudeCommands(msg.commands));
      return;
    }
    // Claude reports the mode it actually runs in; auto falls back when it can't
    // start (a plan without it, a classifier model it won't take).
    if (type === "system" && msg.subtype === "init" && this.permissionMode === "auto" && typeof msg.permissionMode === "string" && msg.permissionMode !== "auto") {
      this.autoRefused(`Claude Code started in ${msg.permissionMode} mode instead of auto`);
    }
    if (type === "prompt_suggestion") {
      const text = typeof msg.suggestion === "string" ? msg.suggestion.trim() : "";
      if (text && !this.suggestionsPaused) opts.onSuggestion?.(text);
      return;
    }
    const turn = this.turn;
    if (!turn) return;
    // Subagent (Task) output stays inside its tool card.
    if (msg.parent_tool_use_id) return;

    if (type === "system" && msg.subtype === "compact_boundary") {
      const meta = (msg.compact_metadata ?? {}) as { trigger?: string; pre_tokens?: number; post_tokens?: number };
      this.flushCompaction(turn);
      turn.compaction = {
        type: "compaction",
        trigger: meta.trigger === "manual" ? "manual" : "auto",
        preTokens: typeof meta.pre_tokens === "number" ? meta.pre_tokens : undefined,
        postTokens: typeof meta.post_tokens === "number" ? meta.post_tokens : undefined,
      };
      turn.contextTokens = undefined;
      return;
    }
    if (turn.compaction) {
      const summary = type === "user" ? compactSummaryText(msg) : null;
      if (summary !== null) {
        turn.compaction.summary = summary;
        this.flushCompaction(turn);
        return;
      }
      if (type === "assistant" || type === "stream_event") this.flushCompaction(turn);
    }

    if (type === "stream_event") {
      const ev = msg.event as
        | { type?: string; delta?: { type?: string; text?: string; thinking?: string }; content_block?: { type?: string } }
        | undefined;
      // Each API round trip is a message of its own, and a new text block or a
      // tool call ends the text before it: what was said so far is a reply, apart
      // from what follows (teacode's own MCP tools are never cards here, so the
      // tool's block is the sign).
      const blockType = ev?.type === "content_block_start" ? ev.content_block?.type : undefined;
      const ends = ev?.type === "message_start" || blockType === "text" || blockType === "tool_use" || blockType === "server_tool_use" || blockType === "mcp_tool_use";
      if (ends && turn.textOpen) {
        turn.textOpen = false;
        turn.queue.push({ type: "text_break" });
      }
      if (ev?.type === "content_block_delta") {
        if (ev.delta?.type === "text_delta" && ev.delta.text) {
          turn.textOpen = true;
          turn.queue.push({ type: "text_delta", delta: ev.delta.text });
        } else if (ev.delta?.type === "thinking_delta" && ev.delta.thinking) turn.queue.push({ type: "thinking_delta", delta: ev.delta.thinking });
      }
    } else if (type === "assistant") {
      const tokens = claudeContextTokens((msg.message as { usage?: unknown })?.usage);
      if (tokens) turn.contextTokens = tokens;
      const content = ((msg.message as { content?: unknown })?.content ?? []) as Array<Record<string, unknown>>;
      for (const block of content) {
        if (block?.type !== "tool_use") continue;
        const id = String(block.id ?? "");
        const name = String(block.name ?? "tool");
        if (!id || isTeacodeBashTool(name)) continue;
        const card = claudeToolCard(name, (block.input ?? {}) as Record<string, unknown>, turn.cwd);
        turn.tools.set(id, card);
        this.emitCard(turn, id, card);
      }
    } else if (type === "user") {
      const content = ((msg.message as { content?: unknown })?.content ?? []) as Array<Record<string, unknown>>;
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type !== "tool_result") continue;
        const id = String(block.tool_use_id ?? "");
        const card = turn.tools.get(id);
        if (!card) continue;
        const parts = toolResultParts(block.content);
        const output = parts.text;
        if (!block.is_error) attachResultImage(card, parts);
        if (block.is_error && turn.interrupted) {
          // Cut short by the interrupt: not a failure, and Claude's rejection
          // boilerplate isn't what the tool printed.
          card.status = "interrupted";
          if (card.name !== "plan" && !isInterruptRejection(output)) card.output = output;
        } else {
          card.status = block.is_error ? "failed" : "completed";
          if (card.name !== "plan") card.output = output;
        }
        this.emitCard(turn, id, card);
      }
    } else if (type === "rate_limit_event") {
      const limits = claudeUsageLimits((msg.rate_limit_info ?? {}) as Record<string, unknown>);
      if (limits.length > 0) turn.limits = limits;
    } else if (type === "result") {
      this.finishTurn(turn, msg);
    }
  }

  private emitCard(turn: TurnSink, id: string, card: ToolCard): void {
    turn.queue.push({
      type: "external_tool_update",
      id,
      name: card.name,
      title: card.title,
      status: card.status,
      command: card.command,
      path: card.path,
      output: card.output,
      ...(card.imagePath ? { imagePath: card.imagePath } : card.imageData ? { imageData: card.imageData } : {}),
      exitCode: card.status === "running" || card.status === "interrupted" ? undefined : card.status === "failed" ? 1 : 0,
      diff: card.diff?.diff,
      addedLines: card.diff?.addedLines,
      removedLines: card.diff?.removedLines,
    });
  }

  private flushCompaction(turn: TurnSink): void {
    if (!turn.compaction) return;
    turn.queue.push(turn.compaction);
    turn.compaction = undefined;
  }

  private finishTurn(turn: TurnSink, result: Record<string, unknown>): void {
    this.flushCompaction(turn);
    for (const [id, card] of turn.tools) {
      if (card.status === "running") {
        card.status = turn.interrupted ? "interrupted" : "completed";
        this.emitCard(turn, id, card);
      }
    }
    const usage = (result.usage ?? {}) as Record<string, number>;
    const inputTokens = usage.input_tokens ?? 0;
    const cacheReadTokens = usage.cache_read_input_tokens ?? 0;
    const cacheWriteTokens = usage.cache_creation_input_tokens ?? 0;
    const totalIn = inputTokens + cacheReadTokens + cacheWriteTokens;
    turn.queue.push({
      type: "usage",
      cacheStats: {
        inputTokens,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadTokens,
        cacheWriteTokens,
        cacheHitRate: totalIn > 0 ? cacheReadTokens / totalIn : 0,
      },
      usageLimits: turn.limits.length > 0 ? turn.limits : undefined,
      contextTokens: turn.contextTokens,
      contextWindow: claudeResultWindow(result, this.model),
    });
    const subtype = String(result.subtype ?? "success");
    if (result.is_error && subtype !== "success") {
      const errors = Array.isArray(result.errors) ? result.errors.join("\n") : "";
      turn.queue.push({ type: "error", message: errors || `Claude Code ended the turn: ${subtype.replace(/_/g, " ")}` });
    } else if (result.is_error && typeof result.result === "string") {
      turn.queue.push({ type: "error", message: result.result });
    }
    turn.queue.push({ type: "done", stopReason: String(result.stop_reason ?? subtype) });
    turn.queue.close();
    this.turn = null;
    this.scheduleIdleExit();
  }

  private async onControlRequest(requestId: string, request: Record<string, unknown>): Promise<void> {
    const reply = (response: Record<string, unknown>) =>
      this.proc.send({ type: "control_response", response: { subtype: "success", request_id: requestId, response } });
    if (request.subtype !== "can_use_tool") {
      this.proc.send({
        type: "control_response",
        response: { subtype: "error", request_id: requestId, error: `Unsupported control request subtype: ${String(request.subtype)}` },
      });
      return;
    }
    const turn = this.turn;
    const toolName = String(request.tool_name ?? "tool");
    const input = (request.input ?? {}) as Record<string, unknown>;
    if (!turn) {
      reply({ behavior: "deny", message: "No active turn." });
      return;
    }
    if (toolName === "AskUserQuestion") {
      // Shown as a teacode question card (the same as `tc ask`); the answers go back as Claude expects them.
      const handler = this.permissions.questionHandler;
      const result = handler
        ? await handler(
            { sessionId: turn.req.sessionId ?? "", subagentId: turn.req.subagentId, providerId: this.spec.id, input },
            turn.req.signal,
          ).catch((err: unknown) => ({ invalid: err instanceof Error ? err.message : String(err) }))
        : null;
      if (result && "answers" in result) reply({ behavior: "allow", updatedInput: { ...input, answers: result.answers } });
      else if (result && "dismissed" in result) reply({ behavior: "deny", message: result.dismissed });
      else if (result && "invalid" in result) reply({ behavior: "deny", message: `Invalid questions:\n${result.invalid}` });
      else if (result && "aborted" in result) reply({ behavior: "deny", message: "The turn was stopped before the user answered." });
      else reply({ behavior: "deny", message: "TeaCode cannot show interactive question forms. Ask the user in your reply instead." });
      return;
    }
    const card = claudeToolCard(toolName, input, turn.cwd);
    const suggestions = Array.isArray(request.permission_suggestions) ? request.permission_suggestions : [];
    const options: PermissionOption[] = [{ optionId: "allow", name: "Allow", kind: "allow_once" }];
    options.push({ optionId: "allow_always", name: "Allow for this session", kind: "allow_always" });
    options.push({ optionId: "deny", name: "Deny", kind: "reject_once" });
    const decision = await this.permissions.decide(
      {
        sessionId: turn.req.sessionId ?? "",
        subagentId: turn.req.subagentId,
        providerId: this.spec.id,
        toolCallId: s(request.tool_use_id),
        title: s(request.title) ?? s(request.description) ?? card.title,
        kind: toolName,
        command: card.command,
        path: card.path,
        diff: card.diff?.diff,
        options,
      },
      turn.req.signal,
    );
    const chosen = decision.optionId;
    if (chosen === "allow" || chosen === "allow_always") {
      const response: Record<string, unknown> = { behavior: "allow", updatedInput: input };
      if (chosen === "allow_always" && suggestions.length > 0) {
        response.updatedPermissions = suggestions.map((sug) => ({ ...(sug as object), destination: "session" }));
      }
      reply(response);
    } else {
      reply({ behavior: "deny", message: decision.message ?? "The user denied this action." });
    }
  }
}

/** True if Claude Code still has the transcript for `sessionId` (any project folder). */
export function claudeTranscriptExists(sessionId: string, configDir?: string): boolean {
  return claudeTranscriptPath(sessionId, configDir) !== null;
}

/** `configDir`: a sandboxed session's own CLAUDE_CONFIG_DIR (else the user's). */
function claudeTranscriptPath(sessionId: string, configDir?: string): string | null {
  if (!sessionId) return null;
  const root = join(configDir || process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects");
  try {
    for (const dir of readdirSync(root)) {
      const path = join(root, dir, `${sessionId}.jsonl`);
      if (existsSync(path)) return path;
    }
  } catch {
    // No projects folder yet.
  }
  return null;
}

/**
 * The uuid of the last message in Claude Code's transcript for `sessionId`
 * (`--resume-session-at` takes it), leaving out subagent (sidechain) lines.
 * Null when there is no transcript or no message in it.
 */
export function claudeTranscriptTip(sessionId: string): string | null {
  const path = claudeTranscriptPath(sessionId);
  if (!path) return null;
  let lines: string[];
  try {
    lines = readFileSync(path, "utf8").split("\n");
  } catch {
    return null;
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as { type?: unknown; uuid?: unknown; isSidechain?: unknown };
      if ((entry.type === "user" || entry.type === "assistant") && typeof entry.uuid === "string" && entry.isSidechain !== true) {
        return entry.uuid;
      }
    } catch {
      // A line cut short (still being written): skip it.
    }
  }
  return null;
}

export interface ClaudeBinarySource {
  binaryFor(providerId: string): string;
}

/** Write an `--mcp-config` file readable only by this user; the caller deletes it when Claude exits. */
/** The system prompt for `--append-system-prompt-file`, in the session's tmp folder; removed when Claude exits. */
function writeSystemPromptFile(text: string, sessionId: string | undefined, inDir?: string): string {
  let dir = inDir ?? tmpdir();
  if (sessionId && !inDir) {
    try {
      dir = getSessionTmpDir(getDefaultStoragePaths(), sessionId);
    } catch {
      // Not a session id the store would make: the system tmp folder.
    }
  }
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `claude-system-prompt-${randomBytes(6).toString("hex")}.md`);
  writeFileSync(path, text, "utf8");
  return path;
}

export function writeMcpConfigFile(config: unknown, dir = tmpdir()): string {
  const path = join(dir, `teacode-mcp-${randomBytes(8).toString("hex")}.json`);
  writePrivateFileAtomic(path, JSON.stringify(config));
  return path;
}

/** `ModelProviderAdapter` for Claude Code via its stream-json control protocol. */
export class ClaudeCodeAdapter implements ModelProviderAdapter {
  private readonly sessions = new Map<string, ClaudeCodeSession>();
  private daemonHttpUrl?: string;
  private daemonToken?: string;
  private lastLimits: UsageLimit[] = [];
  private readonly suggestionListeners = new Set<(s: ClaudePromptSuggestion) => void>();
  /** teacode sessions someone is watching (their composer is on screen). */
  private readonly watched = new Set<string>();
  /** Runs a sandboxed session's Claude inside its sandbox (sandbox/vendor-host.ts). */
  private sandboxHook: ClaudeSandboxHook | null = null;

  constructor(
    private readonly spec: ProviderSpec,
    private readonly binaries: ClaudeBinarySource,
    private readonly permissions: PermissionBroker,
    private readonly bindings: NativeSessionBindings,
    /** Where the commands Claude lists go (shared with the provider manager). */
    readonly commands: AgentCommandCatalog = new AgentCommandCatalog(),
  ) {}

  /** Prompt suggestions for teacode main chats. */
  onSuggestion(listener: (s: ClaudePromptSuggestion) => void): () => void {
    this.suggestionListeners.add(listener);
    return () => this.suggestionListeners.delete(listener);
  }

  /**
   * Whether a client shows `sessionId`'s composer. Claude only predicts the
   * next prompt while one does (Orca pauses the same way).
   */
  setSuggestionsWanted(sessionId: string, wanted: boolean): void {
    if (wanted) this.watched.add(sessionId);
    else this.watched.delete(sessionId);
    for (const s of this.sessions.values()) {
      if (s.suggestFor === sessionId) s.setSuggestionsPaused(!wanted);
    }
  }

  setDaemonHttpUrl(url: string, token?: string): void {
    this.daemonHttpUrl = url;
    this.daemonToken = token;
  }

  /** Who says whether a session is sandboxed and how Claude runs in it there. */
  setSandbox(hook: ClaudeSandboxHook | null): void {
    this.sandboxHook = hook;
  }

  getUsageLimits(): UsageLimit[] {
    return [...this.lastLimits];
  }

  /**
   * The sandbox for this turn's process: null when the session isn't
   * sandboxed. Throws (the turn fails with the reason) when it is and Claude
   * can't run in it: never a fallback to running it outside.
   */
  private async sandboxFor(req: StreamRequest): Promise<ClaudeSandboxLaunch | null> {
    // Licensing too: it gets no teacode tools, but Claude Code's own (Bash, Read…) are still there.
    if (!this.sandboxHook || !req.sessionId) return null;
    const res = await this.sandboxHook.claudeLaunch(req.sessionId, this.binaries.binaryFor(this.spec.id));
    if (res === null) return null;
    if (!res.ok) throw new Error(res.reason);
    try {
      await res.launch.refresh();
    } catch (err) {
      res.launch.endTurn();
      res.launch.release();
      throw new Error(`Claude Code can't run in this sandboxed session: ${err instanceof Error ? err.message : String(err)}.`);
    }
    // Its teacode tools call back with the session's own token, never the daemon's: none, no turn.
    if (!res.launch.agentToken) {
      res.launch.endTurn();
      res.launch.release();
      throw new Error("Claude Code can't run in this sandboxed session: it has no session token for teacode's tools.");
    }
    return res.launch;
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const queue = new ChunkQueue();
    try {
      const images = latestUserImages(req.messages).length > 0 ? await claudeImageBlocks(req.messages) : [];
      const sandbox = await this.sandboxFor(req);
      this.startTurn(req, queue, await this.approvalLaunch(req, sandbox !== null), images, undefined, sandbox);
    } catch (err) {
      yield { type: "error", message: err instanceof Error ? err.message : String(err) };
      return;
    }
    for await (const chunk of queue.drain()) {
      if (chunk.type === "usage" && chunk.usageLimits?.length) this.lastLimits = chunk.usageLimits;
      yield chunk;
    }
  }

  /**
   * Claude Code's own `/compact`, sent as the next user message in its
   * stream-json input (the way a terminal user would type it). It answers
   * with a `compact_boundary` and the summary it continues from.
   */
  async *compact(req: StreamRequest, instructions?: string): AsyncIterable<StreamChunk> {
    const key = `${req.sessionKey ?? "default"}:${req.role ?? "default"}`;
    const live = this.sessions.get(key);
    if (!live?.proc.isAlive && !this.bindings.get(key, this.spec.id)) {
      yield { type: "error", message: "Claude Code has no conversation to compact yet." };
      return;
    }
    const queue = new ChunkQueue();
    const text = instructions?.trim() ? `/compact ${instructions.trim()}` : "/compact";
    try {
      const sandbox = await this.sandboxFor(req);
      this.startTurn(req, queue, await this.approvalLaunch(req, sandbox !== null), [], text, sandbox);
    } catch (err) {
      yield { type: "error", message: err instanceof Error ? err.message : String(err) };
      return;
    }
    yield* queue.drain();
  }

  /** How this turn's Claude process handles approvals (the session's approval mode). */
  private async approvalLaunch(req: StreamRequest, sandboxed = false): Promise<ClaudeApprovalLaunch> {
    // A licensing check never runs tools.
    if (req.role === "licensing") return { permissionMode: null, env: {}, key: "" };
    const sessionId = req.sessionId ?? "";
    let launch = claudeApprovalLaunch(await this.permissions.vendorPlan(sessionId, this.spec.id), this.permissions.modelGateway);
    // The gateway's URL carries its secret path, and a sandboxed Claude's settings file and env
    // are readable by what it runs: inside the sandbox teacode's own reviewer stands in.
    if (sandboxed && launch.env.ANTHROPIC_BASE_URL) {
      launch = { permissionMode: "default", env: {}, key: "", unavailable: "a chosen reviewer model reaches Claude Code through teacode's gateway, which isn't offered inside the sandbox" };
    }
    if (launch.unavailable && sessionId) this.permissions.ownReviewerUnavailable(sessionId, this.spec.id, launch.unavailable);
    return launch;
  }

  private startTurn(
    req: StreamRequest,
    queue: ChunkQueue,
    launch: ClaudeApprovalLaunch,
    images: Array<Record<string, unknown>> = [],
    text?: string,
    sandbox: ClaudeSandboxLaunch | null = null,
  ): void {
    try {
      this.startTurnIn(req, queue, launch, images, text, sandbox);
    } catch (err) {
      sandbox?.endTurn();
      sandbox?.release();
      throw err;
    }
  }

  private startTurnIn(
    req: StreamRequest,
    queue: ChunkQueue,
    launch: ClaudeApprovalLaunch,
    images: Array<Record<string, unknown>>,
    text: string | undefined,
    sandbox: ClaudeSandboxLaunch | null,
  ): void {
    const key = `${req.sessionKey ?? "default"}:${req.role ?? "default"}`;
    const cwd = resolveCwd(req.cwd);
    const effort = req.model.supportsReasoning && req.reasoning !== "none" ? req.reasoning : undefined;
    const surface = surfaceKey(req.surface);
    let session = this.sessions.get(key);
    let fresh = false;
    /** How to write now, for a conversation whose system prompt says otherwise. */
    let surfaceNote: string | null = null;
    // What it appends to Claude Code's own system prompt: stock mode, memory, prose, the Discord surface.
    const appendedPrompt = vendorInstructionsFor(req);

    // A process started outside the sandbox (or in another one) never carries on in a sandboxed session, nor the reverse.
    const sandboxChanged = (s: ClaudeCodeSession) => (s.sandbox?.key ?? null) !== (sandbox?.key ?? null);
    if (
      session?.proc.isAlive &&
      !session.busy &&
      (!sameCwd(session.cwd, cwd) ||
        session.approvalKey !== launch.key ||
        (session.permissionMode !== null) !== (launch.permissionMode !== null) ||
        session.surface !== surface ||
        session.appendedPrompt !== appendedPrompt ||
        sandboxChanged(session))
    ) {
      // The session's folder changed: a Claude process can't move, so end it
      // and start one in the new folder. The same for the approval env (or
      // leaving / entering the user's own default mode), for a new session
      // surface, and for what it appends to its system prompt (the model's
      // stock mode or prose changed), which Claude reads at launch: it resumes,
      // so the change applies from this turn.
      this.sessions.delete(key);
      session.retire();
      session = undefined;
    }

    if (session?.proc.isAlive && !session.busy) {
      // This turn's token goes in the file its MCP server reads; the live
      // process already holds its own claim on the sandbox.
      if (sandbox && session.tokenFile) sandbox.bindTokenFile(session.tokenFile);
      sandbox?.release();
      if (session.model !== req.model.id) {
        void session.control({ subtype: "set_model", model: req.model.id === "default" ? undefined : req.model.id });
        session.model = req.model.id;
      }
      if (effort && session.effort !== effort) {
        void session.control({ subtype: "apply_flag_settings", settings: { effortLevel: effort } });
        session.effort = effort;
      }
      if (launch.permissionMode) session.setPermissionMode(launch.permissionMode);
    } else {
      if (session?.busy) throw new Error("Claude Code is still finishing the previous turn.");
      const configDir = sandbox?.configDir;
      let binding = this.bindings.get(key, this.spec.id);
      if (binding?.forkOf) {
        // A forked teacode session's first turn: Claude copies the source's
        // conversation (up to the fork point) under a new id. Without the source
        // transcript, or from another folder, the transcript is replayed instead.
        if (!binding.forkAt || !claudeTranscriptExists(binding.forkOf, configDir) || (binding.cwd && !sameCwd(binding.cwd, cwd))) {
          this.bindings.delete(key);
          binding = undefined;
        }
      } else if (binding && !claudeTranscriptExists(binding.vendorSessionId, configDir)) {
        // `--resume` exits immediately for a session Claude no longer has.
        this.bindings.delete(key);
        binding = undefined;
      } else if (binding?.cwd && !sameCwd(binding.cwd, cwd)) {
        // Claude keeps transcripts per project folder, so `--resume` can't find
        // this one from the new folder: start fresh, seeded with the transcript.
        binding = undefined;
      }
      // Claude keeps a conversation's system prompt as first sent until it is
      // compacted (`--system-prompt-snapshot`), so one carrying on under
      // another surface's hears about the change in its next prompt.
      if (binding && !text) surfaceNote = surfaceChangeNote(req, binding.surface);
      // Sandboxed: the token is this turn's sentinel, in a file the MCP server re-reads (a new one each turn).
      const tokenFile = sandbox && req.role !== "licensing" && this.daemonHttpUrl && req.sessionId ? sandbox.bindTokenFile() : undefined;
      const mcp = req.role === "licensing" ? null : teacodeMcpServer(this.daemonHttpUrl, req, sandbox ? undefined : this.daemonToken, tokenFile);
      // Sandboxed: the server runs inside the sandbox too, from files it can read.
      const mcpCommand = sandbox?.mcpCommand ?? (mcp ? { command: mcp.command, args: mcp.args } : null);
      // The MCP env carries the daemon callback token, so it goes in a private
      // file rather than on Claude's command line (where `ps` would show it).
      const mcpConfig = mcp && mcpCommand
        ? writeMcpConfigFile({ mcpServers: { [mcp.name]: { type: "stdio", command: mcpCommand.command, args: mcpCommand.args, env: mcp.env } } }, sandbox?.fileDir)
        : undefined;
      fresh = !binding;
      const forkOf = binding?.forkOf;
      let gotId = false;
      const settingsFile = Object.keys(launch.env).length > 0 ? writeClaudeSettingsFile(launch.env, sandbox?.fileDir) : undefined;
      // The Discord writing guide makes the prompt long: a file keeps it off the
      // command line (Windows caps one at 32K characters, 8K through a .cmd shim).
      const systemPromptFile = surface || sandbox ? writeSystemPromptFile(appendedPrompt, req.sessionId, sandbox?.fileDir) : undefined;
      const mainChat = !req.subagentId && (!req.role || req.role === "default");
      const suggestFor = mainChat && req.sessionId ? req.sessionId : undefined;
      session = new ClaudeCodeSession(this.spec, this.permissions, {
        suggestFor,
        suggestionsPaused: suggestFor ? !this.watched.has(suggestFor) : undefined,
        onCommands: (commands) => this.commands.set(this.spec.id, commands),
        onSuggestion: (suggestion) => {
          if (!suggestFor) return;
          for (const l of this.suggestionListeners) l({ sessionId: suggestFor, suggestion });
        },
        binaryPath: this.binaries.binaryFor(this.spec.id),
        cwd,
        systemPrompt: appendedPrompt,
        systemPromptFile,
        surface,
        model: req.model.id,
        effort,
        resume: forkOf ?? binding?.vendorSessionId,
        fork: forkOf ? { at: binding?.forkAt } : undefined,
        mcpConfig,
        approval: { launch, settingsFile, sessionId: req.sessionId ?? "" },
        sandbox,
        onSessionId: (id) => {
          // A fork's copy has its own id: the source's never becomes this binding.
          if (forkOf && id === forkOf) return;
          gotId = true;
          this.bindings.set(key, { providerId: this.spec.id, vendorSessionId: id, cwd, ...(surface ? { surface } : {}) });
        },
        onExit: () => {
          // A fork Claude couldn't make (the fork point is gone): the next turn replays the transcript.
          if (forkOf && !gotId && this.bindings.get(key, this.spec.id)?.forkOf === forkOf) this.bindings.delete(key);
          if (mcpConfig) rmSync(mcpConfig, { force: true });
          if (settingsFile) rmSync(settingsFile, { force: true });
          if (systemPromptFile) rmSync(systemPromptFile, { force: true });
          if (tokenFile) rmSync(tokenFile, { force: true });
          if (this.sessions.get(key) === session) this.sessions.delete(key);
        },
      });
      session.tokenFile = tokenFile;
      this.sessions.set(key, session);
    }

    const active = session;
    const onAbort = () => active.interrupt();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    queue.onClose(() => {
      req.signal?.removeEventListener("abort", onAbort);
      this.permissions.cancelSession(req.sessionId ?? "", req.subagentId);
      // The turn's sentinels die with it.
      sandbox?.endTurn();
    });
    const prompt = text ?? this.promptText(req, fresh);
    active.runTurn(req, queue, surfaceNote ? `${surfaceNote}\n\n${prompt}` : prompt, images);
  }

  /**
   * The prompt for a turn. A message that starts with one of Claude's own
   * slash commands (`/review src`) goes as typed, so Claude runs the command.
   */
  private promptText(req: StreamRequest, fresh: boolean): string {
    const last = [...req.messages].reverse().find((m) => m.role === "user");
    const latest = last?.role === "user" ? last.content : "";
    if (leadingSlashCommand(latest, (name) => this.commands.has(this.spec.id, name))) return latest.trimStart();
    return promptForTurn(req.messages, { fresh });
  }

  forget(sessionKey: string): void {
    for (const [key, session] of [...this.sessions]) {
      if (!isSessionKeyOf(key, sessionKey)) continue;
      this.sessions.delete(key);
      session.retire();
    }
    this.bindings.deleteSession(sessionKey);
  }

  shutdown(): void {
    for (const s of this.sessions.values()) s.proc.kill();
    this.sessions.clear();
  }
}
