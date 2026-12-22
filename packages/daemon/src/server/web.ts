import { closeSync, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_APP_ICON, appIconId, appIconIsTransparent, localizeSessionRef, type Principal } from "@teacode/protocol";
import {
  fileLinkPath,
  fileRefId,
  isAbsoluteFilePath,
  mentionedFilePaths,
  referencedFilePaths,
} from "@teacode/protocol/file-links";
import { hardLinkNames } from "./hard-links.ts";
import { hostPath, type ShellDirs } from "../sandbox/agent-paths.ts";
import { getSessionChatDir, getSessionTmpDir, isSafeId, resolveCwd, type StoragePaths } from "../storage/paths.ts";
import { isCompiled, shippedPwaDir } from "../runtime.ts";

/**
 * The phone app's Content-Security-Policy: same origin only, no inline code.
 * WebAssembly may compile (code highlighting's Tree-sitter grammars); scripts
 * still can't eval.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join("; ");

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

/** Add the security headers to any response (every HTTP response the daemon sends). */
export function withSecurityHeaders(res: Response): Response {
  try {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
      if (!res.headers.has(k)) res.headers.set(k, v);
    }
    return res;
  } catch {
    // Immutable headers (e.g. a fetched response): copy.
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) if (!headers.has(k)) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
}

export function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

export function isWebSocketUpgrade(req: Request): boolean {
  return (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket";
}

export function isInside(child: string, parent: string): boolean {
  const c = process.platform === "win32" ? resolve(child).toLowerCase() : resolve(child);
  const p = process.platform === "win32" ? resolve(parent).toLowerCase() : resolve(parent);
  return c === p || c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/**
 * Split a URL path tail into plain file-name segments. Null if any segment
 * could step outside (`..`), name a drive or stream (`:`), or smuggle a
 * separator or NUL.
 */
export function safeSegments(tail: string): string[] | null {
  if (!tail) return null;
  const out: string[] = [];
  for (const raw of tail.split("/")) {
    let seg: string;
    try {
      seg = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!seg || seg === "." || seg === ".." || /[\\/:\0]/.test(seg)) return null;
    out.push(seg);
  }
  return out;
}

/** A regular file at `segments` under `root` that really is inside it (symlinks resolved), or null. */
function containedFile(root: string, segments: string[]): string | null {
  const candidate = join(root, ...segments);
  if (!isInside(candidate, root) || !existsSync(candidate)) return null;
  try {
    const realRoot = realpathSync(root);
    const real = realpathSync(candidate);
    if (!isInside(real, realRoot)) return null;
    return statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The phone app (PWA)
// ---------------------------------------------------------------------------

/** Where the built PWA is: a directory, or something that finds (or builds) it. */
export type PwaSource = string | (() => Promise<string | null>);

const NOT_BUILT_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>teacode</title></head>
<body>
<p>The phone app isn't built yet.</p>
<p>On the computer running teacode, run <code>bun run build:pwa</code>, then reload this page.</p>
</body>
</html>
`;

/**
 * Default: TEACODE_PWA_DIR, else `<exeDir>/pwa` for a compiled daemon, else `buildPwa()` from packages/pwa/build.ts when
 * that package is present.
 */
async function defaultPwaDir(): Promise<string | null> {
  const fromEnv = process.env.TEACODE_PWA_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  // A compiled daemon ships the built PWA next to itself.
  if (isCompiled()) return shippedPwaDir();
  const buildModule = fileURLToPath(new URL("../../../pwa/build.ts", import.meta.url));
  if (!existsSync(buildModule)) return null;
  const mod = (await import(buildModule)) as { buildPwa?: () => Promise<string> };
  return typeof mod.buildPwa === "function" ? await mod.buildPwa() : null;
}

/** The default app icon's asset name: the shipped /icons/icon-*.png are this one. */
const DEFAULT_APP_ICON_ID = appIconId(DEFAULT_APP_ICON);

/** index.html with the handoff manifest link and/or the chosen app icon's favicon and touch icon. */
export function rewriteIndexHtml(html: string, handoff: string | null, iconId: string | null): string {
  let out = html;
  if (handoff) out = out.replace('href="/manifest.webmanifest"', `href="/manifest.webmanifest?handoff=${handoff}"`);
  if (iconId) {
    // A shape's touch icon stands on its backing: iOS fills a transparent home-screen icon with black.
    const touch = appIconIsTransparent(iconId) ? `${iconId}-backed` : iconId;
    out = out
      .replace(
        /(rel="apple-touch-icon"[^>]*?)href="\/icons\/icon-(\d+)\.png"/g,
        (_m, pre: string, size: string) => `${pre}href="/icons/app/${touch}-${size}.png"`,
      )
      .replace(/href="\/icons\/icon-(\d+)\.png"/g, (_m, size: string) => `href="/icons/app/${iconId}-${size}.png"`);
  }
  return out;
}

/**
 * Where an installed app starts: `?icon=` names the icon it was installed with
 * (the PWA compares it with the current one to offer a reinstall), and
 * `?handoff=` carries a browser tab's session into it.
 */
export function installStartUrl(handoff: string | null, iconId: string | null): string {
  const params = new URLSearchParams();
  if (handoff) params.set("handoff", handoff);
  if (iconId) params.set("icon", iconId);
  const query = params.toString();
  return query ? `/?${query}` : "/";
}

/**
 * The manifest's icons pointed at the chosen app icon's PNGs (same sizes). A shape is
 * transparent: its own PNGs are "any" (desktop installs keep the free-standing art),
 * and its backed PNGs are "maskable", so Android crops those to the launcher's shape
 * instead of setting the transparent art on a white disc.
 */
export function manifestIcons(icons: unknown, iconId: string): unknown {
  if (!Array.isArray(icons)) return icons;
  const shape = appIconIsTransparent(iconId);
  const backed: unknown[] = [];
  const out = icons.map((icon) => {
    if (!icon || typeof icon !== "object") return icon;
    const src = (icon as { src?: unknown }).src;
    const size = typeof src === "string" ? /^\/icons\/icon-(\d+)\.png$/.exec(src)?.[1] : undefined;
    if (!size) return icon;
    if (!shape) return { ...icon, src: `/icons/app/${iconId}-${size}.png` };
    // Backed PNGs come in 256 and 512 (scripts/icon/build_icons.py BACKED_SIZES).
    if (size === "256" || size === "512") {
      backed.push({ ...icon, src: `/icons/app/${iconId}-backed-${size}.png`, purpose: "maskable" });
    }
    return { ...icon, src: `/icons/app/${iconId}-${size}.png`, purpose: "any" };
  });
  return [...out, ...backed];
}

/** File names with a content hash never change; everything else revalidates. */
const HASHED_NAME = /[-.][A-Za-z0-9_]{8,}\.(?:js|css|woff2?|png|svg|webp|jpg|ico|map|wasm|scm)$/;

export class PwaAssets {
  private found: string | null = null;
  private pending: Promise<string | null> | null = null;
  private lastMiss = 0;

  constructor(private readonly source: PwaSource | null | undefined) {}

  /** Found once, kept; a missing build is looked for again after a few seconds. */
  private async resolveDir(): Promise<string | null> {
    if (this.found) return this.found;
    if (this.pending) return this.pending;
    if (this.lastMiss && Date.now() - this.lastMiss < 5_000) return null;
    this.pending = this.lookup().then((dir) => {
      this.pending = null;
      if (dir) this.found = dir;
      else this.lastMiss = Date.now();
      return dir;
    });
    return this.pending;
  }

  private async lookup(): Promise<string | null> {
    try {
      const src = this.source;
      const dir = src === null ? null : typeof src === "string" ? src : src ? await src() : await defaultPwaDir();
      return dir && existsSync(join(dir, "index.html")) ? resolve(dir) : null;
    } catch {
      return null;
    }
  }

  /** Serve `pathname` from the PWA. Not found → 404; no build → 503 for the app's entry. */
  async serve(req: Request, pathname: string, opts?: { handoffToken?: string; appIcon?: () => string }): Promise<Response> {
    // Static files only: anything else is simply not here.
    if (req.method !== "GET" && req.method !== "HEAD") return notFound();
    const isEntry = pathname === "/" || pathname === "/index.html";
    const dir = await this.resolveDir();
    if (!dir) {
      if (!isEntry) return notFound();
      return new Response(NOT_BUILT_PAGE, {
        status: 503,
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    const segments = isEntry ? ["index.html"] : safeSegments(pathname.slice(1));
    if (!segments) return notFound();
    const file = containedFile(dir, segments);
    if (!file) return notFound();
    const body = Bun.file(file);
    const validHandoff =
      opts?.handoffToken && /^[A-Za-z0-9_-]{16,128}$/.test(opts.handoffToken)
        ? opts.handoffToken
        : null;

    // index.html and the manifest are rewritten for a handoff (iOS Safari reads
    // <link rel="manifest"> only on the first load, so the link carries it) and for
    // this device's app icon (the favicon, the home-screen icon on install).
    const iconId = isEntry || pathname === "/manifest.webmanifest" ? opts?.appIcon?.() : undefined;
    const customIcon = iconId && iconId !== DEFAULT_APP_ICON_ID && /^[a-z0-9-]{1,64}$/.test(iconId) ? iconId : null;
    if (isEntry && (validHandoff || customIcon)) {
      try {
        const html = rewriteIndexHtml(await body.text(), validHandoff, customIcon);
        return new Response(req.method === "HEAD" ? null : html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      } catch {
        // Fall back to static index.html if reading fails.
      }
    }
    const knownIcon = iconId && /^[a-z0-9-]{1,64}$/.test(iconId) ? iconId : null;
    if (pathname === "/manifest.webmanifest" && (validHandoff || knownIcon)) {
      try {
        const manifest = JSON.parse(await body.text()) as Record<string, unknown>;
        manifest.start_url = installStartUrl(validHandoff, knownIcon);
        // The app's identity stays "/" whatever the start URL carries, so Chrome
        // can update an installed app (its icon too) from a later manifest.
        manifest.id ??= "/";
        if (customIcon) manifest.icons = manifestIcons(manifest.icons, customIcon);
        const json = `${JSON.stringify(manifest, null, 2)}\n`;
        return new Response(req.method === "HEAD" ? null : json, {
          headers: {
            "Content-Type": "application/manifest+json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        });
      } catch {
        // Fall back to serving the static manifest if parsing fails.
      }
    }

    return new Response(req.method === "HEAD" ? null : body, {
      headers: {
        "Content-Type": body.type || "application/octet-stream",
        "Cache-Control": HASHED_NAME.test(basename(file)) ? "public, max-age=31536000, immutable" : "no-cache",
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Authenticated media
// ---------------------------------------------------------------------------

/** Types a browser could run as a page (SVG included) are sent as plain text instead. */
const ACTIVE_TYPES =
  /^(?:text\/html|application\/xhtml\+xml|application\/xml|text\/xml|application\/javascript|text\/javascript|image\/svg\+xml)/i;

/** What /media serves: pictures, video and sound (attachments, tool images, captures). Never logs, JSON, transcripts. */
const MEDIA_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".tif", ".svg", ".heic", ".avif",
  ".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v",
  ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus", ".weba",
]);

/** A subagent's own folder inside its session's chat or tmp dir. */
const SUBAGENT_DIR = /^sub-[A-Za-z0-9_-]+$/;

/**
 * Where media lives, relative to the session: uploads in the chat dir's
 * `media/` (`[sub-<id>/]media/<file>`), tool images and browser captures at
 * the top of the tmp dir (`[sub-<id>/]<file>`). Null for anything else.
 */
function mediaLocation(segments: string[]): "chat" | "tmp" | null {
  const rest = segments.length > 1 && SUBAGENT_DIR.test(segments[0]!) ? segments.slice(1) : segments;
  const name = rest[rest.length - 1]!;
  if (!MEDIA_EXTENSIONS.has(extname(name).toLowerCase())) return null;
  if (rest.length === 2 && rest[0] === "media") return "chat";
  if (rest.length === 1) return "tmp";
  return null;
}

/**
 * `GET /media/<sessionId>/<media path>` (see mediaLocation) with
 * `Authorization: Bearer <token>`. `principal` is who the token belongs to
 * (null if none or invalid); `onlySession` limits a gateway to one session.
 * Only media files: never the session's own records (meta, transcript, schedule, logs).
 */
export function serveMedia(
  req: Request,
  pathname: string,
  opts: { paths: StoragePaths; principal: Principal | null; onlySession?: string },
): Response {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const rest = pathname.slice("/media/".length);
  const slash = rest.indexOf("/");
  const sessionId = slash > 0 ? rest.slice(0, slash) : "";
  if (!isSafeId(sessionId)) return notFound();
  if (opts.onlySession !== undefined && sessionId !== opts.onlySession) return notFound();

  const p = opts.principal;
  if (!p) {
    return new Response("Sign in to see this file.", {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer", "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  if (p.kind === "guest" && p.sessionId !== sessionId) {
    return new Response("You only have access to the session you were invited to.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const segments = safeSegments(rest.slice(slash + 1));
  if (!segments) return notFound();
  const location = mediaLocation(segments);
  if (!location) return notFound();
  const root = location === "chat" ? getSessionChatDir(opts.paths, sessionId) : getSessionTmpDir(opts.paths, sessionId);
  const file = containedFile(root, segments);
  if (!file) return notFound();

  const body = Bun.file(file);
  const type = body.type || "application/octet-stream";
  return new Response(req.method === "HEAD" ? null : body, {
    headers: {
      "Content-Type": ACTIVE_TYPES.test(type) ? "text/plain; charset=utf-8" : type,
      "Cache-Control": "private",
      // Opened directly, a file is never a page that can run anything.
      "Content-Security-Policy": `${CONTENT_SECURITY_POLICY}; sandbox`,
    },
  });
}

// ---------------------------------------------------------------------------
// Files a session's transcript links to
// ---------------------------------------------------------------------------

/** Biggest linked file the daemon hands out. */
export const SESSION_FILE_MAX_BYTES = 50 * 1024 * 1024;

/** Shown in place (an <img>, <video>, <audio>); everything else is a download. */
const INLINE_FILE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  // SVG can carry script: plain text, re-typed by the app for an <img> only.
  ".svg": "text/plain; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
};

/** Not handed to share-link guests, even when an agent links to them: keys, credentials, secrets. */
const SECRET_SEGMENT =
  /^(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.envrc|\.dev\.vars|\.env(?:\..*)?|secrets(?:\..*)?|id_[a-z0-9]+(?:\.pub)?|known_hosts|authorized_keys|credentials(?:\.json)?|.*\.tfstate(?:\.backup)?|.*\.(?:pem|key|p12|pfx|kdbx|keystore|jks))$/i;

/** Windows device names, which name a device in any folder and with any extension. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(?:\..*)?$/i;

/**
 * Whether a path names something a share-link guest never gets. Each name is
 * checked the way Windows reads it (trailing dots and spaces dropped, so
 * `id_rsa.` is `id_rsa`); a `:` past the drive letter (an NTFS stream such as
 * `.env::$DATA`) or a device name is refused outright. With `canonical` (a
 * path whose long names the filesystem has filled in) any name still shaped
 * like a short 8.3 name (`ENV~1`, `CREDEN~1.JSO`) is refused too: its long
 * name may be a secret.
 */
export function guestDeniedName(path: string, canonical = false): boolean {
  const segs = path.replace(/^[A-Za-z]:/, "").split(/[\\/]/).filter(Boolean);
  for (let i = 0; i < segs.length; i++) {
    const raw = segs[i]!;
    if (raw.includes(":") || (canonical && /~\d/.test(raw))) return true;
    const seg = raw === "." || raw === ".." ? raw : raw.replace(/[. ]+$/, "");
    if (SECRET_SEGMENT.test(seg) || DEVICE_NAME.test(seg)) return true;
    // `.git/config` can hold a remote URL with a token in it.
    if (/^\.git$/i.test(seg) && /^config$/i.test((segs[i + 1] ?? "").replace(/[. ]+$/, ""))) return true;
  }
  return false;
}

/**
 * A path as the filesystem knows it: links followed, and on Windows the long
 * name of every part (`ENV~1` is `.env`) with its real casing.
 */
export function canonicalPath(path: string): string {
  return realpathSync.native(path);
}

export interface SessionFileSource {
  /** The session's messages and sections (main and subagents), or null if there is no such session. */
  transcript(sessionId: string): Promise<SessionFileTranscript | null>;
}

/**
 * Where a path the transcript names really is. Read as the agent's shell reads
 * it (a sandbox's `~` and `/tmp`, Git Bash `/c/`); relative names resolve where
 * the session's shell runs: its folder, or home when it has none.
 */
export function transcriptFileAbs(named: string, transcript: Pick<SessionFileTranscript, "cwd" | "shellDirs">): string {
  const p = hostPath(named, transcript.shellDirs);
  if (p === "~" || p.startsWith("~/")) return resolve(homedir(), p.slice(2));
  if (isAbsoluteFilePath(p)) return resolve(p);
  return resolve(resolveCwd(transcript.cwd), p);
}

export interface SessionFileTranscript {
  cwd?: string;
  /** A sandboxed session's shell folders: where its `~` and `/tmp` really are. */
  shellDirs?: ShellDirs;
  sections: Array<{ content: string }>;
  /** `author` absent: written before authors were recorded, which only the owner could. */
  messages: Array<{ files?: Array<{ path: string }>; author?: { kind: "owner" | "guest" } }>;
  /** The tool rows: a read's picture is a file the agent itself linked (`tc read` resolved it). */
  tools?: Array<{ imagePath?: string; mediaPath?: string }>;
}

/**
 * Every local file the transcript names: section links/images, paths a
 * section names in inline code, a one-path fence or bare prose, and `@file`
 * mentions, and the media files an agent's tool calls read. With `forGuest`, a guest's own mentions don't count: a share-link
 * guest may only fetch what the agents or the owner linked, so naming a path
 * in a message can't make it fetchable (or reveal whether it exists).
 */
export function transcriptFilePaths(t: SessionFileTranscript, opts: { forGuest?: boolean } = {}): string[] {
  const out = new Set<string>();
  for (const s of t.sections) {
    for (const p of referencedFilePaths(s.content)) out.add(p);
    for (const p of mentionedFilePaths(s.content)) out.add(p);
  }
  for (const m of t.messages) {
    if (opts.forGuest && m.author?.kind === "guest") continue;
    for (const f of m.files ?? []) {
      const p = fileLinkPath(f.path);
      if (p) out.add(p);
    }
  }
  // What an agent's own tool call read or showed: its picture, video or sound
  // file, as the tool resolved it. An agent linked it, as in a reply.
  for (const tool of t.tools ?? []) {
    for (const raw of [tool.imagePath, tool.mediaPath]) {
      const p = raw ? fileLinkPath(raw) : null;
      if (p) out.add(p);
    }
  }
  return [...out];
}

export function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Why /files refused a file, sent as `{ reason }` so the app can say so in
 * words. Never carries the real path or anything the transcript doesn't show.
 */
export type SessionFileRefusal =
  /** A share-link guest asked for a non-media file outside the session's folder. */
  | "outside-workspace"
  /** A share-link guest asked for a file named like media from outside the folder whose bytes aren't that media. */
  | "not-media"
  /** A share-link guest asked for a file named like a key, credential or secret. */
  | "denied-name"
  /** A share-link guest asked for a file inside the daemon's own home (tokens, settings). */
  | "denied-path"
  /** A share-link guest asked for a file reached through a symlink or junction. */
  | "denied-link"
  /** Gone, never there, or not a plain file. */
  | "missing"
  /** Over SESSION_FILE_MAX_BYTES. */
  | "too-large";

/** Also sent as a header, so a HEAD request (which has no body) learns the reason too. */
export const FILE_REFUSAL_HEADER = "X-Teacode-File-Refusal";

function refuse(status: number, reason: SessionFileRefusal): Response {
  return Response.json({ reason }, { status, headers: { "Cache-Control": "no-store", [FILE_REFUSAL_HEADER]: reason } });
}

/**
 * Does the file's start match the picture, video or sound its extension
 * claims? A guest is only trusted with media from outside the session's
 * folder, so a text file renamed `secret.png` must not pass as one.
 */
export function looksLikeMedia(ext: string, head: Uint8Array): boolean {
  const at = (offset: number, sig: string) => {
    if (head.length < offset + sig.length) return false;
    for (let i = 0; i < sig.length; i++) if (head[offset + i] !== sig.charCodeAt(i)) return false;
    return true;
  };
  const isoMedia = at(4, "ftyp");
  switch (ext) {
    case ".png":
      return at(0, "\x89PNG\r\n\x1a\n");
    case ".jpg":
    case ".jpeg":
      return at(0, "\xff\xd8\xff");
    case ".gif":
      return at(0, "GIF87a") || at(0, "GIF89a");
    case ".webp":
      return at(0, "RIFF") && at(8, "WEBP");
    case ".bmp":
      return at(0, "BM");
    case ".ico":
      return at(0, "\x00\x00\x01\x00");
    case ".avif":
    case ".mp4":
    case ".m4a":
      return isoMedia;
    case ".mov":
      return isoMedia || at(4, "moov") || at(4, "mdat") || at(4, "wide") || at(4, "free");
    case ".webm":
      return at(0, "\x1a\x45\xdf\xa3");
    case ".mp3":
      return at(0, "ID3") || isMp3Frame(head);
    case ".wav":
      return at(0, "RIFF") && at(8, "WAVE");
    case ".ogg":
      return at(0, "OggS");
    case ".svg": {
      const text = new TextDecoder().decode(head).replace(/^\ufeff/, "").trimStart();
      return /^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s>]/i.test(text);
    }
    default:
      return false;
  }
}

/**
 * An MPEG audio Layer III frame header: the 11-bit sync, a known MPEG
 * version, Layer III, and a usable bitrate and sample rate. Checking the
 * layer keeps a UTF-16LE text file (which starts FF FE) from passing.
 */
function isMp3Frame(head: Uint8Array): boolean {
  if (head.length < 3 || head[0] !== 0xff) return false;
  const b1 = head[1]!;
  const b2 = head[2]!;
  const sync = (b1 & 0xe0) === 0xe0;
  const version = (b1 >> 3) & 0x3; // 01 is reserved
  const layer = (b1 >> 1) & 0x3; // 01 is Layer III
  const bitrate = b2 >> 4; // 1111 is invalid
  const sampleRate = (b2 >> 2) & 0x3; // 11 is reserved
  return sync && version !== 1 && layer === 1 && bitrate !== 0xf && sampleRate !== 3;
}

/** The first bytes of an open file (enough to tell its format). */
function readHead(fd: number, bytes = 512): Uint8Array {
  const buf = new Uint8Array(bytes);
  const n = readSync(fd, buf, 0, bytes, 0);
  return buf.subarray(0, n);
}

/** An open file's bytes as a response body; the descriptor is closed when it ends or is dropped. */
function streamFile(fd: number, size: number): ReadableStream<Uint8Array> {
  let offset = 0;
  let closed = false;
  const close = () => {
    if (!closed) {
      closed = true;
      closeSync(fd);
    }
  };
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      try {
        const want = Math.min(256 * 1024, size - offset);
        if (want <= 0) {
          close();
          controller.close();
          return;
        }
        const buf = new Uint8Array(want);
        const n = readSync(fd, buf, 0, want, offset);
        if (n <= 0) {
          close();
          controller.close();
          return;
        }
        offset += n;
        controller.enqueue(n === want ? buf : buf.subarray(0, n));
      } catch (err) {
        close();
        controller.error(err);
      }
    },
    cancel() {
      close();
    },
  });
}

/**
 * The session's folder as written and canonical (symlinks and junctions
 * resolved), or null. A folder too broad to stand for "this project" (a drive
 * or filesystem root, the home folder or anything above it) counts as none,
 * so a guest of such a session gets media only.
 */
export function sessionWorkspace(cwd: string | undefined): { lexical: string; real: string } | null {
  if (!cwd?.trim()) return null;
  const lexical = resolve(resolveCwd(cwd));
  try {
    const real = canonicalPath(lexical);
    if (!statSync(real).isDirectory()) return null;
    if (dirname(real) === real || dirname(lexical) === lexical) return null;
    const home = resolve(homedir());
    let realHome = home;
    try {
      realHome = canonicalPath(home);
    } catch {
      // No home folder: compare as written.
    }
    if (isInside(home, lexical) || isInside(realHome, real)) return null;
    return { lexical, real };
  } catch {
    return null;
  }
}

/**
 * `GET /files/<sessionId>/<ref>`: a local file the session's transcript links to,
 * where `ref` is `fileRefId(path)` of one of the paths the transcript names
 * (looked up afresh on each request, so the client can never name a path).
 * Same access as /media: a device token, or a guest's token for that session.
 * Refuses directories, symlinks, secrets, the daemon's own files and anything
 * over SESSION_FILE_MAX_BYTES; pictures, video and sound are shown in place,
 * everything else is a download.
 *
 * Share-link guests get less: pictures, video and sound from anywhere (checked
 * by their first bytes, not just the name), anything else only from inside the
 * session's own folder. A refusal says why as `{ reason }` (SessionFileRefusal).
 */
export async function serveSessionFile(
  req: Request,
  pathname: string,
  opts: {
    source: SessionFileSource;
    principal: Principal | null;
    onlySession?: string;
    /** Never served from here (the daemon's home: tokens, settings). */
    denyRoots?: string[];
  },
): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const match = /^\/files\/([^/]+)\/([0-9a-f]{32})$/.exec(pathname);
  const sessionId = match?.[1] ?? "";
  if (!match || !isSafeId(sessionId)) return notFound();
  if (opts.onlySession !== undefined && sessionId !== opts.onlySession) return notFound();

  const p = opts.principal;
  if (!p) {
    return new Response("Sign in to see this file.", {
      status: 401,
      headers: { "WWW-Authenticate": "Bearer", "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  if (p.kind === "guest" && p.sessionId !== sessionId) {
    return new Response("You only have access to the session you were invited to.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  const guest = p.kind === "guest";

  const transcript = await opts.source.transcript(sessionId).catch(() => null);
  if (!transcript) return notFound();
  // A path no agent or owner linked gets the same answer whether or not it exists.
  const named = transcriptFilePaths(transcript, { forGuest: guest }).find((path) => fileRefId(path) === match[2]);
  if (!named) return refuse(404, "missing");

  const abs = transcriptFileAbs(named, transcript);

  // The owner and paired devices may open anything their own transcript links
  // (sensitive names, the daemon's own folder, files behind symlinks). The
  // protective refusals below apply to share-link guests only.
  const denyRoots = guest ? (opts.denyRoots ?? []).flatMap((root) => withCanonical(root)) : [];
  if (guest && guestDeniedName(abs)) return refuse(403, "denied-name");
  if (denyRoots.some((root) => isInside(abs, root))) return refuse(403, "denied-path");

  const ext = extname(abs).toLowerCase();
  const inlineType = INLINE_FILE_TYPES[ext];
  // A guest's non-media file must sit in the session's folder. Decided on the
  // path alone before touching the disk, so that refusal says nothing about
  // whether the file exists; the canonical check follows once it's resolved.
  const workspace = guest ? sessionWorkspace(transcript.cwd) : null;
  const inWorkspace = (path: string, root: string | undefined) => root !== undefined && isInside(path, root);
  if (guest && !inlineType && !inWorkspace(abs, workspace?.lexical)) return refuse(403, "outside-workspace");

  // The file is opened once; every check below is about that open file, and
  // the bytes sent are read from it, so nothing can be swapped in between.
  let fd: number;
  try {
    // For a guest the named path itself must be the file: no symlink (or junction) hops anywhere along it.
    if (guest && lstatSync(abs).isSymbolicLink()) return refuse(403, "denied-link");
    fd = openSync(abs, "r");
  } catch {
    return refuse(404, "missing");
  }
  let handedOff = false;
  try {
    let real: string;
    let size: number;
    try {
      const st = fstatSync(fd, { bigint: true });
      if (!st.isFile()) return refuse(404, "missing");
      if (guest && !samePath(realpathSync(abs), abs)) return refuse(403, "denied-link");
      // Its canonical name, and proof that the name is still this open file.
      real = canonicalPath(abs);
      const named = statSync(real, { bigint: true });
      if (named.ino !== st.ino || named.dev !== st.dev) return refuse(404, "missing");
      size = Number(st.size);
      if (guest) {
        if (guestDeniedName(real, true)) return refuse(403, "denied-name");
        if (denyRoots.some((root) => isInside(real, root))) return refuse(403, "denied-path");
        // A hard link is the same file as its other names, wherever they are:
        // a guest's non-media file needs every one of them in the folder.
        if (!inlineType && st.nlink > 1n) {
          const names = await hardLinkNames(real);
          if (!names?.every((n) => inWorkspace(n, workspace?.real) && !guestDeniedName(n, true))) {
            return refuse(403, "denied-link");
          }
        }
      }
    } catch {
      return refuse(404, "missing");
    }

    if (guest && !inWorkspace(real, workspace?.real)) {
      // Outside the folder: only real pictures, video and sound.
      if (!inlineType) return refuse(403, "outside-workspace");
      let head: Uint8Array;
      try {
        head = readHead(fd);
      } catch {
        return refuse(404, "missing");
      }
      if (!looksLikeMedia(ext, head)) return refuse(403, "not-media");
    }

    if (size > SESSION_FILE_MAX_BYTES) return refuse(413, "too-large");

    const name = basename(real);
    const headers: Record<string, string> = {
      "Content-Type": inlineType ?? "application/octet-stream",
      "Content-Length": String(size),
      "Cache-Control": "no-store",
      "Content-Security-Policy": `${CONTENT_SECURITY_POLICY}; sandbox`,
    };
    if (!inlineType) {
      const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
      headers["Content-Disposition"] = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    if (req.method === "HEAD") return new Response(null, { headers });
    handedOff = true;
    return new Response(streamFile(fd, size), { headers });
  } finally {
    if (!handedOff) closeSync(fd);
  }
}

/**
 * A `/files/` request for a namespaced session id (`@<deviceId>/<id>`, as
 * written or URL-encoded): where it goes. `deviceId` null: this device's own
 * session (`@<self>/<id>`). Null for anything else (a plain id, or no match).
 */
export function peerFileRequest(
  pathname: string,
  selfDeviceId: string,
): { deviceId: string | null; sessionId: string; ref: string } | null {
  const m = /^\/files\/(.+)\/([0-9a-f]{32})$/.exec(pathname);
  if (!m) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  if (!id.startsWith("@")) return null;
  const ref = localizeSessionRef(id, selfDeviceId);
  return ref ? { deviceId: ref.deviceId, sessionId: ref.sessionId, ref: m[2]! } : null;
}

/**
 * A `/media/` request for a namespaced session id (`@<deviceId>/<id>`, as
 * written or URL-encoded): where it goes, as `peerFileRequest`. `path` is the
 * media path, checked and URL-encoded again. Null for anything else, or a path
 * that isn't media (see mediaLocation).
 */
export function peerMediaRequest(
  pathname: string,
  selfDeviceId: string,
): { deviceId: string | null; sessionId: string; path: string } | null {
  const m = /^\/media\/(@[^/]+\/[^/]+|%40[^/]+)\/(.+)$/i.exec(pathname);
  if (!m) return null;
  let id: string;
  try {
    id = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  const ref = localizeSessionRef(id, selfDeviceId);
  const segments = safeSegments(m[2]!);
  if (!ref || !segments || !mediaLocation(segments)) return null;
  return { deviceId: ref.deviceId, sessionId: ref.sessionId, path: segments.map(encodeURIComponent).join("/") };
}

/** Headers of a linked device's /files or /media answer passed on as they are. */
const RELAYED_FILE_HEADERS = ["Content-Type", "Content-Length", "Content-Disposition", FILE_REFUSAL_HEADER];

/** A linked device's /files or /media answer, as this daemon's own: its status, body and file headers, and our policy headers. */
export function relayPeerFile(res: Response): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Security-Policy": `${CONTENT_SECURITY_POLICY}; sandbox`,
  });
  for (const name of RELAYED_FILE_HEADERS) {
    const v = res.headers.get(name);
    if (v !== null) headers.set(name, v);
  }
  // A redirect (or anything else unexpected) is not passed on.
  if (res.status >= 300 && res.status < 400) {
    void res.body?.cancel().catch(() => {});
    return Response.json({ reason: "missing" }, { status: 404, headers: { "Cache-Control": "no-store", [FILE_REFUSAL_HEADER]: "missing" } });
  }
  return new Response(res.body, { status: res.status, headers });
}

/** A folder as written and, when it exists, as the filesystem knows it. */
export function withCanonical(path: string): string[] {
  try {
    const real = canonicalPath(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}
