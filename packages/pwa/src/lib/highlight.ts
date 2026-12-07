// Small syntax highlighter for fenced code: the same languages and colours as
// the desktop's Tree-sitter highlighter (crates/teacode-ui/src/highlight.rs),
// done with one tokenising regex per language so it costs no dependency.
// Unknown languages come back escaped and plain, like the desktop's fallback.

export type HlKind = "comment" | "keyword" | "string" | "number" | "function" | "type" | "property" | "punct";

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
}

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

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
  switch (lang.trim().split(/\s+/)[0]!.toLowerCase()) {
    case "rs":
    case "rust":
      return RUST;
    case "ts":
    case "typescript":
    case "js":
    case "javascript":
    case "tsx":
    case "jsx":
    case "mjs":
    case "cjs":
      return TS;
    case "sh":
    case "bash":
    case "zsh":
    case "shell":
      return BASH;
    case "json":
    case "jsonc":
      return JSON_SPEC;
    default:
      return null;
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}

/** Whether `lang` gets colours (otherwise the code is shown plain). */
export function isHighlighted(lang: string): boolean {
  return Boolean(lang.trim()) && specFor(lang) !== null;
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
      if (spec.keywords.has(m)) kind = "keyword";
      else if (spec.constants.has(m)) kind = "number";
      else if (spec.types?.has(m)) kind = "type";
      else if (spec.macros && code[i + m.length] === "!") kind = "function";
      else if (next && (next[1] === "(" || spec.macros)) kind = "function";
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

const CLASS: Record<HlKind, string> = {
  comment: "hl-comment",
  keyword: "hl-keyword",
  string: "hl-string",
  number: "hl-number",
  function: "hl-function",
  type: "hl-type",
  property: "hl-property",
  punct: "hl-punct",
};

/** Escaped HTML for `code`, with `<span class="hl-…">` around highlighted tokens. */
export function highlightToHtml(lang: string, code: string): string {
  return tokenize(lang, code)
    .map(([kind, text]) => (kind ? `<span class="${CLASS[kind]}">${escapeHtml(text)}</span>` : escapeHtml(text)))
    .join("");
}
