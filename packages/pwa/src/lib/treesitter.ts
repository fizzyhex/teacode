// Tree-sitter highlighting in the browser (web-tree-sitter, WebAssembly): the
// same grammars, queries and colours as the desktop (assets/highlight/,
// crates/teacode-ui/src/highlight.rs). Loaded on demand as its own chunk, with
// each grammar fetched the first time a block in its language shows up.

import { Language, Parser, Query } from "web-tree-sitter";
import { kindForCapture, type HlKind, type HlToken } from "./highlight.ts";

/** Fetches a grammar file: `tree-sitter.wasm`, `tree-sitter-<x>.wasm` or `<lang>.scm`. */
export type FileLoader = (file: string) => Promise<Uint8Array | string>;

interface Loaded {
  parser: Parser;
  query: Query;
  /** Kind per capture index. */
  kinds: Array<HlKind | null>;
}

export interface TreeHighlighter {
  /** Tokens of `code` (concatenated they give back `code`), or null when the grammar can't load. */
  highlight(lang: string, wasm: string, code: string): Promise<HlToken[] | null>;
}

/** Where build.ts put each grammar file: file name → hashed /assets/ URL. */
declare const __TEACODE_HL_FILES__: Record<string, string>;

/** The app's highlighter: grammars fetched from the daemon (and kept by the service worker). */
export async function browserHighlighter(): Promise<TreeHighlighter> {
  const urls = __TEACODE_HL_FILES__;
  const load = async (file: string) => {
    const url = urls[file];
    if (!url) throw new Error(`no grammar file ${file}`);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
    return file.endsWith(".scm") ? res.text() : new Uint8Array(await res.arrayBuffer());
  };
  const runtime = await load("tree-sitter.wasm");
  return createTreeHighlighter(load, () => runtime as Uint8Array);
}

export function createTreeHighlighter(load: FileLoader, runtimeWasm: () => string | Uint8Array): TreeHighlighter {
  let ready: Promise<void> | null = null;
  const langs = new Map<string, Promise<Loaded | null>>();

  const init = () =>
    (ready ??= (async () => {
      const wasm = runtimeWasm();
      await Parser.init(
        typeof wasm === "string" ? { locateFile: () => wasm } : { wasmBinary: wasm },
      );
    })());

  const loadLang = (lang: string, wasm: string) => {
    let p = langs.get(lang);
    if (!p) {
      p = (async () => {
        try {
          await init();
          const [bin, src] = await Promise.all([load(wasm), load(`${lang}.scm`)]);
          const language = await Language.load(typeof bin === "string" ? new TextEncoder().encode(bin) : bin);
          const query = new Query(language, typeof src === "string" ? src : new TextDecoder().decode(src));
          const parser = new Parser();
          parser.setLanguage(language);
          return { parser, query, kinds: query.captureNames.map((n) => kindForCapture(n)) };
        } catch (err) {
          console.warn(`[highlight] ${lang}:`, err);
          return null;
        }
      })();
      langs.set(lang, p);
    }
    return p;
  };

  return {
    async highlight(lang, wasm, code) {
      const l = await loadLang(lang, wasm);
      if (!l) return null;
      const tree = l.parser.parse(code);
      if (!tree) return null;
      try {
        return paint(code, l, tree.rootNode);
      } finally {
        tree.delete();
      }
    },
  };
}

/**
 * Colours per character, as tree-sitter-highlight decides them: an inner node
 * over its parent, and for one node the last pattern that matches it (with
 * that pattern's capture, even one the palette doesn't colour).
 */
function paint(code: string, l: Loaded, root: Parameters<Query["captures"]>[0]): HlToken[] {
  const captures = l.query.captures(root);
  const sorted = captures
    .map((c) => ({ start: c.node.startIndex, end: c.node.endIndex, pattern: c.patternIndex, kind: l.kinds[l.query.captureNames.indexOf(c.name)] ?? null }))
    .filter((c) => c.end > c.start)
    .sort((a, b) => a.start - b.start || b.end - a.end || a.pattern - b.pattern);
  const kindAt = new Array<HlKind | null>(code.length).fill(null);
  for (const c of sorted) kindAt.fill(c.kind, c.start, Math.min(c.end, code.length));
  const out: HlToken[] = [];
  let i = 0;
  while (i < code.length) {
    const k = kindAt[i] ?? null;
    let j = i + 1;
    while (j < code.length && (kindAt[j] ?? null) === k) j++;
    out.push([k, code.slice(i, j)]);
    i = j;
  }
  return out;
}
