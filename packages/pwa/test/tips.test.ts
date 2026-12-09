import { describe, expect, test } from "bun:test";
import { pickTip } from "@teacode/protocol/tip-pick";
import { tipOutcome, tipSource } from "../src/lib/tips.ts";
import type { TipInfo } from "../src/lib/protocol.ts";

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
  test("one at a time: a run in progress, then the session's own, then this device's", () => {
    const device = tip("d", { createdAt: "2026-12-09T10:00:05Z" });
    const mine = tip("m", { source: "agent", sessionId: "s1", createdAt: "2026-12-09T10:00:01Z" });
    const other = tip("o", { source: "agent", sessionId: "s2", createdAt: "2026-12-09T10:00:09Z" });
    expect(pickTip([device, mine, other], "s1")?.id).toBe("m");
    expect(pickTip([device, mine, other], "s3")?.id).toBe("d");
    expect(pickTip([device, mine, other], null)?.id).toBe("d");
    const running = { ...device, state: "running" as const };
    expect(pickTip([running, mine], "s1")?.id).toBe("d");
    expect(pickTip([{ ...mine, state: "dismissed" }], "s1")).toBeNull();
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
