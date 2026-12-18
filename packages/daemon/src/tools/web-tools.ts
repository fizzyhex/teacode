import type { WebSearchBackend } from "@teacode/protocol";
import { spawn } from "bun";
import { extractReadableMarkdown } from "./web-extract.ts";

export interface WebSearchOptions {
  query: string;
  limit?: number;
  timeoutMs?: number;
  /** Backend selection: "auto" (default), "searxng", "donsetch", or "none". */
  backend?: WebSearchBackend;
  /** Configured SearXNG base URL (falls back to `TEACODE_SEARXNG_URL` env var). */
  searxngUrl?: string;
  /** Optional mesh peer SearXNG provider returning raw SearXNG JSON. */
  peerSearch?: (query: string, limit: number) => Promise<SearxngResponse>;
  /** Optional callback to assign short session reference IDs (e.g. "w1") to result URLs. */
  registerUrl?: (url: string) => string;
}

export interface WebSearchResult {
  backend: "searxng" | "donsetch";
  output: string;
  /**
   * The result URLs the search engine returned (the infobox's official URL
   * and the results shown, in order): what a sandboxed session's search
   * grants are made from. Never URLs from snippets or pages.
   */
  urls: string[];
}

/** The infobox's official URL and the results `formatSearxngResults` shows, in order. */
export function pickSearxngResults(
  data: SearxngResponse,
  limit = 8,
): { officialUrl: string | null; items: Array<SearxngResultItem & { cleanUrl: string }> } {
  const box = Array.isArray(data.infoboxes) ? data.infoboxes[0] : undefined;
  const rawOfficial = box && (box.infobox || box.content) ? box.urls?.find((u) => u.url)?.url : undefined;
  const officialUrl = rawOfficial ? sanitizeSearchResultUrl(rawOfficial) : null;
  const seenUrls = new Set<string>();
  const items: Array<SearxngResultItem & { cleanUrl: string }> = [];
  for (const r of data.results ?? []) {
    const url = r.url ? sanitizeSearchResultUrl(r.url) : null;
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);
    items.push({ ...r, cleanUrl: url });
    if (items.length >= limit) break;
  }
  return { officialUrl, items };
}

/** The result URLs of a donsetch search's text output: its `URL:` lines, else every http(s) URL on a line of its own. */
export function donsetchResultUrls(output: string): string[] {
  const urls: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*(?:\[?w?\d+\]?[.)]?\s*)?(?:URL:\s*)?<?(https?:\/\/[^\s>]+)>?\s*$/i.exec(line);
    if (m) urls.push(m[1]!);
  }
  return [...new Set(urls)];
}

export interface WebFetchOptions {
  url: string;
  focus?: string;
  maxChars?: number;
  timeoutMs?: number;
  /**
   * Checks every URL the fetch goes to, redirects included (a sandboxed
   * session's network policy): a reason stops it. When set, donsetch (whose
   * redirects teacode can't see) isn't used.
   */
  checkUrl?: (url: string) => Promise<string | null>;
  /**
   * Resolves and vets each hop's host (a sandboxed session: sandbox/limits.ts
   * vetHost). The request then connects to that address, the name kept for the
   * Host header and TLS (SNI and the certificate check), so a DNS answer that
   * changes after the check can't send it elsewhere. Implies no donsetch.
   */
  pin?: (host: string) => Promise<{ ok: true; address: string; family: 4 | 6 } | { ok: false; reason: string }>;
}

export interface WebFetchResult {
  backend: "donsetch" | "fetch";
  url: string;
  output: string;
  /** Full cleaned markdown (pre-focus) for per-session caching. */
  rawMarkdown?: string;
}

export function resolveDonsetchBinary(): string | null {
  const override = process.env.TEACODE_DONSETCH_BIN?.trim();
  if (override) return override;
  return Bun.which("donsetch");
}

export function resolveSearxngUrl(override?: string): string | null {
  const raw = (override ?? process.env.TEACODE_SEARXNG_URL ?? "").trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return raw.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

interface SearxngResultItem {
  title?: string;
  url?: string;
  content?: string;
  publishedDate?: string | null;
  engine?: string;
}

interface SearxngInfobox {
  infobox?: string;
  content?: string;
  urls?: Array<{ title?: string; url?: string }>;
}

export interface SearxngResponse {
  results?: SearxngResultItem[];
  answers?: Array<string | { answer?: string }>;
  infoboxes?: SearxngInfobox[];
  unresponsive_engines?: unknown[];
}

function cleanSnippet(raw: string, maxLen = 320): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Validates a search result URL and unwraps Google redirect links (including
 * hostless `http:///url?opi=...&q=...` leaked by SearXNG's google engine).
 * Returns the recovered http(s) URL, or null to drop the result.
 */
export function sanitizeSearchResultUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // Handle hostless redirect URLs like `http:///url?opi=...&q=...` where `new URL` may vary across runtimes.
  const hostlessMatch = /^https?:\/\/\/+(.*)$/i.exec(trimmed);
  if (hostlessMatch) {
    try {
      const dummy = new URL(`https://placeholder.invalid/${hostlessMatch[1]}`);
      const target = dummy.searchParams.get("q") ?? dummy.searchParams.get("url");
      if (target && /^https?:\/\//i.test(target.trim())) {
        return sanitizeSearchResultUrl(target);
      }
    } catch {
      // fall through
    }
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "placeholder.invalid" || (!host.includes(".") && host !== "localhost")) {
    return null;
  }

  // Unwrap standard Google redirect links (`https://www.google.com/url?q=https://...`)
  if ((host === "google.com" || host.endsWith(".google.com")) && parsed.pathname === "/url") {
    const target = parsed.searchParams.get("q") ?? parsed.searchParams.get("url");
    if (target && /^https?:\/\//i.test(target.trim())) {
      return sanitizeSearchResultUrl(target);
    }
    return null;
  }

  return parsed.toString();
}

export function formatSearxngResults(
  data: SearxngResponse,
  limit = 8,
  registerUrl?: (url: string) => string,
): string {
  const sections: string[] = [];

  if (Array.isArray(data.answers) && data.answers.length > 0) {
    const answers = data.answers
      .map((a) => (typeof a === "string" ? a.trim() : typeof a?.answer === "string" ? a.answer.trim() : ""))
      .filter(Boolean);
    if (answers.length > 0) {
      sections.push(`Direct answer: ${answers.join(" | ")}`);
    }
  }

  if (Array.isArray(data.infoboxes) && data.infoboxes.length > 0) {
    const box = data.infoboxes[0];
    if (box && (box.infobox || box.content)) {
      const boxLines: string[] = [];
      if (box.infobox) boxLines.push(`Summary: ${box.infobox.trim()}`);
      if (box.content) boxLines.push(cleanSnippet(box.content, 400));
      const officialUrl = pickSearxngResults(data, limit).officialUrl;
      if (officialUrl) {
        const ref = registerUrl ? `[${registerUrl(officialUrl)}] ` : "";
        boxLines.push(`URL: ${ref}${officialUrl}`);
      }
      if (boxLines.length > 0) sections.push(boxLines.join("\n"));
    }
  }

  const { items } = pickSearxngResults(data, limit);

  if (items.length > 0) {
    const formatted = items.map((r, i) => {
      const title = cleanSnippet(r.title ?? r.cleanUrl ?? "(untitled)", 160);
      const url = r.cleanUrl;
      const prefix = registerUrl ? `[${registerUrl(url)}]` : `${i + 1}.`;
      const snippet = r.content ? cleanSnippet(r.content, 320) : "";
      const date = r.publishedDate ? r.publishedDate.trim().slice(0, 10) : "";
      const lines = [`${prefix} ${title}`, `   URL: ${url}`];
      if (date) lines.push(`   Date: ${date}`);
      if (snippet) lines.push(`   ${snippet}`);
      return lines.join("\n");
    });
    sections.push(formatted.join("\n\n"));
  }

  return sections.join("\n\n").trim() || "(no search results)";
}

export async function fetchSearxngJson(
  baseUrl: string,
  query: string,
  timeoutMs = 30_000,
): Promise<SearxngResponse> {
  const endpoint = new URL(`${baseUrl}/search`);
  endpoint.searchParams.set("q", query);
  endpoint.searchParams.set("format", "json");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(endpoint.toString(), {
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "user-agent": "TeaCode/0.1 (+https://github.com/teacode)",
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`SearXNG HTTP ${res.status} ${res.statusText}${body ? `: ${body.slice(0, 200)}` : ""}`);
    }
    return (await res.json()) as SearxngResponse;
  } finally {
    clearTimeout(timer);
  }
}

function finalizeSearxngResponse(
  data: SearxngResponse,
  limit: number,
  registerUrl?: (url: string) => string,
): WebSearchResult {
  const output = formatSearxngResults(data, limit, registerUrl);
  if (
    output === "(no search results)" &&
    Array.isArray(data.unresponsive_engines) &&
    data.unresponsive_engines.length > 0
  ) {
    throw new Error(`SearXNG returned 0 results (${data.unresponsive_engines.length} upstream engines throttled)`);
  }
  const picked = pickSearxngResults(data, limit);
  return {
    backend: "searxng",
    output,
    urls: [...(picked.officialUrl ? [picked.officialUrl] : []), ...picked.items.map((i) => i.cleanUrl)],
  };
}

async function executeSearxngSearch(
  baseUrl: string,
  query: string,
  limit: number,
  timeoutMs: number,
  registerUrl?: (url: string) => string,
): Promise<WebSearchResult> {
  const data = await fetchSearxngJson(baseUrl, query, timeoutMs);
  return finalizeSearxngResponse(data, limit, registerUrl);
}

async function runSubprocess(
  cmd: string[],
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = spawn(cmd, {
    windowsHide: true,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      throw new Error(`Command timed out after ${timeoutMs}ms: ${cmd[0]}`);
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

export async function executeWebSearch(opts: WebSearchOptions): Promise<WebSearchResult> {
  const query = opts.query.trim();
  if (!query) {
    throw new Error("Missing search query.");
  }

  const mode: WebSearchBackend = opts.backend ?? "auto";
  if (mode === "none") {
    throw new Error("Web search is disabled in Settings (webSearch.backend = none).");
  }

  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.min(Math.floor(opts.limit), 20)
      : 8;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  const searxngUrl = resolveSearxngUrl(opts.searxngUrl);
  const donsetchBin = resolveDonsetchBinary();

  if (mode === "auto" || mode === "searxng") {
    if (opts.peerSearch) {
      try {
        const data = await opts.peerSearch(query, limit);
        return finalizeSearxngResponse(data, limit, opts.registerUrl);
      } catch (err) {
        if (mode === "searxng" || !donsetchBin) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Mesh peer SearXNG search failed: ${msg}`);
        }
      }
    } else if (searxngUrl) {
      try {
        return await executeSearxngSearch(searxngUrl, query, limit, timeoutMs, opts.registerUrl);
      } catch (err) {
        if (mode === "searxng" || !donsetchBin) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`SearXNG search failed (${searxngUrl}): ${msg}`);
        }
        // In "auto" mode, fall through to donsetch when installed
      }
    } else if (mode === "searxng") {
      throw new Error("SearXNG backend is selected, but no SearXNG URL or mesh peer is configured in Settings.");
    }
  }

  if (!donsetchBin) {
    throw new Error(
      "No web search backend configured. Set `webSearch.searxngUrl` in settings.json (or TEACODE_SEARXNG_URL), choose a mesh peer, or install donsetch on PATH.",
    );
  }

  const args = [donsetchBin, "search", query, "--limit", String(limit)];
  const res = await runSubprocess(args, timeoutMs);
  if (res.exitCode !== 0) {
    const errText = (res.stderr || res.stdout).trim() || `exit code ${res.exitCode}`;
    throw new Error(`donsetch search failed: ${errText}`);
  }

  const output = res.stdout.trim() || "(no search results)";
  return {
    backend: "donsetch",
    output,
    urls: donsetchResultUrls(output),
  };
}

function validateHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Only http:// and https:// are allowed.`);
  }
  return parsed;
}

/**
 * HTML-to-Markdown extractor using linkedom + Readability (with `<main>` fallback).
 */
export function htmlToReadableText(html: string, opts?: { url?: string; focus?: string; maxChars?: number }): string {
  return extractReadableMarkdown(html, opts);
}

export async function executeWebFetch(opts: WebFetchOptions): Promise<WebFetchResult> {
  const parsed = validateHttpUrl(opts.url);
  const url = parsed.toString();
  const maxChars = opts.maxChars ?? (opts.focus?.trim() ? 12_000 : 16_000);
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const checked = Boolean(opts.checkUrl || opts.pin);

  // 1. Native Bun fetch + linkedom/Readability DOM extraction first (fast, supports --focus,
  // preserves tables/definition lists/absolute links, and respects sandbox checkUrl/pin).
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let nativeErr: unknown = null;
  try {
    const headers = {
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      accept: "text/markdown, text/plain, text/html;q=0.9, */*;q=0.8",
      "accept-language": "en-GB,en;q=0.9",
    };
    const get = async (target: string) => {
      if (!opts.pin) return fetch(target, { signal: controller.signal, headers, redirect: checked ? "manual" : "follow" });
      const u = new URL(target);
      const name = u.hostname.replace(/^\[|\]$/g, "");
      const vet = await opts.pin(name);
      if (!vet.ok) throw new Error(vet.reason);
      const pinned = new URL(target);
      pinned.hostname = vet.family === 6 ? `[${vet.address}]` : vet.address;
      return fetch(pinned.toString(), {
        signal: controller.signal,
        headers: { ...headers, host: u.host },
        redirect: "manual",
        ...(u.protocol === "https:" ? { tls: { serverName: name } } : {}),
      });
    };
    let current = url;
    let res = await get(current);
    // Checked redirects: each hop goes through the caller's check (and is pinned again).
    for (let hops = 0; checked && res.status >= 300 && res.status < 400 && res.headers.get("location"); hops++) {
      if (hops >= 5) throw new Error(`Too many redirects fetching ${url}`);
      const next = new URL(res.headers.get("location")!, current).toString();
      const nextParsed = validateHttpUrl(next);
      const refused = opts.checkUrl ? await opts.checkUrl(nextParsed.toString()) : null;
      if (refused) throw new Error(`Redirected to ${next}: ${refused}`);
      current = nextParsed.toString();
      try {
        res = await get(current);
      } catch (err) {
        throw new Error(`Redirected to ${next}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} ${res.statusText} fetching ${url}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    // A pinned request's own URL names the address, not the site.
    const finalUrl = opts.pin ? current : res.url || current;
    const raw = await res.text();
    const isHtml = contentType.toLowerCase().includes("html");
    const rawMarkdown = isHtml ? extractReadableMarkdown(raw, { url: finalUrl, maxChars: 64_000 }) : raw.trim();
    const cleaned = isHtml ? extractReadableMarkdown(raw, { url: finalUrl, focus: opts.focus, maxChars }) : raw.trim();
    const output = cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}\n\n[truncated]` : cleaned;
    return {
      backend: "fetch",
      url: finalUrl,
      output: output || "(empty response)",
      rawMarkdown: rawMarkdown || "(empty response)",
    };
  } catch (err) {
    nativeErr = err;
  } finally {
    clearTimeout(timer);
  }

  // 2. Fallback to `donsetch fetch` when installed and unsandboxed (helps on 403/429 bot walls).
  const bin = checked ? null : resolveDonsetchBinary();
  if (bin) {
    const args = [bin, "fetch", url];
    if (opts.focus?.trim()) {
      args.push("--focus", opts.focus.trim());
    }
    try {
      const res = await runSubprocess(args, timeoutMs);
      if (res.exitCode === 0 && res.stdout.trim().length > 0) {
        const out = res.stdout.trim();
        return {
          backend: "donsetch",
          url,
          output: out.length > maxChars ? `${out.slice(0, maxChars)}\n\n[truncated]` : out,
          rawMarkdown: out,
        };
      }
    } catch {
      // Rethrow original native error below
    }
  }

  throw nativeErr;
}
