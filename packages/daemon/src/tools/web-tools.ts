import { spawn } from "bun";

export interface WebSearchOptions {
  query: string;
  limit?: number;
  timeoutMs?: number;
}

export interface WebSearchResult {
  backend: "donsetch";
  output: string;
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
}

export function resolveDonsetchBinary(): string | null {
  const override = process.env.TEACODE_DONSETCH_BIN?.trim();
  if (override) return override;
  return Bun.which("donsetch");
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

  const bin = resolveDonsetchBinary();
  if (!bin) {
    throw new Error(
      "donsetch is not installed on PATH. Install donsetch (https://github.com/dondai44423/donsetch) for keyless web search, or use @Gemini Researcher.",
    );
  }

  const args = [bin, "search", query];
  if (typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0) {
    args.push("--limit", String(Math.floor(opts.limit)));
  }

  const res = await runSubprocess(args, opts.timeoutMs ?? 30_000);
  if (res.exitCode !== 0) {
    const errText = (res.stderr || res.stdout).trim() || `exit code ${res.exitCode}`;
    throw new Error(`donsetch search failed: ${errText}`);
  }

  return {
    backend: "donsetch",
    output: res.stdout.trim() || "(no search results)",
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
 * Lightweight HTML-to-Markdown/text fallback when `donsetch` is not installed.
 */
export function htmlToReadableText(html: string): string {
  let text = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, "\n")
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, "\n")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
      return `\n${"#".repeat(Number(lvl))} ${inner.replace(/<[^>]+>/g, "").trim()}\n`;
    })
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const label = inner.replace(/<[^>]+>/g, "").trim();
      return label ? `[${label}](${href})` : href;
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<(?:p|div|section|article|br|tr|blockquote|pre)\b[^>]*>/gi, "\n")
    .replace(/<\/(?:p|div|section|article|tr|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  text = text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}

export async function executeWebFetch(opts: WebFetchOptions): Promise<WebFetchResult> {
  const parsed = validateHttpUrl(opts.url);
  const url = parsed.toString();
  const maxChars = opts.maxChars ?? 24_000;
  const timeoutMs = opts.timeoutMs ?? 30_000;

  // 1. Prefer `donsetch fetch` when installed (supports `--focus` and stealth escalation)
  const bin = opts.checkUrl || opts.pin ? null : resolveDonsetchBinary();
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
        };
      }
    } catch {
      // Fall through to native fetch fallback
    }
  }

  // 2. Native Bun fetch fallback
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const checked = Boolean(opts.checkUrl || opts.pin);
  try {
    const headers = {
      "user-agent": "TeaCode-Researcher/0.1 (+https://github.com/teacode)",
      accept: "text/markdown, text/plain, text/html;q=0.9, */*;q=0.8",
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
      // Relative to the URL asked for (a pinned response's own url names the address).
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
    const raw = await res.text();
    const cleaned = contentType.toLowerCase().includes("html") ? htmlToReadableText(raw) : raw.trim();
    const output = cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}\n\n[truncated]` : cleaned;
    return {
      backend: "fetch",
      url,
      output: output || "(empty response)",
    };
  } finally {
    clearTimeout(timer);
  }
}
