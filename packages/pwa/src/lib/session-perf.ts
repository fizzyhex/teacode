// The model profile's Performance section: one model's turns in the open
// session, folded into a few figures and a speed series. Mirrors
// crates/teacode-ui/src/app/session_perf.rs (keep the two in step).
import type { ContextUsage, TurnInfo, TurnPerf, UsageLimit } from "./protocol.ts";

export interface PerfSummary {
  turns: number;
  toolCalls: number;
  failedTurns: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Some turns' tokens weren't fully recorded, so the counts are "at least". */
  tokensPartial: boolean;
  /** Decode tok/s per turn, oldest first; null where a turn has no figure. */
  series: Array<number | null>;
  current?: number;
  median?: number;
  min?: number;
  max?: number;
  /** All speeds are the server's own figures. */
  serverReported: boolean;
  ttftMedianMs?: number;
  prefillMedianTps?: number;
  avgTurnMs?: number;
  /** Prompt-cache share of input tokens, 0..1, when any came from the cache. */
  cacheShare?: number;
  /** Drafted tokens the model kept, 0..1 (speculative decoding). */
  draftRate?: number;
  costUsd?: number;
}

/**
 * Codex turns from before whole turns were counted recorded only their last
 * call, so their tokens, and speeds worked out from them, say nothing.
 */
const undercounted = (key: string, p: TurnPerf) => key.split("/")[0]!.split(":").at(-1) === "codex" && !p.wholeTurn;

/** The summary for `provider/model`'s main-session turns; null when it has none. */
export function sessionPerf(turns: readonly TurnInfo[], key: string): PerfSummary | null {
  const mine = turns.filter((t) => !t.subagentId && t.model === key && t.finishedAt);
  if (mine.length === 0) return null;
  const s: PerfSummary = {
    turns: mine.length,
    toolCalls: 0,
    failedTurns: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    tokensPartial: false,
    series: [],
    serverReported: false,
  };
  const ttfts: number[] = [];
  const prefills: number[] = [];
  const durations: number[] = [];
  let draft = 0;
  let accepted = 0;
  let cost = 0;
  let server = 0;
  let speeds = 0;
  for (const t of mine) {
    const p = t.perf;
    const skip = p !== undefined && undercounted(key, p);
    if (t.error) s.failedTurns++;
    if (t.durationMs !== undefined && t.durationMs > 0) durations.push(t.durationMs);
    const tps = !skip && p?.decodeTps !== undefined && p.decodeTps > 0 ? p.decodeTps : null;
    s.series.push(tps);
    if (!p) continue;
    s.toolCalls += p.toolCalls;
    if (skip) s.tokensPartial = true;
    else {
      s.inputTokens += p.inputTokens;
      s.outputTokens += p.outputTokens;
      s.cacheReadTokens += p.cacheReadTokens;
      s.cacheWriteTokens += p.cacheWriteTokens;
    }
    if (tps !== null) {
      speeds++;
      if (p.decodeSource === "server") server++;
    }
    if (p.ttftMs !== undefined) ttfts.push(p.ttftMs);
    if (!skip && p.prefillTps !== undefined && p.prefillTps > 0) prefills.push(p.prefillTps);
    if (p.draftTokens) {
      draft += p.draftTokens;
      accepted += p.draftAccepted ?? 0;
    }
    if (p.costUsd) cost += p.costUsd;
  }
  const values = s.series.filter((v): v is number => v !== null);
  if (values.length > 0) {
    s.current = values[values.length - 1];
    s.median = median(values);
    s.min = Math.min(...values);
    s.max = Math.max(...values);
    s.serverReported = server === speeds;
  }
  if (ttfts.length > 0) s.ttftMedianMs = median(ttfts);
  if (prefills.length > 0) s.prefillMedianTps = median(prefills);
  if (durations.length > 0) s.avgTurnMs = durations.reduce((a, b) => a + b, 0) / durations.length;
  const promptIn = s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens;
  if (s.cacheReadTokens > 0 && promptIn > 0) s.cacheShare = s.cacheReadTokens / promptIn;
  if (draft > 0) s.draftRate = accepted / draft;
  if (cost > 0) s.costUsd = cost;
  return s;
}

export function median(values: readonly number[]): number {
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

/**
 * At most `max` bars: consecutive turns share a bar (their mean), oldest first.
 * A bar whose turns all lack a figure stays a gap (null).
 */
export function downsample(series: ReadonlyArray<number | null>, max: number): Array<number | null> {
  if (series.length <= max || max <= 0) return [...series];
  const out: Array<number | null> = [];
  for (let b = 0; b < max; b++) {
    const from = Math.floor((b * series.length) / max);
    const to = Math.floor(((b + 1) * series.length) / max);
    let sum = 0;
    let n = 0;
    for (let i = from; i < to; i++) {
      const v = series[i];
      if (v !== null && v !== undefined) {
        sum += v;
        n++;
      }
    }
    out.push(n > 0 ? sum / n : null);
  }
  return out;
}

/** Most bars the chart draws; past it, turns share bars. */
export const MAX_BARS = 60;

export interface ChartScale {
  /** Speed at the chart's floor; 0 when the scale starts at zero. */
  lo: number;
  /** Speed at the chart's ceiling. */
  hi: number;
}

/**
 * The chart's y-range. It zooms to the bars' min-max (plus the median) so a
 * 250-320 tok/s swing is readable, with headroom above and a floor below the
 * lowest bar so it never shrinks to nothing. When the values barely differ
 * (all equal, a single turn, under 2% spread) zooming would only magnify noise,
 * so the scale starts at zero instead. Mirrors `chart_scale` in session_perf.rs.
 */
export function chartScale(bars: ReadonlyArray<number | null>, median?: number): ChartScale {
  const vals = bars.filter((v): v is number => v !== null);
  if (median !== undefined) vals.push(median);
  if (vals.length === 0) return { lo: 0, hi: 1 };
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  if (max <= 0) return { lo: 0, hi: 1 };
  const span = max - min;
  if (span <= max * 0.02) return { lo: 0, hi: max * 1.08 };
  return { lo: Math.max(0, min - span * 0.25), hi: max + span * 0.08 };
}

/** Where `v` sits on the scale, 0 (floor) to 1 (ceiling). */
export function scaleFraction(v: number, scale: ChartScale): number {
  const f = (v - scale.lo) / (scale.hi - scale.lo);
  return Math.min(1, Math.max(0, f));
}

/** The section's one-line summary beside its title. */
export function perfHeadline(s: PerfSummary): string {
  const turns = s.turns === 1 ? "1 turn" : `${s.turns} turns`;
  return s.current !== undefined ? `${formatTps(s.current)} tok/s · ${turns}` : turns;
}

export function formatTps(v: number): string {
  return v < 10 ? v.toFixed(1) : Math.round(v).toLocaleString("en-US");
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 10_000) return `${Math.floor(n / 1000)}k`;
  if (n >= 1_000) return `${trim(n / 1000)}k`;
  return String(Math.round(n));
}

function trim(v: number): string {
  return v.toFixed(1).replace(/\.0$/, "");
}

export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const m = Math.floor(s / 60);
  const rest = Math.round(s - m * 60);
  return rest > 0 ? `${m}m ${rest}s` : `${m}m`;
}

export function formatUsd(v: number): string {
  if (v < 0.01) return "< $0.01";
  return `$${v < 100 ? v.toFixed(2) : Math.round(v).toLocaleString("en-US")}`;
}

export function formatPercent(v: number): string {
  return `${Math.round(v * 100)}%`;
}

/** "18k of 32k · compacts at 24k", when the usage is this model's. */
export function contextLine(usage: ContextUsage | null | undefined, key: string): string | null {
  if (!usage || usage.model !== key || usage.contextWindow <= 0) return null;
  const used = `${formatCount(usage.usedTokens)} of ${formatCount(usage.contextWindow)}`;
  return usage.autoCompactAt ? `${used} · compacts at ${formatCount(usage.autoCompactAt)}` : used;
}

/** A provider's reported limit, e.g. "5-hour · 42% left"; null without one. */
export function limitLine(limits: readonly UsageLimit[] | undefined): string | null {
  const l = limits?.find((x) => x.remainingPercent !== undefined || (x.used !== undefined && x.limit));
  if (!l) return null;
  const left =
    l.remainingPercent !== undefined
      ? l.remainingPercent
      : l.limit
        ? Math.max(0, 100 - ((l.used ?? 0) / l.limit) * 100)
        : undefined;
  return left === undefined ? null : `${l.label} · ${Math.round(left)}% left`;
}
