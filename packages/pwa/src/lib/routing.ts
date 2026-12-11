export type HashRoute =
  | { kind: "home" }
  | { kind: "pair"; code: string }
  | { kind: "invite"; token: string }
  | { kind: "session"; sessionId: string }
  /** The prose lab (owner only): the Discord writing guide tried on real turns. */
  | { kind: "prose-lab" };

export const PROSE_LAB_HASH = "#prose-lab";

export function parseHashRoute(hash: string): HashRoute {
  const clean = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!clean) return { kind: "home" };
  if (clean === "prose-lab" || clean === "/prose-lab") return { kind: "prose-lab" };

  if (clean.startsWith("pair=")) {
    const code = decodeURIComponent(clean.slice("pair=".length)).trim();
    if (code) return { kind: "pair", code };
  }
  if (clean.startsWith("invite=")) {
    const token = decodeURIComponent(clean.slice("invite=".length)).trim();
    if (token) return { kind: "invite", token };
  }
  if (clean.startsWith("session=")) {
    const sessionId = decodeURIComponent(clean.slice("session=".length)).trim();
    if (sessionId) return { kind: "session", sessionId };
  }
  return { kind: "home" };
}

export function formatSessionHash(sessionId: string): string {
  return `#session=${encodeURIComponent(sessionId)}`;
}

export function navigateToHash(hash: string, replace = false): void {
  if (typeof window === "undefined") return;
  const target = hash.startsWith("#") ? hash : `#${hash}`;
  if (replace) {
    window.history.replaceState(null, "", target === "#" ? window.location.pathname + window.location.search : target);
  } else {
    window.location.hash = target;
  }
}

export function clearHash(): void {
  if (typeof window === "undefined") return;
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

/** Read `?handoff=<token>` from the current URL without modifying history. */
export function readHandoffParam(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const token = new URL(window.location.href).searchParams.get("handoff")?.trim() ?? "";
    return token || null;
  } catch {
    return null;
  }
}

/**
 * Read and strip `?handoff=<token>` from the current URL (used when an iOS/Android
 * Home Screen PWA launches from a dynamic manifest `start_url`).
 */
export function consumeHandoffParam(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(window.location.href);
    const token = url.searchParams.get("handoff")?.trim() ?? "";
    if (!token) return null;
    url.searchParams.delete("handoff");
    const next = url.pathname + (url.search ? url.search : "") + url.hash;
    window.history.replaceState(null, "", next || "/");
    return token;
  } catch {
    return null;
  }
}

/** Read and strip `?install=1` (used after iOS reloads onto a handoff URL to open the install tip). */
export function consumeInstallTipParam(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const url = new URL(window.location.href);
    if (url.searchParams.get("install") !== "1") return false;
    url.searchParams.delete("install");
    const next = url.pathname + (url.search ? url.search : "") + url.hash;
    window.history.replaceState(null, "", next || "/");
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate and normalize a user-entered teacode address for URL recovery.
 * Accepts `https://...`, `http://...`, or a bare host/port (defaults to `https://`).
 */
export function normalizeRecoveryUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const looksLikeHttp = /^https?:\/\//i.test(trimmed);
  const looksLikeOtherScheme = !looksLikeHttp && /^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:[/?#]|$))/.test(trimmed);
  if (looksLikeOtherScheme) return null;
  const candidate = looksLikeHttp ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export type ReachabilityState = "unknown" | "reachable" | "http-error" | "unreachable";

/**
 * Probe whether the daemon origin is answering HTTP requests right now.
 * Uses `HEAD /manifest.webmanifest` with `cache: "no-store"` so it bypasses the
 * Service Worker cache and works across main, serve, and share gateways.
 */
export async function probeDaemonReachability(timeoutMs = 3000): Promise<ReachabilityState> {
  if (typeof fetch === "undefined") return "unknown";
  const { httpBase } = resolveDaemonEndpoints();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${httpBase}/manifest.webmanifest`, {
      method: "HEAD",
      cache: "no-store",
      signal: controller.signal,
    });
    return res.ok ? "reachable" : "http-error";
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

const DAEMON_OVERRIDE_KEY = "teacode.pwa.daemonOverride";

/**
 * In production, the PWA connects to the same origin (`wss://<host>/ws` and `/media/...`).
 * When served from a separate local static server during development/testing,
 * `?daemon=http://127.0.0.1:4799` (or `ws://...`) may be passed in the URL.
 */
export function resolveDaemonEndpoints(): { wsUrl: string; httpBase: string } {
  if (typeof window === "undefined") {
    return { wsUrl: "ws://127.0.0.1:4789/ws", httpBase: "http://127.0.0.1:4789" };
  }

  let override: string | null = null;
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get("daemon");
    if (fromQuery) {
      override = fromQuery.trim();
      window.sessionStorage.setItem(DAEMON_OVERRIDE_KEY, override);
    } else {
      override = window.sessionStorage.getItem(DAEMON_OVERRIDE_KEY);
    }
  } catch {
    // Ignore storage access errors.
  }

  if (override) {
    const normalized = override.replace(/\/+$/, "");
    if (normalized.startsWith("ws://") || normalized.startsWith("wss://")) {
      const httpBase = normalized.replace(/^ws/, "http").replace(/\/ws$/, "");
      const wsUrl = normalized.endsWith("/ws") ? normalized : `${normalized}/ws`;
      return { wsUrl, httpBase };
    }
    if (normalized.startsWith("http://") || normalized.startsWith("https://")) {
      const wsBase = normalized.replace(/^http/, "ws");
      return { wsUrl: `${wsBase}/ws`, httpBase: normalized };
    }
  }

  const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return {
    wsUrl: `${wsProto}//${window.location.host}/ws`,
    httpBase: window.location.origin,
  };
}
