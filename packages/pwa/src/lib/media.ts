import { parseSessionRef } from "@teacode/protocol/session-ref";
import { resolveDaemonEndpoints } from "./routing.ts";

export function extractMediaRelativePath(sessionId: string, rawPath?: string): string | null {
  if (!rawPath) return null;
  const norm = rawPath.replaceAll("\\", "/").trim();
  if (!norm) return null;

  // Paths name a session as its own device does, without `@<device>/`.
  const marker = `/${parseSessionRef(sessionId)?.sessionId ?? sessionId}/`;
  const idx = norm.lastIndexOf(marker);
  if (idx !== -1) {
    const rel = norm.slice(idx + marker.length).replace(/^\/+/, "");
    return rel || null;
  }

  // Fallback for relative paths like "media/image-1.png"
  if (!norm.startsWith("/") && !/^[A-Za-z]:\//.test(norm) && !norm.startsWith("~")) {
    return norm;
  }

  // Fallback: take trailing media/<file> if present
  const mediaIdx = norm.lastIndexOf("/media/");
  if (mediaIdx !== -1) {
    return norm.slice(mediaIdx + 1);
  }

  return null;
}

export function buildMediaUrl(sessionId: string, relPath: string): string {
  const { httpBase } = resolveDaemonEndpoints();
  const encodedRel = relPath
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `${httpBase}/media/${encodeURIComponent(sessionId)}/${encodedRel}`;
}

const blobCache = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();

export async function fetchAuthenticatedMedia(
  sessionId: string,
  rawPath: string,
  token: string,
): Promise<string | null> {
  const relPath = extractMediaRelativePath(sessionId, rawPath);
  if (!relPath || !token) return null;

  const cacheKey = `${sessionId}::${relPath}`;
  const existing = blobCache.get(cacheKey);
  if (existing) return existing;

  const pending = inflight.get(cacheKey);
  if (pending) return pending;

  const promise = (async () => {
    try {
      const url = buildMediaUrl(sessionId, relPath);
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      blobCache.set(cacheKey, objectUrl);
      return objectUrl;
    } catch {
      return null;
    } finally {
      inflight.delete(cacheKey);
    }
  })();

  inflight.set(cacheKey, promise);
  return promise;
}

export function clearMediaCache(): void {
  for (const url of blobCache.values()) {
    URL.revokeObjectURL(url);
  }
  blobCache.clear();
  inflight.clear();
}
