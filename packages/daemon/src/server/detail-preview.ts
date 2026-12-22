import type { SessionDetail, ToolRunInfo } from "@teacode/protocol";

/** Diff lines a tool card draws before "… N more"; the desktop's `render_diff_preview` draws as many. */
export const PREVIEW_DIFF_LINES = 12;
/** A longer diff line runs off any card. */
const PREVIEW_LINE_CHARS = 400;
/** Cards draw a command's first line; the rest is only read to tell what kind of command it is. */
export const PREVIEW_COMMAND_CHARS = 1_000;

/** `text`'s first `max` characters, never ending in half of a surrogate pair (strict JSON parsers refuse those). */
function head(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

function previewTool(tool: ToolRunInfo): ToolRunInfo {
  const { diff, command } = tool;
  const next: ToolRunInfo = { ...tool };
  let cut = false;
  if (diff) {
    // Only the start is split out: a diff can be megabytes.
    let end = -1;
    for (let i = 0; i < PREVIEW_DIFF_LINES; i++) {
      end = diff.indexOf("\n", end + 1);
      if (end < 0) break;
    }
    const start = end < 0 ? diff : diff.slice(0, end);
    const lines = start.split("\n");
    if (end >= 0 && end < diff.length - 1) {
      let total = diff.endsWith("\n") ? 0 : 1;
      for (let i = diff.indexOf("\n"); i >= 0; i = diff.indexOf("\n", i + 1)) total++;
      next.diffLines = total;
      cut = true;
    }
    if (lines.some((l) => l.length > PREVIEW_LINE_CHARS)) cut = true;
    if (cut) {
      next.diff = lines.map((l) => head(l, PREVIEW_LINE_CHARS)).join("\n");
      next.diffCut = true;
    }
  }
  if (command && command.length > PREVIEW_COMMAND_CHARS) {
    next.command = head(command, PREVIEW_COMMAND_CHARS);
    next.commandCut = true;
    cut = true;
  }
  return cut ? next : tool;
}

/**
 * `detail` with long diffs and commands cut to what tool cards draw: a long
 * session with subagents goes from ~20 MB (over some websocket clients' frame
 * limit) to a few. `tool.command` has the whole command, for copying, and the whole diff.
 */
export function previewDetail(detail: SessionDetail): SessionDetail {
  return {
    ...detail,
    tools: detail.tools.map(previewTool),
    subagents: detail.subagents.map((sub) => ({ ...sub, tools: sub.tools.map(previewTool) })),
  };
}
