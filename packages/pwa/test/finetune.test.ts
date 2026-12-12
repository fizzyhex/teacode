import { describe, expect, test } from "bun:test";
import { tailLine, wordDiff, type DiffPart } from "../src/lib/finetune.ts";

const join = (parts: DiffPart[], keep: DiffPart["kind"]) =>
  parts
    .filter((p) => p.kind === "same" || p.kind === keep)
    .map((p) => p.text)
    .join("");

describe("Fine Tune review", () => {
  test("the word diff joins back into both texts", () => {
    const from = "The sky is green today.\nIt rained.";
    const to = "The sky is blue today.\nIt rained a lot.";
    const parts = wordDiff(from, to);
    expect(join(parts, "del")).toBe(from);
    expect(join(parts, "add")).toBe(to);
    expect(parts.filter((p) => p.kind === "del").map((p) => p.text.trim())).toEqual(["green", "rained."]);
    expect(parts.filter((p) => p.kind === "add").map((p) => p.text.trim())).toEqual(["blue", "rained a lot."]);
  });

  test("identical and empty texts", () => {
    expect(wordDiff("same words", "same words")).toEqual([{ kind: "same", text: "same words" }]);
    expect(wordDiff("", "new")).toEqual([{ kind: "add", text: "new" }]);
    expect(wordDiff("old", "")).toEqual([{ kind: "del", text: "old" }]);
  });

  test("context lines name who spoke and what tools ran", () => {
    expect(tailLine({ role: "user", content: "hi" })).toEqual({ who: "user", text: "hi" });
    expect(tailLine({ role: "tool", name: "bash", content: "ok" })).toEqual({ who: "tool · bash", text: "ok" });
    expect(
      tailLine({ role: "assistant", tool_calls: [{ type: "function", function: { name: "bash", arguments: { command: "ls" } } }] }),
    ).toEqual({ who: "teapilot", text: "→ bash: ls" });
  });
});
