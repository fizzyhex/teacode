// Local files named in a transcript (`[name](file:///…)`, `![alt](./pic.png)`,
// `@file` mentions), shared by the daemon and the phone app so both sides
// agree on which files a session references and what each one is called in a
// URL. Plain code only: no zod, so the PWA can bundle it.

/**
 * The local path a link target names, normalised (forward slashes, percent
 * escapes decoded, `file://` and any `#fragment` / `?query` dropped), or null
 * for anything that isn't a local file: web URLs, other schemes, in-page
 * anchors and network (UNC) paths.
 */
export function fileLinkPath(rawTarget: string): string | null {
  let t = rawTarget.trim();
  if (t.startsWith("<") && t.endsWith(">")) t = t.slice(1, -1).trim();
  if (!t || t.startsWith("#")) return null;

  if (/^file:/i.test(t)) {
    t = t.replace(/^file:(?:\/\/(?:localhost)?)?/i, "");
    t = t.replace(/[?#].*$/, "");
    t = safeDecode(t);
    // `file:///C:/x` → `C:/x`
    if (/^\/[A-Za-z]:[\\/]/.test(t)) t = t.slice(1);
  } else {
    // Another scheme (`https:`, `javascript:`, `tab:` …) is not a file; a drive letter is.
    if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(t) && !/^[A-Za-z]:[\\/]/.test(t)) return null;
    t = t.replace(/#L\d+(?:-L?\d+)?$/i, "");
    t = safeDecode(t);
  }

  t = t.replaceAll("\\", "/");
  // UNC / protocol-relative: a network share, never fetched on anyone's behalf.
  if (!t || isNonLocalPath(t)) return null;
  if (/[\0\r\n]/.test(t)) return null;
  return t;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Whether a path names something that isn't a plain file on this machine: a
 * network share (`\\host\s`, `//host/s`, and `/\host\s`, which Windows
 * also reads as a share), a device or verbatim path (`\\.\pipe\x`,
 * `\\?\…`) or an NT object path (`\??\…`). Nothing should ever touch
 * one on anyone's behalf: even asking whether it exists connects to the host.
 */
export function isNonLocalPath(path: string): boolean {
  const t = path.trim().replaceAll("\\", "/");
  return t.startsWith("//") || t.startsWith("/??/");
}

/** Whether a normalised path is absolute (`/x`, `C:/x`) or home-relative (`~/x`). */
export function isAbsoluteFilePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:\//.test(path) || path === "~" || path.startsWith("~/");
}

/** The last path segment (the file's name). */
export function fileBaseName(path: string): string {
  const parts = path.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** `[label](target)` / `![alt](target)` / `<file:…>` targets in markdown, in order. */
export function markdownLinkTargets(markdown: string): string[] {
  const out: string[] = [];
  const link = /!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
  for (const m of markdown.matchAll(link)) if (m[1]) out.push(m[1]);
  for (const m of markdown.matchAll(/<(file:[^>\s]+)>/gi)) out.push(m[1]!);
  return out;
}

/** The local files a markdown body links to or embeds (normalised, de-duplicated). */
export function referencedFilePaths(markdown: string): string[] {
  const seen = new Set<string>();
  for (const target of markdownLinkTargets(markdown)) {
    const p = fileLinkPath(target);
    if (p) seen.add(p);
  }
  return [...seen];
}

// ---------------------------------------------------------------------------
// Paths named without a link: `inline code`, a one-line fence, bare prose.
// Mirrored by the desktop (crates/teacode-ui/src/markdown.rs `code_span_path`).
// ---------------------------------------------------------------------------

/** A path a reply names, normalised (forward slashes), and the lines it points at. */
export interface NamedPath {
  path: string;
  lines?: [number, number];
}

/** Shell, glob and template characters: `src/*.ts`, `$HOME/x`, `a|b` are never one file. */
const NOT_A_PATH = /[<>|"*?$`{}\0\r\n\t;]/;
/** First segments that make a POSIX path without an extension unambiguous (`/etc/hosts`). */
const POSIX_ROOTS = new Set([
  "Applications", "Library", "Users", "Volumes", "bin", "dev", "etc", "home", "lib", "mnt", "nix",
  "opt", "private", "proc", "root", "sbin", "srv", "sys", "tmp", "usr", "var", "workspace", "workspaces",
]);
/** One segment of a relative path: letters, digits and `_ . @ + ~ -` (no spaces, no `:`). */
const SEGMENT = /^[\p{L}\p{N}_.@+~-]+$/u;

/** A file name with an extension (`app.rs`, `.eslintrc.json`) or a dotfile (`.env`). */
function hasExtension(name: string): boolean {
  const m = /^(.+)\.([A-Za-z][A-Za-z0-9_-]{0,11})$/.exec(name);
  if (m) return /[^.]/.test(m[1]!);
  return /^\.[A-Za-z][\w-]*$/.test(name);
}

/** `app.rs:12`, `app.rs:12-40`, `app.rs:12:4`, `app.rs#L12-L40` → the path and its lines. */
function splitLineSuffix(t: string): NamedPath {
  const m = /^(.+?)#L(\d+)(?:-L?(\d+))?$/i.exec(t) ?? /^(.+?):(\d+)(?:-(\d+))?(?::\d+)?$/.exec(t);
  if (m && hasExtension(fileBaseName(m[1]!))) {
    const a = Number(m[2]);
    const b = m[3] ? Number(m[3]) : a;
    if (a > 0) return { path: m[1]!, lines: [a, Math.max(a, b)] };
  }
  return { path: t };
}

/** Whether a normalised (forward-slash) string reads as a path and nothing else. */
function pathShape(p: string): boolean {
  const drive = /^[A-Za-z]:\//.test(p);
  const home = p === "~" || p.startsWith("~/");
  if ((drive ? p.slice(2) : p).includes(":") || p.includes("//")) return false;
  // Drive and home paths are unambiguous, spaces and all (`C:/Program Files (x86)/x`).
  if (drive || home) return true;
  if (p.startsWith("~")) return false;
  const segs = p.split("/").filter(Boolean);
  const last = segs[segs.length - 1] ?? "";
  if (p.startsWith("/")) {
    const known = POSIX_ROOTS.has(segs[0] ?? "");
    if (/\s/.test(p) && !known) return false;
    // `/etc/hosts`, `/srv/app/run.sh`; not `/api/users` or a lone `/tmp`.
    return segs.length >= 2 && (known || hasExtension(last));
  }
  if (!segs.every((s) => SEGMENT.test(s))) return false;
  if (p.startsWith("./") || p.startsWith("../")) return segs.length >= 2;
  // Version numbers and fractions (`1.2/3.4`) are not paths.
  if (segs.every((s) => /^[\d.]+$/.test(s))) return false;
  // A folder: `packages/pwa/`.
  if (p.endsWith("/")) return segs.every((s) => /\p{L}/u.test(s));
  // `src/app.rs`, `.github/workflows/ci.yml`; not prose like `and/or` or `km/h`.
  return segs.length >= 2 && hasExtension(last);
}

/**
 * The path an inline code span names, or null when it is anything else
 * (code, a URL, a version number, a glob, prose like `a/b`). Windows drive
 * paths, `~` paths, absolute POSIX paths that are clearly paths, `./x`,
 * `../x`, and relative paths with a separator and a file extension (or a
 * trailing `/` for a folder). A trailing `:12`, `:12-40` or `#L12` names lines.
 */
export function codeSpanPath(code: string): NamedPath | null {
  const raw = code.trim();
  if (!raw || raw.length > 400 || NOT_A_PATH.test(raw) || raw.includes("://")) return null;
  if (isNonLocalPath(raw)) return null;
  const named = splitLineSuffix(raw);
  const path = named.path.replaceAll("\\", "/");
  if (!pathShape(path)) return null;
  return named.lines ? { path, lines: named.lines } : { path };
}

/** The languages a fence may carry and still be "just a path". */
const PLAIN_FENCE = /^(?:|text|txt|plain|plaintext|path)$/i;

/** The path a fenced code block holds, when it holds exactly one and nothing else. */
export function fencedPath(lang: string, code: string): NamedPath | null {
  const body = code.trim();
  if (!PLAIN_FENCE.test(lang.trim()) || !body || body.includes("\n")) return null;
  return codeSpanPath(body);
}

/** Characters that may come before a bare path in prose. */
const BEFORE_BARE = /[\s("'\u201C[]/;

/**
 * Paths named bare in prose, where that is unambiguous: a Windows drive path
 * ending in a file with an extension (`C:\work\notes.txt`) or a home path
 * (`~/notes/todo.md`). No spaces; trailing sentence punctuation stays prose.
 */
export function textPaths(text: string): Array<NamedPath & { start: number; end: number }> {
  const out: Array<NamedPath & { start: number; end: number }> = [];
  const re = /(?:[A-Za-z]:[\\/]|~[\\/])[^\s<>"`|*]*/g;
  for (const m of text.matchAll(re)) {
    const start = m.index!;
    if (start > 0 && !BEFORE_BARE.test(text[start - 1]!)) continue;
    let t = m[0];
    for (;;) {
      const last = t[t.length - 1];
      const unbalanced = last === ")" && t.split("(").length < t.split(")").length;
      if (last && (/[.,;:!?'\]\u201D]/.test(last) || unbalanced)) t = t.slice(0, -1);
      else break;
    }
    const named = codeSpanPath(t);
    if (!named) continue;
    const drive = /^[A-Za-z]:/.test(named.path);
    if (drive && !hasExtension(fileBaseName(named.path))) continue;
    if (!drive && named.path.length <= 2) continue;
    out.push({ ...named, start, end: start + t.length });
  }
  return out;
}

/**
 * The paths a markdown body names without a link: inline code spans,
 * one-path fences and bare drive and home paths in prose (normalised like
 * `fileLinkPath`, de-duplicated). With `referencedFilePaths`, what /files
 * and `files.stat` will answer for.
 */
export function mentionedFilePaths(markdown: string): string[] {
  const seen = new Set<string>();
  const add = (named: NamedPath | null) => {
    const p = named && fileLinkPath(named.path);
    if (p) seen.add(p);
  };
  const prose: string[] = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]!);
    if (!open) {
      prose.push(lines[i]!);
      continue;
    }
    const fence = open[1]!;
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(lines[j]!)) body.push(lines[j++]!);
    add(fencedPath(open[2]!.trim().split(/\s+/)[0] ?? "", body.join("\n")));
    i = j;
  }
  const text = prose.join("\n").replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _ticks: string, code: string) => {
    add(codeSpanPath(code));
    return " ";
  });
  for (const named of textPaths(text)) add(named);
  return [...seen];
}

/** Where a path is shown from: the session's folder, its repository and the home folder. */
export interface PathBases {
  cwd?: string | null;
  repoRoot?: string | null;
  home?: string | null;
}

/** `path` relative to `base` when it is inside it (case-insensitive for drive paths), else null. */
function insideOf(path: string, base: string | null | undefined): string | null {
  const b = base?.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!b) return null;
  const drive = /^[A-Za-z]:/.test(b);
  const [p, root] = drive ? [path.toLowerCase(), b.toLowerCase()] : [path, b];
  if (!p.startsWith(`${root}/`)) return null;
  const rest = path.slice(b.length + 1);
  return rest && rest !== "/" ? rest : null;
}

/**
 * How a path chip reads: relative to the session's folder, else to its
 * repository, else `~/…` in the home folder, else in full. Always forward
 * slashes. Relative and `~` paths read as written.
 */
export function displayPath(path: string, bases: PathBases = {}): string {
  const p = path.replaceAll("\\", "/");
  if (!isAbsoluteFilePath(p) || p === "~" || p.startsWith("~/")) return p;
  const rel = insideOf(p, bases.cwd) ?? insideOf(p, bases.repoRoot);
  if (rel) return rel;
  const inHome = insideOf(p, bases.home);
  return inHome ? `~/${inHome}` : p;
}

/**
 * The opaque name a referenced file goes by in `/files/<sessionId>/<ref>`:
 * the first 32 hex digits of SHA-256 of its normalised path. The daemon
 * only answers for refs of files the session's own transcript names.
 */
export function fileRefId(normalisedPath: string): string {
  return sha256Hex(normalisedPath).slice(0, 32);
}

// ---------------------------------------------------------------------------
// SHA-256 (sync, dependency-free; WebCrypto is async and absent on plain-http origins)
// ---------------------------------------------------------------------------

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(text: string): string {
  const data = new TextEncoder().encode(text);
  const bitLen = data.length * 8;
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(padded.length - 4, bitLen >>> 0);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}
