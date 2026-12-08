import { describe, expect, test } from "bun:test";
import {
  formatTurnSummary,
  groupFolded,
  planTurnTools,
  type FoldItem,
} from "../src/lib/turn-tools.ts";

const at = (s: string) => `2026-01-01T00:00:${s}Z`;
const tool = (id: string, s: string, over: Record<string, unknown> = {}): FoldItem => ({
  kind: "tool",
  data: { id, tool: "bash", command: "ls", status: "completed", startedAt: at(s), ...over },
});
const turn = (id: string, from: string, to?: string): FoldItem => ({
  kind: "turn",
  data: { id, startedAt: at(from), finishedAt: to ? at(to) : undefined },
});
const section = (id: string): FoldItem => ({ kind: "section", data: { id } });
const sorted = (s: Set<string>) => [...s].sort();
const closed = () => false;

describe("folding an ended turn's tool calls", () => {
  test("an ended turn folds its tool calls, and opens them again", () => {
    const items = [tool("a", "01"), section("s1"), tool("b", "02"), tool("c", "03"), section("s2"), turn("t1", "00", "04")];
    const plan = planTurnTools(items, closed);
    expect(sorted(plan.hidden)).toEqual(["a", "b", "c"]);
    expect(plan.turns.get("t1")).toEqual({ count: 3, expanded: false });

    const open = planTurnTools(items, (id) => id === "t1");
    expect(open.hidden.size).toBe(0);
    expect(open.turns.get("t1")).toEqual({ count: 3, expanded: true });

    // The model's text stays where it was, between the runs.
    const units = groupFolded(items, plan);
    expect(units.map((u) => (u.kind === "item" ? u.item.kind : `fold:${u.items.length}`))).toEqual([
      "fold:1",
      "section",
      "fold:2",
      "section",
      "turn",
    ]);
    expect(groupFolded(items, open).every((u) => u.kind === "item" || u.open)).toBe(true);
  });

  test("handoffs, delegations, media and live tools stay", () => {
    const items = [
      tool("a", "01"),
      tool("sw", "02", { command: "tc switch abcd2345" }),
      tool("h", "02", { tool: "handover", command: undefined }),
      tool("d", "03", { tool: "delegate" }),
      tool("img", "03", { tool: "read", mediaPath: "shot.png" }),
      tool("bg", "03", { status: "backgrounded" }),
      tool("run", "04", { status: "running" }),
      tool("err", "04", { status: "failed", exitCode: 1 }),
      turn("t1", "00", "05"),
    ];
    const plan = planTurnTools(items, closed);
    expect(sorted(plan.hidden)).toEqual(["a", "err"]);
    expect(plan.turns.get("t1")!.count).toBe(2);
  });

  test("a run that holds a delegation stays with it; rows inside a run aren't counted twice", () => {
    const items = [
      tool("tc", "01", { command: "tc delegate x" }),
      tool("d", "01", { tool: "delegate", parentToolId: "tc" }),
      tool("multi", "02", { command: "tc read a && tc read b" }),
      tool("r1", "02", { tool: "read", parentToolId: "multi" }),
      tool("r2", "02", { tool: "read", parentToolId: "multi" }),
      turn("t1", "00", "03"),
    ];
    const plan = planTurnTools(items, closed);
    expect(sorted(plan.hidden)).toEqual(["multi", "r1", "r2"]);
    expect(plan.turns.get("t1")!.count).toBe(1);
  });

  test("a running turn, and tools outside any ended turn, are untouched", () => {
    const items = [
      tool("old", "01"),
      turn("t1", "00", "02"),
      tool("between", "03"),
      turn("t2", "04"),
      tool("live", "05"),
    ];
    const plan = planTurnTools(items, closed);
    expect(sorted(plan.hidden)).toEqual(["old"]);
    expect([...plan.turns.keys()]).toEqual(["t1"]);
    expect(groupFolded(items, plan).filter((u) => u.kind === "folded")).toHaveLength(1);
  });

  test("each tool goes to its own turn; a turn without tools has no toggle", () => {
    const items = [tool("a", "01"), turn("t1", "00", "02"), tool("b", "04"), turn("t2", "03", "05"), turn("t3", "06", "07")];
    const plan = planTurnTools(items, (id) => id === "t1");
    expect(sorted(plan.hidden)).toEqual(["b"]);
    expect(plan.turns.get("t1")).toEqual({ count: 1, expanded: true });
    expect(plan.turns.get("t2")).toEqual({ count: 1, expanded: false });
    expect(plan.turns.get("t3")).toEqual({ count: 0, expanded: false });
  });
});

describe("the turn line", () => {
  test("reads like the desktop's", () => {
    const t = { id: "t", startedAt: at("00"), finishedAt: at("14") };
    expect(formatTurnSummary({ ...t, tokensUsed: 300_000, usagePercent: 0.3, usageLabel: "Gemini" }, 0)).toBe(
      "Worked for 14 seconds ∙ Burnt 300k tokens ∙ 0.3% of your Gemini usage",
    );
    expect(formatTurnSummary({ ...t, durationMs: 120_400, tokensUsed: 42_000 }, 14)).toBe(
      "Worked for 2 minutes ∙ 14 tool calls ∙ Burnt 42k tokens",
    );
    expect(formatTurnSummary({ ...t, durationMs: 300, tokensUsed: 1_500 }, 1)).toBe(
      "Worked for <1 second ∙ 1 tool call ∙ Burnt 1.5k tokens",
    );
    expect(formatTurnSummary({ ...t, durationMs: 125_000, tokensUsed: 1_200_000, usagePercent: 2, usageLabel: "5-hour" }, 0)).toBe(
      "Worked for 2 minutes 5 seconds ∙ Burnt 1.2m tokens ∙ 2% of your 5-hour usage",
    );
  });
});
