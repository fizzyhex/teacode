// Local files a session's transcript links to, fetched through the daemon's
// `/files/<sessionId>/<ref>` route (see packages/daemon/src/server/web.ts
// serveSessionFile). The URL carries only an opaque ref of the path; the
// daemon answers only for files that session's own transcript names, and
// says why when it won't (a `{ reason }` body).

import { fileBaseName, fileLinkPath, fileRefId } from "@teacode/protocol/file-links";
import { resolveDaemonEndpoints } from "./routing.ts";

export function sessionFileUrl(sessionId: string, rawPath: string): string | null {
  const path = fileLinkPath(rawPath);
  if (!path) return null;
  const { httpBase } = resolveDaemonEndpoints();
  return `${httpBase}/files/${encodeURIComponent(sessionId)}/${fileRefId(path)}`;
}

export interface FetchedFile {
  /** A blob: URL for the bytes. */
  url: string;
  type: string;
  name: string;
}

/** Why a linked file can't be shown, in the app's terms. */
export type FileUnavailable =
  /** A share-link guest, and the file is neither media nor inside the session's folder. */
  | "outside-workspace"
  /** Named like a picture, video or sound file, but its contents aren't one (guests, outside the folder). */
  | "not-media"
  /** A key, credential or secret, or teacode's own settings. */
  | "sensitive"
  /** Reached through a symlink or junction. */
  | "link"
  /** Moved, deleted, never there (or not a plain file). */
  | "missing"
  /** Over the daemon's size limit. */
  | "too-large"
  /** The computer didn't answer. */
  | "unreachable";

export type SessionFileResult =
  | { file: FetchedFile; unavailable?: undefined }
  | { file?: undefined; unavailable: FileUnavailable };

/** The daemon's refusal (status and `{ reason }` body) in the app's terms. */
export function fileUnavailableFrom(status: number, body: unknown): FileUnavailable {
  const reason = body && typeof body === "object" ? (body as { reason?: unknown }).reason : undefined;
  switch (reason) {
    case "outside-workspace":
      return "outside-workspace";
    case "not-media":
      return "not-media";
    case "denied-name":
    case "denied-path":
      return "sensitive";
    case "denied-link":
      return "link";
    case "too-large":
      return "too-large";
    case "missing":
      return "missing";
    case "unreachable":
      // A linked device's session, and that device didn't answer this daemon.
      return "unreachable";
  }
  if (status === 413) return "too-large";
  return status >= 500 ? "unreachable" : "missing";
}

/** What a placeholder says: a short label, and the plain explanation shown on tap or hover. */
export function fileUnavailableCopy(reason: FileUnavailable): { label: string; detail: string } {
  switch (reason) {
    case "outside-workspace":
      return {
        label: "Outside this session's folder",
        detail:
          "Shared guests can only open images, video and audio from outside this session's folder. Other files open only if they are inside it.",
      };
    case "not-media":
      return {
        label: "Not a real image",
        detail:
          "This file is named like an image, video or audio file, but its contents aren't one, so it can't be shown here. Shared guests can't open it from outside this session's folder.",
      };
    case "sensitive":
      return {
        label: "Blocked as sensitive",
        detail:
          "This file was detected as sensitive. For security, it can't be opened. Sorry!",
      };
    case "link":
      return {
        label: "Blocked shortcut",
        detail: "This file is reached through a shortcut (a symlink or junction), so teacode won't open it from here.",
      };
    case "too-large":
      return {
        label: "Too large to open here",
        detail: "This file is over 50 MB, too large to open on this device. Open it on the computer running the session.",
      };
    case "unreachable":
      return {
        label: "Couldn't load",
        detail: "Couldn't reach the computer running this session. Check the connection and try again.",
      };
    case "missing":
      return {
        label: "File not available",
        detail:
          "This file isn't there any more. It may have been moved, renamed or deleted on the computer running the session.",
      };
  }
}

const cache = new Map<string, FetchedFile>();
const inflight = new Map<string, Promise<SessionFileResult>>();

/** The file's bytes as a blob URL, or why the daemon won't (or can't) hand it out. Refusals aren't cached. */
export function fetchSessionFile(sessionId: string, rawPath: string, token: string): Promise<SessionFileResult> {
  const url = sessionFileUrl(sessionId, rawPath);
  if (!url || !token) return Promise.resolve({ unavailable: "missing" });
  const hit = cache.get(url);
  if (hit) return Promise.resolve({ file: hit });
  const pending = inflight.get(url);
  if (pending) return pending;
  const p = (async (): Promise<SessionFileResult> => {
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => null);
        return { unavailable: fileUnavailableFrom(res.status, body) };
      }
      const blob = await res.blob();
      const file = { url: URL.createObjectURL(blob), type: blob.type, name: fileBaseName(fileLinkPath(rawPath)!) };
      cache.set(url, file);
      return { file };
    } catch {
      return { unavailable: "unreachable" };
    } finally {
      inflight.delete(url);
    }
  })();
  inflight.set(url, p);
  return p;
}

/** The daemon's refusal header (see serveSessionFile): the reason, for a HEAD that has no body. */
const REFUSAL_HEADER = "X-Teacode-File-Refusal";

/** Probes are remembered briefly, so a re-render doesn't ask again. */
const PROBE_TTL_MS = 30_000;
const probes = new Map<string, { at: number; result: Promise<FileUnavailable | null> }>();

/**
 * Whether a linked file can be opened, without fetching it (a HEAD): null if
 * it can (or the answer is unknown), otherwise why not. Lets a file chip show
 * it's unavailable before anyone taps it.
 */
export function probeSessionFile(sessionId: string, rawPath: string, token: string): Promise<FileUnavailable | null> {
  const url = sessionFileUrl(sessionId, rawPath);
  if (!url || !token || cache.has(url)) return Promise.resolve(null);
  const hit = probes.get(url);
  if (hit && Date.now() - hit.at < PROBE_TTL_MS) return hit.result;
  const result = fetch(url, { method: "HEAD", headers: { Authorization: `Bearer ${token}` } })
    .then((res) => (res.ok ? null : fileUnavailableFrom(res.status, { reason: res.headers.get(REFUSAL_HEADER) })))
    .catch(() => null);
  probes.set(url, { at: Date.now(), result });
  return result;
}

export function clearSessionFileCache(): void {
  for (const f of cache.values()) URL.revokeObjectURL(f.url);
  cache.clear();
  inflight.clear();
  probes.clear();
}
