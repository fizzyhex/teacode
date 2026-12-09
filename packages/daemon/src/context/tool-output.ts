/**
 * How much of a tool's output goes into the model's context, and what it
 * costs there.
 *
 * Limits are by lines as well as characters, scaled to the model's window:
 * coi-sim session c17193b2 (32k window) got a 30,561-character result of
 * 10,010 lines of `0\r\n` that cost ~20k real tokens against a 7.6k
 * characters / 4 estimate, and compacted twice in 19 s. Reference points:
 * Codex keeps head and tail within ~256 lines / 10 KiB, OpenCode 2,000 lines
 * / 50 KB, Claude Code 30k characters. Over the limit, runs of repeated lines
 * fold to one line first, then the head (a third) and the tail (two thirds,
 * where errors and summaries land) are kept around a marker.
 */

export interface OutputLimits {
  maxChars: number;
  maxLines: number;
}

/** No window known (vendor agents' MCP calls, tests): Claude Code's 30k characters, OpenCode's 2,000 lines. */
export const DEFAULT_OUTPUT_LIMITS: OutputLimits = { maxChars: 30_000, maxLines: 2_000 };

/**
 * The limits for a model with a `contextWindow`-token window: about a tenth of
 * the window in characters (4k..30k: an 8k window gets ~1k tokens, 32k ~3.3k)
 * and window / 128 lines (100..2,000: 32k gets Codex's 256, 256k OpenCode's 2,000).
 */
export function toolOutputLimits(contextWindow?: number): OutputLimits {
  if (!contextWindow || contextWindow <= 0) return DEFAULT_OUTPUT_LIMITS;
  const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.floor(n)));
  return {
    maxChars: clamp(contextWindow * 0.4, 4_000, DEFAULT_OUTPUT_LIMITS.maxChars),
    maxLines: clamp(contextWindow / 128, 100, DEFAULT_OUTPUT_LIMITS.maxLines),
  };
}

/** Limits for about `tokens` tokens of output: ~3 characters a token, and up to three a line (dense lines such as `12\r\n`). */
export function limitsForTokens(tokens: number): OutputLimits {
  const t = Math.max(200, Math.floor(tokens));
  return { maxChars: t * 3, maxLines: Math.max(20, Math.floor(t / 3)) };
}

const lineCount = (text: string) => (text.length === 0 ? 0 : text.split("\n").length);

function fits(text: string, limits: OutputLimits): boolean {
  return text.length <= limits.maxChars && lineCount(text) <= limits.maxLines;
}

/** A run of the same line this long (or longer) folds to one line and a count. */
const MIN_REPEAT_RUN = 3;

/**
 * `text` with every run of three or more identical lines (a trailing `\r`
 * ignored) folded to the first line and a count of the rest.
 */
export function foldRepeatedLines(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const key = lines[i]!.replace(/\r$/, "");
    let j = i + 1;
    while (j < lines.length && lines[j]!.replace(/\r$/, "") === key) j++;
    const run = j - i;
    // A run that is the very end of the output, ending in a line break, has an empty last line: not a repeat.
    if (run >= MIN_REPEAT_RUN && !(key === "" && j === lines.length)) {
      out.push(lines[i]!);
      out.push(`...[the line above repeats ${run - 1} more times]...`);
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]!);
    }
    i = j;
  }
  return out.join("\n");
}

export interface TrimmedOutput {
  text: string;
  /** Something was left out (repeats folded, or the middle cut). */
  trimmed: boolean;
}

/**
 * `output` within `limits`: as it is when it fits; else with repeated lines
 * folded; else its first lines (a third of each limit) and its last (two
 * thirds) around a marker that says how much was cut.
 */
export function trimOutput(output: string, limits: OutputLimits): TrimmedOutput {
  if (fits(output, limits)) return { text: output, trimmed: false };
  const folded = foldRepeatedLines(output);
  if (fits(folded, limits)) return { text: folded, trimmed: true };

  const headChars = Math.floor(limits.maxChars / 3);
  const tailChars = limits.maxChars - headChars;
  const lines = folded.split("\n");
  if (lines.length <= limits.maxLines) {
    // Few, long lines: cut by characters.
    const cut = folded.length - headChars - tailChars;
    return { text: `${folded.slice(0, headChars)}\n...[${cut} chars cut]...\n${folded.slice(-tailChars)}`, trimmed: true };
  }
  const headLines = Math.max(1, Math.floor(limits.maxLines / 3));
  const tailLines = Math.max(1, limits.maxLines - headLines);
  let head = lines.slice(0, headLines).join("\n");
  let tail = lines.slice(-tailLines).join("\n");
  if (head.length > headChars) head = head.slice(0, headChars);
  if (tail.length > tailChars) tail = tail.slice(-tailChars);
  const cutLines = lines.length - lineCount(head) - lineCount(tail);
  const cutChars = folded.length - head.length - tail.length;
  const marker = cutLines > 0 ? `...[${cutLines} lines cut]...` : `...[${cutChars} chars cut]...`;
  return { text: `${head}\n${marker}\n${tail}`, trimmed: true };
}

/**
 * Tokens `text` costs a model, estimated: characters / 4, but never less than
 * a quarter-token per character plus one for each line break, line by line.
 * Short dense lines (`0\r\n`, digits, CRLF) cost about two tokens each where
 * characters / 4 counts under one; ordinary code and prose stay near / 4
 * (c17193b2's results: median real/estimate 1.01, against 1.11 for / 4).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let byLine = 0;
  let start = 0;
  for (;;) {
    const nl = text.indexOf("\n", start);
    const end = nl < 0 ? text.length : nl;
    const len = end - start - (end > start && text.charCodeAt(end - 1) === 13 ? 1 : 0);
    byLine += Math.ceil(len / 4);
    if (nl < 0) break;
    byLine += 1;
    start = nl + 1;
  }
  return Math.max(Math.ceil(text.length / 4), byLine);
}
