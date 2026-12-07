// Local files a session's transcript links to, fetched through the daemon's
// `/files/<sessionId>/<ref>` route (see packages/daemon/src/server/web.ts
// serveSessionFile). The URL carries only an opaque ref of the path; the
// daemon answers only for files that session's own transcript names.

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

const cache = new Map<string, FetchedFile>();
const inflight = new Map<string, Promise<FetchedFile | null>>();

/** The file's bytes as a blob URL, or null if the daemon won't (or can't) hand it out. */
export function fetchSessionFile(sessionId: string, rawPath: string, token: string): Promise<FetchedFile | null> {
  const url = sessionFileUrl(sessionId, rawPath);
  if (!url || !token) return Promise.resolve(null);
  const hit = cache.get(url);
  if (hit) return Promise.resolve(hit);
  const pending = inflight.get(url);
  if (pending) return pending;
  const p = (async () => {
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return null;
      const blob = await res.blob();
      const file = { url: URL.createObjectURL(blob), type: blob.type, name: fileBaseName(fileLinkPath(rawPath)!) };
      cache.set(url, file);
      return file;
    } catch {
      return null;
    } finally {
      inflight.delete(url);
    }
  })();
  inflight.set(url, p);
  return p;
}

export function clearSessionFileCache(): void {
  for (const f of cache.values()) URL.revokeObjectURL(f.url);
  cache.clear();
  inflight.clear();
}
