// Syntax highlighting for code blocks and tool output: Tree-sitter, with the
// desktop's grammars, queries and colours (assets/highlight/, shared with
// crates/teacode-ui/src/highlight.rs).
//
// Tree-sitter runs in WebAssembly (web-tree-sitter, lazy-loaded with each
// grammar on first use: see treesitter.ts). Until a block's grammar has loaded,
// and for the composer (which colours as you type), a small tokenising regex
// stands in for the few languages it knows; anything else shows plain.

import LANGUAGES from "../../../../assets/highlight/languages.json";
import PALETTE from "../../../../assets/highlight/palette.json";
import type { TreeHighlighter } from "./treesitter.ts";

/** A colour class (palette.json `kinds`): `.hl-<kind>`, written by build.ts. */
export type HlKind = keyof typeof PALETTE.kinds;
export type HlToken = [HlKind | null, string];

/** Code longer than this stays plain (as on the desktop). */
export const MAX_HIGHLIGHT_CHARS = 256 * 1024;

const ALIASES = new Map<string, string>();
for (const [name, entry] of Object.entries(LANGUAGES.languages)) {
  ALIASES.set(name, name);
  for (const a of entry.aliases) ALIASES.set(a, name);
}

/** The language a fence's info string asks for (`py`, `ZSH title=x`, `rust,ignore`), if highlighted. */
export function canonicalLang(info: string): string | null {
  const first = info.trim().split(/[\s,{]/)[0]!.replace(/^\./, "").toLowerCase();
  return (first && ALIASES.get(first)) || null;
}

// Sorted, as the desktop hands them to tree-sitter-highlight: on a tie, the first wins.
const CAPTURE_NAMES = (Object.keys(PALETTE.captures) as Array<keyof typeof PALETTE.captures>).sort();

/**
 * The kind of a query capture (`keyword.function` → keyword): of the palette's
 * names whose parts all appear in the capture's, the one with the most parts
 * (tree-sitter-highlight's rule, as on the desktop).
 */
export function kindForCapture(capture: string): HlKind | null {
  const parts = capture.split(".");
  let best: string | null = null;
  let bestLen = 0;
  for (const name of CAPTURE_NAMES) {
    const np = name.split(".");
    if (np.length > bestLen && np.every((p) => parts.includes(p))) {
      best = name;
      bestLen = np.length;
    }
  }
  return best ? (PALETTE.captures[best as keyof typeof PALETTE.captures] as HlKind) : null;
}

/** palette.json's colours: `.hl-<kind>` rules and the default text colour (for build.ts). */
export function paletteCss(): string {
  const rules = Object.entries(PALETTE.kinds).map(([k, c]) => `.hl-${k}{color:${c}}`);
  return `.md-body .md-code pre code,.tc-code{color:${PALETTE.default}}\n${rules.join("\n")}\n`;
}

interface LangSpec {
  keywords: Set<string>;
  constants: Set<string>;
  /** Built-in type names. */
  types?: Set<string>;
  lineComment?: RegExp;
  blockComment: boolean;
  strings: RegExp;
  /** `$VAR` / `${VAR}` (shell). */
  variables?: boolean;
  /** `name!(` macros (Rust). */
  macros?: boolean;
  /** `"key":` object keys (JSON). */
  jsonKeys?: boolean;
  /** Keywords match in any case (SQL); the sets hold lowercase words. */
  caseInsensitive?: boolean;
  /** From languages.json `fallback`: no type/property guessing, as on the desktop. */
  fromJson?: boolean;
}

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

interface FallbackJson {
  keywords?: string;
  constants?: string;
  types?: string;
  lineComment?: string;
  blockComment?: boolean;
  quotes?: string;
  caseInsensitive?: boolean;
  backslashEscapes?: boolean;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * languages.json `fallback` as a LangSpec: the keyword tokeniser for a
 * language without a desktop grammar (crates/teacode-ui/src/highlight.rs
 * `fallback_lines` reads the same entry).
 */
function specFromJson(f: FallbackJson): LangSpec {
  const ci = !!f.caseInsensitive;
  const set = (s?: string) => words(ci ? (s ?? "").toLowerCase() : (s ?? ""));
  const quotes = [...(f.quotes ?? "")].map((q) => {
    const e = escapeRe(q);
    // Unterminated: to the end, as the desktop does.
    return f.backslashEscapes === false ? `${e}[^${e}]*(?:${e}|$)` : `${e}(?:\\\\[\\s\\S]|[^${e}\\\\])*(?:${e}|$)`;
  });
  return {
    keywords: set(f.keywords),
    constants: set(f.constants),
    types: set(f.types),
    lineComment: f.lineComment ? new RegExp(`${escapeRe(f.lineComment)}[^\\n]*`, "y") : undefined,
    blockComment: !!f.blockComment,
    strings: new RegExp(quotes.join("|") || "(?!)", "y"),
    caseInsensitive: ci,
    fromJson: true,
  };
}

const JSON_SPECS = new Map<string, LangSpec>();
function jsonSpec(lang: string): LangSpec | null {
  const entry = (LANGUAGES.languages as Record<string, { fallback?: FallbackJson }>)[lang];
  if (!entry?.fallback) return null;
  let spec = JSON_SPECS.get(lang);
  if (!spec) JSON_SPECS.set(lang, (spec = specFromJson(entry.fallback)));
  return spec;
}

const RUST: LangSpec = {
  keywords: words(
    "as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while yield",
  ),
  constants: words("true false None Some Ok Err"),
  types: words("bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64"),
  lineComment: /\/\/[^\n]*/y,
  blockComment: true,
  strings: /b?r#*"[\s\S]*?"#*|b?"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\\n])'/y,
  macros: true,
};

const TS: LangSpec = {
  keywords: words(
    "abstract as async await break case catch class const continue debugger declare default delete do else enum export extends finally for from function get if implements import in instanceof interface keyof let new of private protected public readonly return satisfies set static super switch this throw try type typeof var void while with yield",
  ),
  constants: words("true false null undefined NaN Infinity"),
  types: words("string number boolean bigint symbol object any unknown never void"),
  lineComment: /\/\/[^\n]*/y,
  blockComment: true,
  strings: /"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/y,
};

const BASH: LangSpec = {
  keywords: words(
    "if then else elif fi for while until do done case esac in function return local export readonly declare unset shift break continue select time",
  ),
  constants: words("true false"),
  lineComment: /#[^\n]*/y,
  blockComment: false,
  strings: /"(?:\\[\s\S]|[^"\\])*"|'[^']*'/y,
  variables: true,
};

const JSON_SPEC: LangSpec = {
  keywords: new Set(),
  constants: words("true false null"),
  lineComment: /\/\/[^\n]*/y,
  blockComment: true,
  strings: /"(?:\\[\s\S]|[^"\\\n])*"/y,
  jsonKeys: true,
};

function specFor(lang: string): LangSpec | null {
  const name = canonicalLang(lang);
  switch (name) {
    case "rust":
      return RUST;
    case "typescript":
    case "javascript":
    case "tsx":
      return TS;
    case "bash":
      return BASH;
    case "json":
      return JSON_SPEC;
    default:
      return name ? jsonSpec(name) : null;
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}

/** Whether `lang` gets colours (otherwise the code is shown plain). */
export function isHighlighted(lang: string): boolean {
  return canonicalLang(lang) !== null;
}

/** Tokens of `code` as `[kind | null, text]`, in order; concatenated they give back `code`. */
export function tokenize(lang: string, code: string): Array<[HlKind | null, string]> {
  const spec = specFor(lang || "");
  if (!spec) return [[null, code]];
  const out: Array<[HlKind | null, string]> = [];
  const push = (kind: HlKind | null, text: string) => {
    const last = out[out.length - 1];
    if (last && last[0] === kind) last[1] += text;
    else out.push([kind, text]);
  };
  const at = (re: RegExp, i: number): string | null => {
    re.lastIndex = i;
    const m = re.exec(code);
    return m && m.index === i ? m[0] : null;
  };
  const ident = /[A-Za-z_$][\w$]*/y;
  const number = /0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?/y;

  let i = 0;
  while (i < code.length) {
    const c = code[i]!;
    let m: string | null;
    if (spec.lineComment && (m = at(spec.lineComment, i))) {
      // `#` only starts a shell comment at a word boundary (not in `a#b` or `$#`).
      if (spec !== BASH || i === 0 || /[\s;|&(]/.test(code[i - 1]!)) {
        push("comment", m);
        i += m.length;
        continue;
      }
    }
    if (spec.blockComment && code.startsWith("/*", i)) {
      const end = code.indexOf("*/", i + 2);
      const stop = end < 0 ? code.length : end + 2;
      push("comment", code.slice(i, stop));
      i = stop;
      continue;
    }
    if ((m = at(spec.strings, i))) {
      if (spec.jsonKeys && /^\s*:/.test(code.slice(i + m.length, i + m.length + 8))) push("property", m);
      else push("string", m);
      i += m.length;
      continue;
    }
    if (spec.variables && c === "$") {
      const v = at(/\$(?:\{[^}\n]*\}|[A-Za-z_]\w*|[0-9#?@*!$-])/y, i);
      if (v) {
        push("property", v);
        i += v.length;
        continue;
      }
    }
    if (/\d/.test(c) && (i === 0 || !/[\w$]/.test(code[i - 1]!)) && (m = at(number, i))) {
      push("number", m);
      i += m.length;
      continue;
    }
    if ((m = at(ident, i)) && (i === 0 || !/[\w$]/.test(code[i - 1]!))) {
      const next = code.slice(i + m.length).match(/^\s*(\(|!\()/);
      let kind: HlKind | null = null;
      const key = spec.caseInsensitive ? m.toLowerCase() : m;
      if (spec.keywords.has(key)) kind = "keyword";
      else if (spec.constants.has(key)) kind = "number";
      else if (spec.types?.has(key)) kind = "type";
      else if (spec.macros && code[i + m.length] === "!") kind = "function";
      else if (next && (next[1] === "(" || spec.macros)) kind = "function";
      else if (spec.fromJson) kind = null;
      else if (spec !== BASH && /^[A-Z][A-Za-z0-9]*[a-z][A-Za-z0-9]*$/.test(m)) kind = "type";
      else if (spec !== BASH && i > 0 && code[i - 1] === "." ) kind = "property";
      push(kind, m);
      i += m.length;
      continue;
    }
    if (/[{}()[\];,.:<>=+\-*/%!&|^~?@]/.test(c)) {
      push("punct", c);
      i += 1;
      continue;
    }
    push(null, c);
    i += 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tree-sitter (lazy)
// ---------------------------------------------------------------------------

/** True in a build that ships the grammars (build.ts; undefined outside one, as in tests). */
declare const __TEACODE_HL__: boolean | undefined;

/** Whether Tree-sitter can be asked at all. */
let available = (() => {
  try {
    return __TEACODE_HL__ === true;
  } catch {
    return false;
  }
})();
let treeHighlighter: Promise<TreeHighlighter | null> | null = null;

function getTreeHighlighter(): Promise<TreeHighlighter | null> {
  treeHighlighter ??= import("./treesitter.ts")
    .then((m) => m.browserHighlighter())
    .catch((err) => {
      console.warn("[highlight] Tree-sitter unavailable:", err);
      available = false;
      return null;
    });
  return treeHighlighter;
}

/** For tests: highlight with this instead of the lazy-loaded one. */
export function setTreeHighlighter(h: TreeHighlighter | null): void {
  treeHighlighter = Promise.resolve(h);
  available = h !== null;
  treeCache.clear();
}

const treeCache = new Map<string, HlToken[]>();
const cacheKey = (lang: string, code: string) => `${lang}\u0000${code}`;

/** The Tree-sitter grammar file for `lang`, if it has one. */
function wasmFor(lang: string): string | null {
  const entry = (LANGUAGES.languages as Record<string, { wasm: string | null }>)[lang];
  return entry?.wasm ?? null;
}

/** Whether Tree-sitter could still improve on what `highlightToHtml` gives now. */
export function canUpgrade(info: string, code: string): boolean {
  const lang = canonicalLang(info);
  return available && !!lang && !!wasmFor(lang) && code.length <= MAX_HIGHLIGHT_CHARS && !treeCache.has(cacheKey(lang, code));
}

/** Highlights `code` with Tree-sitter (loading its grammar); true when it has colours now. */
export async function upgradeHighlight(info: string, code: string): Promise<boolean> {
  const lang = canonicalLang(info);
  const wasm = lang ? wasmFor(lang) : null;
  if (!available || !lang || !wasm || code.length > MAX_HIGHLIGHT_CHARS) return false;
  const key = cacheKey(lang, code);
  if (treeCache.has(key)) return true;
  const h = await getTreeHighlighter();
  const tokens = h ? await h.highlight(lang, wasm, code) : null;
  if (!tokens) return false;
  if (treeCache.size > 400) treeCache.clear();
  treeCache.set(key, tokens);
  return true;
}

/** The best tokens available now: Tree-sitter's when cached, else the regex's. */
export function tokensNow(info: string, code: string): HlToken[] {
  const lang = canonicalLang(info);
  if (!lang || code.length > MAX_HIGHLIGHT_CHARS) return [[null, code]];
  return treeCache.get(cacheKey(lang, code)) ?? tokenize(info, code);
}

/** Escaped HTML for `code`, with `<span class="hl-…">` around highlighted tokens. */
export function highlightToHtml(lang: string, code: string): string {
  return tokensNow(lang, code)
    .map(([kind, text]) => (kind ? `<span class="hl-${kind}">${escapeHtml(text)}</span>` : escapeHtml(text)))
    .join("");
}

/**
 * What a command's output most likely is, from a cheap look: `json` for a
 * whole JSON document (or JSON lines), `diff` for a unified diff.
 */
export function sniffOutputLang(command: string | undefined, output: string): string | null {
  const t = output.trim();
  if (!t) return null;
  const cmd = (command ?? "").trimStart();
  const lines = t.split("\n");
  const first = lines[0] ?? "";
  if (
    first.startsWith("diff --git ") ||
    (first.startsWith("--- ") && (lines[1] ?? "").startsWith("+++ ")) ||
    (/^(?:git (?:diff|show)|diff )/.test(cmd) && t.includes("\n@@ "))
  ) {
    return "diff";
  }
  const isJson = (s: string) => {
    try {
      JSON.parse(s);
      return true;
    } catch {
      return false;
    }
  };
  if (((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) && t.length <= MAX_HIGHLIGHT_CHARS && isJson(t)) {
    return "json";
  }
  const head = lines.slice(0, 8);
  if (head[0]!.startsWith("{") && head.every((l) => isJson(l.trim()))) return "json";
  return null;
}
