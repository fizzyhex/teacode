// The read-only file viewer behind path chips (code and text files), shared
// by the phone app and mirrored by the desktop (crates/teacode-ui/src/app/
// viewer.rs): which lines a chip points at, whether a file is text at all,
// how much of a big one is shown, and which highlighter reads it. Plain code
// only (no zod), so the PWA can bundle it.

/** Bytes of a file the viewer reads at most; past this it shows the first lines. */
export const VIEWER_MAX_BYTES = 1024 * 1024;
/** Lines the viewer shows at most. */
export const VIEWER_MAX_LINES = 10_000;
/** How much of a file's start decides whether it is text. */
export const SNIFF_BYTES = 8 * 1024;

/**
 * The lines a chip suffix or link fragment names: `:12`, `:12-40`, `12-40`,
 * `#L12`, `#L12-L40`, `L12-40` (a trailing `:col` is ignored). Reversed
 * ranges are put in order. Null for anything else, or line 0.
 */
export function parseLineRange(raw: string): [number, number] | null {
  const t = raw.trim().replace(/^[:#]/, "");
  const m = /^L?(\d{1,9})(?:-L?(\d{1,9}))?(?::\d+)?$/i.exec(t);
  if (!m) return null;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  if (a < 1 || b < 1) return null;
  return a <= b ? [a, b] : [b, a];
}

/** The `:12` / `:12-40` a chip shows for a range. */
export function formatLineRange([a, b]: [number, number]): string {
  return a === b ? `:${a}` : `:${a}-${b}`;
}

/**
 * A range held to the lines there are (1-based, inclusive), or null when it
 * starts past the end. `total` is what the viewer shows, so a range in a
 * file cut short stops at its last shown line.
 */
export function clampLineRange(range: [number, number] | null | undefined, total: number): [number, number] | null {
  if (!range || total < 1 || range[0] > total) return null;
  return [Math.max(1, range[0]), Math.min(total, range[1])];
}

/** How a file's bytes are text, or `binary` when they aren't. */
export type TextEncoding = "utf-8" | "utf-16le" | "utf-16be" | "binary";

/**
 * Whether a file's first bytes read as text: a UTF-16 byte-order mark says
 * so outright; otherwise a NUL byte, or many control characters, mean binary
 * (git's test, plus a check that catches NUL-free formats). Invalid UTF-8
 * alone doesn't: Latin-1 text still reads, with a few replaced characters.
 */
export function sniffTextEncoding(head: Uint8Array): TextEncoding {
  const n = Math.min(head.length, SNIFF_BYTES);
  if (n >= 2 && head[0] === 0xff && head[1] === 0xfe) return "utf-16le";
  if (n >= 2 && head[0] === 0xfe && head[1] === 0xff) return "utf-16be";
  let control = 0;
  for (let i = 0; i < n; i++) {
    const c = head[i]!;
    if (c === 0) return "binary";
    // Tab, line feed, form feed, carriage return and escape (ANSI colours) are text.
    if (c < 0x20 && c !== 9 && c !== 10 && c !== 12 && c !== 13 && c !== 27) control++;
    else if (c === 0x7f) control++;
  }
  return n > 0 && control / n > 0.1 ? "binary" : "utf-8";
}

export function isBinary(head: Uint8Array): boolean {
  return sniffTextEncoding(head) === "binary";
}

/** Decodes a file's (possibly cut-off) bytes as the encoding its start says. */
export function decodeText(bytes: Uint8Array, encoding: Exclude<TextEncoding, "binary">): string {
  const text = new TextDecoder(encoding).decode(bytes);
  return text.startsWith("﻿") ? text.slice(1) : text;
}

/** What the viewer shows of a text: its lines, and whether there was more. */
export interface ViewerText {
  lines: string[];
  /** The file went on past what is shown (by size or by line count). */
  truncated: boolean;
}

/**
 * A text's lines (`\n`, `\r\n` or `\r`), at most `maxLines`. `cut` says the
 * bytes stopped short of the file's end, so the last, partial line is
 * dropped (unless it is the only one).
 */
export function viewerLines(text: string, opts: { cut?: boolean; maxLines?: number } = {}): ViewerText {
  const max = opts.maxLines ?? VIEWER_MAX_LINES;
  const lines = text.split(/\r\n|\r|\n/);
  // A file ending in a newline has no empty last line.
  if (lines.length > 1 && lines[lines.length - 1] === "" && !opts.cut) lines.pop();
  let truncated = Boolean(opts.cut);
  if (opts.cut && lines.length > 1) lines.pop();
  if (lines.length > max) {
    lines.length = max;
    truncated = true;
  }
  return { lines, truncated };
}

/** Pictures, video and sound: chips for these keep their own handling (preview, player, app). */
const MEDIA_EXT =
  /\.(?:png|jpe?g|gif|webp|bmp|avif|ico|svg|tiff?|heic|mp4|m4v|mov|webm|mkv|avi|mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;
/** Files that are never text, so the viewer doesn't fetch them to find out. */
const BINARY_EXT =
  /\.(?:pdf|zip|gz|tgz|bz2|xz|7z|rar|zst|tar|exe|dll|so|dylib|bin|o|a|lib|obj|pdb|class|jar|war|wasm|pyc|node|iso|dmg|msi|apk|ipa|doc|docx|xls|xlsx|ppt|pptx|odt|ods|key|pages|numbers|psd|ai|blend|fbx|glb|gltf|unitypackage|ttf|otf|woff2?|eot|sqlite|db|mdb|parquet|npy|pt|onnx|safetensors|ckpt)$/i;

/** Whether a chip for `path` opens in the viewer (else: its media handling, or the OS app). */
export function opensInViewer(path: string): boolean {
  // A folder (`src/`) isn't a file.
  if (!path.trim() || /[\\/]$/.test(path)) return false;
  return !MEDIA_EXT.test(path) && !BINARY_EXT.test(path);
}

/** File names (no extension, or an unhelpful one) and the language that reads them. */
const NAMED_LANGS: Record<string, string> = {
  ".bashrc": "bash",
  ".bash_profile": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  ".envrc": "bash",
  "cargo.lock": "toml",
  "pipfile": "toml",
  ".babelrc": "json",
  ".eslintrc": "json",
  ".prettierrc": "json",
  "tsconfig.json": "jsonc",
};

/**
 * The language hint (a fence alias) the highlighter gets for a file: its
 * extension, or a known file name. The highlighters (desktop highlight.rs,
 * PWA lib/highlight.ts) decide whether they colour it.
 */
export function viewerLangHint(path: string): string {
  const name = (path.split(/[\\/]/).pop() ?? "").toLowerCase();
  const named = NAMED_LANGS[name];
  if (named) return named;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : "";
}
