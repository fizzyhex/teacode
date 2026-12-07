// What a finished command's tool card keeps of its output (ToolRunInfo.output),
// so a reloaded or newly opened session still shows it.

export const KEPT_OUTPUT_CHARS = 4_000;
export const KEPT_OUTPUT_LINES = 80;

// CSI (colours, cursor moves), OSC (titles, links) and lone escapes.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/**
 * The end of a command's output: ANSI codes removed, CRLF normalised, at most
 * KEPT_OUTPUT_LINES lines and KEPT_OUTPUT_CHARS characters, cut at a line
 * start and marked with a leading "…" line when cut. Undefined when empty.
 */
export function keptOutput(output: string): string | undefined {
  let text = output.replace(ANSI, "").replace(/\r\n/g, "\n").replace(/\s+$/, "");
  if (!text.trim()) return undefined;
  let cut = false;
  if (text.length > KEPT_OUTPUT_CHARS) {
    text = text.slice(-KEPT_OUTPUT_CHARS);
    const nl = text.indexOf("\n");
    if (nl >= 0 && nl < text.length - 1) text = text.slice(nl + 1);
    cut = true;
  }
  const lines = text.split("\n");
  if (lines.length > KEPT_OUTPUT_LINES) {
    text = lines.slice(-KEPT_OUTPUT_LINES).join("\n");
    cut = true;
  }
  return cut ? `…\n${text}` : text;
}
