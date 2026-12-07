// What the desktop draws as chips, read the same way here:
// - in sent messages (crates/teacode-ui/src/app.rs render_user_message):
//   `@file[:12-40]` (amber), `@Agent[ #2]` (blue), `$macro` / `$skill`
//   (purple), `[image #1]` media tokens (green), and colour literals with a swatch;
// - in agent replies (crates/teacode-ui/src/markdown.rs parse_inlines): the
//   special link targets (reply, prompt, script, tab) and bare tab ids.

import type { FileRef } from "./protocol.ts";

// ---------------------------------------------------------------------------
// Colours (prompt_link.rs find_colors / parse_color)
// ---------------------------------------------------------------------------

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseHexDigits(h: string): Rgba | null {
  const n = h.length;
  if (![3, 4, 6, 8].includes(n) || !/^[0-9a-fA-F]+$/.test(h)) return null;
  const full = n <= 4 ? [...h].map((c) => c + c).join("") : h;
  const v = (i: number) => Number.parseInt(full.slice(i, i + 2), 16);
  return { r: v(0), g: v(2), b: v(4), a: full.length === 8 ? v(6) / 255 : 1 };
}

export function parseColor(s: string): Rgba | null {
  const t = s.trim();
  if (t.startsWith("#")) return parseHexDigits(t.slice(1));
  const m = /^rgba?\((.*)\)$/i.exec(t);
  if (!m) return null;
  const parts = m[1]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const chan = (p: string): number | null => {
    const pct = p.endsWith("%");
    const v = Number(pct ? p.slice(0, -1) : p);
    if (!Number.isFinite(v)) return null;
    if (pct) return Math.round(Math.min(100, Math.max(0, v)) * 2.55);
    return v >= 0 && v <= 255 ? Math.round(v) : null;
  };
  const r = chan(parts[0]!);
  const g = chan(parts[1]!);
  const b = chan(parts[2]!);
  if (r === null || g === null || b === null) return null;
  let a = 1;
  if (parts[3]) {
    const pct = parts[3].endsWith("%");
    const v = Number(pct ? parts[3].slice(0, -1) : parts[3]);
    if (!Number.isFinite(v)) return null;
    a = Math.min(1, Math.max(0, pct ? v / 100 : v));
  }
  return { r, g, b, a };
}

/** `rgba(…)` for a parsed colour: the only form ever put into a style. */
export function cssColor(c: Rgba): string {
  return `rgba(${c.r}, ${c.g}, ${c.b}, ${Math.round(c.a * 1000) / 1000})`;
}

/** Colour literals (`#3b82f6`, `#fff`, `rgb(…)`, `rgba(…)`) in `text`, like the desktop. */
export function findColors(text: string): Array<{ start: number; end: number; color: Rgba }> {
  const out: Array<{ start: number; end: number; color: Rgba }> = [];
  let i = 0;
  while (i < text.length) {
    const prev = i > 0 ? text[i - 1]! : "";
    const prevOk = !/[A-Za-z0-9&_]/.test(prev);
    if (text[i] === "#" && prevOk) {
      let j = i + 1;
      while (j < text.length && /[0-9a-fA-F]/.test(text[j]!)) j++;
      const n = j - i - 1;
      const nextOk = j >= text.length || !/[A-Za-z0-9_]/.test(text[j]!);
      const hasLetter = /[a-fA-F]/.test(text.slice(i + 1, j));
      const lenOk = n === 6 || n === 8 || ((n === 3 || n === 4) && hasLetter);
      const c = nextOk && lenOk ? parseHexDigits(text.slice(i + 1, j)) : null;
      if (c) {
        out.push({ start: i, end: j, color: c });
        i = j;
        continue;
      }
    }
    if (prevOk && /^rgba?\(/i.test(text.slice(i, i + 5))) {
      const close = text.indexOf(")", i);
      if (close > i && close - i < 40) {
        const c = parseColor(text.slice(i, close + 1));
        if (c) {
          out.push({ start: i, end: close + 1, color: c });
          i = close + 1;
          continue;
        }
      }
    }
    i++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Sent messages
// ---------------------------------------------------------------------------

export type UserPart =
  | { kind: "text"; text: string }
  | { kind: "color"; text: string; color: Rgba }
  | { kind: "file"; text: string; suffix: string; file: FileRef }
  | { kind: "agent"; text: string; alias: string }
  | { kind: "macro"; text: string; name: string }
  | { kind: "media"; text: string; name: string };

/** `:12` / `:12-40` right after a file token (a trailing `-` counts, as on the desktop). */
function lineSuffixLen(rest: string): number {
  const m = /^:(\d+)(-\d*)?/.exec(rest);
  return m ? m[0].length : 0;
}

const FILE_AFTER_OK = /^(?:$|[\s,;:!?).])/;

type Range = { start: number; end: number };
const overlaps = (a: Range, b: Range) => a.start < b.end && b.start < a.end;

function fileRanges(text: string, files: FileRef[]): Array<Range & { file: FileRef; suffix: number }> {
  const out: Array<Range & { file: FileRef; suffix: number }> = [];
  // Longest first, so `@docs/plan.md` wins over a `@plan.md` inside it.
  for (const file of [...files].sort((a, b) => b.label.length - a.label.length)) {
    const token = `@${file.label}`;
    let from = 0;
    for (let at = text.indexOf(token, from); at >= 0; at = text.indexOf(token, from)) {
      let end = at + token.length;
      const suffix = lineSuffixLen(text.slice(end));
      end += suffix;
      const beforeOk = at === 0 || /\s/.test(text[at - 1]!);
      const afterOk = FILE_AFTER_OK.test(text.slice(end));
      const r = { start: at, end };
      if (beforeOk && afterOk && !out.some((o) => overlaps(o, r))) out.push({ ...r, file, suffix });
      from = end;
    }
  }
  return out;
}

/** input.rs mention_ranges: `@alias` (known, any case) with an optional ` #2` instance. */
function agentRanges(text: string, aliases: string[]): Array<Range & { alias: string }> {
  const out: Array<Range & { alias: string }> = [];
  const re = /@([\p{L}\p{N}._-]+)/gu;
  for (const m of text.matchAll(re)) {
    const at = m.index!;
    if (at > 0 && !/\s/.test(text[at - 1]!)) continue;
    const word = m[1]!;
    // Longest alias the word starts with, ending at a word boundary (`@Gemini.` → Gemini).
    const alias = aliases
      .filter((a) => word.toLowerCase().startsWith(a.toLowerCase()))
      .sort((a, b) => b.length - a.length)
      .find((a) => a.length === word.length || !/[\p{L}\p{N}_-]/u.test(word[a.length]!));
    if (!alias) continue;
    let end = at + 1 + alias.length;
    const inst = /^ #\d+/.exec(text.slice(end));
    if (inst) end += inst[0].length;
    out.push({ start: at, end, alias });
  }
  return out;
}

/** input.rs macro_ranges: `$name` after start/space/`([\"'`, for known names. */
function macroRanges(text: string, names: string[]): Array<Range & { name: string }> {
  if (names.length === 0) return [];
  const lower = new Set(names.map((n) => n.toLowerCase()));
  const out: Array<Range & { name: string }> = [];
  for (const m of text.matchAll(/\$([A-Za-z][A-Za-z0-9_:-]*)/g)) {
    const at = m.index!;
    if (at > 0 && !/[\s(["']/.test(text[at - 1]!)) continue;
    if (lower.has(m[1]!.toLowerCase())) out.push({ start: at, end: at + m[0].length, name: m[1]! });
  }
  return out;
}

function mediaRanges(text: string, names: string[]): Array<Range & { name: string }> {
  const out: Array<Range & { name: string }> = [];
  for (const name of names) {
    const token = `[${name}]`;
    for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + token.length)) {
      out.push({ start: at, end: at + token.length, name });
    }
  }
  return out;
}

/**
 * A sent message split into text and chips, by the desktop's rules: files
 * first (they outrank an agent alias sharing their first word), then agents,
 * macros and media tokens, never overlapping; colour literals in the plain
 * text get a swatch.
 */
export function tokenizeUserText(
  text: string,
  opts: { aliases: string[]; files: FileRef[]; macroNames: string[]; mediaNames: string[] },
): UserPart[] {
  type Hit = Range & { part: UserPart };
  const hits: Hit[] = [];
  const add = (r: Range, part: UserPart) => {
    if (!hits.some((h) => overlaps(h, r))) hits.push({ ...r, part });
  };
  for (const f of fileRanges(text, opts.files)) {
    const body = text.slice(f.start, f.end - f.suffix);
    add(f, { kind: "file", text: body, suffix: text.slice(f.end - f.suffix, f.end), file: f.file });
  }
  for (const a of agentRanges(text, opts.aliases)) add(a, { kind: "agent", text: text.slice(a.start, a.end), alias: a.alias });
  for (const m of macroRanges(text, opts.macroNames)) add(m, { kind: "macro", text: text.slice(m.start, m.end), name: m.name });
  for (const m of mediaRanges(text, opts.mediaNames)) add(m, { kind: "media", text: text.slice(m.start, m.end), name: m.name });
  hits.sort((a, b) => a.start - b.start);

  const out: UserPart[] = [];
  const pushText = (s: string) => {
    let at = 0;
    for (const c of findColors(s)) {
      if (c.start > at) out.push({ kind: "text", text: s.slice(at, c.start) });
      out.push({ kind: "color", text: s.slice(c.start, c.end), color: c.color });
      at = c.end;
    }
    if (at < s.length) out.push({ kind: "text", text: s.slice(at) });
  };
  let at = 0;
  for (const h of hits) {
    if (h.start > at) pushText(text.slice(at, h.start));
    out.push(h.part);
    at = h.end;
  }
  if (at < text.length) pushText(text.slice(at));
  return out;
}

// ---------------------------------------------------------------------------
// Agent replies: special link targets (markdown.rs parse_inlines)
// ---------------------------------------------------------------------------

export type SpecialLink =
  | { kind: "reply"; text: string }
  | { kind: "prompt"; template: string }
  | { kind: "script"; path: string; args: string; template: boolean }
  | { kind: "tab"; tabId: string };

const TAB_ID_CHAR = /[A-Za-z0-9_-]/;

/** `<session>:chat`, `<session>:sub|term|browser|doc:<id>`. */
export function isTabId(s: string): boolean {
  const parts = s.split(":");
  const ok = (p: string | undefined) => Boolean(p) && [...p!].every((c) => TAB_ID_CHAR.test(c));
  if (!ok(parts[0])) return false;
  if (parts[1] === "chat") return parts.length === 2;
  if (["sub", "term", "browser", "doc"].includes(parts[1] ?? "")) return parts.length === 3 && ok(parts[2]);
  return false;
}

/** Bare tab ids in prose, as on the desktop (not inside a path or a longer id). */
export function findTabIds(text: string): Range[] {
  const out: Range[] = [];
  for (const m of text.matchAll(/[A-Za-z0-9_:-]+/g)) {
    const at = m.index!;
    const prev = at > 0 ? text[at - 1]! : "";
    if (prev === "/" || prev === ":") continue;
    if (isTabId(m[0])) out.push({ start: at, end: at + m[0].length });
  }
  return out;
}

const SCRIPT_EXTS = [".sh", ".py", ".js", ".ts", ".mjs", ".cjs", ".ps1", ".bat", ".cmd", ".rb", ".pl"];

export function isTemplate(target: string): boolean {
  const open = target.indexOf("{");
  return open >= 0 && target.indexOf("}", open) > open;
}

function splitScriptTarget(target: string): { path: string; rest: string } | null {
  const t = target.trim();
  if (!t) return null;
  let head: string;
  let rest: string;
  const q = t[0];
  if (q === '"' || q === "'") {
    const close = t.indexOf(q, 1);
    if (close < 0) return null;
    head = t.slice(1, close);
    rest = t.slice(close + 1).trim();
  } else {
    const ws = t.search(/\s/);
    head = ws < 0 ? t : t.slice(0, ws);
    rest = ws < 0 ? "" : t.slice(ws).trim();
  }
  const lower = head.toLowerCase();
  if (/^(?:https?:\/\/|mailto:|tab:)/.test(lower)) return null;
  if (!SCRIPT_EXTS.some((ext) => lower.endsWith(ext))) return null;
  return { path: head, rest };
}

function isProseTarget(t: string): boolean {
  const s = t.trim();
  if (!s.includes(" ") || s.includes("://")) return false;
  if (/^(?:\/|\.\/|\.\.\/|#|<)/.test(s)) return false;
  return !s.endsWith('"');
}

/**
 * The desktop's reading of a `[label](target)` target, for the targets that
 * aren't plain links: quoted or prose replies, prompt templates, local
 * scripts and tab ids. Null for ordinary links (web, file, anchors).
 */
export function classifyLinkTarget(target: string): SpecialLink | null {
  const t = target.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return { kind: "reply", text: t.slice(1, -1) };
  const script = splitScriptTarget(t);
  if (script) return { kind: "script", path: script.path, args: script.rest, template: isTemplate(script.rest) };
  if (isTemplate(t)) return { kind: "prompt", template: t };
  if (t.startsWith("tab:")) return { kind: "tab", tabId: t.slice(4) };
  if (isTabId(t)) return { kind: "tab", tabId: t };
  if (isProseTarget(t)) return { kind: "reply", text: t };
  return null;
}

/**
 * Where a link target closes: the `)` that balances `(` and `{}` (so
 * `Set opacity to {@range(0,100)}%.` is one target). -1 if it never does.
 */
export function findTargetClose(s: string, from: number): number {
  let paren = 0;
  let brace = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i];
    if (c === "\n" && brace === 0) return -1;
    if (c === "{") brace++;
    else if (c === "}") brace = Math.max(0, brace - 1);
    else if (c === "(") paren++;
    else if (c === ")") {
      if (paren === 0 && brace === 0) return i;
      paren = Math.max(0, paren - 1);
    }
  }
  return -1;
}

/**
 * A prompt template with each `{a|*b}` choice at its default (the starred
 * option, else the first). Free inputs (`{@text}`) stay as placeholders.
 */
export function templateDefaultText(template: string): string {
  return template
    .replace(/\{([^{}]*)\}/g, (whole, inner: string) => {
      const options = inner.split("|").map((o) => o.trim());
      const chosen = options.find((o) => o.startsWith("*")) ?? options[0] ?? "";
      const value = chosen.replace(/^\*/, "");
      return value.startsWith("@") || !value ? whole : value;
    })
    .trim();
}
