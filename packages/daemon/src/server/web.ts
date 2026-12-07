import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Principal } from "@teacode/protocol";
import { fileLinkPath, fileRefId, isAbsoluteFilePath, referencedFilePaths } from "@teacode/protocol/file-links";
import { getSessionChatDir, getSessionTmpDir, isSafeId, resolveCwd, type StoragePaths } from "../storage/paths.ts";

/** The phone app's Content-Security-Policy: same origin only, no inline code. */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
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

function isInside(child: string, parent: string): boolean {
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
 * Default: TEACODE_PWA_DIR, else `buildPwa()` from packages/pwa/build.ts when
 * that package is present.
 */
async function defaultPwaDir(): Promise<string | null> {
  const fromEnv = process.env.TEACODE_PWA_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  const buildModule = fileURLToPath(new URL("../../../pwa/build.ts", import.meta.url));
  if (!existsSync(buildModule)) return null;
  const mod = (await import(buildModule)) as { buildPwa?: () => Promise<string> };
  return typeof mod.buildPwa === "function" ? await mod.buildPwa() : null;
}

/** File names with a content hash never change; everything else revalidates. */
const HASHED_NAME = /[-.][A-Za-z0-9_]{8,}\.(?:js|css|woff2?|png|svg|webp|jpg|ico|map)$/;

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
  async serve(req: Request, pathname: string, opts?: { handoffToken?: string }): Promise<Response> {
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

    // Server-rendered dynamic manifest link in index.html so iOS Safari (which reads
    // <link rel="manifest"> only on initial page load) picks up the handoff manifest.
    if (isEntry && validHandoff) {
      try {
        const html = (await body.text()).replace(
          'href="/manifest.webmanifest"',
          `href="/manifest.webmanifest?handoff=${validHandoff}"`,
        );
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

    // Dynamic manifest for browser → PWA session handoff (iOS Home Screen isolation).
    if (pathname === "/manifest.webmanifest" && validHandoff) {
      try {
        const manifest = JSON.parse(await body.text()) as Record<string, unknown>;
        manifest.start_url = `/?handoff=${validHandoff}`;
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

/** Never handed out, even when an agent links to them: keys, credentials, secrets. */
const SECRET_SEGMENT = /^(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.env(?:\..*)?|id_[a-z0-9]+(?:\.pub)?|known_hosts|authorized_keys|credentials(?:\.json)?|.*\.(?:pem|key|p12|pfx|kdbx|keystore|jks))$/i;

export interface SessionFileSource {
  /** The session's messages and sections (main and subagents), or null if there is no such session. */
  transcript(sessionId: string): Promise<SessionFileTranscript | null>;
}

export interface SessionFileTranscript {
  cwd?: string;
  sections: Array<{ content: string }>;
  messages: Array<{ files?: Array<{ path: string }> }>;
}

/** Every local file the transcript names: section links/images and `@file` mentions. */
export function transcriptFilePaths(t: SessionFileTranscript): string[] {
  const out = new Set<string>();
  for (const s of t.sections) for (const p of referencedFilePaths(s.content)) out.add(p);
  for (const m of t.messages) {
    for (const f of m.files ?? []) {
      const p = fileLinkPath(f.path);
      if (p) out.add(p);
    }
  }
  return [...out];
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * `GET /files/<sessionId>/<ref>`: a local file the session's transcript links to,
 * where `ref` is `fileRefId(path)` of one of the paths the transcript names
 * (looked up afresh on each request, so the client can never name a path).
 * Same access as /media: a device token, or a guest's token for that session.
 * Refuses directories, symlinks, secrets, the daemon's own files and anything
 * over SESSION_FILE_MAX_BYTES; pictures, video and sound are shown in place,
 * everything else is a download.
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

  const transcript = await opts.source.transcript(sessionId).catch(() => null);
  if (!transcript) return notFound();
  const named = transcriptFilePaths(transcript).find((path) => fileRefId(path) === match[2]);
  if (!named) return notFound();

  let abs: string;
  if (named === "~" || named.startsWith("~/")) abs = resolve(homedir(), named.slice(2));
  else if (isAbsoluteFilePath(named)) abs = resolve(named);
  else if (transcript.cwd) abs = resolve(resolveCwd(transcript.cwd), named);
  else return notFound();

  if (abs.split(/[\\/]/).some((seg) => SECRET_SEGMENT.test(seg))) return notFound();
  if ((opts.denyRoots ?? []).some((root) => isInside(abs, root))) return notFound();

  let real: string;
  let size: number;
  try {
    // The named path itself must be the file: no symlink (or junction) hops anywhere along it.
    if (lstatSync(abs).isSymbolicLink()) return notFound();
    real = realpathSync(abs);
    if (!samePath(real, abs)) return notFound();
    const st = statSync(real);
    if (!st.isFile()) return notFound();
    size = st.size;
  } catch {
    return notFound();
  }
  if ((opts.denyRoots ?? []).some((root) => isInside(real, root))) return notFound();
  if (size > SESSION_FILE_MAX_BYTES) {
    return new Response("This file is too large to open here.", {
      status: 413,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const ext = extname(real).toLowerCase();
  const inlineType = INLINE_FILE_TYPES[ext];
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
  return new Response(req.method === "HEAD" ? null : Bun.file(real), { headers });
}
