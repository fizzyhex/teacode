// What a notification about a session says: the same words for Web Push (the
// phone app's service worker) and the desktop's Windows toasts, so both read
// alike. Pure code, no zod: the PWA, the service worker and the daemon all
// bundle it, and the desktop (Rust) mirrors it.

import { fileBaseName, mentionedFilePaths, referencedFilePaths } from "./file-links.ts";

/** Why a session wants the user: a turn handed back, an agent asked, or a turn failed. */
export type NotificationKind = "handoff" | "question" | "failure";

/** Who wrote the reply (or asked, or failed). */
export interface NotificationAgent {
  /** What clients show for the model, e.g. "Claude Code". */
  name: string;
  /** The owner's name for it (`models.setNickname`); shown instead of `name`. */
  nickname?: string;
  /** The model's role (`researcher`, `licensing`); `default` (or none) shows nothing. */
  role?: string;
}

/** A file the turn produced or linked. A bare string is a path; a trailing `/` makes it a folder. */
export type NotificationFile = string | { path: string; folder?: boolean };

export interface NotificationInput {
  kind: NotificationKind;
  /** The session the notification opens (a peer session's namespaced id stays as is). */
  sessionId: string;
  sessionTitle?: string;
  agent?: NotificationAgent;
  /**
   * handoff: the final reply (markdown); question: the question; failure: the
   * error. Never shown when `preview` is false.
   */
  text?: string;
  /** question: the answer options; shown when they are short. */
  options?: readonly string[];
  /** Files the turn produced or linked (written files, attachments, path chips). */
  files?: readonly NotificationFile[];
  /** false: a privacy setting hides message content; only the kind is said. Default true. */
  preview?: boolean;
}

/** A button on the notification. Renderers drop actions their platform can't do. */
export interface NotificationAction {
  /** "open": open the session; "reply": answer inline (only where the platform has inline reply). */
  id: "open" | "reply";
  title: string;
}

export interface NotificationContent {
  /** "Atlas (Research)" or "Atlas · Market analysis". */
  title: string;
  /** Plain text, one or two sentences, at most BODY_MAX characters. */
  body: string;
  /** One line per file ("📄 report.pdf"), at most FILE_LINES_MAX, then "+N more". */
  fileLines: string[];
  /** One per session: a newer notification replaces the older one. */
  tag: string;
  kind: NotificationKind;
  sessionId: string;
  actions?: NotificationAction[];
}

export const BODY_MAX = 140;
export const TITLE_MAX = 60;
export const FILE_LINES_MAX = 3;
const SESSION_TITLE_MAX = 32;
const OPTION_MAX = 24;
const OPTIONS_TOTAL_MAX = 60;

// ---------------------------------------------------------------------------
// File types
// ---------------------------------------------------------------------------

export type NotificationFileType =
  | "document"
  | "data"
  | "image"
  | "video"
  | "audio"
  | "archive"
  | "code"
  | "folder"
  | "other";

const TYPES: Record<Exclude<NotificationFileType, "folder" | "other">, readonly string[]> = {
  document: ["pdf", "doc", "docx", "odt", "rtf", "txt", "md", "markdown", "mdx", "rst", "pages", "epub", "ppt", "pptx", "key"],
  data: ["xlsx", "xls", "xlsm", "ods", "numbers", "csv", "tsv", "json", "jsonl", "ndjson", "parquet", "sqlite", "db"],
  image: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif", "heic", "tif", "tiff"],
  video: ["mp4", "mov", "webm", "mkv", "avi", "m4v", "wmv"],
  audio: ["mp3", "wav", "ogg", "oga", "flac", "m4a", "aac", "opus", "wma"],
  archive: ["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "zst"],
  code: [
    "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "kts", "swift", "c", "h", "cc",
    "cpp", "hpp", "cs", "fs", "rb", "php", "lua", "luau", "sh", "bash", "zsh", "ps1", "psm1", "bat", "cmd", "sql", "html",
    "htm", "css", "scss", "sass", "less", "vue", "svelte", "astro", "dart", "scala", "zig", "nim", "ex", "exs", "erl",
    "hs", "ml", "clj", "r", "jl", "toml", "yaml", "yml", "xml", "ini", "gradle", "cmake", "mk", "dockerfile", "wgsl",
    "glsl", "hlsl", "shader", "gd", "proto", "graphql", "gql",
  ],
};

const BY_EXTENSION = new Map<string, NotificationFileType>();
for (const [type, exts] of Object.entries(TYPES)) for (const ext of exts) BY_EXTENSION.set(ext, type as NotificationFileType);
/** Extensionless names that are code. */
const CODE_NAMES = new Set(["dockerfile", "makefile", "justfile", "rakefile", "gemfile", "cmakelists.txt"]);

/** The light marker for each type: an emoji, `‹›` for code, nothing when unclear. */
export const FILE_TYPE_MARK: Record<NotificationFileType, string> = {
  document: "📄",
  data: "📊",
  image: "🖼️",
  video: "🎞️",
  audio: "🎵",
  archive: "🗜️",
  code: "‹›",
  folder: "📁",
  other: "",
};

/** What kind of file a path names (a trailing `/`, or `folder`, makes it a folder). */
export function notificationFileType(path: string, folder = false): NotificationFileType {
  const p = path.trim().replaceAll("\\", "/");
  if (folder || p.endsWith("/")) return "folder";
  const name = fileBaseName(p).toLowerCase();
  if (CODE_NAMES.has(name)) return "code";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "other";
  return BY_EXTENSION.get(name.slice(dot + 1)) ?? "other";
}

/** "📄 report.pdf", "‹› auth.ts", "notes" (no mark when the type is unclear). */
export function notificationFileLine(file: NotificationFile): string {
  const path = typeof file === "string" ? file : file.path;
  const folder = typeof file === "string" ? false : Boolean(file.folder);
  const mark = FILE_TYPE_MARK[notificationFileType(path, folder)];
  const name = fileBaseName(path.trim().replaceAll("\\", "/")) || path.trim();
  return mark ? `${mark} ${name}` : name;
}

/** Up to FILE_LINES_MAX lines, then "+N more"; the same path twice counts once. */
export function notificationFileLines(files: readonly NotificationFile[] | undefined, max = FILE_LINES_MAX): string[] {
  const seen = new Set<string>();
  const unique: NotificationFile[] = [];
  for (const f of files ?? []) {
    const path = (typeof f === "string" ? f : f.path).trim();
    if (!path) continue;
    const key = path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(f);
  }
  const lines = unique.slice(0, max).map(notificationFileLine);
  if (unique.length > max) lines.push(`+${unique.length - max} more`);
  return lines;
}

/** The local files a reply links or names (path chips), in order, for `files`. */
export function replyFiles(markdown: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...referencedFilePaths(markdown), ...mentionedFilePaths(markdown)]) {
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

interface Block {
  text: string;
  heading: boolean;
}

/** Markdown as paragraphs of plain text: no fences, tables, link targets, emphasis or markers. */
function plainBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  let current: string[] = [];
  const flush = () => {
    if (current.length) blocks.push({ text: current.join(" "), heading: false });
    current = [];
  };
  let fence: string | null = null;
  for (const line of markdown.replaceAll("\r\n", "\n").split("\n")) {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (open && open[1]![0] === fence[0] && open[1]!.length >= fence.length && !line.slice(open[0].length).trim()) fence = null;
      continue;
    }
    if (open) {
      flush();
      fence = open[1]!;
      continue;
    }
    // Tables, rules and HTML-only lines say nothing a notification can.
    if (!line.trim() || /^\s*\|.*\|\s*$/.test(line) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line) || /^\s*<\/?[a-z][^>]*>\s*$/i.test(line)) {
      flush();
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      blocks.push({ text: heading[1]!.replace(/\s#+\s*$/, ""), heading: true });
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/.exec(line);
    if (item) {
      // Each list item reads as its own sentence.
      flush();
      current.push(item[1]!);
      flush();
      continue;
    }
    current.push(line.replace(/^\s*>+\s?/, "").trim());
  }
  flush();
  return blocks.map((b) => ({ heading: b.heading, text: inlinePlain(b.text) })).filter((b) => b.text);
}

/** Blocks as one line; each but the last ends like a sentence, so "first sentence" stops there. */
function joinBlocks(blocks: Block[]): string {
  return blocks
    .map((b, i) => (i < blocks.length - 1 && !/[.!?:…]$/.test(b.text) ? `${b.text}.` : b.text))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Markdown as one line of plain text: no fences, tables, link targets, emphasis or markers. */
export function plainText(markdown: string): string {
  return joinBlocks(plainBlocks(markdown));
}

function inlinePlain(s: string): string {
  return s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    .replace(/<(?:https?|file):[^>\s]+>/gi, (m) => fileBaseName(m.slice(1, -1)))
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, "$2")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?!\w)/g, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, "$1$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** At most `max` characters, cut at a word boundary with "…". */
export function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  const chars = [...t];
  if (chars.length <= max) return t;
  const head = chars.slice(0, max - 1).join("");
  // The head already ends on a whole word when the next character is a space.
  const space = chars[max - 1] === " " ? head.length : head.lastIndexOf(" ");
  const cut = space >= Math.floor(max * 0.5) ? head.slice(0, space) : head;
  return `${cut.replace(/[\s,;:.\-–—]+$/u, "")}…`;
}

/** The first meaningful sentence or two of a reply, as plain text, at most `max` characters. */
export function leadSentences(markdown: string, max = BODY_MAX): string {
  const blocks = plainBlocks(markdown);
  // Headings label a reply; the first sentences after them say what happened.
  const prose = blocks.filter((b) => !b.heading);
  const text = joinBlocks(prose.length ? prose : blocks);
  if (!text) return "";
  // A sentence ends at . ! ? … or : followed by a space ("auth.ts" and "3.5" stay whole).
  const sentences = text.split(/(?<=[.!?…:])\s+/).filter(Boolean);
  let out = "";
  let count = 0;
  for (const s of sentences) {
    const next = out ? `${out} ${s.trim()}` : s.trim();
    if (count >= 1 && ([...next].length > max || count >= 2)) break;
    out = next;
    count++;
    // One sentence is enough when it's already a full line's worth.
    if ([...out].length >= max * 0.6) break;
    // "…the following files:" introduces a list the file lines already show.
    if (out.endsWith(":") && [...out].length >= 24) break;
  }
  return clip(out, max);
}

// ---------------------------------------------------------------------------
// The notification
// ---------------------------------------------------------------------------

const ROLE_LABEL: Record<string, string> = { researcher: "Research", licensing: "Licensing" };

/** "Research" for `researcher`; nothing for `default`. Unknown roles show as given. */
export function roleLabel(role: string | undefined): string {
  const r = (role ?? "").trim();
  if (!r || r === "default") return "";
  return ROLE_LABEL[r] ?? r.charAt(0).toUpperCase() + r.slice(1);
}

/** The tag every notification about one session shares, so a newer one replaces the older. */
export function notificationTag(sessionId: string): string {
  return `teacode:${sessionId}`;
}

function titleFor(input: NotificationInput): string {
  const who = clip(input.agent?.nickname?.trim() || input.agent?.name?.trim() || "", 28);
  const role = roleLabel(input.agent?.role);
  const session = clip(input.sessionTitle?.trim() ?? "", SESSION_TITLE_MAX);
  if (who && role) return clip(`${who} (${role})`, TITLE_MAX);
  if (who && session && session.toLowerCase() !== who.toLowerCase()) return clip(`${who} · ${session}`, TITLE_MAX);
  return clip(who || session || "teacode", TITLE_MAX);
}

function optionsText(options: readonly string[] | undefined): string {
  const opts = (options ?? []).map((o) => o.replace(/\s+/g, " ").trim()).filter(Boolean);
  if (opts.length < 2 || opts.length > 4) return "";
  if (opts.some((o) => [...o].length > OPTION_MAX)) return "";
  const joined = opts.join(" / ");
  return [...joined].length <= OPTIONS_TOTAL_MAX ? joined : "";
}

function bodyFor(input: NotificationInput): string {
  const preview = input.preview !== false;
  switch (input.kind) {
    case "handoff": {
      if (!preview) return "Finished. Your turn.";
      return leadSentences(input.text ?? "") || "Finished. Your turn.";
    }
    case "question": {
      if (!preview) return "Has a question for you.";
      const q = plainText(input.text ?? "");
      if (!q) return "Has a question for you.";
      const opts = optionsText(input.options);
      const optsSuffix = opts ? ` (${opts})` : "";
      const room = BODY_MAX - "Asked: ".length - [...optsSuffix].length;
      // Long questions keep their words; the options go first.
      if (room < 40) return `Asked: ${clip(q, BODY_MAX - "Asked: ".length)}`;
      return `Asked: ${clip(q, room)}${optsSuffix}`;
    }
    case "failure": {
      if (!preview) return "Turn failed.";
      const reason = plainText((input.text ?? "").split("\n").find((l) => l.trim()) ?? "").replace(/^turn failed:\s*/i, "");
      return reason ? `Turn failed: ${clip(reason, BODY_MAX - "Turn failed: ".length)}` : "Turn failed.";
    }
  }
}

/** The notification for a handoff, question or failure: the same for push and toasts. */
export function buildNotification(input: NotificationInput): NotificationContent {
  const preview = input.preview !== false;
  const actions: NotificationAction[] = [{ id: "open", title: "Open" }];
  if (input.kind !== "failure") actions.push({ id: "reply", title: "Reply" });
  return {
    title: titleFor(input),
    body: bodyFor(input),
    fileLines: preview && input.kind !== "failure" ? notificationFileLines(input.files) : [],
    tag: notificationTag(input.sessionId),
    kind: input.kind,
    sessionId: input.sessionId,
    actions,
  };
}

/** Body and file lines as one plain-text block (Web Notifications have no rich layout). */
export function notificationText(content: Pick<NotificationContent, "body" | "fileLines">): string {
  return content.fileLines.length ? `${content.body}\n${content.fileLines.join("\n")}` : content.body;
}
