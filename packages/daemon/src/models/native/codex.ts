import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { UsageResetOutcomeSchema, type ModelInfo, type PermissionOption, type ReasoningLevel, type ToolReview, type UsageLimit, type UsageResetOutcome } from "@teacode/protocol";
import type { ProviderSpec } from "../../providers/catalog.ts";
import { resolveCwd } from "../../storage/paths.ts";
import { codexImportedServerNames } from "../../mcp/mcp-config.ts";
import { codexTokens, CodexTurnUsage, NO_TOKENS, type CodexTokens } from "./codex-usage.ts";
import { inlineImagesNote, latestUserImages, prepareImageFile } from "../image-prep.ts";
import { inferModelModalities } from "../modalities.ts";
import type { CanonicalMessage, ModelProviderAdapter, SteerRequest, StreamChunk, StreamRequest } from "../types.ts";
import {
  buildDiff,
  ChunkQueue,
  countDiffLines,
  isTeacodeBashTool,
  NativeSessionBindings,
  type NativeSessionBinding,
  oneLine,
  promptForTurn,
  reasoningFromVendor,
  sameCwd,
  surfaceChangeNote,
  surfaceKey,
  teacodeMcpServer,
  vendorInstructionsFor,
  withoutNativeDelivered,
  isSessionKeyOf,
} from "./common.ts";
import { JsonRpcPeer, RpcError, lastLines } from "./jsonl-process.ts";
import type { PermissionBroker, VendorApprovalPlan } from "./permissions.ts";
import { CODEX_MCP_ENV_VARS, type CodexSandboxHook, type CodexSandboxLaunch } from "../../sandbox/vendor-host.ts";

const REASONING_ORDER: ReasoningLevel[] = ["none", "low", "medium", "high", "xhigh"];

/**
 * `turn/start` input: the prompt text plus the newest user message's attached
 * images as `localImage` items (a downscaled copy when the original is too big).
 */
export async function codexTurnInput(text: string, messages: CanonicalMessage[]): Promise<Array<Record<string, unknown>>> {
  const images: Array<Record<string, unknown>> = [];
  for (const media of latestUserImages(messages)) {
    const file = await prepareImageFile(media.path, media.mimeType);
    if (file) images.push({ type: "localImage", path: file.path });
  }
  const fullText = images.length > 0 ? `${text}\n\n${inlineImagesNote(images.length)}` : text;
  return [{ type: "text", text: fullText }, ...images];
}

/**
 * Codex's policy for an approval plan:
 *  - Unrestricted (the default): full access, no sandbox, no prompts.
 *  - Auto review with Codex's own reviewer: its default preset, on-request +
 *    workspace-write with `auto_review` answering (the same one Orca uses).
 *  - Manual approvals, or Auto review by teacode's reviewer: on-request +
 *    workspace-write, the asks coming to teacode (a card, or teacode's reviewer).
 */
export function codexThreadPolicy(plan: Pick<VendorApprovalPlan, "mode" | "ownReviewer">) {
  if (plan.mode === "unrestricted") {
    return { approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" } as const;
  }
  return {
    approvalPolicy: "on-request",
    sandbox: "workspace-write",
    approvalsReviewer: plan.mode === "auto" && plan.ownReviewer ? "auto_review" : "user",
  } as const;
}

/**
 * A sandboxed session's Codex: approvals never and its own sandbox off. It
 * runs whole inside srt, which is the boundary; Codex's Windows sandbox would
 * fight it (and is no boundary: see sandbox/vendor-host.ts).
 */
export const CODEX_SANDBOXED_THREAD_POLICY = { approvalPolicy: "never", sandbox: "danger-full-access", approvalsReviewer: "user" } as const;
export const CODEX_SANDBOXED_TURN_POLICY = { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } } as const;

/**
 * The same policy as `turn/start` overrides, so a mode change applies from
 * the next turn of a thread that is already open.
 */
export function codexTurnPolicy(plan: Pick<VendorApprovalPlan, "mode" | "ownReviewer">) {
  if (plan.mode === "unrestricted") return { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } } as const;
  return {
    approvalPolicy: "on-request",
    sandboxPolicy: { type: "workspaceWrite" },
    approvalsReviewer: plan.mode === "auto" && plan.ownReviewer ? "auto_review" : "user",
  } as const;
}

/** A Codex auto-review verdict as teacode's review mark (`item/autoApprovalReview/completed`). */
export function codexGuardianReview(params: Record<string, unknown>): { itemId: string | null; review: ToolReview } | null {
  const review = (params.review ?? {}) as { status?: string; rationale?: string | null; riskLevel?: string | null };
  const decision = review.status === "approved" ? "allow" : review.status === "denied" ? "deny" : review.status === "timedOut" ? "ask" : null;
  if (!decision) return null;
  const started = Number(params.startedAtMs);
  const done = Number(params.completedAtMs);
  return {
    itemId: typeof params.targetItemId === "string" ? params.targetItemId : null,
    review: {
      by: "codex",
      decision,
      ...(review.rationale ? { reason: review.rationale.replace(/\s+/g, " ").trim().slice(0, 240) } : {}),
      ...(Number.isFinite(started) && Number.isFinite(done) && done >= started ? { ms: done - started } : {}),
    },
  };
}

interface CodexModelRow {
  id?: string;
  model?: string;
  displayName?: string;
  description?: string;
  isDefault?: boolean;
  hidden?: boolean;
  defaultReasoningEffort?: string;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
}

export interface CodexProbeResult {
  models: ModelInfo[];
  signedIn: boolean;
  account?: { email?: string; plan?: string };
  usageLimits: UsageLimit[];
  version?: string;
}

/** TeaCode level -> Codex effort id, per model. */
const effortMaps = new Map<string, Map<ReasoningLevel, string>>();

export function codexModelsFromRows(spec: ProviderSpec, rows: CodexModelRow[]): ModelInfo[] {
  const visible = rows.filter((r) => !r.hidden && (r.model || r.id));
  visible.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  return visible.map((r) => {
    const id = (r.model || r.id)!;
    const map = new Map<ReasoningLevel, string>();
    for (const e of r.supportedReasoningEfforts ?? []) {
      if (!e.reasoningEffort) continue;
      const lvl = reasoningFromVendor(e.reasoningEffort);
      if (lvl && !map.has(lvl)) map.set(lvl, e.reasoningEffort);
    }
    effortMaps.set(id, map);
    const levels = REASONING_ORDER.filter((l) => map.has(l));
    const def = r.defaultReasoningEffort ? reasoningFromVendor(r.defaultReasoningEffort) : null;
    return {
      id,
      provider: spec.id,
      transport: "codex-app-server" as const,
      displayName: r.displayName || id,
      agentAlias: spec.agentAlias,
      contextWindow: spec.contextWindow ?? 272_000,
      supportsReasoning: levels.length > 0,
      defaultReasoning: def && map.has(def) ? def : levels.includes("medium") ? "medium" : (levels[0] ?? "none"),
      supportedReasoningLevels: levels,
      supportsPromptCache: true,
      inputModalities: inferModelModalities({ id, provider: "openai", transport: "codex-app-server", agentAlias: "GPT" }),
      description: r.description,
    };
  });
}

/** Maps Codex rate-limit windows onto TeaCode usage bars. */
export function codexUsageLimits(rateLimits: Record<string, unknown> | undefined): UsageLimit[] {
  if (!rateLimits) return [];
  const out: UsageLimit[] = [];
  for (const key of ["primary", "secondary"]) {
    const w = rateLimits[key] as { usedPercent?: number; windowDurationMins?: number; resetsAt?: number } | undefined;
    if (!w || typeof w.usedPercent !== "number") continue;
    const mins = w.windowDurationMins ?? 0;
    const label = Math.abs(mins - 300) <= 1 ? "5-hour" : Math.abs(mins - 10080) <= 1 ? "weekly" : mins ? `${Math.round(mins / 60)}-hour` : key;
    out.push({
      label: `Codex · ${label}`,
      remainingPercent: Math.max(0, Math.min(100, 100 - w.usedPercent)),
      resetsAt: typeof w.resetsAt === "number" ? new Date(w.resetsAt * 1000).toISOString() : undefined,
    });
  }
  return out;
}

interface CodexTurn {
  threadId: string;
  turnId?: string;
  queue: ChunkQueue;
  req: StreamRequest;
  cwd: string;
  cards: Map<string, CodexCard>;
  limits: UsageLimit[];
  usage: CodexTurnUsage;
  /** `last.totalTokens`: the context's size (Orca: "measures context, including after compaction"). */
  contextTokens?: number;
  contextWindow?: number;
  /** A `thread/compact/start` we asked for, so its compaction is "manual". */
  compacting?: boolean;
  /** A compaction already reported (item/completed and the legacy thread/compacted both arrive). */
  compacted?: boolean;
  planId?: string;
  errored: boolean;
  /** Set once the turn is interrupted (stop, or a message sent now). */
  interrupted?: boolean;
}

interface CodexCard {
  name: string;
  title: string;
  status: "running" | "completed" | "failed" | "interrupted";
  command?: string;
  path?: string;
  output?: string;
  exitCode?: number | null;
  diff?: { diff: string; addedLines: number; removedLines: number };
  /** Codex auto-review's verdict on it. */
  review?: ToolReview;
}

function cmdText(command: unknown): string | undefined {
  if (typeof command === "string") return command;
  if (Array.isArray(command)) return command.map(String).join(" ");
  return undefined;
}

/** Describes a Codex thread item as a tool card (null for items that aren't tools). */
export function codexItemCard(item: Record<string, unknown>, cwd: string, prev?: CodexCard): CodexCard | null {
  const type = String(item.type ?? "");
  const rawStatus = String(item.status ?? "inProgress");
  const status: CodexCard["status"] = rawStatus === "inProgress" ? "running" : rawStatus === "completed" ? "completed" : "failed";
  if (type === "commandExecution") {
    const command = cmdText(item.command) ?? prev?.command ?? "";
    const exitCode = typeof item.exitCode === "number" ? item.exitCode : prev?.exitCode;
    const actions = Array.isArray(item.commandActions) ? (item.commandActions as Array<{ type?: string; path?: string; query?: string }>) : [];
    const action = actions[0];
    let name = "bash";
    let title = oneLine(command) || "Run command";
    if (action?.type === "read" && action.path) {
      name = "read";
      title = `Read ${action.path.split(/[\\/]/).slice(-2).join("/")}`;
    } else if ((action?.type === "search" || action?.type === "listFiles") && actions.length === 1) {
      name = "search";
      title = action.type === "search" ? `Search ${oneLine(action.query ?? "", 60)}` : `List ${action.path ?? "files"}`;
    }
    return {
      name,
      title,
      status: exitCode !== undefined && exitCode !== null && exitCode !== 0 ? "failed" : status,
      command,
      output: typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : prev?.output,
      exitCode,
    };
  }
  if (type === "fileChange") {
    const changes = Array.isArray(item.changes) ? (item.changes as Array<{ path?: string; diff?: string; kind?: { type?: string } }>) : [];
    if (changes.length === 0 && prev) return { ...prev, status };
    const diffs = changes.map((c) => {
      const kind = c.kind?.type ?? "update";
      const text = c.diff ?? "";
      if (kind === "add") return buildDiff("", text);
      if (kind === "delete") return buildDiff(text, "");
      return { diff: text, ...countDiffLines(text) };
    });
    const first = changes[0]?.path;
    const path = first ? (isAbsolute(first) ? first : resolve(cwd, first)) : prev?.path;
    const short = path ? path.split(/[\\/]/).slice(-2).join("/") : "files";
    return {
      name: "edit",
      title: changes.length > 1 ? `Edit ${changes.length} files` : `Edit ${short}`,
      status,
      path,
      diff: {
        diff: diffs.map((d) => d.diff).join("\n"),
        addedLines: diffs.reduce((n, d) => n + d.addedLines, 0),
        removedLines: diffs.reduce((n, d) => n + d.removedLines, 0),
      },
    };
  }
  if (type === "mcpToolCall") {
    const server = String(item.server ?? "");
    const tool = String(item.tool ?? "tool");
    if (server === "teacode" || isTeacodeBashTool(`${server}__${tool}`)) return null;
    const error = (item.error as { message?: string } | undefined)?.message;
    return { name: tool, title: `${server} · ${tool}`, status: error ? "failed" : status, output: error };
  }
  if (type === "webSearch") {
    const query = String(item.query ?? (item.action as { query?: string } | undefined)?.query ?? "");
    return { name: "fetch", title: `Search the web: ${oneLine(query, 60)}`, status: item.action ? "completed" : status };
  }
  return null;
}

/** Unique across servers: a thread is only carried on by the process (generation) that opened it. */
let serverGenerations = 0;

/** How a sandboxed session's app-server runs (inside its sandbox), and answers Codex's sign-in refreshes. */
export interface CodexServerLaunch {
  launch: CodexSandboxLaunch;
  cwd: string;
  /** Codex's `account/chatgptAuthTokens/refresh`: the sign-in it is to use now (sentinels). */
  refreshAuth: (params: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onExit: () => void;
}

/** One `codex app-server` process; threads are multiplexed by id. */
class CodexServer {
  private peer: JsonRpcPeer | null = null;
  private starting: Promise<void> | null = null;
  generation = 0;
  version?: string;
  readonly turns = new Map<string, CodexTurn>();
  /** Each thread's total usage as last heard, which its next turn starts from. */
  readonly threadTotals = new Map<string, CodexTokens>();
  lastLimits: UsageLimit[] = [];

  constructor(
    private readonly spec: ProviderSpec,
    private binaryPath: string,
    private readonly permissions: PermissionBroker,
    /** A sandboxed session's: the process runs inside its sandbox. */
    readonly sandboxed: CodexServerLaunch | null = null,
  ) {}

  get alive(): boolean {
    return this.peer?.isAlive ?? false;
  }

  setBinary(path: string): void {
    if (path !== this.binaryPath) {
      this.stop();
      this.binaryPath = path;
    }
  }

  async start(): Promise<void> {
    if (this.peer?.isAlive) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      this.generation = ++serverGenerations;
      const sbx = this.sandboxed;
      const peer = new JsonRpcPeer({
        argv: [sbx ? sbx.launch.binaryPath : this.binaryPath, "app-server"],
        cwd: sbx ? sbx.cwd : resolveCwd(undefined),
        // Sandboxed: only the sandbox's environment (no daemon variables, no sign-in).
        ...(sbx ? { env: sbx.launch.env, spawn: (a: string[], o: { cwd?: string; env: Record<string, string> }) => sbx.launch.spawn(a, o) } : {}),
        includeJsonrpcField: false,
        onNotification: (method, params) => this.onNotification(method, params),
        onRequest: (method, params) => this.onRequest(method, params),
        onExit: (_code, stderr) => {
          if (this.peer === peer) this.peer = null;
          for (const turn of this.turns.values()) {
            turn.queue.push({ type: "error", message: `Codex stopped unexpectedly${stderr ? `: ${lastLines(stderr, 6)}` : ""}` });
            turn.queue.close();
          }
          this.turns.clear();
          sbx?.onExit();
        },
      });
      this.peer = peer;
      try {
        const init = await peer.request(
          "initialize",
          { clientInfo: { name: "teacode", title: "TeaCode", version: "0.1.0" }, capabilities: { experimentalApi: true } },
          60_000,
        );
        const ua = typeof init.userAgent === "string" ? init.userAgent : "";
        this.version = ua.match(/\d+\.\d+\.\d+[\w.-]*/)?.[0];
        peer.notify("initialized");
      } catch (err) {
        peer.kill();
        this.peer = null;
        throw new Error(`Codex did not start its app-server: ${err instanceof Error ? err.message : String(err)}${peer.stderr ? `\n${lastLines(peer.stderr, 6)}` : ""}`);
      }
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    await this.start();
    return this.peer!.request(method, params, timeoutMs);
  }

  async probe(): Promise<CodexProbeResult> {
    await this.start();
    const account = await this.request("account/read", { refreshToken: false }).catch(() => ({}) as Record<string, unknown>);
    const acct = account.account as { type?: string; email?: string; planType?: string } | null | undefined;
    const signedIn = Boolean(acct) || account.requiresOpenaiAuth === false;
    const rows: CodexModelRow[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 10; page++) {
      const res = await this.request("model/list", { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
      rows.push(...((res.data as CodexModelRow[]) ?? []));
      cursor = res.nextCursor as string | null | undefined;
      if (!cursor) break;
    }
    let usageLimits: UsageLimit[] = [];
    if (signedIn && acct?.type !== "apiKey") {
      const limits = await this.request("account/rateLimits/read", {}, 15_000).catch(() => ({}) as Record<string, unknown>);
      usageLimits = codexUsageLimits(limits.rateLimits as Record<string, unknown> | undefined);
      if (usageLimits.length > 0) this.lastLimits = usageLimits;
    }
    return {
      models: codexModelsFromRows(this.spec, rows),
      signedIn,
      account: acct ? { email: acct.email, plan: acct.planType } : undefined,
      usageLimits,
      version: this.version,
    };
  }

  stop(): void {
    this.peer?.kill();
    this.peer = null;
  }

  private emitCard(turn: CodexTurn, id: string, card: CodexCard): void {
    turn.queue.push({
      type: "external_tool_update",
      id,
      name: card.name,
      title: card.title,
      status: card.status,
      command: card.command,
      path: card.path,
      output: card.output,
      exitCode:
        card.status === "running" || card.status === "interrupted" ? undefined : (card.exitCode ?? (card.status === "failed" ? 1 : 0)),
      diff: card.diff?.diff,
      addedLines: card.diff?.addedLines,
      removedLines: card.diff?.removedLines,
      ...(card.review ? { review: card.review } : {}),
    });
  }

  private onNotification(method: string, params: Record<string, unknown>): void {
    if (method === "account/rateLimits/updated") {
      const limits = codexUsageLimits(params.rateLimits as Record<string, unknown> | undefined);
      if (limits.length > 0) this.lastLimits = limits;
      for (const t of this.turns.values()) t.limits = limits;
      return;
    }
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const turn = this.turns.get(threadId);
    if (method === "thread/tokenUsage/updated") {
      // Also between turns: a resumed thread says where it left off.
      const total = codexTokens((params.tokenUsage as { total?: unknown } | undefined)?.total);
      if (total) this.threadTotals.set(threadId, total);
    }
    if (!turn) return;

    switch (method) {
      case "turn/started": {
        const id = (params.turn as { id?: string } | undefined)?.id;
        if (id) turn.turnId = id;
        break;
      }
      case "item/agentMessage/delta":
        if (typeof params.delta === "string") turn.queue.push({ type: "text_delta", delta: params.delta });
        break;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        if (typeof params.delta === "string") turn.queue.push({ type: "thinking_delta", delta: params.delta });
        break;
      case "item/reasoning/summaryPartAdded":
        turn.queue.push({ type: "thinking_delta", delta: "\n\n" });
        break;
      case "item/started":
      case "item/completed": {
        const item = (params.item ?? {}) as Record<string, unknown>;
        if (item.type === "contextCompaction") {
          if (method === "item/completed") this.compacted(turn);
          break;
        }
        // Each agent message is a reply of its own: the next one (after its tools) doesn't run on.
        if (item.type === "agentMessage") {
          if (method === "item/completed") turn.queue.push({ type: "text_break" });
          break;
        }
        const id = String(item.id ?? "");
        if (!id) break;
        if (item.type === "plan" && typeof item.text === "string") {
          turn.planId ??= `${threadId}-plan-${id}`;
          turn.queue.push({
            type: "external_tool_update",
            id: turn.planId,
            name: "plan",
            title: "Plan",
            status: method === "item/completed" ? "completed" : "running",
            output: item.text,
            exitCode: method === "item/completed" ? 0 : undefined,
          });
          break;
        }
        const card = codexItemCard(item, turn.cwd, turn.cards.get(id));
        if (!card) break;
        if (turn.interrupted && card.status === "failed") {
          // Killed by the interrupt: keep what it printed, but no exit code.
          card.status = "interrupted";
          card.exitCode = undefined;
        }
        turn.cards.set(id, card);
        this.emitCard(turn, id, card);
        break;
      }
      case "item/autoApprovalReview/completed": {
        // Codex's own reviewer decided: a review mark on the card it was about.
        const verdict = codexGuardianReview(params);
        if (!verdict?.itemId) break;
        const card = turn.cards.get(verdict.itemId);
        if (!card) break;
        card.review = verdict.review;
        this.emitCard(turn, verdict.itemId, card);
        break;
      }
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta": {
        const id = String(params.itemId ?? "");
        const card = turn.cards.get(id);
        if (!card || typeof params.delta !== "string") break;
        card.output = (card.output ?? "") + params.delta;
        this.emitCard(turn, id, card);
        break;
      }
      case "turn/plan/updated": {
        const plan = Array.isArray(params.plan) ? (params.plan as Array<{ step?: string; status?: string }>) : [];
        if (plan.length === 0) break;
        const done = plan.filter((p) => p.status === "completed").length;
        turn.planId ??= `${threadId}-plan-${turn.turnId ?? "t"}`;
        turn.queue.push({
          type: "external_tool_update",
          id: turn.planId,
          name: "plan",
          title: `Plan · ${done}/${plan.length} done`,
          status: done === plan.length ? "completed" : "running",
          output: plan
            .map((p) => `- ${p.status === "completed" ? "[x]" : p.status === "inProgress" || p.status === "in_progress" ? "[~]" : "[ ]"} ${p.step ?? ""}`)
            .join("\n"),
          exitCode: done === plan.length ? 0 : undefined,
        });
        break;
      }
      case "thread/compacted":
        this.compacted(turn);
        break;
      case "thread/tokenUsage/updated": {
        const tu = params.tokenUsage as { last?: Record<string, number>; total?: Record<string, number>; modelContextWindow?: number } | undefined;
        const usage = tu?.last;
        if (typeof usage?.totalTokens === "number" && usage.totalTokens > 0) turn.contextTokens = usage.totalTokens;
        if (typeof tu?.modelContextWindow === "number" && tu.modelContextWindow > 0) turn.contextWindow = tu.modelContextWindow;
        const total = codexTokens(tu?.total);
        // An earlier turn's figures, after a resume: where this one starts.
        const earlier = typeof params.turnId === "string" && params.turnId !== turn.turnId;
        if (tu && !(earlier && total && turn.usage.startFrom(total))) turn.usage.add(tu);
        break;
      }
      case "error": {
        if (params.willRetry) break;
        const err = (params.error ?? {}) as { message?: string; codexErrorInfo?: unknown };
        const info = err.codexErrorInfo;
        const unauthorized =
          info === "unauthorized" ||
          (info && typeof info === "object" && JSON.stringify(info).includes("401"));
        turn.errored = true;
        turn.queue.push({
          type: "error",
          message: unauthorized
            ? "Codex needs you to sign in. Use the setup card above the composer."
            : (err.message ?? "Codex reported an error."),
        });
        break;
      }
      case "turn/completed": {
        const t = (params.turn ?? {}) as { status?: string; error?: { message?: string } | null };
        this.finishTurn(turn, t.status ?? "completed", t.error?.message);
        break;
      }
    }
  }

  private compacted(turn: CodexTurn): void {
    if (turn.compacted) return;
    turn.compacted = true;
    turn.queue.push({ type: "compaction", trigger: turn.compacting ? "manual" : "auto", preTokens: turn.contextTokens });
    turn.contextTokens = undefined;
  }

  private finishTurn(turn: CodexTurn, status: string, error?: string): void {
    for (const [id, card] of turn.cards) {
      if (card.status === "running") {
        card.status = status === "completed" ? "completed" : status === "interrupted" || turn.interrupted ? "interrupted" : "failed";
        this.emitCard(turn, id, card);
      }
    }
    const u = turn.usage.spent;
    const totalIn = u ? u.input + u.cached + u.written : 0;
    turn.queue.push({
      type: "usage",
      cacheStats: {
        inputTokens: u?.input ?? 0,
        outputTokens: u?.output ?? 0,
        cacheReadTokens: u?.cached ?? 0,
        cacheWriteTokens: u?.written ?? 0,
        cacheHitRate: u && totalIn > 0 ? u.cached / totalIn : 0,
        ...(u?.reasoning ? { reasoningTokens: u.reasoning } : {}),
        ...(u ? { wholeTurn: true } : {}),
      },
      usageLimits: turn.limits.length > 0 ? turn.limits : this.lastLimits.length > 0 ? this.lastLimits : undefined,
      contextTokens: turn.contextTokens,
      contextWindow: turn.contextWindow,
    });
    if (status === "failed" && !turn.errored) turn.queue.push({ type: "error", message: error ?? "Codex could not finish the turn." });
    turn.queue.push({ type: "done", stopReason: status });
    turn.queue.close();
    this.turns.delete(turn.threadId);
  }

  private async onRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    const threadId = typeof params.threadId === "string" ? params.threadId : "";
    const turn = this.turns.get(threadId);
    if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
      if (!turn) return { decision: "cancel" };
      const isCommand = method.startsWith("item/commandExecution");
      const available = Array.isArray(params.availableDecisions)
        ? (params.availableDecisions as unknown[]).filter((d): d is string => typeof d === "string")
        : ["accept", "acceptForSession", "decline", "cancel"];
      const options: PermissionOption[] = [];
      if (available.includes("accept")) options.push({ optionId: "accept", name: "Allow", kind: "allow_once" });
      if (available.includes("acceptForSession")) options.push({ optionId: "acceptForSession", name: "Allow for this session", kind: "allow_always" });
      if (available.includes("decline")) options.push({ optionId: "decline", name: "Deny", kind: "reject_once" });
      if (options.length === 0) options.push({ optionId: "accept", name: "Allow", kind: "allow_once" }, { optionId: "decline", name: "Deny", kind: "reject_once" });
      const itemId = String(params.itemId ?? "");
      const card = turn.cards.get(itemId);
      const reason = typeof params.reason === "string" ? params.reason : undefined;
      const command = cmdText(params.command) ?? card?.command;
      const chosen = await this.permissions.ask(
        {
          sessionId: turn.req.sessionId ?? "",
          subagentId: turn.req.subagentId,
          providerId: this.spec.id,
          toolCallId: itemId || undefined,
          title: reason ?? (isCommand ? `Run ${oneLine(command ?? "command", 70)}` : card?.title ?? "Apply file changes"),
          kind: isCommand ? "execute" : "edit",
          command: isCommand ? command : undefined,
          path: card?.path,
          diff: card?.diff?.diff,
          options,
        },
        turn.req.signal,
      );
      return { decision: chosen ?? "cancel" };
    }
    if (method === "account/chatgptAuthTokens/refresh") {
      // Only a sandboxed server is signed in by teacode (with sentinels); the user's own refreshes itself.
      if (!this.sandboxed) throw new RpcError("TeaCode holds no ChatGPT sign-in for this Codex", -32000);
      return this.sandboxed.refreshAuth(params);
    }
    if (method === "item/permissions/requestApproval") {
      return { permissions: {}, scope: "turn" };
    }
    if (method === "mcpServer/elicitation/request") {
      // TeaCode's own MCP server is trusted; anything else is declined rather than silently approved.
      const meta = JSON.stringify(params._meta ?? params);
      return meta.includes("teacode") ? { action: "accept", content: null, _meta: null } : { action: "decline", content: null, _meta: null };
    }
    if (method === "item/tool/requestUserInput") {
      return { answers: {} };
    }
    if (method === "applyPatchApproval" || method === "execCommandApproval") {
      return { decision: "abort" };
    }
    throw new RpcError(`TeaCode does not implement ${method}`, -32000);
  }
}

export interface CodexBinarySource {
  binaryFor(providerId: string): string;
}

/** `ModelProviderAdapter` for Codex via `codex app-server`. */
export class CodexAppServerAdapter implements ModelProviderAdapter {
  private server: CodexServer | null = null;
  /** `surface`: the session surface the thread was told to write for (see surfaceKey). */
  private readonly threads = new Map<string, { threadId: string; generation: number; surface: string; server: CodexServer; tokenFile?: string }>();
  /** Sandboxed sessions' app-servers (each inside its session's sandbox), by session id. */
  private readonly sandboxServers = new Map<string, { server: CodexServer; key: string; active: CodexSandboxLaunch[]; lastForcedRefresh: number }>();
  private daemonHttpUrl?: string;
  private daemonToken?: string;
  private sandboxHook: CodexSandboxHook | null = null;

  constructor(
    private readonly spec: ProviderSpec,
    private readonly binaries: CodexBinarySource,
    private readonly permissions: PermissionBroker,
    private readonly bindings: NativeSessionBindings,
  ) {}

  setDaemonHttpUrl(url: string, token?: string): void {
    this.daemonHttpUrl = url;
    this.daemonToken = token;
  }

  /** Who says whether a session is sandboxed and how Codex runs in it there (sandbox/vendor-host.ts). */
  setSandbox(hook: CodexSandboxHook | null): void {
    this.sandboxHook = hook;
  }

  private get srv(): CodexServer {
    const bin = this.binaries.binaryFor(this.spec.id);
    if (!this.server) this.server = new CodexServer(this.spec, bin, this.permissions);
    else this.server.setBinary(bin);
    return this.server;
  }

  probe(): Promise<CodexProbeResult> {
    return this.srv.probe();
  }

  getUsageLimits(): UsageLimit[] {
    return this.server ? [...this.server.lastLimits] : [];
  }

  /** The account's limits, credits and usage resets. */
  readUsage(): Promise<Record<string, unknown>> {
    return this.srv.request("account/rateLimits/read", {}, 20_000);
  }

  /** Spends a usage reset; the same key never spends two. */
  async consumeUsageReset(idempotencyKey: string, creditId?: string): Promise<UsageResetOutcome> {
    const res = await this.srv.request("account/rateLimitResetCredit/consume", { idempotencyKey, ...(creditId ? { creditId } : {}) }, 45_000);
    return UsageResetOutcomeSchema.parse(res.outcome);
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const queue = new ChunkQueue();
    const run = this.runTurn(req, queue).catch((err: unknown) => {
      queue.push({ type: "error", message: err instanceof Error ? err.message : String(err) });
      queue.close();
    });
    yield* queue.drain();
    await run;
  }

  private threadConfig(req: StreamRequest, sandbox: CodexSandboxLaunch | null = null, tokenFile?: string): Record<string, unknown> {
    if (sandbox && !tokenFile) return {};
    const mcp = teacodeMcpServer(this.daemonHttpUrl, req, sandbox ? undefined : this.daemonToken, tokenFile);
    if (!mcp) return {};
    // Sandboxed: the server runs inside the sandbox too, from files it can read, through srt's proxy.
    const command = sandbox?.mcpCommand ?? { command: mcp.command, args: mcp.args };
    const config: Record<string, unknown> = {
      [`mcp_servers.${mcp.name}.command`]: command.command,
      [`mcp_servers.${mcp.name}.args`]: command.args,
      [`mcp_servers.${mcp.name}.env`]: mcp.env,
      // Codex gives up on an MCP call after 60s by default, but a `bash` call
      // waits as long as its command does (yield 0, an unanswered `tc ask`, `tc wait`).
      [`mcp_servers.${mcp.name}.tool_timeout_sec`]: 86_400,
    };
    if (sandbox) {
      config[`mcp_servers.${mcp.name}.env_vars`] = [...CODEX_MCP_ENV_VARS];
      // Its CODEX_HOME is the session's own: none of the user's servers to turn off.
      return config;
    }
    // Codex would also start its own config.toml servers, which teacode already
    // serves it through the teacode server: off here, so /mcp is the one switch.
    // (`enabled` is a codex McpServerConfig field; only names that exist there,
    // since an override for an unknown server is an invalid config.)
    for (const name of codexImportedServerNames()) {
      if (name !== mcp.name) config[`mcp_servers.${name}.enabled`] = false;
    }
    return config;
  }

  /**
   * The thread for `key`: the live one, a resumed or forked one, or a new one.
   * `toldSurface`: the session surface its instructions (or a note since) were
   * written for, as `surfaceKey` gives it (see surfaceChangeNote).
   */
  private async openThread(
    server: CodexServer,
    req: StreamRequest,
    key: string,
    sandbox: CodexSandboxLaunch | null = null,
  ): Promise<{ threadId: string; fresh: boolean; toldSurface: string }> {
    const known = this.threads.get(key);
    const cwd = resolveCwd(req.cwd);
    const binding = (threadId: string, surface: string) => ({ providerId: this.spec.id, vendorSessionId: threadId, cwd, ...(surface ? { surface } : {}) });
    if (known && known.server === server && known.generation === server.generation) {
      // This turn's token goes in the file the thread's MCP server re-reads.
      if (sandbox && known.tokenFile) sandbox.bindTokenFile(known.tokenFile);
      // turn/start carries the new folder; remember it for resumes after a restart.
      const bound = this.bindings.get(key, this.spec.id);
      if (bound && bound.vendorSessionId === known.threadId && !sameCwd(bound.cwd ?? cwd, cwd)) {
        this.bindings.set(key, binding(known.threadId, known.surface));
      }
      return { threadId: known.threadId, fresh: false, toldSurface: known.surface };
    }
    await server.start();
    // Sandboxed: the thread's MCP server reads this turn's token from its own file.
    const tokenFile = sandbox && req.role !== "licensing" && this.daemonHttpUrl && req.sessionId ? sandbox.bindTokenFile() : undefined;
    const config = this.threadConfig(req, sandbox, tokenFile);
    const policy = sandbox ? CODEX_SANDBOXED_THREAD_POLICY : codexThreadPolicy(await this.permissions.vendorPlan(req.sessionId ?? "", this.spec.id));
    const remember = (threadId: string, surface: string) => this.threads.set(key, { threadId, generation: server.generation, surface, server, ...(tokenFile ? { tokenFile } : {}) });
    // The instructions for the session's surface now. A thread that carries on
    // gets them as config (Codex's own compaction rebuilds its context with
    // them); its history keeps the ones it started with.
    // `developerInstructions` add to Codex's own instructions (`baseInstructions` would replace them):
    // stock mode, memory, prose, the Discord surface.
    const developerInstructions = vendorInstructionsFor(req);
    let bound = this.bindings.get(key, this.spec.id);
    if (bound?.forkOf) {
      // A forked teacode session's first turn: Codex copies the source thread
      // through the last turn it had finished when the session was forked.
      try {
        const threadId = await this.forkThread(server, req, bound, cwd, config, developerInstructions, policy);
        const told = bound.surface ?? "";
        remember(threadId, told);
        this.bindings.set(key, binding(threadId, told));
        return { threadId, fresh: false, toldSurface: told };
      } catch {
        // Can't fork it (gone, too old, or the source moved on): replay the transcript.
        this.bindings.delete(key);
        bound = undefined;
      }
    }
    if (bound) {
      try {
        const res = await server.request("thread/resume", { threadId: bound.vendorSessionId, cwd, ...policy, config, developerInstructions, excludeTurns: true }, 60_000);
        const threadId = (res.thread as { id?: string } | undefined)?.id ?? bound.vendorSessionId;
        const told = bound.surface ?? "";
        remember(threadId, told);
        if (!sameCwd(bound.cwd ?? cwd, cwd)) this.bindings.set(key, binding(threadId, told));
        return { threadId, fresh: false, toldSurface: told };
      } catch {
        // No rollout for that thread any more: start fresh with the transcript.
      }
    }
    const res = await server.request(
      "thread/start",
      { cwd, ...policy, config, developerInstructions, ...(req.model.id !== "default" ? { model: req.model.id } : {}) },
      60_000,
    );
    const threadId = (res.thread as { id?: string } | undefined)?.id;
    if (!threadId) throw new Error("Codex returned no thread id");
    const surface = surfaceKey(req.surface);
    remember(threadId, surface);
    this.bindings.set(key, binding(threadId, surface));
    return { threadId, fresh: true, toldSurface: surface };
  }

  /** The thread was told (in a turn's input) to write for the session's surface now: tell it once. */
  private markToldSurface(key: string, threadId: string, req: StreamRequest): void {
    const surface = surfaceKey(req.surface);
    const known = this.threads.get(key);
    if (known?.threadId === threadId) known.surface = surface;
    const bound = this.bindings.get(key, this.spec.id);
    if (bound?.vendorSessionId === threadId) {
      const { updatedAt: _updatedAt, surface: _surface, ...rest } = bound;
      this.bindings.set(key, { ...rest, ...(surface ? { surface } : {}) });
    }
  }

  /**
   * `thread/fork` of `bound.forkOf` through the last turn finished by
   * `bound.forkedAt`, so turns the source ran after the teacode fork stay out.
   */
  private async forkThread(
    server: CodexServer,
    req: StreamRequest,
    bound: NativeSessionBinding,
    cwd: string,
    config: Record<string, unknown>,
    developerInstructions: string,
    policy: Record<string, unknown>,
  ): Promise<string> {
    const source = bound.forkOf!;
    const forkedAt = bound.forkedAt ? Date.parse(bound.forkedAt) / 1000 : Number.NaN;
    if (!Number.isFinite(forkedAt)) throw new Error("No fork time");
    // Newest first.
    const listed = await server.request("thread/turns/list", { threadId: source, limit: 50, itemsView: "notLoaded" }, 30_000);
    const turns = (Array.isArray(listed.data) ? listed.data : []) as Array<{ id?: string; status?: string; completedAt?: number | null }>;
    let lastTurnId: string | undefined;
    if (turns.length > 0) {
      const last = turns.find((t) => typeof t.id === "string" && t.status !== "inProgress" && typeof t.completedAt === "number" && t.completedAt <= forkedAt);
      if (!last) throw new Error("No turn finished before the fork");
      lastTurnId = last.id;
    }
    const res = await server.request(
      "thread/fork",
      {
        threadId: source,
        ...(lastTurnId ? { lastTurnId } : {}),
        cwd,
        ...policy,
        config,
        developerInstructions,
        excludeTurns: true,
      },
      60_000,
    );
    const threadId = (res.thread as { id?: string } | undefined)?.id;
    if (!threadId || threadId === source) throw new Error("Codex returned no forked thread id");
    return threadId;
  }

  /**
   * The app-server a turn runs on: the user's own (an unsandboxed session),
   * or the session's inside its sandbox, logged in with this turn's sign-in
   * sentinels. `done` ends the turn's claim (its sentinels die). Throws (the
   * turn fails with the reason) when the session is sandboxed and Codex can't
   * run there: never a fallback to running it outside.
   */
  private async serverFor(req: StreamRequest): Promise<{ server: CodexServer; sandbox: CodexSandboxLaunch | null; done: () => void }> {
    if (!this.sandboxHook || !req.sessionId) return { server: this.srv, sandbox: null, done: () => {} };
    const sessionId = req.sessionId;
    const res = await this.sandboxHook.codexLaunch(sessionId, this.binaries.binaryFor(this.spec.id));
    if (res === null) {
      // The session left the sandbox: its sandboxed app-server never carries on (nor its threads, outside).
      const stale = this.sandboxServers.get(sessionId);
      if (stale) {
        this.sandboxServers.delete(sessionId);
        stale.server.stop();
      }
      return { server: this.srv, sandbox: null, done: () => {} };
    }
    if (!res.ok) throw new Error(res.reason);
    const launch = res.launch;
    let owned = false;
    let entry = this.sandboxServers.get(sessionId);
    const done = () => {
      launch.endTurn();
      const e = this.sandboxServers.get(sessionId);
      if (e) e.active = e.active.filter((l) => l !== launch);
      if (!owned) launch.release();
    };
    try {
      await launch.refresh();
      // Its teacode tools call back with the session's own token, never the daemon's: none, no turn.
      if (req.role !== "licensing" && this.daemonHttpUrl && !launch.agentToken) throw new Error("it has no session token for teacode's tools");
      if (entry && (entry.key !== launch.key || !entry.server.alive) && entry.server.turns.size === 0) {
        // Started under another sandbox (or gone): a new one, inside this one.
        this.sandboxServers.delete(sessionId);
        entry.server.stop();
        entry = undefined;
      }
      if (!entry) {
        const server: CodexServer = new CodexServer(this.spec, launch.binaryPath, this.permissions, {
          launch,
          cwd: resolveCwd(req.cwd),
          refreshAuth: (params) => this.refreshSandboxAuth(sessionId, server, params),
          onExit: () => {
            if (this.sandboxServers.get(sessionId)?.server === server) this.sandboxServers.delete(sessionId);
            launch.release();
          },
        });
        entry = { server, key: launch.key, active: [], lastForcedRefresh: 0 };
        this.sandboxServers.set(sessionId, entry);
        owned = true;
      }
      entry.active.push(launch);
      await entry.server.start();
      // This turn's sign-in (the last turn's sentinels are dead or about to be).
      await entry.server.request("account/login/start", { ...launch.auth }, 30_000);
    } catch (err) {
      done();
      if (owned) entry?.server.stop();
      throw new Error(`Codex can't run in this sandboxed session: ${err instanceof Error ? err.message : String(err)}.`);
    }
    return { server: entry.server, sandbox: launch, done };
  }

  /** Codex's `account/chatgptAuthTokens/refresh` from a sandboxed server: renewed outside, answered with sentinels. */
  private async refreshSandboxAuth(sessionId: string, server: CodexServer, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const entry = this.sandboxServers.get(sessionId);
    const launch = entry?.server === server ? entry.active.at(-1) : undefined;
    if (!entry || !launch) throw new RpcError("No turn is running: no sign-in to give", -32000);
    // The API refused the token: have the user's Codex renew it (at most once a minute; Codex retries).
    const force = params.reason === "unauthorized" && Date.now() - entry.lastForcedRefresh > 60_000;
    if (force) entry.lastForcedRefresh = Date.now();
    await launch.refresh(force).catch((err: unknown) => {
      throw new RpcError(err instanceof Error ? err.message : String(err), -32000);
    });
    const auth = launch.auth;
    if (auth.type !== "chatgptAuthTokens") throw new RpcError("Codex is signed in with an API key", -32000);
    return { accessToken: auth.accessToken, chatgptAccountId: auth.chatgptAccountId, chatgptPlanType: auth.chatgptPlanType };
  }

  private async runTurn(req: StreamRequest, queue: ChunkQueue): Promise<void> {
    const key = `${req.sessionKey ?? "default"}:${req.role ?? "default"}`;
    // A sandboxed session's turn runs Codex inside its sandbox, never outside.
    const { server, sandbox, done } = await this.serverFor(req);
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      done();
    };
    try {
      await this.runTurnOn(server, sandbox, req, queue, key, finish);
    } catch (err) {
      finish();
      throw err;
    }
  }

  private async runTurnOn(
    server: CodexServer,
    sandbox: CodexSandboxLaunch | null,
    req: StreamRequest,
    queue: ChunkQueue,
    key: string,
    finish: () => void,
  ): Promise<void> {
    const { threadId, fresh, toldSurface } = await this.openThread(server, req, key, sandbox);
    // A thread that carries on already has what was injected between turns.
    const messages = fresh ? req.messages : withoutNativeDelivered(req.messages);
    const prompt = promptForTurn(messages, { fresh: fresh && req.messages.length > 1 });
    // A thread written for another surface keeps its developer instructions: the input says what changed.
    const surfaceNote = surfaceChangeNote(req, toldSurface);
    const input = await codexTurnInput(surfaceNote ? `${surfaceNote}\n\n${prompt}` : prompt, req.messages);
    if (server.turns.has(threadId)) throw new Error("Codex is still finishing the previous turn.");
    if (surfaceNote) this.markToldSurface(key, threadId, req);

    const turn: CodexTurn = {
      threadId,
      queue,
      req,
      cwd: resolveCwd(req.cwd),
      cards: new Map(),
      limits: [],
      usage: new CodexTurnUsage(server.threadTotals.get(threadId) ?? (fresh ? NO_TOKENS : undefined)),
      errored: false,
    };
    server.turns.set(threadId, turn);
    const onAbort = () => {
      turn.interrupted = true;
      if (turn.turnId) void server.request("turn/interrupt", { threadId, turnId: turn.turnId }, 10_000).catch(() => {});
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });
    queue.onClose(() => {
      req.signal?.removeEventListener("abort", onAbort);
      this.permissions.cancelSession(req.sessionId ?? "", req.subagentId);
      // The turn's sentinels die with it.
      finish();
    });

    const effort = req.model.supportsReasoning ? effortMaps.get(req.model.id)?.get(req.reasoning) : undefined;
    try {
      const res = await server.request(
        "turn/start",
        {
          threadId,
          clientUserMessageId: randomUUID(),
          input,
          // The thread's folder was fixed at thread/start; a session whose folder
          // changed since moves the thread along with it (this and later turns).
          cwd: resolveCwd(req.cwd),
          ...(req.model.id !== "default" ? { model: req.model.id } : {}),
          ...(effort ? { effort } : {}),
          ...(sandbox ? CODEX_SANDBOXED_TURN_POLICY : codexTurnPolicy(await this.permissions.vendorPlan(req.sessionId ?? "", this.spec.id))),
        },
        60_000,
      );
      const id = (res.turn as { id?: string } | undefined)?.id;
      if (id) turn.turnId = id;
      if (req.signal?.aborted) onAbort();
    } catch (err) {
      server.turns.delete(threadId);
      this.threads.delete(key);
      throw err;
    }
  }

  /**
   * Codex app-server accepts input mid-turn via `turn/steer`, pinned to the
   * running turn id so a late steer can't land in the next turn by mistake.
   */
  async steer(req: SteerRequest): Promise<boolean> {
    const known = this.threads.get(`${req.sessionKey}:${req.role ?? "default"}`);
    const server = known?.server;
    if (!known || !server || known.generation !== server.generation) return false;
    const turn = server.turns.get(known.threadId);
    if (!turn?.turnId) return false;
    try {
      await server.request(
        "turn/steer",
        {
          threadId: known.threadId,
          clientUserMessageId: randomUUID(),
          input: [{ type: "text", text: req.text }],
          expectedTurnId: turn.turnId,
        },
        15_000,
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Between turns, Codex app-server adds raw Responses API items to a thread's
   * model-visible history via `thread/inject_items` without running a turn.
   * Only into a thread this server has open and that isn't mid-turn.
   */
  async inject(req: SteerRequest): Promise<boolean> {
    const known = this.threads.get(`${req.sessionKey}:${req.role ?? "default"}`);
    const server = known?.server;
    if (!known || !server || known.generation !== server.generation || server.turns.has(known.threadId)) return false;
    try {
      await server.request(
        "thread/inject_items",
        {
          threadId: known.threadId,
          items: [{ type: "message", role: "user", content: [{ type: "input_text", text: req.text }] }],
        },
        15_000,
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Codex's own compaction (`thread/compact/start`). It runs as a turn on the
   * thread, and takes no instructions.
   */
  async *compact(req: StreamRequest): AsyncIterable<StreamChunk> {
    const key = `${req.sessionKey ?? "default"}:${req.role ?? "default"}`;
    if (!this.threads.has(key) && !this.bindings.get(key, this.spec.id)) {
      yield { type: "error", message: "Codex has no conversation to compact yet." };
      return;
    }
    const queue = new ChunkQueue();
    const run = (async () => {
      const { server, sandbox, done } = await this.serverFor(req);
      queue.onClose(done);
      const { threadId, fresh } = await this.openThread(server, req, key, sandbox);
      if (fresh) throw new Error("Codex has no conversation to compact yet.");
      if (server.turns.has(threadId)) throw new Error("Codex is still finishing the previous turn.");
      const turn: CodexTurn = {
        threadId,
        queue,
        req,
        cwd: resolveCwd(req.cwd),
        cards: new Map(),
        limits: [],
        usage: new CodexTurnUsage(server.threadTotals.get(threadId)),
        errored: false,
        compacting: true,
      };
      server.turns.set(threadId, turn);
      try {
        await server.request("thread/compact/start", { threadId }, 60_000);
      } catch (err) {
        server.turns.delete(threadId);
        throw err;
      }
    })().catch((err: unknown) => {
      queue.push({ type: "error", message: err instanceof Error ? err.message : String(err) });
      queue.close();
    });
    yield* queue.drain();
    await run;
  }

  forget(sessionKey: string): void {
    for (const key of [...this.threads.keys()]) {
      if (isSessionKeyOf(key, sessionKey)) this.threads.delete(key);
    }
    this.bindings.deleteSession(sessionKey);
  }

  shutdown(): void {
    this.server?.stop();
    for (const { server } of this.sandboxServers.values()) server.stop();
    this.sandboxServers.clear();
  }
}
