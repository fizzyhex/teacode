import { describe, expect, test } from "bun:test";
import { deviceTip } from "@teacode/protocol/tip-pick";
import { tipOutcome } from "../src/lib/tips.ts";
import type { TipInfo } from "../src/lib/protocol.ts";

const tip = (id: string, over: Partial<TipInfo> = {}): TipInfo => ({
  id,
  key: `k-${id}`,
  title: `Tip ${id}`,
  state: "open",
  createdAt: `2026-12-09T10:00:0${id.length}Z`,
  ...over,
});

describe("tips", () => {
  test("one tip at a time, a run first, and only in this device's sessions", () => {
    const older = tip("a", { createdAt: "2026-12-09T10:00:01Z" });
    const newer = tip("b", { createdAt: "2026-12-09T10:00:05Z" });
    expect(deviceTip([older, newer], "s1")?.id).toBe("b");
    expect(deviceTip([{ ...older, state: "running" }, newer], "s1")?.id).toBe("a");
    expect(deviceTip([{ ...older, state: "failed" }, newer], "s1")?.id).toBe("a");
    expect(deviceTip([older, newer], "@laptop/s1")).toBeNull();
    expect(deviceTip([older, newer], null)).toBeNull();
    expect(deviceTip([], "s1")).toBeNull();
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
  });
});
