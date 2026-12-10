// Drives one real teacode session over the daemon's RPC API: send a message, wait for the agent to
// settle (turns finished, asks answered), and collect what the daemon recorded about it.
import { formatModelHandle } from "../../../packages/protocol/src/mentions.ts";
import type { DaemonEvent, RpcClient } from "./rpc.ts";

export interface ModelRef {
  provider: string;
  model: string;
  reasoning?: "none" | "low" | "medium" | "high" | "xhigh";
}

export interface Usage {
  steps: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Largest prompt of any turn's last call. */
  promptTokens: number;
  costUsd: number | null;
  ttftMs: number | null;
  decodeTps: number | null;
}

export interface Segment {
  startedAt: string;
  wallMs: number;
  /** Turn ids of the session's own (main) turns, in order. */
  turnIds: string[];
  /** Every turn of the segment, subagents included. */
  allTurnIds: string[];
  turns: number;
  usage: Usage;
  usageSource: "session" | "events" | "none";
  toolsStarted: number;
  toolErrors: number;
  asks: number;
  permissions: number;
  nudges: number;
  timedOut: boolean;
  /** A turn ended in a provider or peer error. */
  errors: string[];
  /** The `provider/id` each turn ran with (should all be the model asked for). */
  models: string[];
  finalMessage: string;
}

export interface SegmentOptions {
  wallCapMs: number;
  maxNudges: number;
  nudgeText: string;
  /** Don't nudge for a missing RESULT line (review turns). */
  noNudge?: boolean;
  /** Quiet period after the last turn ends before the segment counts as settled. */
  settleMs?: number;
  log?: (line: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const emptyUsage = (): Usage => ({
  steps: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
  promptTokens: 0, costUsd: null, ttftMs: null, decodeTps: null,
});

type Perf = Partial<Record<"steps" | "toolCalls" | "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "promptTokens" | "costUsd" | "ttftMs" | "decodeTps", number>>;

function addPerf(u: Usage, p: Perf | undefined, tps: number[]): void {
  if (!p) return;
  u.steps += p.steps ?? 0;
  u.toolCalls += p.toolCalls ?? 0;
  u.inputTokens += p.inputTokens ?? 0;
  u.outputTokens += p.outputTokens ?? 0;
  u.cacheReadTokens += p.cacheReadTokens ?? 0;
  u.cacheWriteTokens += p.cacheWriteTokens ?? 0;
  u.promptTokens = Math.max(u.promptTokens, p.promptTokens ?? 0);
  if (p.costUsd !== undefined) u.costUsd = (u.costUsd ?? 0) + p.costUsd;
  if (p.ttftMs !== undefined && u.ttftMs === null) u.ttftMs = p.ttftMs;
  if (p.decodeTps !== undefined) tps.push(p.decodeTps);
}

export const hasResultLine = (text: string): boolean => /^\W*RESULT:\s*(done|blocked)/im.test(text);

export class EvalSession {
  private constructor(
    readonly rpc: RpcClient,
    readonly id: string,
    private readonly model: ModelRef,
  ) {}

  static async create(rpc: RpcClient, opts: { cwd: string; title: string; model: ModelRef }): Promise<EvalSession> {
    const summary = await rpc.call<{ id: string }>("session.create", { cwd: opts.cwd, title: opts.title });
    await rpc.subscribe(summary.id);
    return new EvalSession(rpc, summary.id, opts.model);
  }

  /** The leading model handle that makes the daemon answer with this model (and effort). */
  private handle(): string {
    return formatModelHandle({ provider: this.model.provider, model: this.model.model, ...(this.model.reasoning ? { reasoning: this.model.reasoning } : {}) });
  }

  /**
   * Sends `text` (the first send of a session names the model with a leading handle) and waits until
   * the agent has settled. Answers asks and permission prompts itself, nudges a turn that ended
   * without a RESULT line, and stops the turn at the wall cap.
   */
  async send(text: string, opts: SegmentOptions, first: boolean): Promise<Segment> {
    const log = opts.log ?? (() => {});
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const settleMs = opts.settleMs ?? 2500;

    const active = new Set<string>();
    const mainTurns: string[] = [];
    const allTurns: string[] = [];
    const finishedEvents: DaemonEvent[] = [];
    const tools = new Map<string, { status?: string; exitCode?: number | null }>();
    let asks = 0;
    let permissions = 0;
    let lastTurnEvent = startedAtMs;
    let started = 0;
    const errors: string[] = [];
    const models = new Set<string>();

    const off = this.rpc.onEvent((e) => {
      if (e.sessionId !== this.id) return;
      switch (e.type) {
        case "turn.started":
          active.add(e.turnId);
          allTurns.push(e.turnId);
          if (e.model) models.add(String(e.model));
          if (!e.subagentId) mainTurns.push(e.turnId);
          started++;
          lastTurnEvent = Date.now();
          break;
        case "turn.finished":
          active.delete(e.turnId);
          finishedEvents.push(e);
          if (e.error) errors.push(String(e.error));
          lastTurnEvent = Date.now();
          break;
        case "tool.started":
        case "tool.finished":
          tools.set(e.tool.id, { status: e.tool.status, exitCode: e.tool.exitCode });
          break;
        case "ask.created":
          asks++;
          void this.rpc
            .call("ask.dismiss", { sessionId: this.id, askId: e.ask.id, reason: "Nobody is available to answer. Use your best judgement and carry on." })
            .catch((err) => log(`ask.dismiss failed: ${err}`));
          break;
        case "permission.requested": {
          permissions++;
          const allow = (e.request.options as Array<{ optionId: string; kind: string }>).find((o) => o.kind === "allow_once") ?? e.request.options[0];
          void this.rpc.call("permission.respond", { requestId: e.request.requestId, optionId: allow?.optionId ?? null }).catch(() => {});
          break;
        }
      }
    });

    let nudges = 0;
    let timedOut = false;
    try {
      let toSend = first ? `${this.handle()} ${text}` : text;
      for (;;) {
        const before = started;
        await this.rpc.call("chat.send", { sessionId: this.id, text: toSend });
        // Wait for it to start, run, and settle.
        const noStartDeadline = Date.now() + 90_000;
        for (;;) {
          await sleep(1000);
          const now = Date.now();
          if (now - startedAtMs > opts.wallCapMs) {
            timedOut = true;
            log("wall cap reached: stopping the turn");
            await this.rpc.call("chat.stop", { sessionId: this.id }).catch(() => {});
            const grace = Date.now() + 45_000;
            while (active.size > 0 && Date.now() < grace) await sleep(500);
            break;
          }
          if (started === before) {
            if (now > noStartDeadline) {
              const s = await this.rpc.call<{ activeTurn?: boolean }>("session.get", { id: this.id });
              if (!s.activeTurn) {
                errors.push("the turn never started");
                break;
              }
              lastTurnEvent = now;
            }
            continue;
          }
          if (active.size === 0 && now - lastTurnEvent >= settleMs) {
            // Events can be lost across a reconnect: confirm with the daemon.
            const s = await this.rpc.call<{ activeTurn?: boolean }>("session.get", { id: this.id });
            if (!s.activeTurn) break;
            lastTurnEvent = now;
          }
        }
        const finalMessage = await this.lastAgentText(startedAt);
        const errored = errors.length > 0 || finishedEvents.some((f) => f.error);
        if (timedOut || errored || opts.noNudge || hasResultLine(finalMessage) || nudges >= opts.maxNudges) break;
        nudges++;
        log(`no RESULT line: nudging (${nudges}/${opts.maxNudges})`);
        toSend = opts.nudgeText;
      }
    } finally {
      off();
    }

    const detail = await this.rpc.call<SessionDetailLike>("session.get", { id: this.id });
    const usage = emptyUsage();
    const tps: number[] = [];
    let usageSource: Segment["usageSource"] = "none";
    const wanted = new Set(allTurns);
    const fromSession = [...detail.turns, ...detail.subagents.flatMap((s) => s.turns)].filter((t) => wanted.has(t.id));
    if (fromSession.length > 0 && fromSession.some((t) => t.perf)) {
      for (const t of fromSession) addPerf(usage, t.perf, tps);
      usageSource = "session";
    } else if (finishedEvents.length > 0) {
      for (const f of finishedEvents) addPerf(usage, f.perf, tps);
      usageSource = finishedEvents.some((f) => f.perf) ? "events" : "none";
    }
    if (tps.length) usage.decodeTps = Math.round((tps.reduce((a, b) => a + b, 0) / tps.length) * 10) / 10;

    // Final tool states from the daemon beat the last event we saw.
    for (const t of [...detail.tools, ...detail.subagents.flatMap((s) => s.tools)]) {
      if (tools.has(t.id)) tools.set(t.id, { status: t.status, exitCode: t.exitCode });
    }
    let toolErrors = 0;
    for (const t of tools.values()) {
      if (t.status === "failed" || (t.exitCode !== undefined && t.exitCode !== null && t.exitCode !== 0)) toolErrors++;
    }
    // Leave no shell of this task running into the next one.
    for (const [toolId, t] of tools) {
      if (t.status === "running" || t.status === "backgrounded") await this.rpc.call("tool.stop", { sessionId: this.id, toolId }).catch(() => {});
    }

    return {
      startedAt,
      wallMs: Date.now() - startedAtMs,
      turnIds: mainTurns,
      allTurnIds: allTurns,
      turns: mainTurns.length,
      usage,
      usageSource,
      toolsStarted: tools.size,
      toolErrors,
      asks,
      permissions,
      nudges,
      timedOut,
      errors,
      models: [...models],
      finalMessage: await this.lastAgentText(startedAt),
    };
  }

  /** The text of the last reply the main agent wrote since `sinceIso`. */
  async lastAgentText(sinceIso: string): Promise<string> {
    const d = await this.rpc.call<SessionDetailLike>("session.get", { id: this.id });
    const replies = d.sections.filter((s) => !s.subagentId && s.createdAt >= sinceIso).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    return replies.at(-1)?.content ?? "";
  }

  /** The whole session as the daemon holds it, for the audit trail. */
  async dump(): Promise<unknown> {
    return this.rpc.call("session.get", { id: this.id });
  }
}

interface SessionDetailLike {
  activeTurn?: boolean;
  turns: Array<{ id: string; perf?: Perf }>;
  subagents: Array<{ turns: Array<{ id: string; perf?: Perf }>; tools: ToolLike[] }>;
  tools: ToolLike[];
  sections: Array<{ content: string; createdAt: string; subagentId?: string }>;
}
interface ToolLike {
  id: string;
  status: string;
  exitCode?: number | null;
}
