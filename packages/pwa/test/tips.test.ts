import { describe, expect, test } from "bun:test";
import { deviceTip, sessionTips } from "@teacode/protocol/tip-pick";
import { tipOutcome, tipSource } from "../src/lib/tips.ts";
import { groupReplies } from "../src/lib/section-author.ts";
import type { ChatSection, TipInfo } from "../src/lib/protocol.ts";

const tip = (id: string, over: Partial<TipInfo> = {}): TipInfo => ({
  id,
  key: `k-${id}`,
  source: "teacode",
  title: `Tip ${id}`,
  state: "open",
  createdAt: `2026-12-09T10:00:0${id.length}Z`,
  ...over,
});

describe("tips", () => {
  test("agent tips sit in their own session's transcript, a subagent's in its tab", () => {
    const device = tip("d", { createdAt: "2026-12-09T10:00:05Z" });
    const mine = tip("m", { source: "agent", sessionId: "s1", createdAt: "2026-12-09T10:00:01Z" });
    const done = tip("dn", { source: "agent", sessionId: "s1", state: "done" });
    const sub = tip("sb", { source: "agent", sessionId: "s1", subagentId: "a1" });
    const other = tip("o", { source: "agent", sessionId: "s2", createdAt: "2026-12-09T10:00:09Z" });
    const all = [device, mine, done, sub, other, { ...tip("x", { source: "agent", sessionId: "s1" }), state: "dismissed" as const }];
    expect(sessionTips(all, "s1").map((t) => t.id)).toEqual(["m", "dn"]);
    expect(sessionTips(all, "s1", "a1").map((t) => t.id)).toEqual(["sb"]);
    expect(sessionTips(all, null)).toEqual([]);
  });

  test("one device-wide tip at a time, a run first, and only in this device's sessions", () => {
    const older = tip("a", { createdAt: "2026-12-09T10:00:01Z" });
    const newer = tip("b", { createdAt: "2026-12-09T10:00:05Z" });
    const mine = tip("m", { source: "agent", sessionId: "s1", createdAt: "2026-12-09T10:00:09Z" });
    expect(deviceTip([older, newer, { ...mine, state: "done" }], "s1")?.id).toBe("b");
    expect(deviceTip([{ ...older, state: "running" }, newer], "s1")?.id).toBe("a");
    expect(deviceTip([older, newer], "@laptop/s1")).toBeNull();
    expect(deviceTip([older, newer], null)).toBeNull();
    expect(deviceTip([mine], "s1")).toBeNull();
  });

  test("teacode's own tip waits while the session has an agent tip open", () => {
    const own = tip("d");
    const agent = tip("m", { source: "agent", sessionId: "s1" });
    expect(deviceTip([own, agent], "s1")).toBeNull();
    expect(deviceTip([own, { ...agent, state: "failed" }], "s1")).toBeNull();
    expect(deviceTip([own, { ...agent, state: "running" }], "s1")).toBeNull();
    expect(deviceTip([own, agent], "s2")?.id).toBe("d");
    expect(deviceTip([own, { ...agent, subagentId: "a1" }], "s1")?.id).toBe("d");
    expect(deviceTip([own, { ...agent, state: "done" }], "s1")?.id).toBe("d");
    expect(deviceTip([own, { ...agent, state: "dismissed" }], "s1")?.id).toBe("d");
    // One already being run isn't pulled away by a new agent tip.
    expect(deviceTip([{ ...own, state: "running" }, agent], "s1")?.id).toBe("d");
    expect(deviceTip([{ ...own, state: "failed" }, agent], "s1")).toBeNull();
  });

  test("a tip between replies starts a new message, as an ask does", () => {
    const section = (id: string): ChatSection => ({
      id,
      path: `/x/${id}.md`,
      displayPath: id,
      content: id,
      pinned: false,
      createdAt: "2026-12-09T10:00:00Z",
      updatedAt: "2026-12-09T10:00:00Z",
    });
    const unit = (kind: string, data: unknown) => ({ kind: "item" as const, item: { kind, data } });
    const grouped = groupReplies([unit("section", section("r1")), unit("tip", tip("t")), unit("section", section("r2"))]);
    expect(grouped.map((g) => g.kind)).toEqual(["reply", "unit", "reply"]);
  });

  test("the outcome line", () => {
    expect(tipOutcome(tip("a"))).toBeNull();
    expect(tipOutcome(tip("a", { state: "running" }))).toEqual({ tone: "busy", text: "Running…" });
    expect(
      tipOutcome(tip("a", { state: "done", result: { ok: true, exitCode: 0, output: "x\nSUCCESS: changed.\n", finishedAt: "" } })),
    ).toEqual({ tone: "ok", text: "Done", detail: "SUCCESS: changed." });
    expect(
      tipOutcome(tip("a", { state: "failed", result: { ok: false, exitCode: 5, output: "Access is denied.", finishedAt: "" } })),
    ).toEqual({ tone: "fail", text: "Didn't work (exit 5)", detail: "Access is denied." });
    expect(tipSource(tip("a"))).toBeNull();
    expect(tipSource(tip("a", { source: "agent", agent: "Claude" }))).toBe("From Claude");
  });
});
