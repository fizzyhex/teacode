import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentCommand, ModelInfo, PermissionOption, ProviderAuthMethod, ReasoningLevel } from "@teacode/protocol";
import { acpCommands } from "./command-catalog.ts";
import type { ProviderSpec } from "../../providers/catalog.ts";
import { inStockMode } from "../../context/model-behavior.ts";
import { resolveCwd } from "../../storage/paths.ts";
import { inlineImagesNote, latestUserImages, prepareImageForModel } from "../image-prep.ts";
import { inferModelModalities } from "../modalities.ts";
import type { CanonicalMessage, ModelProviderAdapter, StreamChunk, StreamRequest } from "../types.ts";
import {
  buildDiff,
  ChunkQueue,
  isTeacodeBashTool,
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
import { JsonRpcPeer, RpcError, lastLines } from "./jsonl-process.ts";
import type { PermissionBroker } from "./permissions.ts";

/** ACP JSON-RPC code agents use for "sign in first". */
const AUTH_REQUIRED = -32000;
const REASONING_ORDER: ReasoningLevel[] = ["none", "low", "medium", "high", "xhigh"];

export class AuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
  }
}

export interface AcpLaunch {
  binaryPath: string;
  args: string[];
  env?: Record<string, string>;
}

interface SelectChoice {
  value: string;
  name: string;
  description?: string;
}

interface SelectOption {
  id: string;
  currentValue?: string;
  choices: SelectChoice[];
}

/** What a session told us about its model and effort controls. */
export interface AcpSessionControls {
  /** Model select (`configOptions` category `model`), preferred over `models`. */
  modelSelect?: SelectOption;
  /** Legacy `models.availableModels` + `session/set_model`. */
  legacyModels?: { currentModelId?: string; available: SelectChoice[] };
  /** Effort select (`category: thought_level` with the most choices). */
  effortSelect?: SelectOption;
}

export interface AcpProbeResult {
  models: ModelInfo[];
  authMethods: ProviderAuthMethod[];
  /** Interactive login command the agent itself advertises, if any. */
  terminalLogin?: string[];
  version?: string;
}

function flattenChoices(options: unknown): SelectChoice[] {
  const out: SelectChoice[] = [];
  if (!Array.isArray(options)) return out;
  for (const raw of options) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    if (Array.isArray(o.options)) {
      out.push(...flattenChoices(o.options));
      continue;
    }
    const value = o.value ?? o.id ?? o.modelId;
    if (typeof value !== "string") continue;
    out.push({
      value,
      name: typeof o.name === "string" && o.name ? o.name : value,
      description: typeof o.description === "string" ? o.description : undefined,
    });
  }
  return out;
}

/** Parses `session/new` (or load/resume) controls, following ACP's config-option rules. */
export function parseSessionControls(result: Record<string, unknown>): AcpSessionControls {
  const controls: AcpSessionControls = {};
  const configOptions = Array.isArray(result.configOptions) ? (result.configOptions as Record<string, unknown>[]) : [];
  for (const opt of configOptions) {
    if (!opt || typeof opt !== "object" || (opt.type !== undefined && opt.type !== "select")) continue;
    const id = String(opt.id ?? "");
    const select: SelectOption = {
      id,
      currentValue: typeof opt.currentValue === "string" ? opt.currentValue : undefined,
      choices: flattenChoices(opt.options),
    };
    if (select.choices.length === 0) continue;
    if (!controls.modelSelect && (opt.category === "model" || id === "model")) {
      controls.modelSelect = select;
    } else if (opt.category === "thought_level") {
      if (!controls.effortSelect || select.choices.length > controls.effortSelect.choices.length) {
        controls.effortSelect = select;
      }
    }
  }
  const models = result.models as { currentModelId?: string; availableModels?: unknown } | undefined;
  if (models && Array.isArray(models.availableModels)) {
    controls.legacyModels = {
      currentModelId: typeof models.currentModelId === "string" ? models.currentModelId : undefined,
      available: flattenChoices(models.availableModels),
    };
  }
  return controls;
}

/** Maps an effort select onto TeaCode levels; returns level -> vendor value. */
export function effortLevelMap(select?: SelectOption): Map<ReasoningLevel, string> {
  const map = new Map<ReasoningLevel, string>();
  if (!select) return map;
  for (const c of select.choices) {
    const lvl = reasoningFromVendor(c.value) ?? reasoningFromVendor(c.name);
    if (lvl && !map.has(lvl)) map.set(lvl, c.value);
  }
  return map;
}

/** Turns a session's controls into TeaCode model rows (current model first). */
export function modelsFromControls(spec: ProviderSpec, controls: AcpSessionControls): ModelInfo[] {
  const efforts = effortLevelMap(controls.effortSelect);
  const levels = REASONING_ORDER.filter((l) => efforts.has(l));
  const currentEffort = controls.effortSelect?.currentValue
    ? reasoningFromVendor(controls.effortSelect.currentValue)
    : null;
  const defaultReasoning: ReasoningLevel =
    currentEffort && efforts.has(currentEffort) ? currentEffort : levels.includes("medium") ? "medium" : (levels[0] ?? "none");

  let choices: SelectChoice[] = [];
  let current: string | undefined;
  if (controls.modelSelect) {
    choices = controls.modelSelect.choices;
    current = controls.modelSelect.currentValue;
  } else if (controls.legacyModels) {
    choices = controls.legacyModels.available;
    current = controls.legacyModels.currentModelId;
  }
  if (choices.length === 0) {
    choices = [{ value: "default", name: spec.displayName, description: "The agent's configured default model" }];
    current = "default";
  }
  const ordered = [...choices].sort((a, b) => Number(b.value === current) - Number(a.value === current));
  return ordered.map((c) => ({
    id: c.value,
    provider: spec.id,
    transport: "acp" as const,
    displayName: c.name,
    agentAlias: spec.agentAlias,
    contextWindow: spec.contextWindow ?? 200_000,
    supportsReasoning: levels.length > 0,
    defaultReasoning,
    supportedReasoningLevels: levels,
    supportsPromptCache: true,
    inputModalities: inferModelModalities({ id: c.value, provider: spec.id, transport: "acp", agentAlias: spec.agentAlias }),
    description: c.description,
  }));
}

type UpdateListener = (update: Record<string, unknown>) => void;
type PermissionListener = (params: Record<string, unknown>) => Promise<Record<string, unknown>>;

/**
 * One running ACP agent process (shared by every TeaCode session that uses
 * this provider). Sessions are multiplexed by ACP session id.
 */
export class AcpAgent {
  private peer: JsonRpcPeer | null = null;
  private starting: Promise<void> | null = null;
  private initResult: Record<string, unknown> = {};
  /** Bumped on every (re)start so stale session ids are never reused. */
  generation = 0;
  private readonly updateListeners = new Map<string, UpdateListener>();
  private readonly permissionListeners = new Map<string, PermissionListener>();
  /** Hears the agent's slash commands (`available_commands_update`, any session). */
  onCommands: ((commands: AgentCommand[]) => void) | null = null;

  constructor(
    readonly spec: ProviderSpec,
    private launch: AcpLaunch,
  ) {}

  setLaunch(launch: AcpLaunch): void {
    if (launch.binaryPath !== this.launch.binaryPath) {
      this.stop();
      this.launch = launch;
    }
  }

  get capabilities(): Record<string, unknown> {
    return (this.initResult.agentCapabilities as Record<string, unknown>) ?? {};
  }

  /** Whether `session/prompt` takes `image` content blocks (`promptCapabilities.image`). */
  get acceptsImages(): boolean {
    const prompt = this.capabilities.promptCapabilities as Record<string, unknown> | undefined;
    return prompt?.image === true;
  }

  get agentVersion(): string | undefined {
    const info = this.initResult.agentInfo as { version?: unknown } | undefined;
    return typeof info?.version === "string" ? info.version : undefined;
  }

  get authMethods(): { agent: ProviderAuthMethod[]; terminal?: string[] } {
    const raw = Array.isArray(this.initResult.authMethods) ? (this.initResult.authMethods as Record<string, unknown>[]) : [];
    const agent: ProviderAuthMethod[] = [];
    let terminal: string[] | undefined;
    for (const m of raw) {
      if (!m || typeof m.id !== "string") continue;
      if (m.type === "terminal") {
        if (!terminal) {
          const args = Array.isArray(m.args) ? m.args.filter((a): a is string => typeof a === "string") : [];
          terminal = [this.launch.binaryPath, ...args];
        }
        continue;
      }
      agent.push({
        id: m.id,
        name: typeof m.name === "string" ? m.name : m.id,
        description: typeof m.description === "string" ? m.description : undefined,
      });
    }
    return { agent, terminal };
  }

  async start(): Promise<void> {
    if (this.peer?.isAlive) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      this.generation++;
      const peer = new JsonRpcPeer({
        argv: [this.launch.binaryPath, ...this.launch.args],
        env: this.launch.env,
        cwd: resolveCwd(undefined),
        includeJsonrpcField: true,
        onNotification: (method, params) => this.onNotification(method, params),
        onRequest: (method, params) => this.onRequest(method, params),
        onExit: () => {
          if (this.peer === peer) this.peer = null;
        },
      });
      this.peer = peer;
      try {
        this.initResult = await peer.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: "teacode", title: "TeaCode", version: "0.1.0" },
          },
          60_000,
        );
      } catch (err) {
        peer.kill();
        this.peer = null;
        throw describeStartFailure(this.spec, err, peer.stderr);
      }
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    await this.start();
    try {
      return await this.peer!.request(method, params, timeoutMs);
    } catch (err) {
      if (err instanceof RpcError && err.code === AUTH_REQUIRED && /auth|sign|log ?in|credential|api key/i.test(err.message)) {
        throw new AuthRequiredError(err.message);
      }
      if (err instanceof RpcError && err.code === AUTH_REQUIRED && method.startsWith("session/") && method !== "session/prompt") {
        throw new AuthRequiredError(err.message);
      }
      throw err;
    }
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.peer?.notify(method, params);
  }

  watchSession(acpSessionId: string, onUpdate: UpdateListener, onPermission: PermissionListener): () => void {
    this.updateListeners.set(acpSessionId, onUpdate);
    this.permissionListeners.set(acpSessionId, onPermission);
    return () => {
      if (this.updateListeners.get(acpSessionId) === onUpdate) this.updateListeners.delete(acpSessionId);
      if (this.permissionListeners.get(acpSessionId) === onPermission) this.permissionListeners.delete(acpSessionId);
    };
  }

  /** Opens a throwaway session to learn models and sign-in state. */
  async probe(cwd: string): Promise<AcpProbeResult> {
    await this.start();
    const methods = this.authMethods;
    let result: Record<string, unknown>;
    try {
      result = await this.request("session/new", { cwd, mcpServers: [] }, 60_000);
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        throw Object.assign(err, { authMethods: methods.agent, terminalLogin: methods.terminal });
      }
      throw err;
    }
    const sessionId = typeof result.sessionId === "string" ? result.sessionId : undefined;
    const caps = this.capabilities.sessionCapabilities as Record<string, unknown> | undefined;
    if (sessionId && caps?.delete) {
      void this.request("session/delete", { sessionId }, 10_000).catch(() => {});
    }
    return {
      models: modelsFromControls(this.spec, parseSessionControls(result)),
      authMethods: methods.agent,
      terminalLogin: methods.terminal,
      version: this.agentVersion,
    };
  }

  stop(): void {
    this.peer?.kill();
    this.peer = null;
  }

  private onNotification(method: string, params: Record<string, unknown>): void {
    if (method !== "session/update") return;
    const sid = typeof params.sessionId === "string" ? params.sessionId : "";
    const update = (params.update as Record<string, unknown>) ?? params;
    if (update.sessionUpdate === "available_commands_update") {
      // Often sent right after session/new, before any turn listens.
      this.onCommands?.(acpCommands(update.availableCommands));
    }
    this.updateListeners.get(sid)?.(update);
  }

  private async onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === "session/request_permission") {
      const sid = typeof params.sessionId === "string" ? params.sessionId : "";
      const handler = this.permissionListeners.get(sid);
      if (!handler) return { outcome: { outcome: "cancelled" } };
      return handler(params);
    }
    if (method === "elicitation/create") {
      return { action: "decline" };
    }
    throw new RpcError(`TeaCode does not implement ${method}`, -32601);
  }
}

function describeStartFailure(spec: ProviderSpec, err: unknown, stderr: string): Error {
  const base = err instanceof Error ? err.message : String(err);
  const tail = stderr ? `\n${lastLines(stderr, 8)}` : "";
  return new Error(`${spec.displayName} did not start its ACP server: ${base}${tail}`);
}

interface LiveSession {
  providerId: string;
  generation: number;
  acpSessionId: string;
  /** The folder the ACP session was opened in (fixed for its lifetime). */
  cwd: string;
  controls: AcpSessionControls;
  modelValue?: string;
  effortValue?: string;
  /** The session surface it was told to write for (instructions, or a note since; see surfaceKey). */
  surface: string;
  /** teacode's instructions, for the first prompt of a fresh session; absent when the session got them another way. */
  promptInstructions?: string;
}

/**
 * Whether an ACP agent appends a client's system prompt to its own:
 * `session/new` `systemPrompt` with mode `append` (stable since ACP 1.16),
 * advertised as `sessionCapabilities.systemPrompt`.
 */
export function acpAppendsSystemPrompt(caps: Record<string, unknown>): boolean {
  const session = caps.sessionCapabilities as Record<string, unknown> | undefined;
  const sp = session?.systemPrompt;
  return sp !== undefined && sp !== null && sp !== false;
}

/**
 * How teacode's instructions reach an ACP agent: the agent's own rules field
 * (`meta-rules`, Grok); in stock mode, appended to its system prompt when it
 * offers that; otherwise at the head of a fresh session's first prompt.
 */
export function acpInstructionDelivery(
  spec: Pick<ProviderSpec, "instructions">,
  caps: Record<string, unknown>,
  stock: boolean,
): "meta-rules" | "system-prompt" | "prompt" {
  if (spec.instructions === "meta-rules") return "meta-rules";
  return stock && acpAppendsSystemPrompt(caps) ? "system-prompt" : "prompt";
}

/** The `session/new` / `session/load` fields that carry `instructions` for `delivery` (none for `prompt`). */
export function acpInstructionParams(delivery: "meta-rules" | "system-prompt" | "prompt", instructions: string): Record<string, unknown> {
  if (delivery === "meta-rules") return { _meta: { rules: instructions } };
  if (delivery === "system-prompt") return { systemPrompt: { mode: "append", content: [{ type: "text", text: instructions }] } };
  return {};
}

interface ToolState {
  name: string;
  title: string;
  kind: string;
  status: "running" | "completed" | "failed" | "interrupted";
  command?: string;
  path?: string;
  output?: string;
  exitCode?: number | null;
  diff?: { diff: string; addedLines: number; removedLines: number };
  imageData?: { base64: string; mimeType: string };
}

const KIND_TO_TOOL: Record<string, string> = {
  read: "read",
  edit: "edit",
  delete: "edit",
  move: "edit",
  execute: "bash",
  search: "search",
  fetch: "fetch",
  think: "think",
};

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}

/** Merges one ACP tool update into the accumulated tool state. */
export function applyToolUpdate(prev: ToolState | undefined, update: Record<string, unknown>, cwd: string): ToolState {
  const kind = str(update.kind) ?? prev?.kind ?? "other";
  const rawInput = (update.rawInput ?? {}) as Record<string, unknown>;
  const title = str(update.title) ?? prev?.title ?? kind;
  const state: ToolState = {
    name: KIND_TO_TOOL[kind] ?? prev?.name ?? "tool",
    title: oneLine(title),
    kind,
    status: prev?.status ?? "running",
    command: prev?.command,
    path: prev?.path,
    output: prev?.output,
    exitCode: prev?.exitCode,
    diff: prev?.diff,
    imageData: prev?.imageData,
  };

  const rawStatus = str(update.status)?.toLowerCase();
  if (rawStatus === "completed") state.status = "completed";
  else if (rawStatus === "failed") state.status = "failed";
  else if (rawStatus === "cancelled") state.status = "interrupted";

  const cmd = rawInput.command ?? rawInput.cmd;
  if (typeof cmd === "string") state.command = cmd;
  else if (Array.isArray(cmd)) state.command = cmd.map(String).join(" ");

  const locations = Array.isArray(update.locations) ? (update.locations as Array<{ path?: unknown }>) : [];
  const pathCandidate =
    str(locations[0]?.path) ?? str(rawInput.path) ?? str(rawInput.file_path) ?? str(rawInput.filePath) ?? str(rawInput.abs_path);
  if (pathCandidate) state.path = isAbsolute(pathCandidate) ? pathCandidate : resolve(cwd, pathCandidate);

  const texts: string[] = [];
  const diffs: Array<{ path?: string; oldText?: string | null; newText: string }> = [];
  if (Array.isArray(update.content)) {
    for (const item of update.content as Array<Record<string, unknown>>) {
      if (item?.type === "diff" && typeof item.newText === "string") {
        diffs.push({ path: str(item.path), oldText: item.oldText as string | null | undefined, newText: item.newText });
        continue;
      }
      const inner = (item?.type === "content" ? item.content : item) as Record<string, unknown> | undefined;
      if (inner?.type === "text" && typeof inner.text === "string") texts.push(inner.text);
      else if (inner?.type === "image" && typeof inner.data === "string" && !state.imageData) {
        state.imageData = { base64: inner.data, mimeType: str(inner.mimeType) ?? "image/png" };
      }
    }
  }
  if (diffs.length > 0) {
    const parts = diffs.map((d) => buildDiff(d.oldText, d.newText));
    state.diff = {
      diff: parts.map((p) => p.diff).join("\n"),
      addedLines: parts.reduce((n, p) => n + p.addedLines, 0),
      removedLines: parts.reduce((n, p) => n + p.removedLines, 0),
    };
    if (!state.path && diffs[0]!.path) state.path = diffs[0]!.path;
    state.name = "edit";
  }

  const rawOutput = update.rawOutput;
  if (texts.length > 0) {
    state.output = texts.join("\n");
  } else if (typeof rawOutput === "string") {
    state.output = rawOutput;
  } else if (rawOutput && typeof rawOutput === "object") {
    const ro = rawOutput as Record<string, unknown>;
    const out = [str(ro.stdout) ?? str(ro.output), str(ro.stderr)].filter(Boolean).join("\n");
    if (out) state.output = out;
    const code = ro.exitCode ?? ro.exit_code;
    if (typeof code === "number") state.exitCode = code;
  }
  return state;
}

export function planMarkdown(entries: Array<{ content?: unknown; status?: unknown }>): { text: string; done: number; total: number } {
  let done = 0;
  const lines = entries.map((e) => {
    const status = String(e.status ?? "pending");
    if (status === "completed") done++;
    const box = status === "completed" ? "[x]" : status === "in_progress" ? "[~]" : "[ ]";
    return `- ${box} ${String(e.content ?? "")}`;
  });
  return { text: lines.join("\n"), done, total: entries.length };
}

/**
 * `session/prompt` content: the turn's text, then the user's attached images
 * as ACP `image` blocks when the agent accepts them. Agents that don't keep
 * the text-only prompt (whose attachment list points at `tc read`).
 */
export async function acpPromptBlocks(
  text: string,
  messages: CanonicalMessage[],
  acceptsImages: boolean,
): Promise<Array<Record<string, unknown>>> {
  const images = acceptsImages ? latestUserImages(messages) : [];
  const blocks: Array<Record<string, unknown>> = [];
  for (const media of images) {
    const prepared = await prepareImageForModel(media.path, media.mimeType);
    if (!prepared) continue;
    blocks.push({
      type: "image",
      data: Buffer.from(prepared.bytes).toString("base64"),
      mimeType: prepared.mimeType,
      uri: pathToFileURL(media.path).href,
    });
  }
  const fullText = blocks.length > 0 ? `${text}\n\n${inlineImagesNote(blocks.length)}` : text;
  return [{ type: "text", text: fullText }, ...blocks];
}

export interface AcpAgentSource {
  /** Running agent for a provider, or an error explaining why it isn't usable. */
  agentFor(providerId: string): AcpAgent;
}

/**
 * `ModelProviderAdapter` for every ACP provider. Keeps one ACP session per
 * TeaCode session (and subagent), resumes it after restarts when the agent
 * supports `session/load` or `session/resume`, and maps ACP updates onto
 * TeaCode's stream: text, thinking, tool cards with diffs, plans, usage, and
 * approval prompts.
 */
export class AcpProviderAdapter implements ModelProviderAdapter {
  private readonly live = new Map<string, LiveSession>();
  private daemonHttpUrl?: string;
  private daemonToken?: string;

  constructor(
    private readonly agents: AcpAgentSource,
    private readonly permissions: PermissionBroker,
    private readonly bindings: NativeSessionBindings,
  ) {}

  setDaemonHttpUrl(url: string, token?: string): void {
    this.daemonHttpUrl = url;
    this.daemonToken = token;
  }

  forget(sessionKey: string): void {
    for (const key of [...this.live.keys()]) {
      if (isSessionKeyOf(key, sessionKey)) this.live.delete(key);
    }
    this.bindings.deleteSession(sessionKey);
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const providerId = req.model.provider;
    const queue = new ChunkQueue();
    const run = this.runTurn(req, providerId, queue).catch((err: unknown) => {
      queue.push({ type: "error", message: err instanceof Error ? err.message : String(err) });
    });
    void run.finally(() => queue.close());
    yield* queue.drain();
    await run;
  }

  private async openSession(
    agent: AcpAgent,
    req: StreamRequest,
    key: string,
  ): Promise<{ session: LiveSession; fresh: boolean }> {
    const existing = this.live.get(key);
    const cwd = resolveCwd(req.cwd);
    if (existing && existing.providerId === agent.spec.id && existing.generation === agent.generation) {
      if (sameCwd(existing.cwd, cwd)) return { session: existing, fresh: false };
      // ACP sessions can't change folder: the session's folder changed, so open a new one there.
      this.live.delete(key);
    }
    await agent.start();
    // ACP's `mcpServers` only adds servers: agents still load their own MCP config
    // (Gemini/Qwen settings.json, Copilot mcp-config.json, opencode.json, Cursor
    // mcp.json, Goose extensions…), and ACP has no way to turn those off. teacode
    // doesn't import those files, so the aggregator only duplicates a server an
    // agent also lists itself in a file teacode does read (e.g. a project .mcp.json).
    const mcp = teacodeMcpServer(this.daemonHttpUrl, req, this.daemonToken);
    const mcpServers = mcp
      ? [{ name: mcp.name, command: mcp.command, args: mcp.args, env: Object.entries(mcp.env).map(([name, value]) => ({ name, value })) }]
      : [];
    const caps = agent.capabilities;
    // Stock mode, memory, prose, the Discord surface (vendorInstructionsFor).
    const instructions = vendorInstructionsFor(req);
    // Agents that take rules (`_meta.rules`) get them with every session they open; in stock
    // mode ones that append a client system prompt get it there; the others read them in a
    // new session's first prompt (see runTurn).
    const delivery = acpInstructionDelivery(agent.spec, caps, inStockMode(req.model));
    // Sent again on load/resume/fork too, as ACP asks of a client system prompt.
    const meta = acpInstructionParams(delivery, instructions);
    const promptInstructions = delivery === "prompt" ? instructions : undefined;
    const surface = surfaceKey(req.surface);

    let bound = this.bindings.get(key, agent.spec.id);
    const sessionCaps = (caps.sessionCapabilities as Record<string, unknown>) ?? {};
    // A session is loaded in the folder it was made in; agents keep their
    // history per folder, so after a folder change start fresh with the transcript.
    const sameFolder = !bound?.cwd || sameCwd(bound.cwd, cwd);
    if (bound?.forkOf) {
      // A forked teacode session's first turn: the agent copies the source
      // session (`session/fork`), if it can. Otherwise the transcript is replayed.
      const forkOf = bound.forkOf;
      // The copy carries on from the source's conversation, told what the source was.
      const told = bound.surface ?? "";
      this.bindings.delete(key);
      bound = undefined;
      if (sessionCaps.fork && sameFolder) {
        try {
          const result = await agent.request("session/fork", { sessionId: forkOf, cwd, mcpServers, ...meta }, 120_000);
          const acpSessionId = typeof result.sessionId === "string" ? result.sessionId : "";
          if (acpSessionId && acpSessionId !== forkOf) {
            const session: LiveSession = {
              providerId: agent.spec.id,
              generation: agent.generation,
              acpSessionId,
              cwd,
              controls: parseSessionControls(result),
              surface: told,
              promptInstructions,
            };
            this.live.set(key, session);
            this.bindings.set(key, { providerId: agent.spec.id, vendorSessionId: acpSessionId, cwd, ...(told ? { surface: told } : {}) });
            return { session, fresh: false };
          }
        } catch (err) {
          if (err instanceof AuthRequiredError) throw err;
          // Fall through to a fresh session seeded with the transcript.
        }
      }
    }
    if (bound && sameFolder && (caps.loadSession === true || sessionCaps.resume)) {
      const method = sessionCaps.resume ? "session/resume" : "session/load";
      try {
        // Replayed history arrives as session/update before we attach a listener, so it's dropped.
        const result = await agent.request(method, { sessionId: bound.vendorSessionId, cwd, mcpServers, ...meta }, 120_000);
        const session: LiveSession = {
          providerId: agent.spec.id,
          generation: agent.generation,
          acpSessionId: bound.vendorSessionId,
          cwd,
          controls: parseSessionControls(result),
          surface: bound.surface ?? "",
          promptInstructions,
        };
        this.live.set(key, session);
        return { session, fresh: false };
      } catch (err) {
        if (err instanceof AuthRequiredError) throw err;
        // Fall through to a fresh session seeded with the transcript.
      }
    }

    const result = await agent.request("session/new", { cwd, mcpServers, ...meta }, 120_000);
    const acpSessionId = String(result.sessionId ?? "");
    if (!acpSessionId) throw new Error(`${agent.spec.displayName} returned no session id`);
    const session: LiveSession = {
      providerId: agent.spec.id,
      generation: agent.generation,
      acpSessionId,
      cwd,
      controls: parseSessionControls(result),
      surface,
      promptInstructions,
    };
    this.live.set(key, session);
    this.bindings.set(key, { providerId: agent.spec.id, vendorSessionId: acpSessionId, cwd, ...(surface ? { surface } : {}) });
    return { session, fresh: true };
  }

  /** The session was told (in a prompt) to write for the session's surface now: tell it once. */
  private markToldSurface(key: string, session: LiveSession, req: StreamRequest): void {
    const surface = surfaceKey(req.surface);
    session.surface = surface;
    const bound = this.bindings.get(key, session.providerId);
    if (bound?.vendorSessionId === session.acpSessionId) {
      const { updatedAt: _updatedAt, surface: _surface, ...rest } = bound;
      this.bindings.set(key, { ...rest, ...(surface ? { surface } : {}) });
    }
  }

  private async applyModel(agent: AcpAgent, session: LiveSession, req: StreamRequest): Promise<void> {
    const { controls } = session;
    const modelId = req.model.id;
    if (modelId !== "default" && session.modelValue !== modelId) {
      try {
        if (controls.modelSelect && controls.modelSelect.currentValue !== modelId) {
          const res = await agent.request(
            "session/set_config_option",
            { sessionId: session.acpSessionId, configId: controls.modelSelect.id, value: modelId },
            15_000,
          );
          session.controls = { ...parseSessionControls(res), legacyModels: controls.legacyModels };
        } else if (!controls.modelSelect && controls.legacyModels && controls.legacyModels.currentModelId !== modelId) {
          await agent.request("session/set_model", { sessionId: session.acpSessionId, modelId }, 15_000);
          controls.legacyModels.currentModelId = modelId;
        }
        session.modelValue = modelId;
      } catch {
        // Keep the agent's current model rather than failing the turn.
      }
    }
    const efforts = effortLevelMap(session.controls.effortSelect);
    const wanted = efforts.get(req.reasoning);
    if (wanted && session.controls.effortSelect && session.effortValue !== wanted && session.controls.effortSelect.currentValue !== wanted) {
      try {
        const res = await agent.request(
          "session/set_config_option",
          { sessionId: session.acpSessionId, configId: session.controls.effortSelect.id, value: wanted },
          15_000,
        );
        const next = parseSessionControls(res);
        if (next.modelSelect || next.effortSelect) session.controls = { ...next, legacyModels: session.controls.legacyModels };
        session.effortValue = wanted;
      } catch {
        // Effort is a preference, not a requirement.
      }
    }
  }

  private async runTurn(req: StreamRequest, providerId: string, queue: ChunkQueue): Promise<void> {
    const agent = this.agents.agentFor(providerId);
    const key = `${req.sessionKey ?? "default"}:${req.role ?? "default"}`;
    const cwd = resolveCwd(req.cwd);
    const signInError = () => new Error(`${agent.spec.displayName} needs you to sign in. Use the setup card above the composer.`);
    let opened: { session: LiveSession; fresh: boolean };
    try {
      opened = await this.openSession(agent, req, key);
    } catch (err) {
      throw err instanceof AuthRequiredError ? signInError() : err;
    }
    const { session, fresh } = opened;
    // ACP can't fork at a point in the past: forks of this session not made yet would now carry this turn.
    this.bindings.dropPendingForksOf(agent.spec.id, session.acpSessionId);
    await this.applyModel(agent, session, req);

    const tools = new Map<string, ToolState>();
    let planId: string | null = null;
    let planDone = false;
    let usedTokens: number | undefined;

    const emitTool = (id: string, state: ToolState) => {
      queue.push({
        type: "external_tool_update",
        id,
        name: state.name,
        title: state.title,
        status: state.status,
        command: state.command,
        output: state.output,
        exitCode: state.exitCode,
        path: state.path,
        imageData: state.imageData,
        diff: state.diff?.diff,
        addedLines: state.diff?.addedLines,
        removedLines: state.diff?.removedLines,
      });
    };

    /** The agent message the text so far belongs to (`messageId`, where the agent sends one). */
    let messageId: string | undefined;
    /** Text was streamed since the last break. */
    let textOpen = false;
    const endText = () => {
      if (!textOpen) return;
      textOpen = false;
      queue.push({ type: "text_break" });
    };
    const onUpdate = (update: Record<string, unknown>) => {
      const kind = String(update.sessionUpdate ?? "");
      if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
        const content = update.content as { type?: string; text?: string } | undefined;
        // A new message: the text before it is a reply of its own.
        const id = kind === "agent_message_chunk" && typeof update.messageId === "string" ? update.messageId : undefined;
        if (id && id !== messageId) {
          endText();
          messageId = id;
        }
        if (content?.type === "text" && content.text) {
          if (kind === "agent_message_chunk") textOpen = true;
          queue.push({ type: kind === "agent_message_chunk" ? "text_delta" : "thinking_delta", delta: content.text });
        }
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        const id = String(update.toolCallId ?? "");
        if (!id) return;
        // A tool call ends the text before it, teacode's own tools (never cards here) too.
        if (kind === "tool_call" && !tools.has(id)) endText();
        const title = String(update.title ?? "");
        const rawName = String((update as { name?: unknown }).name ?? "");
        if (isTeacodeBashTool(rawName) || isTeacodeBashTool(title)) return;
        const prev = tools.get(id);
        const state = applyToolUpdate(prev, update, cwd);
        if (cancelled && state.status === "failed") state.status = "interrupted";
        if (state.status === "interrupted") {
          // Cut short by the interrupt: no exit code, and the agent's rejection
          // text isn't what the tool printed.
          state.exitCode = undefined;
          if (isInterruptRejection(state.output)) state.output = prev?.output;
        }
        tools.set(id, state);
        emitTool(id, state);
      } else if (kind === "plan") {
        const entries = Array.isArray(update.entries) ? (update.entries as Array<{ content?: unknown; status?: unknown }>) : [];
        if (entries.length === 0) return;
        planId ??= `${session.acpSessionId}-plan-${Date.now().toString(36)}`;
        const plan = planMarkdown(entries);
        planDone = plan.done === plan.total;
        queue.push({
          type: "external_tool_update",
          id: planId,
          name: "plan",
          title: `Plan · ${plan.done}/${plan.total} done`,
          status: planDone ? "completed" : "running",
          output: plan.text,
          exitCode: planDone ? 0 : undefined,
        });
      } else if (kind === "usage_update") {
        if (typeof update.used === "number") usedTokens = update.used;
      } else if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
        const next = parseSessionControls({ configOptions: update.configOptions });
        session.controls = { ...session.controls, ...next };
      }
    };

    const onPermission = async (params: Record<string, unknown>): Promise<Record<string, unknown>> => {
      const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
      const options: PermissionOption[] = [];
      for (const o of Array.isArray(params.options) ? (params.options as Record<string, unknown>[]) : []) {
        if (typeof o?.optionId !== "string") continue;
        const k = String(o.kind ?? "allow_once");
        options.push({
          optionId: o.optionId,
          name: typeof o.name === "string" ? o.name : o.optionId,
          kind: (["allow_once", "allow_always", "reject_once", "reject_always"].includes(k) ? k : "allow_once") as PermissionOption["kind"],
        });
      }
      if (options.length === 0) return { outcome: { outcome: "cancelled" } };
      const toolId = String(toolCall.toolCallId ?? "");
      const state = applyToolUpdate(tools.get(toolId), toolCall, cwd);
      const chosen = await this.permissions.ask(
        {
          sessionId: req.sessionId ?? "",
          subagentId: req.subagentId,
          providerId,
          toolCallId: toolId || undefined,
          title: state.title || "Allow this action?",
          kind: state.kind,
          command: state.command,
          path: state.path,
          diff: state.diff?.diff,
          options,
        },
        req.signal,
      );
      return chosen ? { outcome: { outcome: "selected", optionId: chosen } } : { outcome: { outcome: "cancelled" } };
    };

    const unwatch = agent.watchSession(session.acpSessionId, onUpdate, onPermission);
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      agent.notify("session/cancel", { sessionId: session.acpSessionId });
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const prompt = promptForTurn(req.messages, { fresh, instructions: session.promptInstructions });
      // ACP has no way to change a session's instructions: one carrying on under
      // another surface's (resumed, forked, or live) reads the change once here.
      const surfaceNote = fresh ? null : surfaceChangeNote(req, session.surface);
      if (surfaceNote) this.markToldSurface(key, session, req);
      const text = surfaceNote ? `${surfaceNote}\n\n${prompt}` : prompt;
      const result = await agent.request(
        "session/prompt",
        { sessionId: session.acpSessionId, prompt: await acpPromptBlocks(text, req.messages, agent.acceptsImages) },
        0,
      );
      for (const [id, state] of tools) {
        if (state.status === "running") {
          state.status = result.stopReason === "cancelled" || cancelled ? "interrupted" : "completed";
          emitTool(id, state);
        }
      }
      if (planId && !planDone) {
        queue.push({ type: "external_tool_update", id: planId, name: "plan", title: "Plan", status: "completed", exitCode: 0 });
      }
      const usage = (result.usage ?? {}) as Record<string, number | null>;
      const inputTokens = usage.inputTokens ?? usedTokens ?? 0;
      const outputTokens = usage.outputTokens ?? 0;
      const cacheReadTokens = usage.cachedReadTokens ?? 0;
      const cacheWriteTokens = usage.cachedWriteTokens ?? 0;
      const totalIn = (inputTokens ?? 0) + (cacheReadTokens ?? 0);
      queue.push({
        type: "usage",
        cacheStats: {
          inputTokens: inputTokens ?? 0,
          outputTokens: outputTokens ?? 0,
          cacheReadTokens: cacheReadTokens ?? 0,
          cacheWriteTokens: cacheWriteTokens ?? 0,
          cacheHitRate: totalIn > 0 ? (cacheReadTokens ?? 0) / totalIn : 0,
        },
      });
      const stop = String(result.stopReason ?? "end_turn");
      if (stop === "refusal") queue.push({ type: "error", message: `${agent.spec.displayName} declined to continue.` });
      if (stop === "max_tokens" || stop === "max_turn_requests") {
        queue.push({ type: "error", message: `${agent.spec.displayName} stopped early (${stop.replace(/_/g, " ")}).` });
      }
      queue.push({ type: "done", stopReason: stop });
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        this.live.delete(key);
        throw signInError();
      }
      // If the process died, its generation changes on restart and
      // openSession() reopens (or resumes) the session on the next turn.
      throw err;
    } finally {
      unwatch();
      req.signal?.removeEventListener("abort", onAbort);
      this.permissions.cancelSession(req.sessionId ?? "", req.subagentId);
    }
  }
}
