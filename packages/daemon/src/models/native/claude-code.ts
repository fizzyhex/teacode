import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentCommand, ModelInfo, PermissionOption, ReasoningLevel, UsageLimit } from "@teacode/protocol";
import { AgentCommandCatalog, claudeCommands, leadingSlashCommand } from "./command-catalog.ts";
import type { ProviderSpec } from "../../providers/catalog.ts";
import { getDefaultStoragePaths, getSessionTmpDir, resolveCwd } from "../../storage/paths.ts";
import { inlineImagesNote, latestUserImages, prepareImageForModel } from "../image-prep.ts";
import { inferModelModalities } from "../modalities.ts";
import type { CanonicalMessage, ExternalToolChunk, ModelProviderAdapter, SteerRequest, SteerResult, StreamChunk, StreamRequest, VendorEvent } from "../types.ts";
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

/** How long an idle Claude process lives before it exits (tests shorten it). */
export const claudeIdle = { ms: 20 * 60_000 };
/**
 * How long a sandboxed turn's credentials stay live after a background task
 * ends with no turn running: Claude starts its follow-up turn by itself (and
 * calls the API at once), before teacode has bound a turn to show it.
 */
export const claudeWake = { ms: 60_000 };

/**
 * How long "Move to background" waits for Claude Code to take on a foreground
 * task: it registers a command only some seconds after it starts (a subagent at
 * once), and refuses to background one it hasn't registered yet.
 */
export const claudeBackgroundWait = { ms: 20_000, retryMs: 500 };

/** Claude Code's tools whose foreground call can be moved to the background (`background_tasks`). */
const BACKGROUNDABLE_TOOLS = new Set(["Bash", "PowerShell", "Agent", "Task"]);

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

/** The account's plan limits as Claude Code reads them (`get_usage`); no API turn is spent. */
export async function readClaudeUsage(binaryPath: string): Promise<Record<string, unknown>> {
  let usage: Record<string, unknown> | undefined;
  const proc = new JsonlProcess({
    argv: [binaryPath, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
    cwd: resolveCwd(undefined),
    onMessage: (msg) => {
      const r = msg.type === "control_response" ? (msg.response as { request_id?: string; response?: Record<string, unknown>; subtype?: string } | undefined) : undefined;
      if (r?.request_id !== "teacode-usage") return;
      if (r.subtype !== "error") usage = r.response;
      proc.endInput();
    },
  });
  proc.send({ type: "control_request", request_id: "teacode-initialize", request: { subtype: "initialize" } });
  // Without the behaviour stats, which read every past transcript.
  proc.send({ type: "control_request", request_id: "teacode-usage", request: { subtype: "get_usage", skip_behaviors: true } });
  const timer = setTimeout(() => proc.kill(), 30_000);
  await proc.exited;
  clearTimeout(timer);
  if (!usage) throw new Error("Claude Code didn't report its usage");
  return usage;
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
  /** Moved to the background (a background command): it runs on after its turn. */
  backgrounded?: boolean;
  /** A foreground command or subagent of the main thread: the user can move it to the background. */
  canBackground?: boolean;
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

/** A tool card as the stream carries it. */
function cardChunk(id: string, card: ToolCard): ExternalToolChunk {
  return {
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
    ...(card.backgrounded && card.status === "running" ? { backgrounded: true } : {}),
    ...(card.canBackground && card.status === "running" && !card.backgrounded ? { canBackground: true } : {}),
  };
}

/** A tool result on its card: its status, output and picture. */
function applyToolResult(card: ToolCard, block: Record<string, unknown>, interrupted: boolean, report?: string): void {
  const parts = toolResultParts(block.content);
  const output = report ?? parts.text;
  if (!block.is_error) attachResultImage(card, parts);
  if (block.is_error && interrupted) {
    // Cut short by the interrupt: not a failure, and Claude's rejection
    // boilerplate isn't what the tool printed.
    card.status = "interrupted";
    if (card.name !== "plan" && !isInterruptRejection(output)) card.output = output;
  } else {
    card.status = block.is_error ? "failed" : "completed";
    if (card.name !== "plan") card.output = output;
  }
  card.backgrounded = false;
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
  /** A teacode turn streams it (else Claude started it by itself and it waits to be shown). */
  bound: boolean;
  /** Claude started it by itself (a background task finished). */
  selfStarted?: boolean;
  /** Passing a message on to a subagent: nobody shows it. */
  quiet?: boolean;
  /**
   * Claude ended its turn with a steer not yet taken in: it runs that next as
   * a turn of its own, which carries on this one. Its result, until then.
   */
  heldResult?: Record<string, unknown>;
  heldTimer?: ReturnType<typeof setTimeout>;
}

/** How long a turn waits for Claude to start on a steer it ended its turn without (see TurnSink.heldResult). */
export const claudeSteerCarry = { ms: 30_000 };

/** One of Claude's own subagents (its Agent tool), as teacode mirrors it. */
interface AgentMirror {
  /** The Agent tool call's id: the subagent's messages carry it as `parent_tool_use_id`. */
  toolUseId: string;
  taskId: string;
  title: string;
  background: boolean;
  cwd: string;
  tools: Map<string, ToolCard>;
  textOpen: boolean;
  lastText: string;
  /** What its task's notification said it ended with (the report). */
  summary?: string;
  finished: boolean;
}

/** Sending into a subagent that already ended. */
export const CLAUDE_AGENT_FINISHED = "This Claude subagent has finished, so messages can't reach it any more. Write to the main chat instead.";

/** The clean final report of a subagent from its Agent call's `tool_use_result`, without the model-facing wrapper. */
export function claudeAgentReport(result: unknown): string | undefined {
  const content = (result as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
    .join("\n")
    .trim();
  return text || undefined;
}

/** A finished background command's output (the file Claude Code wrote it to), its tail when long. */
function readTaskOutput(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    const text = readFileSync(path, "utf8");
    return text.length > 64_000 ? text.slice(-64_000) : text;
  } catch {
    return undefined;
  }
}

/** The text that asks Claude to pass a message on to its running subagent (there is no client-side way to). */
export function claudeRelayText(agentId: string, title: string, text: string): string {
  return (
    `<teacode_relay>The user wrote the message below to your running subagent "${title}" (agent id ${agentId}) from its tab in teacode. ` +
    `Pass it on unchanged with your SendMessage tool (to: "${agentId}"), then reply in one short line that you sent it. Don't act on it yourself.</teacode_relay>\n\n${text}`
  );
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
  /**
   * Sandboxed: the last turn's claim on its credentials (the token sentinel
   * in tokenFile), kept live past that turn while Claude still works in the
   * background, so the turn it then starts by itself can call teacode's
   * tools. Ended once nothing runs any more, by the next teacode turn
   * (which brings its own), and when the process exits.
   */
  private heldClaim: Pick<ClaudeSandboxLaunch, "endTurn"> | null = null;
  /** A task ended with no turn running: Claude is about to start one by itself (until then). */
  private wakeUntil = 0;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The last teacode turn's request: a turn Claude starts by itself runs for the same agent. */
  private lastReq: StreamRequest | null = null;
  /** Turns Claude started by itself that no teacode turn shows yet, oldest first. */
  private readonly unbound: TurnSink[] = [];
  /** Claude's background tasks still running (`background_tasks_changed`), by task id. */
  private pendingTasks = new Set<string>();
  /** The tool call behind each task, by task id. */
  private readonly toolByTask = new Map<string, string>();
  /** Tool calls moved to the background: they run on after their turn. */
  private readonly backgroundTools = new Set<string>();
  /** Cards of earlier turns whose background work still runs, by tool call id. */
  private readonly carried = new Map<string, ToolCard>();
  /** Claude's own subagents, by their Agent call's id. */
  private readonly agents = new Map<string, AgentMirror>();
  /** "Move to background" calls waiting for their tool call's task to register, by tool call id. */
  private readonly taskWaiters = new Map<string, Array<() => void>>();
  /** The teacode agent this process works for, for what it does outside a turn. */
  private readonly owner: { sessionId: string; subagentId?: string; sessionKey: string } | null;
  private readonly onVendorEvent?: (event: VendorEvent) => void;
  /** Claude reports what becomes of each input message (`command_lifecycle`, system/init `msg_lifecycle_v1`): steering needs it. */
  private lifecycle = false;
  /**
   * Steers written into a running turn that Claude hasn't taken in yet, by
   * their uuid: each settles true when Claude takes it in, false when it never will.
   */
  private readonly steers = new Map<string, (taken: boolean) => void>();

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
      /** The teacode agent it works for: turns it starts itself and its subagents are reported for it. */
      owner?: { sessionId: string; subagentId?: string; sessionKey: string };
      onVendorEvent?: (event: VendorEvent) => void;
    },
  ) {
    this.sandbox = opts.sandbox ?? null;
    this.owner = opts.owner ?? null;
    this.onVendorEvent = opts.onVendorEvent;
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
      onMessage: (msg) => {
        this.onMessage(msg, opts);
        this.settleClaim();
      },
      onExit: (code, stderr) => {
        for (const [, w] of this.controlWaiters) w(false);
        this.controlWaiters.clear();
        // Never taken in: the process that held them is gone.
        this.settleSteers(false);
        if (this.turn?.heldTimer) clearTimeout(this.turn.heldTimer);
        if (this.turn) {
          const why = stderr ? lastLines(stderr, 6) : `exit code ${code ?? "?"}`;
          this.exitedEarly = why;
          this.turn.queue.push({ type: "error", message: `Claude Code stopped unexpectedly: ${why}` });
          this.turn.queue.close();
          this.turn = null;
        }
        this.endBackgroundWork();
        // Nothing of a turn's outlives the process.
        this.releaseClaim();
        sandbox?.release();
        opts.onExit();
      },
    });
    // The handshake the SDK sends: the commands for this folder (project
    // skills included) and, for a main chat, prompt suggestions after each turn.
    const suggest = Boolean(opts.suggestFor);
    // perTaskStopAffordance: teacode stops background tasks itself (stop_task), so an
    // interrupt (a message sent now) ends only the turn and leaves them running.
    void this.controlResponse({ subtype: "initialize", perTaskStopAffordance: true, ...(suggest ? { promptSuggestions: true } : {}) }).then((res) => {
      if (res && Array.isArray(res.commands)) opts.onCommands?.(claudeCommands(res.commands));
    });
    if (suggest && opts.suggestionsPaused) this.setSuggestionsPaused(true);
  }

  /** A teacode turn runs on it (a turn Claude started by itself doesn't count: the next one takes it over). */
  get busy(): boolean {
    return this.turn !== null && this.turn.bound;
  }

  /**
   * Work still going on: a turn (its own too), one waiting to be shown, or
   * background tasks and subagents. The process isn't idle, and isn't
   * restarted under it.
   */
  get hasPendingWork(): boolean {
    return this.turn !== null || this.unbound.length > 0 || this.pendingTasks.size > 0 || [...this.agents.values()].some((a) => !a.finished);
  }

  private emitVendor(event: VendorEvent): void {
    this.onVendorEvent?.(event);
  }

  private get ownerIds(): { sessionId: string; subagentId?: string } {
    return { sessionId: this.owner?.sessionId ?? "", ...(this.owner?.subagentId ? { subagentId: this.owner.subagentId } : {}) };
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
    this.lastReq = req;
    const running = this.turn;
    // Turns Claude started by itself that nobody showed yet come first, in this one.
    for (const t of this.unbound.splice(0)) {
      for (const chunk of t.queue.take()) {
        if (chunk.type !== "done" && chunk.type !== "usage" && chunk.type !== "error") queue.push(chunk);
      }
      if (t !== running) t.queue.close();
      this.emitVendor({ type: "self_turn_taken", ...this.ownerIds });
    }
    if (running) {
      // Claude is in a turn of its own (or passing a message on): this one
      // takes it over, and the message joins it (Claude reads it at its next
      // step, or runs it next).
      if (running.quiet) running.queue.take();
      running.queue = queue;
      running.req = req;
      running.bound = true;
      running.quiet = false;
    } else {
      this.turn = { queue, req, cwd: resolveCwd(req.cwd), tools: new Map(), limits: [], interrupted: false, bound: true };
    }
    const fullText = images.length > 0 ? `${text}\n\n${inlineImagesNote(images.length)}` : text;
    this.proc.send({
      type: "user",
      session_id: this.vendorSessionId ?? "",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text: fullText }, ...images] },
    });
  }

  /**
   * Writes `text` into the running teacode turn, as Claude Code does with a
   * message typed while it works: it is queued, and Claude takes it in at its
   * next step (after the running tool's result, a foreground subagent's
   * included, in the same turn). Sent while Claude writes its last reply, it
   * runs right after as a turn of its own, which carries on this one (see
   * TurnSink.heldResult). False with no teacode turn running, after a stop, or
   * where Claude wouldn't say what became of it; else `taken` settles when
   * Claude takes it in (its `command_lifecycle` leaves "queued"; behind a
   * foreground subagent, only once that subagent ends).
   */
  steer(text: string): SteerResult {
    const turn = this.turn;
    if (!turn?.bound || turn.interrupted || !this.lifecycle || !this.proc.isAlive) return false;
    const uuid = randomUUID();
    const sent = this.proc.send({
      type: "user",
      uuid,
      session_id: this.vendorSessionId ?? "",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text }] },
    });
    if (!sent) return false;
    const taken = new Promise<boolean>((resolve) => this.steers.set(uuid, resolve));
    return { taken };
  }

  /** Settles every steer still waiting (see `steers`). */
  private settleSteers(taken: boolean): void {
    for (const settle of this.steers.values()) settle(taken);
    this.steers.clear();
  }

  interrupt(): void {
    if (this.turn) this.turn.interrupted = true;
    // A stop stops everything: steers Claude hasn't taken in yet are cancelled, not run after
    // it (their `cancelled` lifecycle then ends a turn held for them).
    void this.control({ subtype: "interrupt", ...(this.steers.size > 0 ? { cancel_queued: true } : {}) }, 5_000);
  }

  /**
   * A turn's credentials at its end: revoked now, or (background work still
   * running) held until it settles. Idempotent per claim.
   */
  holdClaim(claim: Pick<ClaudeSandboxLaunch, "endTurn">): void {
    if (this.heldClaim && this.heldClaim !== claim) this.heldClaim.endTurn();
    this.heldClaim = claim;
    // The turn's queue closes just before the turn is let go.
    queueMicrotask(() => this.settleClaim());
  }

  /** The held claim ends now (a new turn binds its own, or the process is gone). */
  releaseClaim(): void {
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = null;
    this.wakeUntil = 0;
    const claim = this.heldClaim;
    this.heldClaim = null;
    claim?.endTurn();
  }

  /** Background tasks, subagents, a turn of its own or a card still running: Claude may yet call back. */
  private get needsCredentials(): boolean {
    return this.hasPendingWork || this.carried.size > 0 || Date.now() < this.wakeUntil;
  }

  private settleClaim(): void {
    if (this.heldClaim && (!this.proc.isAlive || !this.needsCredentials)) this.releaseClaim();
  }

  /** Lets an idle process finish and exit (its transcript is flushed on the way out). */
  retire(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.proc.endInput();
  }

  /** Never while it still works in the background: Claude wakes itself when that ends. */
  scheduleIdleExit(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.hasPendingWork) this.scheduleIdleExit();
      else this.proc.endInput();
    }, claudeIdle.ms);
  }

  /** A turn streamed with `attach`: the oldest turn Claude started by itself, from its start. */
  attach(req: StreamRequest): ChunkQueue | null {
    const turn = this.unbound.shift();
    if (!turn) return null;
    turn.req = req;
    turn.bound = true;
    return turn.queue;
  }

  /** Passes `text` to running subagent `agentId` (undefined: not one of this process's). */
  messageAgent(agentId: string, text: string): string | null | undefined {
    const agent = this.agents.get(agentId);
    if (!agent) return undefined;
    if (agent.finished || !this.proc.isAlive) return CLAUDE_AGENT_FINISHED;
    if (!this.turn && this.lastReq) {
      // Claude's reply to it ("sent") is plumbing: nobody shows it.
      if (this.idleTimer) clearTimeout(this.idleTimer);
      this.turn = { queue: new ChunkQueue(), req: { ...this.lastReq, signal: undefined }, cwd: agent.cwd, tools: new Map(), limits: [], interrupted: false, bound: false, quiet: true };
    }
    this.proc.send({
      type: "user",
      session_id: this.vendorSessionId ?? "",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text: claudeRelayText(agent.taskId, agent.title, text) }] },
    });
    return null;
  }

  /** Stops the background task behind `toolUseId`, else every one still running. */
  stopTasks(toolUseId?: string): boolean {
    const ids = new Set<string>();
    if (toolUseId) {
      const agent = this.agents.get(toolUseId);
      const taskId = agent && !agent.finished ? agent.taskId : [...this.toolByTask].find(([, tool]) => tool === toolUseId)?.[0];
      if (taskId) ids.add(taskId);
    } else {
      for (const id of this.pendingTasks) ids.add(id);
      for (const a of this.agents.values()) if (!a.finished) ids.add(a.taskId);
    }
    for (const task_id of ids) void this.control({ subtype: "stop_task", task_id }, 10_000);
    return ids.size > 0;
  }

  /**
   * Moves the main thread's foreground command or subagent `toolUseId` to the
   * background (`background_tasks`, Ctrl+B for one task). Claude refuses a task
   * it hasn't registered yet (a command, for its first seconds): this waits
   * for its task_started and asks again until it's moved, it ends, or
   * claudeBackgroundWait runs out.
   */
  async backgroundTask(toolUseId: string): Promise<boolean> {
    const deadline = Date.now() + claudeBackgroundWait.ms;
    const waiting = () => {
      const card = this.turn?.tools.get(toolUseId);
      return Boolean(card?.canBackground && card.status === "running" && !this.isBackground(toolUseId));
    };
    while (waiting() && this.proc.isAlive) {
      if (!this.hasTask(toolUseId)) {
        await this.taskRegistered(toolUseId, deadline - Date.now());
        if (!this.hasTask(toolUseId) || !waiting()) return false;
      }
      const res = await this.controlResponse({ subtype: "background_tasks", tool_use_id: toolUseId }, 10_000);
      if (res?.backgrounded === true) return true;
      if (Date.now() + claudeBackgroundWait.retryMs > deadline) return false;
      await new Promise((r) => setTimeout(r, claudeBackgroundWait.retryMs));
    }
    return false;
  }

  private hasTask(toolUseId: string): boolean {
    for (const tool of this.toolByTask.values()) if (tool === toolUseId) return true;
    return false;
  }

  /** Settles once tool call `toolUseId`'s task_started came, or after `ms`. */
  private taskRegistered(toolUseId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const list = this.taskWaiters.get(toolUseId) ?? [];
      const done = () => {
        clearTimeout(timer);
        const left = (this.taskWaiters.get(toolUseId) ?? []).filter((w) => w !== done);
        if (left.length > 0) this.taskWaiters.set(toolUseId, left);
        else this.taskWaiters.delete(toolUseId);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      list.push(done);
      this.taskWaiters.set(toolUseId, list);
    });
  }

  /** The process ended: its subagents and background cards end with it. */
  private endBackgroundWork(): void {
    for (const a of this.agents.values()) if (!a.finished) this.finishAgent(a, "failed", undefined, "Claude Code stopped before the subagent finished.");
    for (const [id, card] of this.carried) {
      card.status = "interrupted";
      card.backgrounded = false;
      this.emitVendor({ type: "tool", ...this.ownerIds, chunk: cardChunk(id, card) });
    }
    this.carried.clear();
    this.pendingTasks.clear();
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
    if (type === "system" && msg.subtype === "init" && Array.isArray(msg.capabilities)) {
      this.lifecycle = msg.capabilities.includes("msg_lifecycle_v1");
    }
    if (type === "command_lifecycle") return this.onLifecycle(msg);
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
    // Background work and subagents: these come between turns as well.
    if (type === "system") {
      const sub = msg.subtype;
      if (sub === "background_tasks_changed") return this.onTasksChanged(msg);
      if (sub === "task_started") return this.onTaskStarted(msg);
      if (sub === "task_updated") return this.onTaskUpdated(msg);
      if (sub === "task_notification") return this.onTaskNotification(msg);
    }
    // A subagent's messages go to its own tab.
    if (msg.parent_tool_use_id) {
      // Claude's heartbeat for a tool call running 30 s on names the call itself
      // as its parent (any tool, an MCP one too): nothing of a subagent.
      if (type === "tool_progress") return;
      this.onAgentMessage(msg);
      return;
    }
    let turn = this.turn;
    if (!turn) {
      // Claude starts a turn by itself when background work it launched ends.
      const starts = (type === "system" && msg.subtype === "init") || type === "stream_event" || type === "assistant";
      if (!starts) return;
      turn = this.startSelfTurn();
      if (!turn) return;
    }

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
        const input = (block.input ?? {}) as Record<string, unknown>;
        const card = claudeToolCard(name, input, turn.cwd);
        if (BACKGROUNDABLE_TOOLS.has(name) && input.run_in_background !== true) card.canBackground = true;
        turn.tools.set(id, card);
        this.emitCard(turn, id, card);
      }
    } else if (type === "user") {
      const content = ((msg.message as { content?: unknown })?.content ?? []) as Array<Record<string, unknown>>;
      const result = msg.tool_use_result as Record<string, unknown> | undefined;
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type !== "tool_result") continue;
        const id = String(block.tool_use_id ?? "");
        const card = turn.tools.get(id);
        if (!card) continue;
        // Launched into the background (`run_in_background`): it runs on after
        // this turn, and its task's end finishes the card.
        // A foreground command the user moved (`background_tasks`): its task_updated
        // usually came first; the result's text says so either way.
        const launched =
          (result && (result.isAsync === true || result.status === "async_launched" || typeof result.backgroundTaskId === "string")) ||
          (card.name !== "delegate" && (this.backgroundTools.has(id) || /^Command was manually backgrounded\b/.test(toolResultParts(block.content).text)));
        if (launched && !block.is_error) {
          this.backgroundTools.add(id);
          card.canBackground = false;
          // A foreground subagent moved to the background (its task_updated may come after): it ends on its task's notification.
          const moved = this.agents.get(id);
          if (moved) moved.background = true;
          if (card.name === "delegate") card.output = "Working in the background.";
          else {
            card.output = toolResultParts(block.content).text;
            card.backgrounded = true;
          }
          this.emitCard(turn, id, card);
          continue;
        }
        // A subagent's answer: the clean report Claude Code gives next to the model's copy.
        const report = card.name === "delegate" ? claudeAgentReport(result) : undefined;
        applyToolResult(card, block, turn.interrupted, report);
        this.emitCard(turn, id, card);
        const agent = card.name === "delegate" ? this.agents.get(id) : undefined;
        if (agent && !agent.background) {
          // Stopped: the turn's stream is no longer read, and teacode carries the card until its subagent ends.
          if (turn.interrupted && !agent.finished) this.emitVendor({ type: "tool", ...this.ownerIds, chunk: cardChunk(id, card) });
          this.finishAgent(agent, card.status === "completed" ? "completed" : card.status === "interrupted" ? "stopped" : "failed", report ?? agent.summary);
        }
      }
    } else if (type === "rate_limit_event") {
      const limits = claudeUsageLimits((msg.rate_limit_info ?? {}) as Record<string, unknown>);
      if (limits.length > 0) turn.limits = limits;
    } else if (type === "result") {
      // A steer Claude hasn't taken in: it runs it next, and that carries on this turn.
      if (turn.bound && !turn.interrupted && this.steers.size > 0 && !msg.is_error) this.holdTurn(turn, msg);
      else this.finishTurn(turn, msg);
    }
  }

  /** What became of an input message: a steer taken in (or cancelled) is no longer waiting. */
  private onLifecycle(msg: Record<string, unknown>): void {
    const id = typeof msg.command_uuid === "string" ? msg.command_uuid : "";
    const settle = this.steers.get(id);
    if (!settle || msg.state === "queued") return;
    this.steers.delete(id);
    // Cancelled (a stop with `cancel_queued`): Claude never read it. Any other state: it took it in.
    settle(msg.state !== "cancelled");
    const turn = this.turn;
    if (!turn?.heldResult) return;
    if (msg.state === "started") {
      // Claude runs it now: that turn's result ends this one.
      clearTimeout(turn.heldTimer);
      turn.heldResult = undefined;
      turn.heldTimer = undefined;
    } else if (this.steers.size === 0) {
      this.finishTurn(turn, turn.heldResult);
    }
  }

  /** Claude ended its turn before taking in a steer: the turn stays open for the one it runs next. */
  private holdTurn(turn: TurnSink, result: Record<string, unknown>): void {
    this.flushCompaction(turn);
    if (turn.textOpen) {
      turn.textOpen = false;
      turn.queue.push({ type: "text_break" });
    }
    turn.heldResult = result;
    if (turn.heldTimer) clearTimeout(turn.heldTimer);
    // Never started (it said nothing more about it): the turn ends as it was.
    turn.heldTimer = setTimeout(() => {
      if (this.turn !== turn || !turn.heldResult) return;
      // Claude still holds them (it may yet run them): counted as read, so they aren't delivered twice.
      this.settleSteers(true);
      this.finishTurn(turn, turn.heldResult);
    }, claudeSteerCarry.ms);
  }

  private emitCard(turn: TurnSink, id: string, card: ToolCard): void {
    turn.queue.push(cardChunk(id, card));
  }

  private flushCompaction(turn: TurnSink): void {
    if (!turn.compaction) return;
    turn.queue.push(turn.compaction);
    turn.compaction = undefined;
  }

  private finishTurn(turn: TurnSink, result: Record<string, unknown>): void {
    if (turn.heldTimer) clearTimeout(turn.heldTimer);
    turn.heldResult = undefined;
    turn.heldTimer = undefined;
    this.flushCompaction(turn);
    for (const [id, card] of turn.tools) {
      if (card.status !== "running") continue;
      // Background work runs on after the turn: its task's end finishes the card.
      if (this.isBackground(id)) {
        this.carried.set(id, card);
        continue;
      }
      card.status = turn.interrupted ? "interrupted" : "completed";
      this.emitCard(turn, id, card);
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

  private isBackground(toolUseId: string): boolean {
    if (this.backgroundTools.has(toolUseId)) return true;
    const agent = this.agents.get(toolUseId);
    return Boolean(agent?.background && !agent.finished);
  }

  /** A turn Claude started by itself: it waits, buffered, for a teacode turn to show it. */
  /** Keeps a held claim through the gap before the turn Claude starts by itself. */
  private expectWake(): void {
    this.wakeUntil = Date.now() + claudeWake.ms;
    if (this.wakeTimer) clearTimeout(this.wakeTimer);
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      this.settleClaim();
    }, claudeWake.ms + 10);
    this.wakeTimer.unref?.();
  }

  private startSelfTurn(): TurnSink | null {
    // The turn it was waiting for: it holds the credentials now.
    this.wakeUntil = 0;
    const req = this.lastReq;
    if (!req || !this.owner) return null;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const turn: TurnSink = {
      queue: new ChunkQueue(),
      req: { ...req, signal: undefined },
      cwd: resolveCwd(req.cwd),
      tools: new Map(),
      limits: [],
      interrupted: false,
      bound: false,
      selfStarted: true,
    };
    this.turn = turn;
    this.unbound.push(turn);
    this.emitVendor({ type: "self_turn", ...this.ownerIds, model: req.model });
    return turn;
  }

  private onTasksChanged(msg: Record<string, unknown>): void {
    const tasks = Array.isArray(msg.tasks) ? (msg.tasks as Array<{ task_id?: unknown }>) : [];
    this.pendingTasks = new Set(tasks.map((t) => String(t?.task_id ?? "")).filter(Boolean));
    if (this.pendingTasks.size === 0 && !this.turn) this.scheduleIdleExit();
  }

  private onTaskStarted(msg: Record<string, unknown>): void {
    const taskId = s(msg.task_id);
    const toolUseId = s(msg.tool_use_id);
    if (!taskId || !toolUseId) return;
    this.toolByTask.set(taskId, toolUseId);
    for (const wake of [...(this.taskWaiters.get(toolUseId) ?? [])]) wake();
    if (msg.task_type === "local_agent") {
      const known = this.agents.get(toolUseId);
      if (known) {
        known.taskId = taskId;
        return;
      }
      this.openAgent(toolUseId, {
        taskId,
        title: s(msg.description),
        agentType: s(msg.subagent_type),
        prompt: s(msg.prompt),
        background: msg.is_backgrounded === true,
        parentTaskId: s(msg.parent_task_id),
      });
    } else if (msg.is_backgrounded === true && msg.owned_by_subagent !== true) {
      this.backgroundTools.add(toolUseId);
    }
  }

  /** A foreground task moved to the background: its card runs on past the turn. */
  private onTaskUpdated(msg: Record<string, unknown>): void {
    const patch = (msg.patch ?? {}) as { is_backgrounded?: unknown };
    const toolUseId = this.toolByTask.get(s(msg.task_id) ?? "");
    if (patch.is_backgrounded !== true || !toolUseId) return;
    const agent = this.agents.get(toolUseId);
    if (agent) {
      agent.background = true;
      return;
    }
    this.backgroundTools.add(toolUseId);
    const card = this.turn?.tools.get(toolUseId);
    if (card && card.status === "running" && this.turn) {
      card.backgrounded = true;
      card.canBackground = false;
      this.emitCard(this.turn, toolUseId, card);
    }
  }

  /** A task ended: a background card finishes (whichever turn it was in), a background subagent too. */
  private onTaskNotification(msg: Record<string, unknown>): void {
    if (msg.owned_by_subagent === true) return;
    // Ended on its own with no turn running: Claude follows it up with a turn of its own.
    if (msg.status !== "stopped" && msg.status !== "killed" && !this.turn) this.expectWake();
    const toolUseId = s(msg.tool_use_id) ?? this.toolByTask.get(s(msg.task_id) ?? "");
    if (!toolUseId) return;
    const status: "completed" | "failed" | "stopped" =
      msg.status === "completed" ? "completed" : msg.status === "failed" ? "failed" : "stopped";
    const summary = s(msg.summary);
    const background = this.isBackground(toolUseId);
    const agent = this.agents.get(toolUseId);
    if (agent) {
      agent.summary = summary;
      // A foreground subagent ends with its tool result, which carries the clean report.
      if (agent.background) this.finishAgent(agent, status, summary);
    }
    if (!background) return;
    const inTurn = this.turn?.tools.get(toolUseId);
    const card = inTurn ?? this.carried.get(toolUseId);
    this.carried.delete(toolUseId);
    this.backgroundTools.delete(toolUseId);
    if (!card || card.status !== "running") return;
    card.status = status === "completed" ? "completed" : status === "failed" ? "failed" : "interrupted";
    card.backgrounded = false;
    card.output = agent ? (summary ?? card.output) : (readTaskOutput(s(msg.output_file)) ?? card.output);
    if (inTurn && this.turn) this.emitCard(this.turn, toolUseId, card);
    else this.emitVendor({ type: "tool", ...this.ownerIds, chunk: cardChunk(toolUseId, card) });
  }

  private openAgent(
    toolUseId: string,
    info: { taskId: string; title?: string; agentType?: string; prompt?: string; background: boolean; parentTaskId?: string },
  ): AgentMirror {
    const title = info.title ?? "Subagent";
    const agent: AgentMirror = {
      toolUseId,
      taskId: info.taskId,
      title,
      background: info.background,
      cwd: resolveCwd(this.turn?.req.cwd ?? this.lastReq?.cwd),
      tools: new Map(),
      textOpen: false,
      lastText: "",
      finished: false,
    };
    this.agents.set(toolUseId, agent);
    const model = this.turn?.req.model ?? this.lastReq?.model;
    if (this.owner && model) {
      this.emitVendor({
        type: "agent_started",
        ...this.ownerIds,
        sessionKey: this.owner.sessionKey,
        model,
        agentId: toolUseId,
        taskId: info.taskId,
        ...(info.parentTaskId ? { parentTaskId: info.parentTaskId } : {}),
        title,
        ...(info.agentType ? { agentType: info.agentType } : {}),
        prompt: info.prompt ?? "",
        background: info.background,
      });
    }
    return agent;
  }

  /** Tool call `id` is an Agent (or Task) call this process made: in the turn, carried on, or a subagent's own. */
  private isAgentCall(id: string): boolean {
    const card = this.turn?.tools.get(id) ?? this.carried.get(id) ?? [...this.agents.values()].find((a) => a.tools.has(id))?.tools.get(id);
    return card?.name === "delegate";
  }

  private agentOut(agent: AgentMirror, chunk: StreamChunk, model?: string): void {
    this.emitVendor({ type: "agent_output", ...this.ownerIds, agentId: agent.toolUseId, chunk, ...(model ? { model } : {}) });
  }

  /**
   * A subagent's message: its text (whole messages: Claude streams only the
   * main thread) and its tools, for its own tab.
   */
  private onAgentMessage(msg: Record<string, unknown>): void {
    const toolUseId = String(msg.parent_tool_use_id);
    let agent = this.agents.get(toolUseId);
    if (!agent) {
      // Only an Agent call's subagent opens a tab (its task_started usually came first).
      const isAgent = (msg.type === "assistant" || msg.type === "user") && (this.isAgentCall(toolUseId) || Boolean(s(msg.agent_id)));
      if (!isAgent) return;
      agent = this.openAgent(toolUseId, {
        taskId: s(msg.agent_id) ?? toolUseId,
        title: s(msg.task_description),
        agentType: s(msg.subagent_type),
        background: false,
      });
    }
    if (agent.finished) return;
    const message = (msg.message ?? {}) as { model?: unknown; content?: unknown };
    const model = s(message.model);
    const content = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
    if (msg.type === "assistant") {
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
          if (agent.textOpen) this.agentOut(agent, { type: "text_break" }, model);
          this.agentOut(agent, { type: "text_delta", delta: block.text }, model);
          agent.textOpen = true;
          agent.lastText = block.text;
        } else if (block?.type === "tool_use") {
          const id = String(block.id ?? "");
          const name = String(block.name ?? "tool");
          if (!id || isTeacodeBashTool(name)) continue;
          const card = claudeToolCard(name, (block.input ?? {}) as Record<string, unknown>, agent.cwd);
          agent.tools.set(id, card);
          agent.textOpen = false;
          this.agentOut(agent, cardChunk(id, card), model);
        }
      }
    } else if (msg.type === "user") {
      // Its prompt comes back as a text message: only tool results are new.
      const result = msg.tool_use_result as Record<string, unknown> | undefined;
      for (const block of content) {
        if (block?.type !== "tool_result") continue;
        const id = String(block.tool_use_id ?? "");
        const card = agent.tools.get(id);
        if (!card) continue;
        applyToolResult(card, block, false, card.name === "delegate" ? claudeAgentReport(result) : undefined);
        this.agentOut(agent, cardChunk(id, card), model);
      }
    }
  }

  /**
   * A subagent ended: its report is its last reply (when Claude didn't send
   * that as a message: a foreground subagent's never is), and its tab is done.
   */
  private finishAgent(agent: AgentMirror, status: "completed" | "failed" | "stopped", report?: string, error?: string): void {
    if (agent.finished) return;
    agent.finished = true;
    const text = report?.trim();
    if (text && text !== agent.lastText.trim()) {
      if (agent.textOpen) this.agentOut(agent, { type: "text_break" });
      this.agentOut(agent, { type: "text_delta", delta: text });
      agent.textOpen = true;
    }
    if (agent.textOpen) this.agentOut(agent, { type: "text_break" });
    agent.textOpen = false;
    for (const [id, card] of agent.tools) {
      if (card.status !== "running") continue;
      card.status = status === "completed" ? "completed" : "interrupted";
      this.agentOut(agent, cardChunk(id, card));
    }
    this.emitVendor({
      type: "agent_finished",
      ...this.ownerIds,
      agentId: agent.toolUseId,
      status,
      ...(status === "failed" ? { error: error ?? text ?? "The subagent failed." } : {}),
    });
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
  private readonly vendorListeners = new Set<(event: VendorEvent) => void>();

  constructor(
    private readonly spec: ProviderSpec,
    private readonly binaries: ClaudeBinarySource,
    private readonly permissions: PermissionBroker,
    private readonly bindings: NativeSessionBindings,
    /** Where the commands Claude lists go (shared with the provider manager). */
    readonly commands: AgentCommandCatalog = new AgentCommandCatalog(),
  ) {}

  /** What Claude does outside teacode's turns: turns it starts itself, background work, its subagents. */
  onVendorEvent(listener: (event: VendorEvent) => void): () => void {
    this.vendorListeners.add(listener);
    return () => this.vendorListeners.delete(listener);
  }

  private emitVendor(event: VendorEvent): void {
    for (const l of this.vendorListeners) {
      try {
        l(event);
      } catch {
        // A listener must not break the stream.
      }
    }
  }

  /** The live processes of the engine turn key `sessionKey` (any role). */
  private sessionsOf(sessionKey: string): ClaudeCodeSession[] {
    return [...this.sessions].filter(([key]) => key.slice(0, key.lastIndexOf(":")) === sessionKey).map(([, s]) => s);
  }

  async messageAgent(sessionKey: string, agentId: string, text: string): Promise<string | null | undefined> {
    for (const session of this.sessionsOf(sessionKey)) {
      const res = session.messageAgent(agentId, text);
      if (res !== undefined) return res;
    }
    return undefined;
  }

  /** Delivers `req.text` into the running turn for its key (see ClaudeCodeSession.steer). */
  async steer(req: SteerRequest): Promise<SteerResult> {
    return this.sessions.get(`${req.sessionKey}:${req.role ?? "default"}`)?.steer(req.text) ?? false;
  }

  async stopTasks(sessionKey: string, toolUseId?: string): Promise<boolean> {
    let any = false;
    for (const session of this.sessionsOf(sessionKey)) if (session.stopTasks(toolUseId)) any = true;
    return any;
  }

  /** "Move to background" on a running Claude command or subagent card (see ClaudeCodeSession.backgroundTask). */
  async backgroundTask(sessionKey: string, toolUseId: string): Promise<boolean> {
    for (const session of this.sessionsOf(sessionKey)) if (await session.backgroundTask(toolUseId)) return true;
    return false;
  }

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
    if (req.attach) {
      yield* this.attachTurn(req);
      return;
    }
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

  /** Shows a turn Claude started by itself (see VendorEvent "self_turn"), from its start. */
  private async *attachTurn(req: StreamRequest): AsyncIterable<StreamChunk> {
    const session = this.sessions.get(`${req.sessionKey ?? "default"}:${req.role ?? "default"}`);
    const queue = session?.attach(req);
    if (!session || !queue) {
      // Already shown (a message sent meanwhile took it over).
      yield { type: "done", stopReason: "end_turn" };
      return;
    }
    const onAbort = () => session.interrupt();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    queue.onClose(() => {
      req.signal?.removeEventListener("abort", onAbort);
      this.permissions.cancelSession(req.sessionId ?? "", req.subagentId);
    });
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
      // Background tasks or subagents still running: they'd be cut off (or
      // run on in a second process on the same conversation), so the change
      // waits until they end; the live process carries on meanwhile.
      !session.hasPendingWork &&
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
      // The last turn's credentials, held for background work, give way to this turn's.
      session.releaseClaim();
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
      // Turns it starts itself and its subagents belong to the teacode agent it works for (never a licensing check's).
      const agentProcess = req.sessionId && (!req.role || req.role === "default");
      session = new ClaudeCodeSession(this.spec, this.permissions, {
        ...(agentProcess
          ? {
              owner: { sessionId: req.sessionId!, subagentId: req.subagentId, sessionKey: req.sessionKey ?? req.sessionId! },
              onVendorEvent: (event: VendorEvent) => this.emitVendor(event),
            }
          : {}),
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
      // The turn's sentinels die with it, or once the background work it left
      // running settles (a turn Claude starts by itself then still authenticates).
      if (sandbox) active.holdClaim(sandbox);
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

  /**
   * One-shot, tool-less, history-free side call (`/btw`): spawns an isolated
   * `claude -p --tools "" --no-session-persistence --max-turns 1` process so it
   * never touches the main session's process, transcript, or bindings.
   */
  async *sideCall(req: StreamRequest): AsyncIterable<StreamChunk> {
    const queue = new ChunkQueue();
    const systemPrompt = req.systemPrompt?.trim() || vendorInstructionsFor(req);
    const systemPromptFile = systemPrompt ? writeSystemPromptFile(systemPrompt, undefined) : undefined;
    const argv = [
      this.binaries.binaryFor(this.spec.id),
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--tools",
      "",
      "--no-session-persistence",
      "--max-turns",
      "1",
    ];
    if (req.model.id && req.model.id !== "default") argv.push("--model", req.model.id);
    if (req.model.supportsReasoning && req.reasoning !== "none") argv.push("--effort", req.reasoning);
    if (systemPromptFile) argv.push("--append-system-prompt-file", systemPromptFile);

    let streamed = false;
    let finished = false;
    const prompt = promptForTurn(req.messages, { fresh: true });
    const proc = new JsonlProcess({
      argv,
      cwd: tmpdir(),
      onMessage: (msg) => {
        if (msg.type === "stream_event") {
          const ev = msg.event as { type?: string; delta?: { type?: string; text?: string } } | undefined;
          if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
            streamed = true;
            queue.push({ type: "text_delta", delta: ev.delta.text });
          }
          return;
        }
        if (msg.type === "assistant" && !streamed) {
          const content = (msg.message as { content?: Array<{ type?: string; text?: string }> } | undefined)?.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (block?.type === "text" && block.text) queue.push({ type: "text_delta", delta: block.text });
            }
          }
          return;
        }
        if (msg.type === "result") {
          finished = true;
          const isError = msg.is_error === true || msg.subtype === "error";
          if (isError) {
            const errText = typeof msg.result === "string" && msg.result.trim() ? msg.result.trim() : "Claude Code side call failed.";
            queue.push({ type: "error", message: errText });
          } else {
            if (!streamed && typeof msg.result === "string" && msg.result) {
              queue.push({ type: "text_delta", delta: msg.result });
            }
            queue.push({ type: "done", stopReason: "end_turn" });
          }
          proc.endInput();
          queue.close();
        }
      },
      onExit: (code) => {
        if (systemPromptFile) rmSync(systemPromptFile, { force: true });
        if (!finished) {
          const detail = lastLines(proc.stderr, 4);
          queue.push({ type: "error", message: detail || `Claude Code exited (${code ?? "signal"}).` });
          queue.close();
        }
      },
    });

    const onAbort = () => proc.kill();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    proc.send({ type: "user", message: { role: "user", content: prompt } });
    proc.endInput();

    try {
      yield* queue.drain();
    } finally {
      req.signal?.removeEventListener("abort", onAbort);
      if (proc.isAlive) proc.kill();
      if (systemPromptFile) rmSync(systemPromptFile, { force: true });
    }
  }

  forget(sessionKey: string): void {
    for (const [key, session] of [...this.sessions]) {
      if (!isSessionKeyOf(key, sessionKey)) continue;
      this.sessions.delete(key);
      // Its background work goes with the conversation.
      session.stopTasks();
      session.retire();
    }
    this.bindings.deleteSession(sessionKey);
  }

  shutdown(): void {
    for (const s of this.sessions.values()) s.proc.kill();
    this.sessions.clear();
  }
}
