import { spawn, type Subprocess } from "bun";
import { assertVendorSpawnAllowed, trackChild } from "../vendor-guard.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelInfo, ReasoningLevel, UsageLimit } from "@teacode/protocol";
import { DISCORD_IDENTITY, discordSurfacePrompt, LICENSING_SYSTEM_PROMPT, RESEARCHER_SYSTEM_PROMPT } from "../context/system-prompt.ts";
import { agyAgentPrompt, inStockMode } from "../context/model-behavior.ts";
import { acpInstructionDelivery, acpInstructionParams } from "./native/acp.ts";
import { vendorInstructionsFor } from "./native/common.ts";
import { selfCommand } from "../runtime.ts";
import { resolveCwd } from "../storage/paths.ts";
import { inferModelModalities } from "./modalities.ts";
import { acpPromptBlocks } from "./native/acp.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_BASH_SERVER_PATH = resolve(__dirname, "../tools/mcp-bash-server.ts");
const TEACODE_AGY_AGENT_NAME = "teacode";
const TEACODE_AGY_RESEARCHER_AGENT_NAME = "teacode-researcher";
const TEACODE_AGY_LICENSING_AGENT_NAME = "teacode-licensing";
export const TEACODE_AGY_DISCORD_AGENT_NAME = "teacode-discord";

/**
 * The name of teacode's Antigravity agent for a variant of its prompt: the
 * memory section (memory on for the agent) and the optional prose (the model
 * has it on), outside stock mode. Each variant is its own agent with its own
 * static agent.md, so switching one never rewrites a prompt a running session
 * started with: `teacode`, `teacode-memory`, `teacode-prose`, `teacode-memory-prose`;
 * for a Discord main chat (whose guide stands in for the prose) `teacode-discord`
 * and `teacode-discord-memory`.
 */
export function teacodeAgyAgentName(variant: { prose?: boolean; memory?: boolean; discord?: boolean } = {}): string {
  return `${TEACODE_AGY_AGENT_NAME}${variant.discord ? "-discord" : ""}${variant.memory ? "-memory" : ""}${variant.prose ? "-prose" : ""}`;
}

/**
 * Ensures the custom `teacode` AGY agent definition exists globally with only
 * AGY's built-in `read_file` enabled (plus our MCP `bash` tool), so AGY never
 * invokes default tools like `update_steps`. `read_file` is how AGY sees
 * images: it saves every image in a tool result to disk and only shows it to
 * the model when that file is read.
 */
export function ensureTeacodeAgyAgent(prose = false, memory = false, discord = false): string {
  const name = teacodeAgyAgentName({ prose, memory, discord });
  const agentDir = join(homedir(), ".gemini", "config", "agents", name);
  mkdirSync(agentDir, { recursive: true });
  const agentFile = join(agentDir, "agent.md");
  const content = `---
name: ${name}
description: ${discord ? "TeaCode minimal agent for Discord sessions, default tools disabled except read_file." : "TeaCode minimal agent with default tools disabled except read_file."}
tools:
  - read_file
mainAgent: true
subagent: false
---

${agyAgentPrompt(prose, memory, discord)}
`;
  writeFileSync(agentFile, content, "utf8");
  return agentFile;
}

/**
 * Ensures the custom `teacode-discord` AGY agent definition exists globally: the
 * `teacode` agent for a session whose replies are posted to Discord, its system
 * prompt with the Discord writing guide (AGY reads it from the agent file).
 */
export function ensureTeacodeDiscordAgyAgent(): string {
  return ensureTeacodeAgyAgent(false, false, true);
}

/**
 * Ensures the custom `teacode-researcher` AGY agent definition exists globally
 * with only AGY's built-in `search_web` and `read_file` tools enabled (plus our MCP `bash` tool,
 * which provides `tc web_fetch` via donsetch / native fetch).
 */
export function ensureTeacodeResearcherAgyAgent(): string {
  const agentDir = join(homedir(), ".gemini", "config", "agents", TEACODE_AGY_RESEARCHER_AGENT_NAME);
  mkdirSync(agentDir, { recursive: true });
  const agentFile = join(agentDir, "agent.md");
  const content = `---
name: ${TEACODE_AGY_RESEARCHER_AGENT_NAME}
description: TeaCode web researcher agent with built-in web search enabled.
tools:
  - search_web
  - read_file
mainAgent: true
subagent: false
---

${RESEARCHER_SYSTEM_PROMPT}
`;
  writeFileSync(agentFile, content, "utf8");
  return agentFile;
}

/**
 * Ensures the custom `teacode-licensing` AGY agent definition exists globally
 * with pure-text + read-only `read_file` enabled (no bash / MCP servers).
 */
export function ensureTeacodeLicensingAgyAgent(): string {
  const agentDir = join(homedir(), ".gemini", "config", "agents", TEACODE_AGY_LICENSING_AGENT_NAME);
  mkdirSync(agentDir, { recursive: true });
  const agentFile = join(agentDir, "agent.md");
  const content = `---
name: ${TEACODE_AGY_LICENSING_AGENT_NAME}
description: TeaCode workspace licensing & compliance sign-off agent (pure text + read-only).
tools:
  - read_file
mainAgent: true
---

${LICENSING_SYSTEM_PROMPT}
`;
  writeFileSync(agentFile, content, "utf8");
  return agentFile;
}

function isTeacodeMcpBashTool(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "bash" ||
    lower === "teacode__bash" ||
    lower === "teacode:bash" ||
    lower === "teacode/bash" ||
    lower === "mcp_teacode_bash" ||
    lower.endsWith("__bash") ||
    lower.endsWith("/bash")
  );
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".tiff",
  ".tif",
]);

function isImagePath(p: string): boolean {
  const lower = p.trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.has(lower.slice(dot));
}

function isReadLikeTool(name: string, kind: string): boolean {
  const lower = `${name} ${kind}`.toLowerCase();
  return (
    lower.includes("read") ||
    lower.includes("view") ||
    lower.includes("image") ||
    lower.includes("open_file") ||
    lower.includes("inspect")
  );
}

interface JsonRpcMessage {
  jsonrpc?: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Official Agent Client Protocol (ACP) stdio client for Google Antigravity (`agy acp`).
 * Uses the sanctioned `agy acp` interface and extracts model catalog & usage limits.
 */
function inferAgyAgentAlias(modelId: string, name?: string): string {
  const lower = `${modelId} ${name ?? ""}`.toLowerCase();
  if (lower.includes("claude")) return "Claude";
  if (lower.includes("gemini")) return "Gemini";
  if (lower.includes("gpt") || lower.includes("o1") || lower.includes("o3") || lower.includes("o4")) {
    return "GPT";
  }
  return "Gemini";
}

const REASONING_ORDER: ReasoningLevel[] = ["none", "low", "medium", "high", "xhigh"];
const ID_REASONING_RE = /-(none|low|medium|high|xhigh)$/i;
const NAME_REASONING_RE = /\s*\((none|low|medium|high|xhigh)\)\s*$/i;

export interface RawAgyModel {
  modelId: string;
  name?: string;
  description?: string;
}

export interface CollapsedAgyCatalog {
  models: ModelInfo[];
  variantMap: Map<string, Map<ReasoningLevel, string>>;
  vendorToBase: Map<string, { baseId: string; level: ReasoningLevel }>;
}

function normalizeReasoningToken(token: string): ReasoningLevel | null {
  const lower = token.toLowerCase();
  if (lower === "none" || lower === "low" || lower === "medium" || lower === "high" || lower === "xhigh") {
    return lower;
  }
  return null;
}

function parseAgyReasoningVariant(m: RawAgyModel): {
  baseId: string;
  baseName: string;
  level: ReasoningLevel | null;
} {
  const rawName = (m.name ?? m.modelId).trim();
  const idMatch = m.modelId.match(ID_REASONING_RE);
  const nameMatch = rawName.match(NAME_REASONING_RE);
  const level =
    (idMatch ? normalizeReasoningToken(idMatch[1]!) : null) ??
    (nameMatch ? normalizeReasoningToken(nameMatch[1]!) : null);

  if (!level) {
    return { baseId: m.modelId, baseName: rawName, level: null };
  }

  const baseId = idMatch ? m.modelId.slice(0, m.modelId.length - idMatch[0].length) : m.modelId;
  const baseName = nameMatch ? rawName.slice(0, rawName.length - nameMatch[0].length).trim() : rawName;
  return { baseId, baseName: baseName || baseId, level };
}

function pickDefaultReasoning(levels: ReasoningLevel[]): ReasoningLevel {
  if (levels.includes("medium")) return "medium";
  if (levels.includes("low")) return "low";
  if (levels.includes("high")) return "high";
  return levels[0] ?? "none";
}

export function resolveClosestReasoningLevel(
  available: Iterable<ReasoningLevel>,
  requested: ReasoningLevel,
): ReasoningLevel | null {
  const set = new Set(available);
  if (set.size === 0) return null;
  if (set.has(requested)) return requested;
  const reqIdx = REASONING_ORDER.indexOf(requested);
  let best: ReasoningLevel | null = null;
  let bestDist = Infinity;
  for (const lvl of REASONING_ORDER) {
    if (!set.has(lvl)) continue;
    const dist = Math.abs(REASONING_ORDER.indexOf(lvl) - reqIdx);
    if (dist < bestDist) {
      bestDist = dist;
      best = lvl;
    }
  }
  return best;
}

/**
 * Collapses AGY ACP reasoning-variant models (e.g. `claude-sonnet-5-5-{low,medium,high}`)
 * into unified `ModelInfo` entries with `supportedReasoningLevels` and a variant lookup map.
 * Standalone models (e.g. `Orchestrator (Neon)`) remain ungrouped with `supportsReasoning: false`.
 */
export function collapseAgyModels(
  rawModels: RawAgyModel[],
  usageLimits?: UsageLimit[],
): CollapsedAgyCatalog {
  type Group = {
    baseId: string;
    baseName: string;
    variants: Array<{ raw: RawAgyModel; level: ReasoningLevel | null }>;
  };

  const groups: Group[] = [];
  const groupByKey = new Map<string, Group>();

  for (const raw of rawModels) {
    const parsed = parseAgyReasoningVariant(raw);
    if (parsed.level) {
      const key = parsed.baseId.toLowerCase();
      let group = groupByKey.get(key);
      if (!group) {
        group = { baseId: parsed.baseId, baseName: parsed.baseName, variants: [] };
        groupByKey.set(key, group);
        groups.push(group);
      }
      group.variants.push({ raw, level: parsed.level });
    } else {
      groups.push({
        baseId: raw.modelId,
        baseName: (raw.name ?? raw.modelId).trim(),
        variants: [{ raw, level: null }],
      });
    }
  }

  const models: ModelInfo[] = [];
  const variantMap = new Map<string, Map<ReasoningLevel, string>>();
  const vendorToBase = new Map<string, { baseId: string; level: ReasoningLevel }>();

  for (const group of groups) {
    const levelToVendor = new Map<ReasoningLevel, string>();
    for (const v of group.variants) {
      if (v.level && !levelToVendor.has(v.level)) {
        levelToVendor.set(v.level, v.raw.modelId);
      }
    }

    if (levelToVendor.size >= 2) {
      const supportedLevels = REASONING_ORDER.filter((lvl) => levelToVendor.has(lvl));
      const alias = inferAgyAgentAlias(group.baseId, group.baseName);
      variantMap.set(group.baseId, levelToVendor);
      for (const [lvl, vendorId] of levelToVendor) {
        vendorToBase.set(vendorId.toLowerCase(), { baseId: group.baseId, level: lvl });
      }
      models.push({
        id: group.baseId,
        provider: "agy",
        transport: "agy-acp",
        displayName: group.baseName,
        agentAlias: alias,
        contextWindow: 1_000_000,
        supportsReasoning: true,
        defaultReasoning: pickDefaultReasoning(supportedLevels),
        supportedReasoningLevels: supportedLevels,
        supportsPromptCache: true,
        inputModalities: inferModelModalities({
          id: group.baseId,
          provider: "agy",
          transport: "agy-acp",
          agentAlias: alias,
        }),
        usageLimits: usageLimits && usageLimits.length > 0 ? usageLimits : undefined,
      });
    } else {
      for (const v of group.variants) {
        const alias = inferAgyAgentAlias(v.raw.modelId, v.raw.name);
        models.push({
          id: v.raw.modelId,
          provider: "agy",
          transport: "agy-acp",
          displayName: v.raw.name ?? v.raw.modelId,
          agentAlias: alias,
          contextWindow: 1_000_000,
          supportsReasoning: false,
          defaultReasoning: "none",
          supportedReasoningLevels: [],
          supportsPromptCache: true,
          inputModalities: inferModelModalities({
            id: v.raw.modelId,
            provider: "agy",
            transport: "agy-acp",
            agentAlias: alias,
          }),
          usageLimits: usageLimits && usageLimits.length > 0 ? usageLimits : undefined,
        });
      }
    }
  }

  return { models, variantMap, vendorToBase };
}

/**
 * `agy acp` for one of teacode's agents (its tools and prompt only, without
 * Antigravity's default customizations), or, with no agent (stock mode),
 * Antigravity's own default agent as it ships.
 */
export function agyAcpArgv(binary: string, agentName: string | null): string[] {
  const agent = agentName ? ["--agent", agentName, "--include-default-customizations=false"] : [];
  return [binary, "acp", ...agent, "--dangerously-skip-permissions", "--process-per-session"];
}

export class AgyAcpClient {
  private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private notificationHandlers = new Set<(method: string, params: Record<string, unknown>) => void>();
  private readLoopStarted = false;
  private initialized = false;
  private initResult: Record<string, unknown> = {};
  private lastUsageLimits: UsageLimit[] = [];
  private variantMap = new Map<string, Map<ReasoningLevel, string>>();
  private vendorToBase = new Map<string, { baseId: string; level: ReasoningLevel }>();

  /**
   * `agentName` null: Antigravity's own default agent, with its stock prompt,
   * tools and customizations (stock mode; see agyAcpArgv).
   */
  constructor(
    private readonly agyBinary = "agy",
    private readonly agentName: string | null = TEACODE_AGY_AGENT_NAME,
    private readonly ensureAgentFn: (() => string) | null = ensureTeacodeAgyAgent,
  ) {}

  async start(): Promise<void> {
    if (this.proc) return;
    const argv = agyAcpArgv(this.agyBinary, this.agentName);
    assertVendorSpawnAllowed(argv);
    this.ensureAgentFn?.();
    this.proc = spawn(
      argv,
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      },
    );

    trackChild(this.proc);
    this.startReadLoop();

    if (!this.initialized) {
      this.initResult = await this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "teacode", version: "0.1.0" },
      });
      this.initialized = true;
    }
  }

  private startReadLoop(): void {
    if (this.readLoopStarted || !this.proc) return;
    this.readLoopStarted = true;

    const reader = this.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let nl: number;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line) as JsonRpcMessage;
              this.handleMessage(msg);
            } catch {
              // Ignore non-JSON log lines
            }
          }
        }
      } catch {
        // Process exited
      } finally {
        for (const [, waiter] of this.pending) {
          waiter.reject(new Error("agy acp process closed"));
        }
        this.pending.clear();
        this.proc = null;
        this.initialized = false;
        this.readLoopStarted = false;
      }
    })();
  }

  private handleMessage(msg: JsonRpcMessage): void {
    // Response to a client -> server request
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const waiter = this.pending.get(Number(msg.id));
      if (!waiter) return;
      this.pending.delete(Number(msg.id));
      if (msg.error) {
        waiter.reject(new Error(`ACP error ${msg.error.code}: ${msg.error.message}`));
      } else {
        waiter.resolve(msg.result ?? {});
      }
      return;
    }

    // Incoming server -> client request (e.g. session/request_permission)
    if (msg.id !== undefined && msg.method) {
      this.handleServerRequest(msg.id, msg.method, msg.params ?? {});
      return;
    }

    if (msg.method && msg.params) {
      this.extractUsageLimits(msg.params);
      for (const handler of this.notificationHandlers) {
        handler(msg.method, msg.params);
      }
    }
  }

  private handleServerRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (!this.proc) return;
    if (method === "session/request_permission") {
      const options = Array.isArray(params.options)
        ? (params.options as Array<{ optionId?: string; kind?: string }>)
        : [];
      const chosen =
        options.find((o) => o.kind === "allow_once") ??
        options.find((o) => o.kind === "allow_always") ??
        options[0];
      const response = {
        jsonrpc: "2.0",
        id,
        result: {
          outcome: chosen?.optionId
            ? { outcome: "selected", optionId: chosen.optionId }
            : { outcome: "cancelled" },
        },
      };
      this.proc.stdin.write(JSON.stringify(response) + "\n");
      return;
    }

    // Respond with method-not-found for any unsupported server->client request so ACP never stalls
    const errResp = {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    };
    this.proc.stdin.write(JSON.stringify(errResp) + "\n");
  }

  private extractUsageLimits(payload: Record<string, unknown>): void {
    const meta = (payload._meta ?? payload.meta ?? payload) as Record<string, unknown>;
    const rawLimits = (meta.usageLimits ?? meta.quotas ?? meta.limits) as unknown;
    if (!Array.isArray(rawLimits)) return;

    const parsed: UsageLimit[] = [];
    for (const item of rawLimits) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      parsed.push({
        label: String(obj.label ?? obj.model ?? obj.name ?? "Gemini"),
        used: typeof obj.used === "number" ? obj.used : undefined,
        limit: typeof obj.limit === "number" ? obj.limit : undefined,
        remainingPercent:
          typeof obj.remainingPercent === "number"
            ? obj.remainingPercent
            : typeof obj.remainingFraction === "number"
              ? Math.round(obj.remainingFraction * 10000) / 100
              : undefined,
        resetsAt: typeof obj.resetsAt === "string" ? obj.resetsAt : undefined,
      });
    }
    if (parsed.length > 0) {
      this.lastUsageLimits = parsed;
    }
  }

  getUsageLimits(): UsageLimit[] {
    return [...this.lastUsageLimits];
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    /** 0: no limit (a turn runs as long as it must; Stop cancels it, and the process ending fails it). */
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    if (!this.proc) await this.start();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          this.extractUsageLimits(val);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.proc!.stdin.write(payload);
    });
  }

  onNotification(handler: (method: string, params: Record<string, unknown>) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  async probeModels(cwd = process.cwd()): Promise<{ models: ModelInfo[]; usageLimits: UsageLimit[] }> {
    await this.start();
    const res = await this.request("session/new", { cwd, mcpServers: [] }, 8_000);
    const modelsBlock = res.models as
      | { availableModels?: RawAgyModel[] }
      | undefined;

    if (modelsBlock?.availableModels && Array.isArray(modelsBlock.availableModels)) {
      const collapsed = collapseAgyModels(modelsBlock.availableModels, this.lastUsageLimits);
      this.variantMap = collapsed.variantMap;
      this.vendorToBase = collapsed.vendorToBase;
      return { models: collapsed.models, usageLimits: this.getUsageLimits() };
    }

    return { models: [], usageLimits: this.getUsageLimits() };
  }

  resolveVendorModelId(modelId: string, reasoning: ReasoningLevel): string {
    const variants = this.variantMap.get(modelId);
    if (!variants || variants.size === 0) return modelId;
    const matched = resolveClosestReasoningLevel(variants.keys(), reasoning);
    return (matched ? variants.get(matched) : undefined) ?? modelId;
  }

  /** `agentCapabilities` from `initialize`. */
  get capabilities(): Record<string, unknown> {
    return (this.initResult.agentCapabilities as Record<string, unknown>) ?? {};
  }

  /** Whether `session/prompt` takes `image` blocks (`promptCapabilities.image` from `initialize`). */
  get acceptsImages(): boolean {
    const caps = this.initResult.agentCapabilities as { promptCapabilities?: { image?: unknown } } | undefined;
    return caps?.promptCapabilities?.image === true;
  }

  resolveBaseModel(vendorModelId: string): { baseId: string; level: ReasoningLevel } | null {
    return this.vendorToBase.get(vendorModelId.toLowerCase()) ?? null;
  }

  stop(): void {
    if (this.proc) {
      this.proc.kill();
      this.proc = null;
      this.initialized = false;
      this.readLoopStarted = false;
    }
  }
}

/**
 * Streams turns through `agy acp` using the official Agent Client Protocol.
 * Reuses a persistent ACP session per teacode session key so full conversation
 * history and server-side prompt caching are preserved across turns.
 */
export class AgyAcpProviderAdapter implements ModelProviderAdapter {
  /**
   * Each ACP session stays on the client (agent) it was opened with, so a
   * model's stock mode or prose applies to the sessions opened after it changed.
   */
  private readonly sessionMap = new Map<
    string,
    { acpSessionId: string; modelId: string; client: AgyAcpClient; promptInstructions?: string }
  >();
  private daemonHttpUrl?: string;
  private daemonToken?: string;
  /** teacode's agent with the memory section and/or the optional prose, by agent name; each made on first use. */
  private readonly variantClients = new Map<string, AgyAcpClient>();
  /** Antigravity's own default agent (stock mode); made on first use. */
  private stockClient: AgyAcpClient | null = null;

  constructor(
    private readonly client: AgyAcpClient,
    private readonly researcherClient?: AgyAcpClient,
    private readonly licensingClient?: AgyAcpClient,
    /** The `teacode-discord` agent, for a main chat whose replies are posted to Discord. */
    private readonly discordClient?: AgyAcpClient,
  ) {}

  setDaemonHttpUrl(url: string, token?: string): void {
    this.daemonHttpUrl = url;
    this.daemonToken = token;
  }

  /**
   * The client a new session for `req` opens on: by role, then by the model's
   * stock mode, then by the variant of teacode's agent (memory, prose).
   */
  private clientFor(req: StreamRequest): AgyAcpClient {
    if (req.role === "licensing" && this.licensingClient) return this.licensingClient;
    if (req.role === "researcher" && this.researcherClient) return this.researcherClient;
    if (inStockMode(req.model)) return (this.stockClient ??= new AgyAcpClient("agy", null, null));
    const defaultRole = !req.role || req.role === "default";
    // A Discord main chat writes by the Discord guide, which stands in for the model's optional prose.
    const onDiscord = defaultRole && req.surface === "discord";
    const discord = onDiscord && req.prose === undefined;
    const prose = req.model.prose === true && defaultRole && !onDiscord;
    const memory = req.memory === true && defaultRole;
    if (discord && !memory && this.discordClient) return this.discordClient;
    if (!prose && !memory && !discord) return this.client;
    const name = teacodeAgyAgentName({ prose, memory, discord });
    let client = this.variantClients.get(name);
    if (!client) {
      client = new AgyAcpClient("agy", name, () => ensureTeacodeAgyAgent(prose, memory, discord));
      this.variantClients.set(name, client);
    }
    return client;
  }

  /** Stops the clients this adapter made itself (the registry stops the others). */
  stopOwnClients(): void {
    for (const client of this.variantClients.values()) client.stop();
    this.stockClient?.stop();
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const isResearcher = req.role === "researcher";
    const isLicensing = req.role === "licensing";
    // AGY's system prompt is its agent's file: a Discord session talks to a
    // `teacode-discord` agent (clientFor), in its own ACP session (seeded with
    // the transcript). A session with its own writing guide (the prose lab's)
    // can't have an agent file per guide: it talks to a `teacode` agent and gets
    // the guide in its first prompt instead (labContext below).
    const mainChat = !isResearcher && !isLicensing && req.surface === "discord";
    const isDiscord = mainChat && req.prose === undefined;
    const roleSuffix = isLicensing ? "licensing" : isResearcher ? "researcher" : isDiscord ? "discord" : "default";
    const key = `${req.sessionKey ?? "default"}:${roleSuffix}`;
    let existing = this.sessionMap.get(key);
    const activeClient = existing?.client ?? this.clientFor(req);
    await activeClient.start();
    let isFreshAcpSession = false;

    if (!existing) {
      // Licensing agents are pure text + read-only (`read_file`), so they do not get the MCP bash server.
      const mcpServers =
        !isLicensing && this.daemonHttpUrl && req.sessionId
          ? [
              {
                name: "teacode",
                ...selfCommand("mcp-bash", MCP_BASH_SERVER_PATH),
                env: [
                  { name: "TEACODE_DAEMON_HTTP", value: this.daemonHttpUrl },
                  ...(this.daemonToken ? [{ name: "TEACODE_DAEMON_TOKEN", value: this.daemonToken }] : []),
                  { name: "TEACODE_SESSION_ID", value: req.sessionId },
                  ...(req.subagentId
                    ? [{ name: "TEACODE_SUBAGENT_ID", value: req.subagentId }]
                    : []),
                  ...(isResearcher
                    ? [{ name: "TEACODE_AGENT_ROLE", value: "researcher" }]
                    : []),
                ],
              },
            ]
          : [];

      // Stock mode: Antigravity's own agent gets teacode's instructions appended
      // to its system prompt where it takes that, else on its first prompt.
      const stock = activeClient === this.stockClient;
      const delivery = stock ? acpInstructionDelivery({}, activeClient.capabilities, true) : null;
      const instructions = stock ? vendorInstructionsFor(req) : "";
      const sessionRes = await activeClient.request("session/new", {
        cwd: resolveCwd(req.cwd),
        mcpServers,
        ...(delivery ? acpInstructionParams(delivery, instructions) : {}),
      });
      const acpSessionId = String(sessionRes.sessionId ?? "");
      existing = { acpSessionId, modelId: "", client: activeClient, ...(delivery === "prompt" ? { promptInstructions: instructions } : {}) };
      if (acpSessionId) {
        this.sessionMap.set(key, existing);
      }
      isFreshAcpSession = true;
    }

    const acpSessionId = existing.acpSessionId;

    const effectiveModelId = this.client.resolveVendorModelId(req.model.id, req.reasoning);
    if (acpSessionId && effectiveModelId && existing.modelId !== effectiveModelId) {
      await activeClient
        .request("session/set_model", { sessionId: acpSessionId, modelId: effectiveModelId }, 5_000)
        .then(() => {
          if (existing) existing.modelId = effectiveModelId;
        })
        .catch(() => {
          // Some ACP servers set model via configOptions or default
        });
    }

    // If this is a fresh ACP session with prior teacode history (e.g. after daemon restart),
    // seed the conversation transcript so zero context is lost. Otherwise, send the latest
    // user/note turn (which already includes any queued <note> entries).
    let promptText = "";
    if (isFreshAcpSession && req.messages.length > 1) {
      const prior = req.messages
        .slice(0, -1)
        .map((m) => {
          if (m.role === "user") return `[User]\n${m.content}`;
          if (m.role === "assistant") return `[Assistant]\n${m.content}`;
          return `[Tool:${m.toolName}]\n${m.content}`;
        })
        .join("\n\n");
      const last = req.messages[req.messages.length - 1];
      const latestText = last && last.role === "user" ? last.content : "";
      promptText = `<prior_conversation>\n${prior}\n</prior_conversation>\n\n${latestText}`;
    } else {
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
      promptText = lastUser && lastUser.role === "user" ? lastUser.content : "";
    }
    // Stock mode's instructions carry the lab's guide already (vendorInstructionsFor).
    const labContext =
      mainChat && req.prose !== undefined && !existing.promptInstructions && existing.client !== this.stockClient
        ? `<teacode_context>\n${DISCORD_IDENTITY}\n\n${discordSurfacePrompt(req.prose)}\n</teacode_context>`
        : null;
    if (isFreshAcpSession && labContext) promptText = `${labContext}\n\n${promptText}`;
    if (isFreshAcpSession && existing.promptInstructions) {
      promptText = `<teacode_context>\n${existing.promptInstructions}\n</teacode_context>\n\n${promptText}`;
    }

    const queue: StreamChunk[] = [];
    let notify: (() => void) | null = null;
    let finished = false;

    const push = (chunk: StreamChunk) => {
      queue.push(chunk);
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const unsub = activeClient.onNotification((method, params) => {
      if (method !== "session/update") return;
      if (params.sessionId && params.sessionId !== acpSessionId) return;
      const update = (params.update ?? params) as Record<string, unknown>;
      const kind = String(update.sessionUpdate ?? update.type ?? "");

      if (kind === "agent_message_chunk") {
        const content = update.content as { text?: string } | undefined;
        if (content?.text) push({ type: "text_delta", delta: content.text });
      } else if (kind === "agent_thought_chunk") {
        const content = update.content as { text?: string } | undefined;
        if (content?.text) push({ type: "thinking_delta", delta: content.text });
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        const toolCallId = String(update.toolCallId ?? "");
        if (!toolCallId) return;
        const name = String(update.name ?? update.kind ?? "tool");
        if (isTeacodeMcpBashTool(name)) {
          // ShellManager already emits live ToolRunInfo events for our MCP `bash` tool
          return;
        }
        const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;
        const rawTitle =
          (typeof args.toolSummary === "string" && args.toolSummary.trim()) ||
          (typeof update.title === "string" && update.title.trim()) ||
          (typeof args.CommandLine === "string" && args.CommandLine.trim()) ||
          (typeof args.Path === "string" && args.Path.trim()) ||
          name;
        const firstLineTitle = rawTitle.split(/\r?\n/)[0]?.trim() || name;
        const title = firstLineTitle.length > 90 ? `${firstLineTitle.slice(0, 88)}…` : firstLineTitle;

        const candidatePath =
          (typeof args.Path === "string" && args.Path.trim()) ||
          (typeof args.path === "string" && args.path.trim()) ||
          (typeof args.file_path === "string" && args.file_path.trim()) ||
          (typeof args.filePath === "string" && args.filePath.trim()) ||
          (typeof args.AbsolutePath === "string" && args.AbsolutePath.trim()) ||
          (typeof args.absolutePath === "string" && args.absolutePath.trim()) ||
          (Array.isArray(update.locations) &&
          typeof (update.locations[0] as { path?: unknown } | undefined)?.path === "string"
            ? String((update.locations[0] as { path: string }).path).trim()
            : undefined);

        const command =
          typeof args.CommandLine === "string"
            ? args.CommandLine
            : candidatePath;

        let imagePath: string | undefined;
        let imageData: { base64: string; mimeType: string } | undefined;

        if (candidatePath && isImagePath(candidatePath) && isReadLikeTool(name, String(update.kind ?? ""))) {
          imagePath = isAbsolute(candidatePath)
            ? candidatePath
            : resolve(resolveCwd(req.cwd), candidatePath);
        }

        const rawStatus = String(update.status ?? "in_progress").toLowerCase();
        const status: "running" | "completed" | "failed" =
          rawStatus === "completed"
            ? "completed"
            : rawStatus === "failed" || rawStatus === "error" || rawStatus === "cancelled"
              ? "failed"
              : "running";

        let output: string | undefined;
        let exitCode: number | null | undefined;
        const rawOutput = update.rawOutput as Record<string, unknown> | string | undefined;
        if (typeof rawOutput === "string") {
          output = rawOutput;
        } else if (rawOutput && typeof rawOutput === "object") {
          if (typeof rawOutput.output === "string") {
            output = rawOutput.output;
          }
          if (typeof rawOutput.exit_code === "number") {
            exitCode = rawOutput.exit_code;
          } else if (typeof rawOutput.exitCode === "number") {
            exitCode = rawOutput.exitCode;
          }
        }
        if (Array.isArray(update.content)) {
          const texts: string[] = [];
          for (const item of update.content as Array<{
            type?: string;
            text?: string;
            data?: string;
            mimeType?: string;
            uri?: string;
            content?: { type?: string; text?: string; data?: string; mimeType?: string };
          }>) {
            const inner = item?.content ?? item;
            if (inner?.type === "image" && typeof inner.data === "string" && !imageData) {
              imageData = {
                base64: inner.data,
                mimeType: typeof inner.mimeType === "string" ? inner.mimeType : "image/png",
              };
            } else if (typeof item?.uri === "string" && item.uri.startsWith("file://") && !imagePath) {
              try {
                const parsed = decodeURIComponent(new URL(item.uri).pathname);
                const normalized =
                  process.platform === "win32" && /^\/[a-zA-Z]:/.test(parsed)
                    ? parsed.slice(1)
                    : parsed;
                if (isImagePath(normalized)) imagePath = normalized;
              } catch {
                // ignore malformed URI
              }
            }
            if (!output) {
              if (typeof item?.content?.text === "string") texts.push(item.content.text);
              else if (typeof item?.text === "string") texts.push(item.text);
            }
          }
          if (!output && texts.length > 0) output = texts.join("\n");
        }

        push({
          type: "external_tool_update",
          id: toolCallId,
          name,
          title,
          status,
          command,
          imagePath,
          imageData,
          output,
          exitCode,
        });
      }
    });

    const onAbort = () => {
      if (acpSessionId) {
        void activeClient.request("session/cancel", { sessionId: acpSessionId }, 3_000).catch(() => {});
      }
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });

    const promptPromise = activeClient
      .request(
        "session/prompt",
        {
          sessionId: acpSessionId,
          // Attached images go inline: AGY offloads image results of MCP tools
          // (`tc read`) to disk, so the model never sees them that way.
          prompt: await acpPromptBlocks(promptText, req.messages, activeClient.acceptsImages),
        },
        // No limit: a turn (a subagent's especially) can work for far longer than
        // any fixed wait. Stop sends session/cancel; AGY exiting fails it.
        0,
      )
      .then((res) => {
        const usage = (res.usage ?? {}) as Record<string, number>;
        const inputTokens = usage.inputTokens ?? 0;
        const outputTokens = usage.outputTokens ?? 0;
        const cacheReadTokens = usage.cachedReadTokens ?? usage.cacheReadTokens ?? 0;
        const cacheWriteTokens = usage.cachedWriteTokens ?? usage.cacheWriteTokens ?? 0;
        const totalIn = inputTokens + cacheReadTokens;
        push({
          type: "usage",
          cacheStats: {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            cacheHitRate: totalIn > 0 ? cacheReadTokens / totalIn : 0,
          },
          usageLimits: activeClient.getUsageLimits(),
        });
        push({ type: "done", stopReason: String(res.stopReason ?? "end_turn") });
      })
      .catch((err: unknown) => {
        push({ type: "error", message: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        finished = true;
        unsub();
        req.signal?.removeEventListener("abort", onAbort);
        if (notify) {
          const fn = notify;
          notify = null;
          fn();
        }
      });

    while (!finished || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((r) => {
          notify = r;
        });
      }
      while (queue.length > 0) {
        yield queue.shift()!;
      }
    }

    await promptPromise;
  }
}
