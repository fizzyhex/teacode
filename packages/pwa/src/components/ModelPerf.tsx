// The model profile's Performance section: how this model has run in the open
// session. A collapsible header (its open state is remembered), a bar per turn
// of decode speed, and a few rows that only appear when they have something to
// say. Mirrors crates/teacode-ui/src/app/session_perf.rs.
import { signal } from "@preact/signals";
import type { ComponentChildren } from "preact";
import type { ContextUsage, TurnInfo, UsageLimit } from "../lib/protocol.ts";
import {
  chartScale,
  contextLine,
  downsample,
  formatCount,
  formatMs,
  formatPercent,
  formatTps,
  formatUsd,
  limitLine,
  MAX_BARS,
  perfHeadline,
  scaleFraction,
  sessionPerf,
  type PerfSummary,
} from "../lib/session-perf.ts";
import { Icon } from "./Icon.tsx";

const OPEN_KEY = "teacode.pwa.profilePerfOpen.v1";

function loadOpen(): boolean {
  try {
    return window.localStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

const perfOpen = signal(loadOpen());

function toggleOpen(): void {
  perfOpen.value = !perfOpen.value;
  try {
    window.localStorage.setItem(OPEN_KEY, perfOpen.value ? "1" : "0");
  } catch {
    // Private mode or quota: the state lasts for this page only.
  }
}

const CHART_W = 276;
const CHART_H = 44;

/**
 * A bar per turn (or per few turns, past MAX_BARS), newest in the accent, with a
 * faint median line. The scale zooms to the min-max (see chartScale).
 */
function SpeedChart({ s }: { s: PerfSummary }) {
  const bars = downsample(s.series, MAX_BARS);
  const n = bars.length;
  const scale = chartScale(bars, s.median);
  const slot = Math.min(CHART_W / n, 14);
  const gap = slot >= 6 ? 2 : 1;
  const w = Math.max(1, slot - gap);
  const lastIdx = bars.reduce<number>((at, v, i) => (v !== null ? i : at), -1);
  const y = (v: number) => CHART_H - Math.max(2, scaleFraction(v, scale) * CHART_H);
  const per = s.series.length > MAX_BARS ? Math.ceil(s.series.length / MAX_BARS) : 1;
  const what = per > 1 ? `Decode speed, about ${per} turns per bar` : "Decode speed per turn";
  const title = scale.lo > 0 ? `${what}. Scale starts at ${formatTps(scale.lo)} tok/s` : what;
  return (
    <svg class="mp-perf-chart" viewBox={`0 0 ${CHART_W} ${CHART_H}`} preserveAspectRatio="none" role="img" aria-label={title}>
      <title>{title}</title>
      {s.median !== undefined && n > 1 && (
        <line class="mp-perf-median" x1={0} x2={CHART_W} y1={y(s.median)} y2={y(s.median)} vector-effect="non-scaling-stroke" />
      )}
      {bars.map((v, i) =>
        v === null ? (
          <rect key={i} class="mp-perf-gap" x={i * slot} y={CHART_H - 1.5} width={w} height={1.5} />
        ) : (
          <rect
            key={i}
            class={i === lastIdx ? "mp-perf-bar mp-perf-bar-now" : "mp-perf-bar"}
            x={i * slot}
            y={y(v)}
            width={w}
            height={CHART_H - y(v)}
            rx={Math.min(1.5, w / 2)}
          />
        ),
      )}
    </svg>
  );
}

function Row({ label, children }: { label: string; children: ComponentChildren }) {
  return (
    <div class="mp-fact">
      <span class="mp-fact-label">{label}</span>
      <span class="mp-fact-value">{children}</span>
    </div>
  );
}

function SpeedLine({ s }: { s: PerfSummary }) {
  if (s.current === undefined) return null;
  const values = s.series.filter((v) => v !== null).length;
  const how = s.serverReported ? "Reported by the server" : "Measured from the stream: first token to last";
  return (
    <div class="mp-perf-speed" title={how}>
      <span class="mp-perf-now">{formatTps(s.current)}</span>
      <span class="mp-perf-unit">tok/s</span>
      {values > 1 && s.median !== undefined && s.min !== undefined && s.max !== undefined && (
        <span class="mp-perf-range">
          median {formatTps(s.median)} · {formatTps(s.min)}–{formatTps(s.max)}
        </span>
      )}
    </div>
  );
}

export function PerfSection({
  turns,
  modelKey,
  context,
  limits,
}: {
  turns: readonly TurnInfo[];
  /** `provider/id`. */
  modelKey: string;
  context: ContextUsage | null;
  limits?: readonly UsageLimit[];
}) {
  const s = sessionPerf(turns, modelKey);
  if (!s) return null;
  const open = perfOpen.value;
  const ctx = contextLine(context, modelKey);
  const limit = limitLine(limits);
  const tokens = [`${formatCount(s.inputTokens + s.cacheReadTokens + s.cacheWriteTokens)} in`, `${formatCount(s.outputTokens)} out`];
  if (s.cacheShare !== undefined) tokens.push(`${formatPercent(s.cacheShare)} cached`);
  const turnText = [s.turns === 1 ? "1" : String(s.turns)];
  if (s.toolCalls > 0) turnText.push(s.toolCalls === 1 ? "1 tool call" : `${s.toolCalls} tool calls`);
  if (s.failedTurns > 0) turnText.push(`${s.failedTurns} failed`);

  return (
    <section class={open ? "mp-perf mp-perf-open" : "mp-perf"}>
      <button type="button" class="mp-perf-head" aria-expanded={open} onClick={toggleOpen}>
        <Icon name="gauge" class="icon-xs mp-perf-icon" />
        <span class="mp-perf-title">Performance</span>
        <span class="mp-perf-headline">{perfHeadline(s)}</span>
        <Icon name="caret-down" class="icon-xs mp-perf-caret" />
      </button>
      {open && (
        <div class="mp-perf-body">
          {s.current !== undefined && (
            <div class="mp-perf-graph">
              <SpeedLine s={s} />
              <SpeedChart s={s} />
            </div>
          )}
          <div class="mp-perf-rows">
            <Row label="Turns">{turnText.join(" · ")}</Row>
            {s.ttftMedianMs !== undefined && <Row label="First token">{formatMs(s.ttftMedianMs)} median</Row>}
            {s.prefillMedianTps !== undefined && <Row label="Prefill">{formatTps(s.prefillMedianTps)} tok/s</Row>}
            {s.draftRate !== undefined && <Row label="Drafts">{formatPercent(s.draftRate)} accepted</Row>}
            {s.inputTokens + s.outputTokens + s.cacheReadTokens > 0 && <Row label="Tokens">{tokens.join(" · ")}</Row>}
            {ctx && <Row label="Context">{ctx}</Row>}
            {s.avgTurnMs !== undefined && <Row label="Avg turn">{formatMs(s.avgTurnMs)}</Row>}
            {s.costUsd !== undefined && <Row label="Cost">{formatUsd(s.costUsd)}</Row>}
            {limit && <Row label="Limit">{limit}</Row>}
          </div>
        </div>
      )}
    </section>
  );
}
