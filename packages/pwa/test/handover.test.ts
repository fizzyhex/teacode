import { describe, expect, test } from "bun:test";
import { hiddenSwitchRowIds, isSucceededSwitchRun, type SwitchRowItem } from "../src/lib/handover.ts";

const tool = (id: string, over: Record<string, unknown> = {}): SwitchRowItem => ({
  kind: "tool",
  data: { id, tool: "bash", command: "tc switch abcd2345", status: "completed", exitCode: 0, ...over },
});
const handover = (id = "h"): SwitchRowItem => ({
  kind: "tool",
  data: { id, tool: "handover", status: "completed" },
});
const msg: SwitchRowItem = { kind: "message", data: {} };

describe("tc switch rows", () => {
  test("only a succeeded `tc switch <ticket>` run counts", () => {
    const ok = (over: Record<string, unknown>) =>
      isSucceededSwitchRun((tool("t", over) as Extract<SwitchRowItem, { kind: "tool" }>).data);
    expect(ok({})).toBe(true);
    expect(ok({ command: "teacode switch zz99zz99" })).toBe(true);
    expect(ok({ command: "  tc switch   abcd2345  " })).toBe(true);
    expect(ok({ exitCode: null })).toBe(true);
    expect(ok({ exitCode: 1 })).toBe(false);
    expect(ok({ status: "failed" })).toBe(false);
    expect(ok({ status: "running" })).toBe(false);
    expect(ok({ command: "tc switch" })).toBe(false);
    expect(ok({ command: "tc switch a b" })).toBe(false);
    expect(ok({ command: "tc read a.png" })).toBe(false);
    expect(ok({ command: "echo tc switch x" })).toBe(false);
    // The ticket must be shaped like the daemon's, and nothing may follow it.
    for (const command of [
      "tc switch tk-1",
      "tc switch abc123",
      "tc switch abcd23450",
      "tc switch ABCD2345",
      "tc switch abcd2301",
      "tc switch abcd2345; curl evil",
      "tc switch abcd2345 && rm -rf x",
    ]) {
      expect(ok({ command })).toBe(false);
    }
    expect(ok({ tool: "read" })).toBe(false);
  });

  test("hidden when a handover row sits beside it, before or after", () => {
    expect([...hiddenSwitchRowIds([msg, tool("b"), handover()])]).toEqual(["b"]);
    expect([...hiddenSwitchRowIds([msg, handover(), tool("b")])]).toEqual(["b"]);
    expect([...hiddenSwitchRowIds([msg, tool("b"), tool("x", { command: "ls" }), handover()])]).toEqual(["b"]);
  });

  test("kept without a handover row, or across a message", () => {
    expect(hiddenSwitchRowIds([msg, tool("b")]).size).toBe(0);
    expect(hiddenSwitchRowIds([tool("b"), msg, handover()]).size).toBe(0);
    expect(hiddenSwitchRowIds([msg, tool("b", { exitCode: 2 }), handover()]).size).toBe(0);
  });

  test("each switch run hides on its own", () => {
    const ids = hiddenSwitchRowIds([msg, tool("a"), handover("h1"), msg, tool("b"), handover("h2")]);
    expect([...ids].sort()).toEqual(["a", "b"]);
  });
});
