import { describe, expect, test } from "bun:test";
import type { ContextUsage, TurnInfo, TurnPerf } from "../src/lib/protocol.ts";
import {
  chartScale,
  contextLine,
  downsample,
  formatCount,
  formatMs,
  formatTps,
  formatUsd,
  limitLine,
  median,
  perfHeadline,
  scaleFraction,
  sessionPerf,
} from "../src/lib/session-perf.ts";

const KEY = "strata/qwen";

function perf(over: Partial<TurnPerf> = {}): TurnPerf {
  return { steps: 1, toolCalls: 0, inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, ...over };
}

let seq = 0;
function turn(over: Partial<TurnInfo> = {}): TurnInfo {
  seq++;
  return {
    id: `t${seq}`,
    startedAt: `2026-01-01T00:${String(seq).padStart(2, "0")}:00Z`,
    finishedAt: `2026-01-01T00:${String(seq).padStart(2, "0")}:30Z`,
    durationMs: 30_000,
    model: KEY,
    perf: perf(),
    ...over,
  };
}

describe("sessionPerf", () => {
  test("null without this model's finished main-session turns", () => {
    expect(sessionPerf([], KEY)).toBeNull();
    expect(sessionPerf([turn({ model: "openai/gpt" })], KEY)).toBeNull();
    expect(sessionPerf([turn({ subagentId: "s1" })], KEY)).toBeNull();
    expect(sessionPerf([turn({ finishedAt: undefined })], KEY)).toBeNull();
  });

  test("Codex turns from before whole turns were counted give no tokens or speed", () => {
    const CODEX = "mac:codex/gpt";
    const codex = (wholeTurn?: true) => turn({ model: CODEX, perf: perf({ toolCalls: 2, decodeTps: 40, wholeTurn }) });
    expect(sessionPerf([codex()], CODEX)).toMatchObject({ turns: 1, toolCalls: 2, inputTokens: 0, outputTokens: 0, series: [null] });
    expect(sessionPerf([codex(), codex(true)], CODEX)).toMatchObject({ outputTokens: 50, tokensPartial: true, current: 40 });
    expect(sessionPerf([codex(true)], CODEX)!.tokensPartial).toBe(false);
    expect(sessionPerf([turn()], KEY)!.tokensPartial).toBe(false);
  });

  test("one turn: current only, no range", () => {
    const s = sessionPerf([turn({ perf: perf({ decodeTps: 212.4, decodeSource: "server", toolCalls: 3 }) })], KEY)!;
    expect(s.turns).toBe(1);
    expect(s.toolCalls).toBe(3);
    expect(s.series).toEqual([212.4]);
    expect(s.current).toBe(212.4);
    expect(s.median).toBe(212.4);
    expect(s.serverReported).toBe(true);
    expect(perfHeadline(s)).toBe("212 tok/s · 1 turn");
  });

  test("sums, gaps, median, min/max, latest value", () => {
    const turns = [
      turn({ perf: perf({ decodeTps: 100, ttftMs: 400, toolCalls: 2, cacheReadTokens: 300 }) }),
      turn({ perf: undefined }), // an older turn: no figures at all
      turn({ perf: perf({ decodeTps: 300, ttftMs: 200, prefillTps: 3000, draftTokens: 100, draftAccepted: 60 }) }),
      turn({ perf: perf({ ttftMs: 600 }), error: "boom" }), // no speed
      turn({ perf: perf({ decodeTps: 200, decodeSource: "client", draftTokens: 100, draftAccepted: 80, costUsd: 0.25 }) }),
      turn({ model: "other/x", perf: perf({ decodeTps: 9999 }) }),
    ];
    const s = sessionPerf(turns, KEY)!;
    expect(s.turns).toBe(5);
    expect(s.failedTurns).toBe(1);
    expect(s.toolCalls).toBe(2);
    expect(s.series).toEqual([100, null, 300, null, 200]);
    expect(s.current).toBe(200);
    expect(s.median).toBe(200);
    expect(s.min).toBe(100);
    expect(s.max).toBe(300);
    expect(s.serverReported).toBe(false);
    expect(s.ttftMedianMs).toBe(400);
    expect(s.prefillMedianTps).toBe(3000);
    expect(s.draftRate).toBeCloseTo(0.7);
    expect(s.costUsd).toBe(0.25);
    expect(s.outputTokens).toBe(200);
    expect(s.cacheShare).toBeCloseTo(300 / 700);
    expect(s.avgTurnMs).toBe(30_000);
  });

  test("no cost, cache or drafts: those stay undefined (their rows hide)", () => {
    const s = sessionPerf([turn(), turn()], KEY)!;
    expect(s.costUsd).toBeUndefined();
    expect(s.cacheShare).toBeUndefined();
    expect(s.draftRate).toBeUndefined();
    expect(s.current).toBeUndefined();
    expect(perfHeadline(s)).toBe("2 turns");
  });
});

describe("median", () => {
  test("odd and even", () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe("downsample", () => {
  test("short series pass through", () => {
    expect(downsample([1, null, 3], 60)).toEqual([1, null, 3]);
  });

  test("200 turns become at most max bars, each the mean of its turns", () => {
    const series = Array.from({ length: 200 }, (_, i) => i + 1);
    const out = downsample(series, 50);
    expect(out.length).toBe(50);
    expect(out[0]).toBe(2.5); // 1..4
    expect(out[49]).toBe(198.5); // 197..200
  });

  test("gaps: a bar of only gaps stays a gap, a mixed one ignores them", () => {
    const series = [10, null, null, null, 20, null];
    expect(downsample(series, 3)).toEqual([10, null, 20]);
  });

  test("uneven split covers every turn once", () => {
    const series = Array.from({ length: 7 }, () => 1);
    const out = downsample(series, 3);
    expect(out).toEqual([1, 1, 1]);
  });
});

describe("chartScale", () => {
  test("zooms to the min-max with headroom and a floor under the lowest bar", () => {
    const sc = chartScale([250, 320, 280, 300], 290);
    expect(sc.lo).toBeCloseTo(232.5);
    expect(sc.hi).toBeCloseTo(325.6);
    // the lowest bar is clearly visible, the highest is just under the ceiling
    expect(scaleFraction(250, sc)).toBeGreaterThan(0.15);
    expect(scaleFraction(320, sc)).toBeGreaterThan(0.9);
    expect(scaleFraction(320, sc)).toBeLessThan(1);
  });
  test("the floor never goes below zero", () => {
    const sc = chartScale([5, 100], 50);
    expect(sc.lo).toBe(0);
    expect(scaleFraction(5, sc)).toBeGreaterThan(0);
  });
  test("all equal, a single turn or a spread under 2% start at zero", () => {
    for (const bars of [[200, 200, 200], [212.4], [300, 303]]) {
      const sc = chartScale(bars, bars[0]);
      expect(sc.lo).toBe(0);
      expect(scaleFraction(bars[0]!, sc)).toBeGreaterThan(0.9);
    }
  });
  test("gaps are skipped; no values at all is a harmless unit scale", () => {
    expect(chartScale([null, 250, null, 320], 285)).toEqual(chartScale([250, 320], 285));
    expect(chartScale([null, null])).toEqual({ lo: 0, hi: 1 });
    expect(chartScale([])).toEqual({ lo: 0, hi: 1 });
  });
  test("the median stays on the scale even when downsampled bars narrow the range", () => {
    const sc = chartScale([270, 280], 300);
    expect(scaleFraction(300, sc)).toBeLessThan(1);
    expect(scaleFraction(300, sc)).toBeGreaterThan(0.9);
    expect(scaleFraction(1000, sc)).toBe(1);
    expect(scaleFraction(-5, sc)).toBe(0);
  });
});

describe("formatting", () => {
  test("speeds, counts, times, money", () => {
    expect(formatTps(7.25)).toBe("7.3");
    expect(formatTps(1234.4)).toBe("1,234");
    expect(formatCount(950)).toBe("950");
    expect(formatCount(1500)).toBe("1.5k");
    expect(formatCount(182_400)).toBe("182k");
    expect(formatCount(1_200_000)).toBe("1.2M");
    expect(formatMs(420)).toBe("420 ms");
    expect(formatMs(4200)).toBe("4.2 s");
    expect(formatMs(42_000)).toBe("42 s");
    expect(formatMs(190_000)).toBe("3m 10s");
    expect(formatUsd(0.004)).toBe("< $0.01");
    expect(formatUsd(1.5)).toBe("$1.50");
  });

  test("context line only for this model", () => {
    const usage = { sessionId: "s", model: KEY, contextWindow: 32_768, usedTokens: 18_000, autoCompactAt: 24_576 } as ContextUsage;
    expect(contextLine(usage, KEY)).toBe("18k of 32k · compacts at 24k");
    expect(contextLine({ ...usage, autoCompactAt: null }, KEY)).toBe("18k of 32k");
    expect(contextLine(usage, "other/x")).toBeNull();
    expect(contextLine(null, KEY)).toBeNull();
  });

  test("limit line from remaining percent or used/limit", () => {
    expect(limitLine([{ label: "5-hour", remainingPercent: 58 }])).toBe("5-hour · 58% left");
    expect(limitLine([{ label: "Monthly", used: 25, limit: 100 }])).toBe("Monthly · 75% left");
    expect(limitLine([{ label: "x" }])).toBeNull();
    expect(limitLine(undefined)).toBeNull();
  });
});
