// Inline markdown in the composer, by the desktop live editor's rules
// (crates/teacode-ui/src/live_md.rs for styling, doc.rs for the editing
// keys). The text box always holds the raw markdown that gets sent; a
// mirror layer behind it draws the same characters styled. A textarea can't
// hide characters, so every line is styled the way the desktop styles the
// line being edited: markup stays, dimmed.
//
// Everything here is pure: styling returns runs whose text concatenates back
// to the source exactly (the mirror must lay out like the textarea), and
// editing helpers return one `Edit` the composer applies as a single undo step.

import type { UserPart } from "./chips.ts";
import { tokenize, type HlKind } from "./highlight.ts";

export interface TextRange {
  start: number;
  end: number;
}

/** Replace `[start, end)` with `text`, then select `[selStart, selEnd)`. */
export interface Edit {
  start: number;
  end: number;
  text: string;
  selStart: number;
  selEnd: number;
}

/** Applies `edit` to `text` (what the textarea will hold afterwards). */
export function applyEditToText(text: string, edit: Edit): string {
  return text.slice(0, edit.start) + edit.text + text.slice(edit.end);
}

// ---------------------------------------------------------------------------
// Lines and blocks
// ---------------------------------------------------------------------------

/** Ranges of each line (newlines excluded). Always at least one. */
export function lineRanges(text: string): TextRange[] {
  const out: TextRange[] = [];
  let start = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    out.push({ start, end: i });
    start = i + 1;
  }
  out.push({ start, end: text.length });
  return out;
}

/** The line around offset `ix`. */
export function lineAt(text: string, ix: number): TextRange {
  const c = Math.max(0, Math.min(ix, text.length));
  const start = text.lastIndexOf("\n", c - 1) + 1;
  const nl = text.indexOf("\n", c);
  return { start, end: nl < 0 ? text.length : nl };
}

function leadingSpaces(s: string): number {
  let n = 0;
  while (n < s.length && s[n] === " ") n++;
  return n;
}

/** An opening code fence: fence char, run length, language. */
export function fenceOpen(line: string): { ch: string; n: number; lang: string } | null {
  const sp = leadingSpaces(line);
  if (sp > 3) return null;
  const rest = line.slice(sp);
  const ch = rest[0];
  if (ch !== "`" && ch !== "~") return null;
  let n = 0;
  while (rest[n] === ch) n++;
  if (n < 3) return null;
  const info = rest.slice(n).trim();
  if (ch === "`" && info.includes("`")) return null;
  return { ch, n, lang: info.split(/\s+/)[0] ?? "" };
}

function fenceClose(line: string, ch: string, n: number): boolean {
  const sp = leadingSpaces(line);
  if (sp > 3) return false;
  const rest = line.slice(sp);
  let run = 0;
  while (rest[run] === ch) run++;
  return run >= n && rest.slice(run).trim() === "";
}

export interface Fence {
  /** Line indices, delimiters included. */
  first: number;
  last: number;
  lang: string;
  /** False while the closing fence hasn't been typed (it runs to the end). */
  closed: boolean;
}

export function fences(text: string, lines: TextRange[] = lineRanges(text)): Fence[] {
  const out: Fence[] = [];
  const at = (i: number) => text.slice(lines[i]!.start, lines[i]!.end);
  for (let i = 0; i < lines.length; i++) {
    const open = fenceOpen(at(i));
    if (!open) continue;
    let close = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (fenceClose(at(j), open.ch, open.n)) {
        close = j;
        break;
      }
    }
    const last = close >= 0 ? close : lines.length - 1;
    out.push({ first: i, last, lang: open.lang, closed: close >= 0 });
    i = last;
  }
  return out;
}

/** Whether a newline typed at `caret` belongs to a code block (so Enter shouldn't send). */
export function inFence(text: string, caret: number): boolean {
  const lines = lineRanges(text);
  const li = lines.findIndex((r) => caret >= r.start && caret <= r.end);
  if (li < 0) return false;
  return fences(text, lines).some((f) => li >= f.first && (f.closed ? li < f.last : li <= f.last));
}

export type LineKind = "blank" | "heading" | "bullet" | "ordered" | "task" | "quote" | "rule" | "table" | "para";

export interface LinePrefix {
  kind: LineKind;
  /** Where the content starts after the markers (indent included). */
  contentStart: number;
  /** Heading level. */
  level?: number;
  /** Task state. */
  checked?: boolean;
}

function isRule(t: string): boolean {
  const c = t[0];
  if (c !== "-" && c !== "*" && c !== "_") return false;
  let n = 0;
  for (const x of t) {
    if (x === c) n++;
    else if (x !== " " && x !== "\t") return false;
  }
  return n >= 3;
}

/** `-`, `*`, `+` or `12.` / `12)`. */
function listMarker(s: string): { len: number; ordered: boolean } | null {
  const c = s[0];
  if (c === "-" || c === "*" || c === "+") return { len: 1, ordered: false };
  const m = /^(\d{1,9})[.)]/.exec(s);
  return m ? { len: m[0].length, ordered: true } : null;
}

function taskBox(s: string): boolean | null {
  if (s.length >= 3 && s[0] === "[" && s[2] === "]") {
    if (s[1] === " ") return false;
    if (s[1] === "x" || s[1] === "X") return true;
  }
  return null;
}

const wsLen = (s: string) => s.length - s.replace(/^[ \t]+/, "").length;

/** What `line` starts with (live_md.rs `line_prefix`). */
export function linePrefix(line: string, prevBlank = false): LinePrefix {
  const t = line.trim();
  if (!t) return { kind: "blank", contentStart: line.length };
  const sp = leadingSpaces(line);
  const rest = line.slice(sp);
  if (sp <= 3) {
    let hashes = 0;
    while (rest[hashes] === "#") hashes++;
    if (hashes >= 1 && hashes <= 6) {
      const after = rest.slice(hashes);
      if (after === "" || after[0] === " " || after[0] === "\t") {
        const ws = after.length - after.trimStart().length;
        return { kind: "heading", level: hashes, contentStart: sp + hashes + ws };
      }
    }
    if (prevBlank && isRule(t)) return { kind: "rule", contentStart: line.length };
    if (rest[0] === ">") return { kind: "quote", contentStart: sp + 1 + (rest[1] === " " ? 1 : 0) };
    if (rest[0] === "|") return { kind: "table", contentStart: 0 };
  }
  const marker = listMarker(rest);
  if (marker) {
    const after = rest.slice(marker.len);
    const ws = wsLen(after);
    if (ws > 0 || after === "") {
      const body = after.slice(ws);
      const mark = taskBox(body);
      if (mark !== null) {
        const afterBox = body.slice(3);
        const ws2 = wsLen(afterBox);
        if (ws2 > 0 || afterBox === "") {
          return { kind: "task", checked: mark, contentStart: sp + marker.len + ws + 3 + ws2 };
        }
      }
      return { kind: marker.ordered ? "ordered" : "bullet", contentStart: sp + marker.len + ws };
    }
  }
  return { kind: "para", contentStart: 0 };
}

// ---------------------------------------------------------------------------
// Inline styling (live_md.rs `inline`, as drawn on the line being edited)
// ---------------------------------------------------------------------------

export const BOLD = 1;
export const ITALIC = 2;
export const CODE = 4;
export const STRIKE = 8;
export const LINK = 16;
/** Markup, drawn dim. */
export const MARKER = 32;
/** A list number, drawn secondary. */
export const GLYPH = 64;

const isPunct = (c: string | undefined) => c !== undefined && /^[!-/:-@[-`{-~]$/.test(c);
const isWs = (c: string | undefined) => c !== undefined && /^\s$/.test(c);
const isAlnum = (c: string | undefined) => c !== undefined && /^[A-Za-z0-9]$/.test(c);

function runLen(s: string, at: number, end: number, ch: string): number {
  let n = 0;
  while (at + n < end && s[at + n] === ch) n++;
  return n;
}

/** The next run of exactly `n` × `ch` at or after `from`. */
function findRun(s: string, from: number, end: number, ch: string, n: number): number {
  let i = from;
  while (i < end) {
    if (s[i] === ch) {
      const run = runLen(s, i, end, ch);
      if (run === n) return i;
      i += run;
    } else i++;
  }
  return -1;
}

function findEmphasisClose(s: string, from: number, end: number, ch: string, n: number): number {
  let i = from;
  while (i + n <= end) {
    if (s[i] === "`") {
      const run = runLen(s, i, end, "`");
      const close = findRun(s, i + run, end, "`", run);
      i = close >= 0 ? close + run : i + run;
      continue;
    }
    if (s[i] === ch) {
      const run = runLen(s, i, end, ch);
      const afterOk = ch === "*" || !isAlnum(s[i + run]);
      if (run >= n && i > from && !isWs(s[i - 1]) && afterOk) return i + run - n;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

/** `[label](target)` after the opening bracket at `from`: [index of `]`, index of `)`]. */
function parseLink(s: string, from: number, end: number): [number, number] | null {
  let depth = 0;
  let i = from;
  let labelEnd = -1;
  for (; i < end; i++) {
    const c = s[i];
    if (c === "\\") i++;
    else if (c === "[") depth++;
    else if (c === "]" && depth === 0) {
      labelEnd = i;
      break;
    } else if (c === "]") depth--;
  }
  if (labelEnd < 0 || s[labelEnd + 1] !== "(") return null;
  let paren = 0;
  let brace = 0;
  for (let j = labelEnd + 2; j < end; j++) {
    const c = s[j];
    if (c === "{") brace++;
    else if (c === "}") brace = Math.max(0, brace - 1);
    else if (c === "(") paren++;
    else if (c === ")" && paren === 0 && brace === 0) return j > labelEnd + 2 ? [labelEnd, j] : null;
    else if (c === ")") paren--;
  }
  return null;
}

/** Sets style flags for `[start, end)` of `s` into `out`. */
function inline(s: string, out: Uint8Array, start: number, end: number, flags: number): void {
  const mark = (a: number, b: number) => out.fill(MARKER, a, b);
  const keep = (a: number, b: number, f: number) => out.fill(f, a, b);
  let i = start;
  while (i < end) {
    const c = s[i]!;
    if (c === "\\" && i + 1 < end && isPunct(s[i + 1])) {
      mark(i, i + 1);
      keep(i + 1, i + 2, flags);
      i += 2;
      continue;
    }
    if (c === "`") {
      const n = runLen(s, i, end, "`");
      const close = findRun(s, i + n, end, "`", n);
      if (close >= 0) {
        mark(i, i + n);
        keep(i + n, close, flags | CODE);
        mark(close, close + n);
        i = close + n;
        continue;
      }
      keep(i, i + n, flags);
      i += n;
      continue;
    }
    if (c === "*" || c === "_") {
      const n = Math.min(runLen(s, i, end, c), 3);
      const opens = i + n < s.length && !isWs(s[i + n]) && (c === "*" || i === 0 || !isAlnum(s[i - 1]));
      if (opens) {
        const close = findEmphasisClose(s, i + n, end, c, n);
        if (close >= 0) {
          const f = n === 1 ? ITALIC : n === 2 ? BOLD : BOLD | ITALIC;
          mark(i, i + n);
          inline(s, out, i + n, close, flags | f);
          mark(close, close + n);
          i = close + n;
          continue;
        }
      }
      keep(i, i + n, flags);
      i += n;
      continue;
    }
    if (c === "~" && s[i + 1] === "~") {
      const close = s.indexOf("~~", i + 2);
      if (close > i + 2 && close + 2 <= end) {
        mark(i, i + 2);
        inline(s, out, i + 2, close, flags | STRIKE);
        mark(close, close + 2);
        i = close + 2;
        continue;
      }
    }
    const image = c === "!" && s[i + 1] === "[";
    if (c === "[" || image) {
      const openLen = image ? 2 : 1;
      const link = parseLink(s, i + openLen, end);
      if (link) {
        const [labelEnd, targetEnd] = link;
        mark(i, i + openLen);
        inline(s, out, i + openLen, labelEnd, flags | LINK);
        mark(labelEnd, targetEnd + 1);
        i = targetEnd + 1;
        continue;
      }
    }
    if ((c === "h" || c === "H") && (i === start || !isAlnum(s[i - 1]))) {
      const rest = s.slice(i, end);
      if (rest.startsWith("http://") || rest.startsWith("https://")) {
        const stop = rest.search(/[\s<>]/);
        let e = i + (stop < 0 ? rest.length : stop);
        while (e > i && ".,);:!?".includes(s[e - 1]!)) e--;
        keep(i, e, flags | LINK);
        i = e;
        continue;
      }
    }
    keep(i, i + 1, flags);
    i++;
  }
}

/** Style flags for every character of one ordinary (non-code) line. */
export function styleLine(line: string, prevBlank = false): { prefix: LinePrefix; flags: Uint8Array } {
  const prefix = linePrefix(line, prevBlank);
  const flags = new Uint8Array(line.length);
  const sp = leadingSpaces(line);
  const cs = prefix.contentStart;
  switch (prefix.kind) {
    case "blank":
      break;
    case "rule":
      flags.fill(MARKER);
      break;
    case "table":
      for (let i = 0; i < line.length; i++) if (line[i] === "|") flags[i] = MARKER;
      break;
    case "heading":
    case "quote":
    case "bullet":
    case "task":
      flags.fill(MARKER, sp, cs);
      inline(line, flags, Math.max(sp, cs), line.length, 0);
      break;
    case "ordered":
      flags.fill(GLYPH, 0, cs);
      inline(line, flags, cs, line.length, 0);
      break;
    case "para":
      inline(line, flags, 0, line.length, 0);
      break;
  }
  return { prefix, flags };
}

// ---------------------------------------------------------------------------
// The mirror: lines of styled runs
// ---------------------------------------------------------------------------

export type ChipKind = "agent" | "file" | "macro" | "media" | "model" | "model-dev" | "device";

export interface ChipRange extends TextRange {
  kind: ChipKind;
}

/** Source ranges of the chips in a tokenised draft (chips.ts `tokenizeUserText`). */
export function chipRangesFromParts(parts: UserPart[]): ChipRange[] {
  const out: ChipRange[] = [];
  let at = 0;
  for (const p of parts) {
    const len = p.text.length + (p.kind === "file" ? p.suffix.length : 0);
    if (p.kind === "agent" || p.kind === "file" || p.kind === "macro" || p.kind === "media") {
      out.push({ start: at, end: at + len, kind: p.kind });
    }
    at += len;
  }
  return out;
}

export interface MirrorRun {
  text: string;
  /** Style flags (BOLD, ITALIC, …). */
  flags: number;
  chip?: ChipKind;
  /** Syntax colour inside a code block. */
  hl?: HlKind;
}

export type MirrorLineKind = LineKind | "fence" | "fence-delim";

export interface MirrorLine {
  kind: MirrorLineKind;
  /** Heading level. */
  level?: number;
  /** First / last line of a code block (for its rounded corners). */
  fenceFirst?: boolean;
  fenceLast?: boolean;
  runs: MirrorRun[];
}

function pushRun(runs: MirrorRun[], run: MirrorRun): void {
  const last = runs[runs.length - 1];
  if (last && last.flags === run.flags && last.chip === run.chip && last.hl === run.hl) last.text += run.text;
  else runs.push(run);
}

/**
 * The draft as styled lines. Joining every line's run texts with `\n` gives
 * back `text` exactly, so the mirror wraps like the textarea above it.
 */
export function mirrorLines(text: string, chips: ChipRange[] = []): MirrorLine[] {
  const lines = lineRanges(text);
  const out: MirrorLine[] = [];
  const fenceAt = new Map<number, Fence>();
  for (const f of fences(text, lines)) fenceAt.set(f.first, f);

  for (let li = 0; li < lines.length; li++) {
    const fence = fenceAt.get(li);
    if (fence) {
      const body = lines.slice(fence.first + 1, fence.closed ? fence.last : fence.last + 1);
      const code = body.length > 0 ? text.slice(body[0]!.start, body[body.length - 1]!.end) : "";
      const codeLines: MirrorRun[][] = [[]];
      for (const [kind, piece] of tokenize(fence.lang, code)) {
        piece.split("\n").forEach((part, k) => {
          if (k > 0) codeLines.push([]);
          if (part) pushRun(codeLines[codeLines.length - 1]!, { text: part, flags: 0, ...(kind ? { hl: kind } : {}) });
        });
      }
      const delim = (i: number): MirrorLine => ({
        kind: "fence-delim",
        runs: lines[i]!.end > lines[i]!.start ? [{ text: text.slice(lines[i]!.start, lines[i]!.end), flags: MARKER }] : [],
      });
      const block: MirrorLine[] = [delim(fence.first)];
      body.forEach((_, k) => block.push({ kind: "fence", runs: codeLines[k] ?? [] }));
      if (fence.closed) block.push(delim(fence.last));
      block[0]!.fenceFirst = true;
      block[block.length - 1]!.fenceLast = true;
      out.push(...block);
      li = fence.last;
      continue;
    }

    const r = lines[li]!;
    const line = text.slice(r.start, r.end);
    const prevBlank = li === 0 || text.slice(lines[li - 1]!.start, lines[li - 1]!.end).trim() === "";
    const { prefix, flags } = styleLine(line, prevBlank);
    const chipAt: Array<ChipKind | undefined> = new Array(line.length);
    for (const c of chips) {
      if (c.end <= r.start || c.start >= r.end) continue;
      for (let i = Math.max(c.start, r.start); i < Math.min(c.end, r.end); i++) {
        // A chip in a code span is just code.
        if (!(flags[i - r.start]! & CODE)) chipAt[i - r.start] = c.kind;
      }
    }
    const runs: MirrorRun[] = [];
    for (let i = 0; i < line.length; i++) {
      const chip = chipAt[i];
      pushRun(runs, { text: line[i]!, flags: flags[i]!, ...(chip ? { chip } : {}) });
    }
    out.push({ kind: prefix.kind, ...(prefix.level ? { level: prefix.level } : {}), runs });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Editing (doc.rs)
// ---------------------------------------------------------------------------

/** Moves `[s, e)` off chip edges: grows over a chip it cuts, then drops chips and spaces at either end. */
function settleSelection(text: string, s: number, e: number, chips: ChipRange[]): [number, number] {
  for (const c of chips) {
    if (c.start < s && s < c.end) s = c.start;
    if (c.start < e && e < c.end) e = c.end;
  }
  for (let moved = true; moved && s < e; ) {
    moved = false;
    while (s < e && isWs(text[s])) {
      s++;
      moved = true;
    }
    while (e > s && isWs(text[e - 1])) {
      e--;
      moved = true;
    }
    const head = chips.find((c) => c.start === s && c.end <= e);
    if (head) {
      s = head.end;
      moved = true;
    }
    const tail = chips.find((c) => c.end === e && c.start >= s);
    if (tail) {
      e = tail.start;
      moved = true;
    }
  }
  return [s, e];
}

/**
 * Ctrl+B / Ctrl+I / Ctrl+E / Ctrl+Shift+X: wrap or unwrap the selection in
 * `m`; with no selection, insert `mm` around the caret (or step out of an
 * empty pair). Chips stay whole and keep a space before them, so a formatted
 * `@agent` or `@file` is still a mention; spaces at the selection's ends stay
 * outside the markers.
 */
export function toggleWrap(text: string, selStart: number, selEnd: number, m: string, chips: ChipRange[] = []): Edit | null {
  const n = m.length;
  if (selStart === selEnd) {
    const c = selStart;
    if (text.slice(0, c).endsWith(m) && text.slice(c).startsWith(m)) {
      return { start: c - n, end: c + n, text: "", selStart: c - n, selEnd: c - n };
    }
    return { start: c, end: c, text: m + m, selStart: c + n, selEnd: c + n };
  }
  const raw = text.slice(selStart, selEnd);
  if (raw.length >= 2 * n && raw.startsWith(m) && raw.endsWith(m)) {
    const stripped = raw.slice(n, raw.length - n);
    return { start: selStart, end: selEnd, text: stripped, selStart, selEnd: selStart + stripped.length };
  }
  const [s, e] = settleSelection(text, selStart, selEnd, chips);
  if (s >= e) return null;
  const inner = text.slice(s, e);
  if (inner.length >= 2 * n && inner.startsWith(m) && inner.endsWith(m)) {
    const stripped = inner.slice(n, inner.length - n);
    return { start: s, end: e, text: stripped, selStart: s, selEnd: s + stripped.length };
  }
  if (s >= n && text.slice(0, s).endsWith(m) && text.slice(e).startsWith(m)) {
    return { start: s - n, end: e + n, text: inner, selStart: s - n, selEnd: e - n };
  }
  return { start: s, end: e, text: `${m}${inner}${m}`, selStart: s + n, selEnd: e + n };
}

/** Ctrl+K: `[selection]()` with the caret in the target, or `[](url)` around a selected URL. */
export function insertLink(text: string, selStart: number, selEnd: number): Edit {
  const inner = text.slice(selStart, selEnd);
  if (inner.startsWith("http://") || inner.startsWith("https://")) {
    const c = selStart + 1;
    return { start: selStart, end: selEnd, text: `[](${inner})`, selStart: c, selEnd: c };
  }
  const c = inner ? selStart + inner.length + 3 : selStart + 1;
  return { start: selStart, end: selEnd, text: `[${inner}]()`, selStart: c, selEnd: c };
}

/** Whole lines covered by the selection. */
function selectedLines(text: string, s: number, e: number): TextRange {
  const end = e > s && text[e - 1] === "\n" ? e - 1 : e;
  return { start: lineAt(text, s).start, end: lineAt(text, end).end };
}

/**
 * Applies a line-local edit `[range, replacement]` to every selected line as
 * one edit, keeping the selection on the same text (doc.rs `edit_lines`).
 */
export function editLines(
  text: string,
  selStart: number,
  selEnd: number,
  f: (line: string) => [TextRange, string] | null,
): Edit | null {
  const block = selectedLines(text, selStart, selEnd);
  const edits: Array<[TextRange, string]> = [];
  let at = block.start;
  for (const line of text.slice(block.start, block.end).split("\n")) {
    const r = f(line);
    if (r) edits.push([{ start: at + r[0].start, end: at + r[0].end }, r[1]]);
    at += line.length + 1;
  }
  if (edits.length === 0) return null;
  let out = "";
  let pos = block.start;
  for (const [r, s] of edits) {
    out += text.slice(pos, r.start) + s;
    pos = r.end;
  }
  out += text.slice(pos, block.end);
  const map = (i: number) => {
    let shift = 0;
    for (const [r, s] of edits) {
      if (i >= r.end) shift += s.length - (r.end - r.start);
      else if (i > r.start) return r.start + shift + s.length;
    }
    return i + shift;
  };
  return { start: block.start, end: block.end, text: out, selStart: map(selStart), selEnd: map(selEnd) };
}

/** Ctrl+Enter: plain text → task, list item → task, task → ticked/unticked. */
export function cycleTask(line: string): [TextRange, string] {
  const p = linePrefix(line);
  if (p.kind === "task") {
    const open = line.slice(0, p.contentStart).lastIndexOf("[");
    return [{ start: open + 1, end: open + 2 }, p.checked ? " " : "x"];
  }
  if (p.kind === "bullet" || p.kind === "ordered") return [{ start: p.contentStart, end: p.contentStart }, "[ ] "];
  const sp = leadingSpaces(line);
  return [{ start: sp, end: sp }, "- [ ] "];
}

/** Ctrl+0…6: make `line` a heading of `level` (0 = plain text). */
export function setHeading(line: string, level: number): [TextRange, string] {
  const p = linePrefix(line);
  const end = p.kind === "heading" ? p.contentStart : 0;
  return [{ start: 0, end }, level === 0 ? "" : `${"#".repeat(level)} `];
}

function nextNumber(marker: string): string {
  const delim = marker.slice(-1);
  return `${Number(marker.slice(0, -1) || 0) + 1}${delim}`;
}

/**
 * What a newline at the end of `line` continues with: the next list/quote
 * prefix, and whether the item is empty (a newline there ends the list).
 */
export function continuation(line: string): { prefix: string; empty: boolean } | null {
  const p = linePrefix(line);
  const sp = leadingSpaces(line);
  const indent = line.slice(0, sp);
  const empty = line.slice(Math.min(p.contentStart, line.length)).trim() === "";
  const rest = line.slice(sp);
  let prefix: string;
  switch (p.kind) {
    case "bullet":
      prefix = `${indent}${rest[0]} `;
      break;
    case "task": {
      const mk = listMarker(rest);
      if (!mk) return null;
      const m = mk.ordered ? nextNumber(rest.slice(0, mk.len)) : rest.slice(0, mk.len);
      prefix = `${indent}${m} [ ] `;
      break;
    }
    case "ordered": {
      const mk = listMarker(rest);
      if (!mk) return null;
      prefix = `${indent}${nextNumber(rest.slice(0, mk.len))} `;
      break;
    }
    case "quote":
      prefix = "> ";
      break;
    default:
      return null;
  }
  return { prefix, empty };
}

/**
 * A newline at the selection: continues a list or quote (`- `, `1. `,
 * `- [ ] `, `> `), ends the list on an empty item, and is a plain newline
 * in a code block or anywhere else.
 */
export function newlineEdit(text: string, selStart: number, selEnd: number): Edit {
  const plain: Edit = { start: selStart, end: selEnd, text: "\n", selStart: selStart + 1, selEnd: selStart + 1 };
  if (selStart !== selEnd || inFence(text, selStart)) return plain;
  const c = selStart;
  const lb = lineAt(text, c);
  const line = text.slice(lb.start, lb.end);
  const cont = continuation(line);
  if (!cont) return plain;
  const content = lb.start + Math.min(linePrefix(line).contentStart, line.length);
  if (c < content) return plain;
  if (cont.empty) return { start: lb.start, end: lb.end, text: "", selStart: lb.start, selEnd: lb.start };
  const ins = `\n${cont.prefix}`;
  return { start: c, end: c, text: ins, selStart: c + ins.length, selEnd: c + ins.length };
}

/** Backspace right after a list/quote marker removes the marker. */
export function backspaceEdit(text: string, selStart: number, selEnd: number): Edit | null {
  if (selStart !== selEnd || inFence(text, selStart)) return null;
  const c = selStart;
  const lb = lineAt(text, c);
  const p = linePrefix(text.slice(lb.start, lb.end));
  const markerKind = p.kind === "bullet" || p.kind === "ordered" || p.kind === "task" || p.kind === "quote";
  if (!markerKind || p.contentStart === 0 || c !== lb.start + p.contentStart) return null;
  return { start: lb.start, end: c, text: "", selStart: lb.start, selEnd: lb.start };
}

/**
 * Tab / Shift+Tab on list or quote lines, or across several lines: indent by
 * two spaces / outdent. Elsewhere it's null, and Tab moves focus as usual.
 */
export function indentEdit(text: string, selStart: number, selEnd: number, outdent: boolean): Edit | null {
  const lb = lineAt(text, selStart);
  const kind = linePrefix(text.slice(lb.start, lb.end)).kind;
  const inList = kind !== "para" && kind !== "blank" && kind !== "heading";
  const multi = text.slice(selStart, selEnd).includes("\n");
  if (!inList && !multi) return null;
  return editLines(text, selStart, selEnd, (line) => {
    if (outdent) {
      const n = line.startsWith("\t") ? 1 : line[0] === " " ? (line[1] === " " ? 2 : 1) : 0;
      return n > 0 ? [{ start: 0, end: n }, ""] : null;
    }
    return line ? [{ start: 0, end: 0 }, "  "] : null;
  });
}

/** Alt+Up / Alt+Down: move the selected lines past their neighbour. */
export function moveLinesEdit(text: string, selStart: number, selEnd: number, up: boolean): Edit | null {
  const block = selectedLines(text, selStart, selEnd);
  const body = text.slice(block.start, block.end);
  if (up) {
    if (block.start === 0) return null;
    const prev = lineAt(text, block.start - 1);
    const shift = prev.end - prev.start + 1;
    return {
      start: prev.start,
      end: block.end,
      text: `${body}\n${text.slice(prev.start, prev.end)}`,
      selStart: selStart - shift,
      selEnd: selEnd - shift,
    };
  }
  if (block.end >= text.length) return null;
  const next = lineAt(text, block.end + 1);
  const shift = next.end - next.start + 1;
  return {
    start: block.start,
    end: next.end,
    text: `${text.slice(next.start, next.end)}\n${body}`,
    selStart: selStart + shift,
    selEnd: selEnd + shift,
  };
}

// ---------------------------------------------------------------------------
// Keyboard shortcuts
// ---------------------------------------------------------------------------

export type MdShortcut =
  | { kind: "wrap"; marker: string }
  | { kind: "link" }
  | { kind: "task" }
  | { kind: "heading"; level: number };

/** The letter a key event names: its character on Latin layouts, else the physical key. */
function keyLetter(e: Pick<KeyboardEvent, "key" | "code">): string {
  if (/^[a-z0-9]$/i.test(e.key)) return e.key.toLowerCase();
  const code = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(e.code);
  return code ? (code[1] ?? code[2]!).toLowerCase() : e.key.toLowerCase();
}

/**
 * The markdown shortcut a key press means in the composer (doc.rs `key_down`):
 * Ctrl or Cmd with B bold, I italic, E code, Shift+X strikethrough, K link,
 * Enter task, 0–6 heading.
 */
export function mdShortcut(e: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">): MdShortcut | null {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return null;
  if (e.key === "Enter") return e.shiftKey ? null : { kind: "task" };
  const k = keyLetter(e);
  if (e.shiftKey) return k === "x" ? { kind: "wrap", marker: "~~" } : null;
  switch (k) {
    case "b":
      return { kind: "wrap", marker: "**" };
    case "i":
      return { kind: "wrap", marker: "*" };
    case "e":
      return { kind: "wrap", marker: "`" };
    case "k":
      return { kind: "link" };
  }
  if (/^[0-6]$/.test(k)) return { kind: "heading", level: Number(k) };
  return null;
}

/** The edit a shortcut makes on `text` with the selection `[s, e)`. */
export function shortcutEdit(sc: MdShortcut, text: string, s: number, e: number, chips: ChipRange[] = []): Edit | null {
  switch (sc.kind) {
    case "wrap":
      return toggleWrap(text, s, e, sc.marker, chips);
    case "link":
      return insertLink(text, s, e);
    case "task":
      return editLines(text, s, e, cycleTask);
    case "heading":
      return editLines(text, s, e, (line) => setHeading(line, sc.level));
  }
}
