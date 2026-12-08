// A sent message drawn as markdown (like an agent's reply) with its chips kept.
//
// Mentions (`@model:"…"` pills, `@file`, `@Agent`, `$macro`, `[image #1]`) are
// found in the plain text only, never inside code spans or fences, and each is
// swapped for one private-use character before markdown sees it. MessageBody
// puts the chip back where that character lands in the rendered HTML (a
// paragraph, a list item, a table cell), and writes the original words back
// where it ended up in code after all (an indented block). The desktop does the
// same (crates/teacode-ui/src/user_md.rs).

import type { FileRef, ModelInfo } from "./protocol.ts";
import { tokenizeUserText, type UserPart } from "./chips.ts";
import { displayOf, pillInstance, pillModel, type PillPart, type SubagentRef } from "./pills.ts";

type Range = { start: number; end: number };

/** The chip a placeholder stands for, and the words it replaced. */
export type UserSlot = { raw: string } & (
  | Extract<PillPart, { kind: "pill" }>
  | Exclude<UserPart, { kind: "text" } | { kind: "color" }>
);

/** First private-use character handed out as a placeholder. */
export const SLOT_BASE = 0xe000;
const SLOT_MAX = 0x1000;
/** What code is masked with while mentions are looked for (no space, no word). */
const FILL = "\u0001";

export const slotChar = (i: number): string => String.fromCharCode(SLOT_BASE + i);
export const slotIndex = (ch: string): number => ch.charCodeAt(0) - SLOT_BASE;
export const isSlotChar = (ch: string): boolean => {
  const n = ch.charCodeAt(0) - SLOT_BASE;
  return n >= 0 && n < SLOT_MAX;
};

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** Where code sits in `text`: fenced blocks (to their closing fence, or the end) and `inline` spans. */
export function codeRanges(text: string): Range[] {
  const out: Range[] = [];
  let fence: { ch: string; len: number; start: number } | null = null;
  // Runs of text lines the inline scan reads (a code span can't cross a blank line).
  const chunks: Range[] = [];
  let chunk: Range | null = null;
  let at = 0;
  while (at <= text.length) {
    const nl = text.indexOf("\n", at);
    const end = nl < 0 ? text.length : nl;
    const line = text.slice(at, end).replace(/\r$/, "");
    if (fence) {
      const m = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (m && m[1]![0] === fence.ch && m[1]!.length >= fence.len) {
        out.push({ start: fence.start, end });
        fence = null;
      }
    } else {
      const m = FENCE_OPEN.exec(line);
      if (m && !(m[1]![0] === "`" && m[2]!.includes("`"))) {
        if (chunk) chunks.push(chunk);
        chunk = null;
        fence = { ch: m[1]![0]!, len: m[1]!.length, start: at };
      } else if (line.trim() === "") {
        if (chunk) chunks.push(chunk);
        chunk = null;
      } else {
        chunk = chunk ? { start: chunk.start, end } : { start: at, end };
      }
    }
    if (nl < 0) break;
    at = nl + 1;
  }
  if (fence) out.push({ start: fence.start, end: text.length });
  if (chunk) chunks.push(chunk);
  for (const c of chunks) out.push(...inlineCode(text, c));
  return out.sort((a, b) => a.start - b.start);
}

/** `code` spans in one run of text: a backtick string closed by one of the same length. */
function inlineCode(text: string, within: Range): Range[] {
  const out: Range[] = [];
  let i = within.start;
  while (i < within.end) {
    const c = text[i];
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c !== "`") {
      i++;
      continue;
    }
    let n = 0;
    while (text[i + n] === "`" && i + n < within.end) n++;
    let j = i + n;
    let close = -1;
    while (j < within.end) {
      if (text[j] !== "`") {
        j++;
        continue;
      }
      let m = 0;
      while (text[j + m] === "`" && j + m < within.end) m++;
      if (m === n) {
        close = j + m;
        break;
      }
      j += m;
    }
    if (close < 0) {
      i += n;
      continue;
    }
    out.push({ start: i, end: close });
    i = close;
  }
  return out;
}

/** `text` with each range filled over (same length), so a scan for mentions passes over it. */
export function maskRanges(text: string, ranges: readonly Range[]): string {
  let out = "";
  let at = 0;
  for (const r of ranges) {
    out += text.slice(at, r.start) + FILL.repeat(r.end - r.start);
    at = r.end;
  }
  return out + text.slice(at);
}

export interface UserMdContext {
  models: readonly ModelInfo[];
  subagents?: readonly SubagentRef[];
  aliases: string[];
  files: FileRef[];
  macroNames: string[];
  mediaNames: string[];
}

export interface UserMdPlan {
  /** The message as markdown, each mention one placeholder character (see slotChar). */
  source: string;
  slots: UserSlot[];
}

/**
 * The message as markdown source with its mentions lifted out. Model and
 * instance handles read as their labels, as they do everywhere; mentions in
 * code stay as typed.
 */
export function planUserMarkdown(text: string, ctx: UserMdContext): UserMdPlan {
  // The placeholders' own characters are never a message's.
  const raw = text.replace(/[-]/g, "�");
  const codes = codeRanges(raw);
  const d = displayOf(maskRanges(raw, codes), ctx.models, ctx.subagents);

  // Code moves when a handle before it is written as its (shorter or longer) label.
  const moves: Array<{ rawEnd: number; delta: number }> = [];
  let delta = 0;
  for (const p of [...d.pills].sort((a, b) => a.start - b.start)) {
    const rawStart = p.start - delta;
    delta += p.end - p.start - p.handle.length;
    moves.push({ rawEnd: rawStart + p.handle.length, delta });
  }
  const shiftAt = (rawAt: number) => moves.filter((m) => m.rawEnd <= rawAt).pop()?.delta ?? 0;
  let shown = d.text;
  for (const r of codes) {
    const s = shiftAt(r.start);
    shown = shown.slice(0, r.start + s) + raw.slice(r.start, r.end) + shown.slice(r.end + s);
  }

  // Mentions, by where they sit in the display text (the masked one: code has none).
  const found: Array<Range & { slot: UserSlot }> = [];
  const opts = { aliases: ctx.aliases, files: ctx.files, macroNames: ctx.macroNames, mediaNames: ctx.mediaNames };
  let at = 0;
  const pills = [...d.pills].sort((a, b) => a.start - b.start);
  const scan = (from: number, to: number) => {
    if (to <= from) return;
    let pos = from;
    for (const part of tokenizeUserText(d.text.slice(from, to), opts)) {
      // (A file's text leaves its `:12-40` suffix aside.)
      const end = pos + part.text.length + (part.kind === "file" ? part.suffix.length : 0);
      if (part.kind !== "text" && part.kind !== "color") found.push({ start: pos, end, slot: { ...part, raw: shown.slice(pos, end) } });
      pos = end;
    }
  };
  for (const p of pills) {
    scan(at, p.start);
    const part = pillPart(d.text.slice(p.start, p.end), p.handle, ctx);
    found.push({ start: p.start, end: p.end, slot: { ...part, raw: shown.slice(p.start, p.end) } });
    at = p.end;
  }
  scan(at, d.text.length);

  found.sort((a, b) => a.start - b.start);
  const slots: UserSlot[] = [];
  let source = "";
  at = 0;
  for (const f of found) {
    if (slots.length >= SLOT_MAX) break;
    source += shown.slice(at, f.start) + slotChar(slots.length);
    slots.push(f.slot);
    at = f.end;
  }
  return { source: source + shown.slice(at), slots };
}

/** A pill's parts, as UserText reads them from splitPills. */
function pillPart(shown: string, handle: string, ctx: UserMdContext): Extract<PillPart, { kind: "pill" }> {
  const pill = { start: 0, end: shown.length, handle };
  const instance = pillInstance(pill);
  if (instance) return { kind: "pill", label: shown, device: null, handle: null, instance };
  const { model, handle: parsed } = pillModel(pill, ctx.models);
  const suffix = model?.device ? ` · ${model.device.name}` : "";
  const hasSuffix = suffix && shown.endsWith(suffix) && shown.length > suffix.length;
  return {
    kind: "pill",
    label: hasSuffix ? shown.slice(0, -suffix.length) : shown,
    device: hasSuffix ? model!.device!.name : null,
    handle: parsed,
  };
}
