import { describe, expect, test } from "bun:test";
import type { SessionDetail, ToolRunInfo } from "@teacode/protocol";
import { PREVIEW_COMMAND_CHARS, PREVIEW_DIFF_LINES, previewDetail } from "../server/detail-preview.ts";

function preview(tool: Partial<ToolRunInfo>): ToolRunInfo {
  const detail = { tools: [tool], subagents: [{ tools: [tool] }] } as unknown as SessionDetail;
  const shown = previewDetail(detail);
  expect(shown.subagents[0]!.tools[0]).toEqual(shown.tools[0]!);
  return shown.tools[0]!;
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `+line ${i}`);

describe("previewDetail", () => {
  test("a card's worth of diff and command is left exactly as it was", () => {
    const tool = { id: "t", diff: lines(PREVIEW_DIFF_LINES).join("\n"), command: "ls" } as Partial<ToolRunInfo>;
    expect(preview(tool)).toEqual(tool as ToolRunInfo);
    // A trailing newline isn't another line.
    const ended = { id: "t", diff: `${lines(PREVIEW_DIFF_LINES).join("\n")}\n` } as Partial<ToolRunInfo>;
    expect(preview(ended).diffLines).toBeUndefined();
  });

  test("a longer diff keeps its first lines and says how many there were", () => {
    for (const end of ["", "\n"]) {
      const shown = preview({ diff: lines(100).join("\n") + end });
      expect(shown.diff).toBe(lines(PREVIEW_DIFF_LINES).join("\n"));
      expect(shown.diffLines).toBe(100);
      expect(shown.diffCut).toBe(true);
    }
  });

  test("long diff lines are cut", () => {
    const shown = preview({ diff: `+${"x".repeat(10_000)}\n+y` });
    expect(shown.diff).toBe(`+${"x".repeat(399)}\n+y`);
    // No line is missing, but it still isn't all of it.
    expect([shown.diffLines, shown.diffCut]).toEqual([undefined, true]);
  });

  test("a long command keeps its start, never half of an emoji, and says it was cut", () => {
    const shown = preview({ command: `${"a".repeat(PREVIEW_COMMAND_CHARS - 1)}😀 tail` });
    expect(shown.command).toBe("a".repeat(PREVIEW_COMMAND_CHARS - 1));
    expect(shown.commandCut).toBe(true);
  });

  test("the session it was given is not changed", () => {
    const tool = { diff: lines(50).join("\n"), command: "b".repeat(5_000) } as ToolRunInfo;
    const before = structuredClone(tool);
    preview(tool);
    expect(tool).toEqual(before);
  });
});
