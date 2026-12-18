import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MagicImagesLicence } from "@teacode/protocol";
import { readSettings, writeSettings, type MagicImagesSettings } from "../storage/settings.ts";

export const OPENVERSE_API_BASE = "https://api.openverse.org/v1";
export const MAGIC_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const MIN_IMAGE_WIDTH = 640;
export const MIN_ASPECT_RATIO = 1 / 3;
export const MAX_ASPECT_RATIO = 3;

export interface OpenverseImageResult {
  id?: string;
  title?: string | null;
  url: string;
  thumbnail?: string | null;
  creator?: string | null;
  license?: string | null;
  license_version?: string | null;
  foreign_landing_url?: string | null;
  attribution?: string | null;
  tags?: Array<{ name?: string | null } | string> | null;
  width?: number | null;
  height?: number | null;
  filetype?: string | null;
}

export interface CachedImageEntry {
  version: 1;
  queryKey: string;
  fetchedAt: number;
  image: OpenverseImageResult;
}

export type OpenverseSearchOutcome =
  | { ok: true; image: OpenverseImageResult; fromCache: boolean }
  | { ok: false; reason: "no_results" | "rate_limited" | "error"; detail?: string; fromCache: false };

export interface OpenverseClientOptions {
  home: string;
  fetchImpl?: typeof fetch;
  apiBase?: string;
  now?: () => number;
  onVerifiedChanged?: (verified: boolean) => void;
}

interface TokenState {
  accessToken: string;
  expiresAt: number;
  clientKey: string;
}

/**
 * Normalize search words for the 30-day per-device cache:
 * lowercase, trimmed, whitespace-collapsed, words sorted.
 */
export function normalizeMagicQuery(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(" ");
}

/** Build the Openverse `/v1/images/` search URL with licence and mature params. */
export function buildOpenverseSearchUrl(
  query: string,
  opts: { licence: MagicImagesLicence; hideSensitive: boolean; apiBase?: string },
): string {
  const base = (opts.apiBase ?? OPENVERSE_API_BASE).replace(/\/+$/, "");
  const params = new URLSearchParams({
    q: query.trim(),
    mature: opts.hideSensitive ? "false" : "true",
    filter_dead: "true",
    size: "large,medium",
    page_size: "10",
  });
  if (opts.licence === "commercial") {
    params.set("license_type", "commercial");
  } else if (opts.licence === "cc0") {
    params.set("license", "cc0,pdm");
  }
  return `${base}/images/?${params.toString()}`;
}

const QUERY_STOPWORDS = new Set([
  "a", "an", "the", "of", "in", "on", "at", "to", "for", "and", "or", "with", "by", "from", "photo", "image", "picture",
]);

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Pick the best Openverse result that is >=640px wide and not an extreme strip (1:3..3:1).
 * When `query` is provided, prefer results whose title and tags overlap the search words
 * (all words over some, title matches over tag-only matches), breaking ties by API rank.
 */
export function selectBestImage(
  results: readonly OpenverseImageResult[],
  query?: string,
): OpenverseImageResult | null {
  const valid: OpenverseImageResult[] = [];
  for (const r of results) {
    if (!r || typeof r.url !== "string" || !/^https?:\/\//i.test(r.url)) continue;
    const w = typeof r.width === "number" ? r.width : 0;
    const h = typeof r.height === "number" ? r.height : 0;
    if (w < MIN_IMAGE_WIDTH || h <= 0) continue;
    const ratio = w / h;
    if (ratio < MIN_ASPECT_RATIO || ratio > MAX_ASPECT_RATIO) continue;
    valid.push(r);
  }
  if (valid.length === 0) return null;

  const rawWords = query ? tokenizeWords(query) : [];
  const queryWords = rawWords.filter((w) => !QUERY_STOPWORDS.has(w));
  const terms = queryWords.length > 0 ? [...new Set(queryWords)] : [...new Set(rawWords)];
  if (terms.length === 0) return valid[0]!;

  const normalizedPhrase = terms.join(" ");

  let best = valid[0]!;
  let bestScore = -Infinity;

  for (let idx = 0; idx < valid.length; idx++) {
    const r = valid[idx]!;
    const titleStr = (r.title ?? "").toLowerCase();
    const titleWords = new Set(tokenizeWords(titleStr));
    const tagWords = new Set<string>();
    if (Array.isArray(r.tags)) {
      for (const t of r.tags) {
        const name = typeof t === "string" ? t : t?.name ?? "";
        for (const w of tokenizeWords(name)) tagWords.add(w);
      }
    }

    let titleHits = 0;
    let combinedHits = 0;
    for (const term of terms) {
      const inTitle = titleWords.has(term);
      const inTags = tagWords.has(term);
      if (inTitle) titleHits++;
      if (inTitle || inTags) combinedHits++;
    }

    let score = titleHits * 12 + (combinedHits - titleHits) * 5;
    if (terms.length > 1 && titleHits === terms.length) score += 100;
    else if (terms.length > 1 && combinedHits === terms.length) score += 50;
    else if (terms.length === 1 && titleHits === 1) score += 40;

    if (terms.length >= 2 && titleStr.includes(normalizedPhrase)) {
      score += 30;
    }

    // Preserve Openverse's original ranking on ties.
    score -= idx * 0.01;

    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }

  return best;
}

/**
 * Parse Openverse `x-ratelimit-*` headers for bucket exhaustion and verified status.
 * `exhausted`: any bucket is empty; `authExhausted`: one of the client-credentials
 * buckets (not `anon_*`) is, which is all that matters to a request sent with a key.
 */
export function parseRateLimitHeaders(headers: Headers): {
  exhausted: boolean;
  authExhausted: boolean;
  retryAfterMs: number | null;
  hasAnonBucket: boolean;
  hasAuthBucket: boolean;
} {
  let exhausted = false;
  let authExhausted = false;
  let hasAnonBucket = false;
  let hasAuthBucket = false;
  let retryAfterMs: number | null = null;

  const retryRaw = headers.get("retry-after");
  if (retryRaw) {
    const secs = Number.parseFloat(retryRaw);
    if (Number.isFinite(secs) && secs > 0) {
      retryAfterMs = Math.ceil(secs * 1000);
    } else {
      const ts = Date.parse(retryRaw);
      if (Number.isFinite(ts)) {
        retryAfterMs = Math.max(1000, ts - Date.now());
      }
    }
  }

  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower.startsWith("x-ratelimit-")) {
      if (lower.includes("anon_")) hasAnonBucket = true;
      else if (lower.startsWith("x-ratelimit-available-") || lower.startsWith("x-ratelimit-limit-")) {
        hasAuthBucket = true;
      }
    }
    if (lower.startsWith("x-ratelimit-available-")) {
      const avail = Number.parseInt(value.trim(), 10);
      if (Number.isFinite(avail) && avail <= 0) {
        exhausted = true;
        if (!lower.includes("anon_")) authExhausted = true;
      }
    }
  });

  return { exhausted, authExhausted, retryAfterMs, hasAnonBucket, hasAuthBucket };
}

/** Searches without a key share Openverse's anonymous buckets. */
const ANON_KEY = "anon";

/** Which credentials a search goes out with: the client id and secret, or anonymous. */
function credentialsKey(settings: Pick<MagicImagesSettings, "clientId" | "clientSecret">): string {
  return settings.clientId && settings.clientSecret ? `${settings.clientId}:${settings.clientSecret}` : ANON_KEY;
}

export class OpenverseClient {
  private readonly home: string;
  private readonly fetchImpl: typeof fetch;
  private readonly apiBase: string;
  private readonly now: () => number;
  private readonly onVerifiedChanged?: (verified: boolean) => void;

  private token: TokenState | null = null;
  /**
   * A backoff, and the credentials it was earned under (`credentialsKey`): other
   * credentials (a key added, changed or removed, here or by hand) aren't held by it.
   */
  private rateLimited: { until: number; key: string } | null = null;

  constructor(opts: OpenverseClientOptions) {
    this.home = opts.home;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.apiBase = (opts.apiBase ?? OPENVERSE_API_BASE).replace(/\/+$/, "");
    this.now = opts.now ?? (() => Date.now());
    this.onVerifiedChanged = opts.onVerifiedChanged;
  }

  getSettings(): MagicImagesSettings {
    const s = readSettings(this.home).magicImages;
    return {
      enabled: s?.enabled === true,
      ...(s?.clientId ? { clientId: s.clientId } : {}),
      ...(s?.clientSecret ? { clientSecret: s.clientSecret } : {}),
      ...(s?.verified ? { verified: true } : {}),
      licence: s?.licence ?? "any",
      hideSensitive: s?.hideSensitive !== false,
    };
  }

  /** Whether a backoff holds searches made with `settings`' credentials. */
  isRateLimited(settings: MagicImagesSettings = this.getSettings()): boolean {
    const rl = this.rateLimited;
    return rl !== null && rl.key === credentialsKey(settings) && this.now() < rl.until;
  }

  resetRateLimit(): void {
    this.rateLimited = null;
  }

  private cacheDir(): string {
    return join(this.home, "magic-cache");
  }

  private cacheFilePath(queryKey: string, licence: MagicImagesLicence, hideSensitive: boolean): string {
    const digest = createHash("sha256")
      .update(`${queryKey}|${licence}|${hideSensitive ? "safe" : "mature"}`)
      .digest("hex")
      .slice(0, 24);
    return join(this.cacheDir(), `${digest}.json`);
  }

  async readCache(
    query: string,
    licence: MagicImagesLicence,
    hideSensitive: boolean,
  ): Promise<OpenverseImageResult | null> {
    const queryKey = normalizeMagicQuery(query);
    if (!queryKey) return null;
    try {
      const raw = await readFile(this.cacheFilePath(queryKey, licence, hideSensitive), "utf8");
      const entry = JSON.parse(raw) as CachedImageEntry;
      if (
        entry?.version === 1 &&
        entry.image?.url &&
        typeof entry.fetchedAt === "number" &&
        this.now() - entry.fetchedAt <= MAGIC_CACHE_TTL_MS
      ) {
        return entry.image;
      }
    } catch {
      // Cache miss or unreadable
    }
    return null;
  }

  async writeCache(
    query: string,
    licence: MagicImagesLicence,
    hideSensitive: boolean,
    image: OpenverseImageResult,
  ): Promise<void> {
    const queryKey = normalizeMagicQuery(query);
    if (!queryKey) return;
    const dir = this.cacheDir();
    await mkdir(dir, { recursive: true });
    const entry: CachedImageEntry = {
      version: 1,
      queryKey,
      fetchedAt: this.now(),
      image,
    };
    await writeFile(this.cacheFilePath(queryKey, licence, hideSensitive), `${JSON.stringify(entry, null, 2)}\n`, "utf8");
  }

  /**
   * Register a new Openverse API key on behalf of the owner (`POST /v1/auth_tokens/register/`).
   * Stores `client_id` and `client_secret` in `settings.json` (0600) with `verified: false`.
   */
  async registerKey(name: string, email: string): Promise<{ clientId: string }> {
    const res = await this.fetchImpl(`${this.apiBase}/auth_tokens/register/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        name: name.trim(),
        description: "teacode magic images",
        email: email.trim(),
      }),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // Non-JSON error body
    }
    if (!res.ok) {
      const msg =
        (typeof body.detail === "string" && body.detail) ||
        (typeof body.name === "string" && body.name) ||
        (Array.isArray(body.name) && typeof body.name[0] === "string" && body.name[0]) ||
        (Array.isArray(body.email) && typeof body.email[0] === "string" && body.email[0]) ||
        `Openverse registration failed (${res.status})`;
      throw new Error(msg);
    }
    const clientId = typeof body.client_id === "string" ? body.client_id.trim() : "";
    const clientSecret = typeof body.client_secret === "string" ? body.client_secret.trim() : "";
    if (!clientId || !clientSecret) {
      throw new Error("Openverse registration response did not include client credentials.");
    }
    const prev = this.getSettings();
    writeSettings(this.home, {
      magicImages: {
        ...prev,
        clientId,
        clientSecret,
        verified: false,
      },
    });
    this.token = null;
    this.rateLimited = null;
    return { clientId };
  }

  /** Exchange client_id + client_secret for an in-memory bearer token (never written to disk). */
  async getBearerToken(settings: MagicImagesSettings, forceRefresh = false): Promise<string | null> {
    if (!settings.clientId || !settings.clientSecret) return null;
    const clientKey = credentialsKey(settings);
    if (
      !forceRefresh &&
      this.token &&
      this.token.clientKey === clientKey &&
      this.now() < this.token.expiresAt - 60_000
    ) {
      return this.token.accessToken;
    }

    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
    });
    const res = await this.fetchImpl(`${this.apiBase}/auth_tokens/token/`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
    if (!res.ok) {
      this.token = null;
      return null;
    }
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!data.access_token) {
      this.token = null;
      return null;
    }
    const ttlMs = (typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600) * 1000;
    this.token = {
      accessToken: data.access_token,
      expiresAt: this.now() + ttlMs,
      clientKey,
    };
    return this.token.accessToken;
  }

  /** `keyed`: the request carried the key's bearer token (else it went anonymous). */
  private updateFromHeaders(headers: Headers, settings: MagicImagesSettings, status: number, keyed: boolean): boolean {
    const rl = parseRateLimitHeaders(headers);
    const hasKey = Boolean(settings.clientId && settings.clientSecret);
    if (hasKey && (rl.hasAnonBucket || rl.hasAuthBucket)) {
      const nextVerified = !rl.hasAnonBucket && rl.hasAuthBucket;
      if (Boolean(settings.verified) !== nextVerified) {
        writeSettings(this.home, {
          magicImages: {
            ...settings,
            verified: nextVerified,
          },
        });
        this.onVerifiedChanged?.(nextVerified);
      }
    }
    // A keyed request isn't held up by an empty anonymous bucket.
    if (status === 429 || (keyed ? rl.authExhausted : rl.exhausted)) {
      // Back off until Retry-After or a conservative refill window (15 min default),
      // for the credentials this request went out with.
      const key = keyed ? credentialsKey(settings) : ANON_KEY;
      const until = this.now() + (rl.retryAfterMs ?? 15 * 60_000);
      const prev = this.rateLimited?.key === key ? this.rateLimited.until : 0;
      this.rateLimited = { until: Math.max(prev, until), key };
      return true;
    }
    return false;
  }

  /**
   * Search Openverse for `query`, consulting the 30-day per-device cache first
   * and respecting rate-limit headers.
   */
  async searchImage(query: string, timeoutMs = 5000): Promise<OpenverseSearchOutcome> {
    const settings = this.getSettings();
    const cached = await this.readCache(query, settings.licence, settings.hideSensitive);
    if (cached) {
      return { ok: true, image: cached, fromCache: true };
    }

    if (this.isRateLimited(settings)) {
      return { ok: false, reason: "rate_limited", detail: "Openverse rate-limit bucket empty", fromCache: false };
    }

    const url = buildOpenverseSearchUrl(query, {
      licence: settings.licence,
      hideSensitive: settings.hideSensitive,
      apiBase: this.apiBase,
    });

    let keyed = false;
    const doFetch = async (forceRefreshToken: boolean): Promise<Response> => {
      const headers: Record<string, string> = {
        Accept: "application/json",
        "User-Agent": "teacode/magic-images",
      };
      const bearer = await this.getBearerToken(settings, forceRefreshToken);
      if (bearer) headers.Authorization = `Bearer ${bearer}`;
      keyed = Boolean(bearer);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      try {
        return await this.fetchImpl(url, { headers, signal: ctrl.signal });
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      let res = await doFetch(false);
      if (res.status === 401 && settings.clientId && settings.clientSecret) {
        this.token = null;
        res = await doFetch(true);
      }

      const exhausted = this.updateFromHeaders(res.headers, settings, res.status, keyed);
      if (res.status === 429) {
        return { ok: false, reason: "rate_limited", detail: "HTTP 429", fromCache: false };
      }
      if (!res.ok) {
        return { ok: false, reason: "error", detail: `HTTP ${res.status}`, fromCache: false };
      }

      const body = (await res.json()) as { results?: OpenverseImageResult[] };
      const best = selectBestImage(Array.isArray(body.results) ? body.results : [], query);
      if (!best) {
        return {
          ok: false,
          reason: exhausted ? "rate_limited" : "no_results",
          fromCache: false,
        };
      }

      await this.writeCache(query, settings.licence, settings.hideSensitive, best).catch(() => {});
      return { ok: true, image: best, fromCache: false };
    } catch (err) {
      return {
        ok: false,
        reason: "error",
        detail: err instanceof Error ? err.message : String(err),
        fromCache: false,
      };
    }
  }
}
