import { applyFocusFilter } from "./web-extract.ts";

export interface CachedSearch {
  query: string;
  limit: number;
  output: string;
  backend: string;
  cachedAt: number;
  /** The result URLs the search engine returned (WebSearchResult.urls). */
  urls?: string[];
}

export interface CachedPage {
  url: string;
  markdown: string;
  backend: string;
  cachedAt: number;
}

export interface SessionEvidence {
  /** Ref ID ("w1", "w2", ...) -> canonical URL. */
  refToUrl: Map<string, string>;
  /** Canonical URL -> Ref ID ("w1", "w2", ...). */
  urlToRef: Map<string, string>;
  nextRefNum: number;
  /** Normalized query key -> cached search result. */
  searches: Map<string, CachedSearch>;
  /** Canonical URL -> cached page markdown (full cleaned markdown before focus). */
  pages: Map<string, CachedPage>;
  /** All URLs seen in any tool output in this session (normalized). */
  seenUrls: Set<string>;
  /** All origins (protocol + host) seen in tool outputs. */
  seenOrigins: Set<string>;
}

const DEFAULT_TTL_MS = 20 * 60_000; // 20 minutes
const MAX_SESSIONS = 64;
const URL_REGEX = /https?:\/\/[^\s)\]>"'`|<]+/g;

export function normalizeUrl(raw: string): string {
  const cleaned = raw.trim().replace(/[.,;:!?]+$/, "");
  try {
    const u = new URL(cleaned);
    u.hash = "";
    // Normalize trailing slash on root path only
    if (u.pathname === "/") return `${u.origin}/`;
    return u.toString().replace(/\/+$/, "");
  } catch {
    return cleaned;
  }
}

export function normalizeQueryKey(query: string, limit: number): string {
  return `${limit}:${query.trim().toLowerCase().replace(/\s+/g, " ")}`;
}

export function extractUrls(text: string): string[] {
  const matches = text.match(URL_REGEX) ?? [];
  return [...new Set(matches.map((m) => m.replace(/[.,;:!?]+$/, "")))];
}

function formatCacheAge(cachedAt: number, now: number): string {
  const sec = Math.max(0, Math.round((now - cachedAt) / 1000));
  if (sec < 60) return "<1m ago";
  return `${Math.round(sec / 60)}m ago`;
}

/**
 * Per-session cache of web searches, fetched pages, short reference IDs (`w1`, `w2`, ...),
 * and seen URLs for grounding checks. Shared across the main agent and its subagents.
 */
export class WebEvidenceStore {
  private readonly sessions = new Map<string, SessionEvidence>();
  private readonly ttlMs: number;

  constructor(opts: { ttlMs?: number } = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  }

  private getOrCreate(sessionId: string): SessionEvidence {
    let ev = this.sessions.get(sessionId);
    if (ev) {
      // Refresh insertion order for simple LRU
      this.sessions.delete(sessionId);
      this.sessions.set(sessionId, ev);
      return ev;
    }
    if (this.sessions.size >= MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest) this.sessions.delete(oldest);
    }
    ev = {
      refToUrl: new Map(),
      urlToRef: new Map(),
      nextRefNum: 1,
      searches: new Map(),
      pages: new Map(),
      seenUrls: new Set(),
      seenOrigins: new Set(),
    };
    this.sessions.set(sessionId, ev);
    return ev;
  }

  clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Register a URL and return its stable session ref ID (e.g. "w1"). */
  registerUrl(sessionId: string, rawUrl: string): string {
    const ev = this.getOrCreate(sessionId);
    const norm = normalizeUrl(rawUrl);
    this.markSeen(ev, norm);
    const existing = ev.urlToRef.get(norm);
    if (existing) return existing;
    const ref = `w${ev.nextRefNum++}`;
    ev.urlToRef.set(norm, ref);
    ev.refToUrl.set(ref, rawUrl.trim());
    return ref;
  }

  /** Resolve a ref ID like `w3` or `[w3]` to its URL, or null if unknown. */
  resolveRef(sessionId: string, rawRef: string): string | null {
    const ev = this.sessions.get(sessionId);
    if (!ev) return null;
    const key = rawRef.trim().replace(/^\[|\]$/g, "").toLowerCase();
    return ev.refToUrl.get(key) ?? null;
  }

  /** Record all URLs appearing in any tool output (web_search, web_fetch, bash, browser). */
  recordToolOutputUrls(sessionId: string, text: string): void {
    if (!text || !text.includes("http")) return;
    const ev = this.getOrCreate(sessionId);
    for (const u of extractUrls(text)) {
      this.markSeen(ev, normalizeUrl(u));
    }
  }

  private markSeen(ev: SessionEvidence, normUrl: string): void {
    ev.seenUrls.add(normUrl);
    try {
      ev.seenOrigins.add(new URL(normUrl).origin.toLowerCase());
    } catch {
      // ignore invalid
    }
  }

  /** Look up a cached search result if still fresh. */
  getCachedSearch(sessionId: string, query: string, limit: number, now = Date.now()): { output: string; backend: string; urls: string[] } | null {
    const ev = this.sessions.get(sessionId);
    if (!ev) return null;
    const hit = ev.searches.get(normalizeQueryKey(query, limit));
    if (!hit || now - hit.cachedAt > this.ttlMs) return null;
    return {
      backend: `${hit.backend} (cached)`,
      output: `[cached ${formatCacheAge(hit.cachedAt, now)}]\n\n${hit.output}`,
      urls: hit.urls ?? [],
    };
  }

  putSearch(sessionId: string, query: string, limit: number, output: string, backend: string, now = Date.now(), urls: string[] = []): void {
    const ev = this.getOrCreate(sessionId);
    ev.searches.set(normalizeQueryKey(query, limit), { query, limit, output, backend, cachedAt: now, urls });
    this.recordToolOutputUrls(sessionId, output);
  }

  /** Look up a cached fetched page (re-applying --focus instantaneously if requested). */
  getCachedPage(
    sessionId: string,
    rawUrl: string,
    opts: { focus?: string; maxChars?: number } = {},
    now = Date.now(),
  ): { url: string; output: string; backend: string } | null {
    const ev = this.sessions.get(sessionId);
    if (!ev) return null;
    const hit = ev.pages.get(normalizeUrl(rawUrl));
    if (!hit || now - hit.cachedAt > this.ttlMs) return null;
    const maxChars = opts.maxChars ?? (opts.focus?.trim() ? 12_000 : 16_000);
    let body = opts.focus?.trim() ? applyFocusFilter(hit.markdown, opts.focus, maxChars) : hit.markdown;
    if (body.length > maxChars) {
      body = `${body.slice(0, maxChars).trimEnd()}\n\n[truncated]`;
    }
    return {
      url: hit.url,
      backend: `${hit.backend} (cached)`,
      output: `[cached ${formatCacheAge(hit.cachedAt, now)}]\n\n${body}`,
    };
  }

  putPage(sessionId: string, requestedUrl: string, finalUrl: string, markdown: string, backend: string, now = Date.now()): void {
    const ev = this.getOrCreate(sessionId);
    const entry: CachedPage = { url: finalUrl, markdown, backend, cachedAt: now };
    ev.pages.set(normalizeUrl(requestedUrl), entry);
    ev.pages.set(normalizeUrl(finalUrl), entry);
    this.markSeen(ev, normalizeUrl(requestedUrl));
    this.markSeen(ev, normalizeUrl(finalUrl));
    this.recordToolOutputUrls(sessionId, markdown);
  }

  /**
   * Returns URLs cited in `answerText` that were never returned by any tool in this session.
   * Ignores localhost/example URLs and bare origins (`https://host/`) when a deeper page on that
   * same origin was already seen.
   */
  findUnseenUrls(sessionId: string, answerText: string): string[] {
    const ev = this.sessions.get(sessionId);
    if (!ev || ev.seenUrls.size === 0) return [];
    const unseen: string[] = [];
    for (const raw of extractUrls(answerText)) {
      const norm = normalizeUrl(raw);
      if (ev.seenUrls.has(norm)) continue;
      try {
        const u = new URL(norm);
        const host = u.hostname.toLowerCase();
        if (host === "localhost" || host === "127.0.0.1" || host.endsWith(".example") || host === "example.com") {
          continue;
        }
        // Allow citing the root homepage of a domain we already fetched a subpage from
        if ((u.pathname === "/" || u.pathname === "") && !u.search && ev.seenOrigins.has(u.origin.toLowerCase())) {
          continue;
        }
      } catch {
        continue;
      }
      unseen.push(raw);
    }
    return unseen;
  }

  /** True if this session has recorded any web search or fetch evidence. */
  hasWebEvidence(sessionId: string): boolean {
    const ev = this.sessions.get(sessionId);
    return Boolean(ev && (ev.searches.size > 0 || ev.pages.size > 0));
  }
}
