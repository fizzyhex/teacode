export type HashRoute =
  | { kind: "home" }
  | { kind: "pair"; code: string }
  | { kind: "invite"; token: string }
  | { kind: "session"; sessionId: string };

export function parseHashRoute(hash: string): HashRoute {
  const clean = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!clean) return { kind: "home" };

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
