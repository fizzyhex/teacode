import type { TurnPerf } from "@teacode/protocol";
import type { StreamChunk } from "../models/types.ts";
import type { SessionLogEntry } from "../storage/session-store.ts";

/**
 * Measures how a turn ran, for the model profile's Performance section
 * (`TurnInfo.perf`). The engine hands it each step's stream as it goes; the
 * turn's figures are ready at its end, with no log read.
 *
 * Decode speed (output tokens per second while generating):
 *  - the server's own figure where it reports one (llama.cpp / Strata
 *    `timings.predicted_*`, Ollama's eval_count / eval_duration), summed over
 *    the turn's steps: tokens / time;
 *  - otherwise measured here: output tokens after the first, over the time
 *    from the first streamed token to the last. Steps too short to time well
 *    (fewer than MIN_TOKENS tokens, or under MIN_MS) are left out.
 * Vendor agents (Claude Code, Codex, ACP) run their own tool loop inside one
 * stream, so their stream time is not generation time: no speed for them.
 */
export const MIN_TOKENS = 8;
export const MIN_MS = 40;

type Usage = Extract<StreamChunk, { type: "usage" }>;

export class TurnPerfMeter {
  private steps = 0;
  private toolIds = new Set<string>();
  private input = 0;
  private output = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private promptTokens: number | undefined;
  private wholeTurn = false;
  private serverTokens = 0;
  private serverMs = 0;
  private clientTokens = 0;
  private clientMs = 0;
  private prefillTokens = 0;
  private prefillMs = 0;
  private draftTokens = 0;
  private draftAccepted = 0;
  private sawDraft = false;
  private cost = 0;
  private ttftMs: number | undefined;

  private stepStart = 0;
  private firstAt: number | undefined;
  private lastAt: number | undefined;
  private usage: Usage | undefined;
  private open = false;

  constructor(private readonly opts: { measureSpeed: boolean }) {}

  /** A model call is about to be sent. */
  beginStep(now = Date.now()): void {
    if (this.open) this.endStep();
    this.open = true;
    this.stepStart = now;
    this.firstAt = undefined;
    this.lastAt = undefined;
    this.usage = undefined;
  }

  /** Every chunk of the step's stream, as it arrives. */
  chunk(chunk: StreamChunk, now = Date.now()): void {
    switch (chunk.type) {
      case "thinking_delta":
      case "text_delta":
      case "tool_call_start":
      case "tool_call_delta":
        this.token(now);
        break;
      case "tool_call_done":
        this.token(now);
        this.toolIds.add(chunk.id);
        break;
      case "external_tool_update":
        this.toolIds.add(chunk.id);
        break;
      case "usage":
        this.usage = chunk;
        break;
    }
  }

  private token(now: number): void {
    if (this.firstAt === undefined) this.firstAt = now;
    this.lastAt = now;
  }

  /** The step's stream ended. */
  endStep(): void {
    if (!this.open) return;
    this.open = false;
    const u = this.usage;
    if (!u && this.firstAt === undefined) return;
    this.steps++;
    if (this.opts.measureSpeed && this.firstAt !== undefined && this.ttftMs === undefined) {
      this.ttftMs = Math.max(0, this.firstAt - this.stepStart);
    }
    if (!u) return;
    const s = u.cacheStats;
    this.input += s.inputTokens ?? 0;
    this.output += s.outputTokens ?? 0;
    this.cacheRead += s.cacheReadTokens ?? 0;
    this.cacheWrite += s.cacheWriteTokens ?? 0;
    if (s.wholeTurn) this.wholeTurn = true;
    // A whole turn's calls added up are no prompt's size.
    const prompt = s.wholeTurn ? 0 : (s.inputTokens ?? 0) + (s.cacheReadTokens ?? 0) + (s.cacheWriteTokens ?? 0);
    if (prompt > 0) this.promptTokens = prompt;
    if (u.costUsd && u.costUsd > 0) this.cost += u.costUsd;
    const t = u.timings;
    if (t?.promptTokens && t.promptMs && t.promptMs > 0) {
      this.prefillTokens += t.promptTokens;
      this.prefillMs += t.promptMs;
    }
    if (t?.draftTokens !== undefined && t.draftTokens > 0) {
      this.sawDraft = true;
      this.draftTokens += t.draftTokens;
      this.draftAccepted += Math.min(t.draftTokens, t.draftAccepted ?? 0);
    }
    if (!this.opts.measureSpeed) return;
    const serverTokens = t?.predictedTokens;
    const serverMs = t?.predictedMs ?? (serverTokens && t?.predictedPerSecond ? (serverTokens * 1000) / t.predictedPerSecond : undefined);
    if (serverTokens && serverMs && serverMs > 0) {
      this.serverTokens += serverTokens;
      this.serverMs += serverMs;
      return;
    }
    const out = s.outputTokens ?? 0;
    if (this.firstAt === undefined || this.lastAt === undefined) return;
    const gen = this.lastAt - this.firstAt;
    if (out >= MIN_TOKENS && gen >= MIN_MS) {
      this.clientTokens += out - 1;
      this.clientMs += gen;
    }
  }

  /** The turn's figures; undefined when it never reached a model. */
  result(): TurnPerf | undefined {
    this.endStep();
    if (this.steps === 0) return undefined;
    const perf: TurnPerf = {
      steps: this.steps,
      toolCalls: this.toolIds.size,
      inputTokens: this.input,
      outputTokens: this.output,
      cacheReadTokens: this.cacheRead,
      cacheWriteTokens: this.cacheWrite,
    };
    if (this.wholeTurn) perf.wholeTurn = true;
    if (this.promptTokens !== undefined) perf.promptTokens = this.promptTokens;
    if (this.serverMs > 0) {
      perf.decodeTps = round1((this.serverTokens * 1000) / this.serverMs);
      perf.decodeSource = "server";
    } else if (this.clientMs > 0) {
      perf.decodeTps = round1((this.clientTokens * 1000) / this.clientMs);
      perf.decodeSource = "client";
    }
    if (this.ttftMs !== undefined) perf.ttftMs = Math.round(this.ttftMs);
    if (this.prefillMs > 0) perf.prefillTps = round1((this.prefillTokens * 1000) / this.prefillMs);
    if (this.sawDraft) {
      perf.draftTokens = this.draftTokens;
      perf.draftAccepted = this.draftAccepted;
    }
    if (this.cost > 0) perf.costUsd = Math.round(this.cost * 1e6) / 1e6;
    return perf;
  }
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * For turns logged before `perf` was kept: what the log still says about each
 * one (its model, calls, tool calls and tokens; no speeds), keyed by turn id.
 * One pass over entries the caller already read.
 */
export function backfillTurnPerf(entries: readonly SessionLogEntry[]): Map<string, { model?: string; perf?: TurnPerf }> {
  const out = new Map<string, { model?: string; perf?: TurnPerf }>();
  let model: string | undefined;
  let steps = 0;
  let calls = 0;
  const toolStates = new Set<string>();
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let prompt: number | undefined;
  let wholeTurn = false;
  const reset = () => {
    model = undefined;
    steps = calls = input = output = cacheRead = cacheWrite = 0;
    prompt = undefined;
    wholeTurn = false;
    toolStates.clear();
  };
  for (const e of entries) {
    if (e.type === "assistant") {
      model = e.model || model;
      steps++;
      calls += e.toolCalls?.length ?? 0;
      if (e.usage) {
        input += e.usage.inputTokens ?? 0;
        output += e.usage.outputTokens ?? 0;
        cacheRead += e.usage.cacheReadTokens ?? 0;
        cacheWrite += e.usage.cacheWriteTokens ?? 0;
        if (e.usage.wholeTurn) wholeTurn = true;
        const p = e.usage.wholeTurn ? 0 : (e.usage.inputTokens ?? 0) + (e.usage.cacheReadTokens ?? 0) + (e.usage.cacheWriteTokens ?? 0);
        if (p > 0) prompt = p;
      }
    } else if (e.type === "tool_state") {
      toolStates.add(e.tool.id);
    } else if (e.type === "turn") {
      if (steps > 0) {
        const perf: TurnPerf = {
          steps,
          // Vendor agents' tools are only in tool_state; teacode's own are calls on the reply.
          toolCalls: calls > 0 ? calls : toolStates.size,
          inputTokens: input,
          outputTokens: output,
          cacheReadTokens: cacheRead,
          cacheWriteTokens: cacheWrite,
          ...(wholeTurn ? { wholeTurn } : {}),
          ...(prompt !== undefined ? { promptTokens: prompt } : {}),
        };
        out.set(e.turnId, { model, perf });
      }
      reset();
    }
  }
  return out;
}
