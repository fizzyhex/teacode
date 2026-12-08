/// <reference lib="webworker" />

import {
  notificationFor,
  notificationUrl,
  parsePushData,
  sessionOfUrl,
  sessionOnScreen,
  type NotificationData,
} from "./lib/push-notification.ts";
import { bypassesServiceWorker } from "./lib/sw-bypass.ts";

declare const self: ServiceWorkerGlobalScope;
declare const __TEACODE_SW_CACHE__: string;
declare const __TEACODE_SW_ASSETS__: string[];

const CACHE_PREFIX = "teacode-shell-";
const CACHE_NAME = typeof __TEACODE_SW_CACHE__ === "string" ? __TEACODE_SW_CACHE__ : `${CACHE_PREFIX}dev`;
const PRECACHE_ASSETS: string[] = Array.isArray(__TEACODE_SW_ASSETS__) ? __TEACODE_SW_ASSETS__ : ["/", "/index.html"];
const NAVIGATE_TIMEOUT_MS = 2500;


self.addEventListener("install", (event) => {
  event.waitUntil(
    precacheShell()
      .catch(() => {
        // Best effort: never block SW install if an optional asset fails.
      })
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    cleanupOldCaches()
      .catch(() => {})
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Never cache WebSocket, media, linked files, API, health, or dynamic manifest requests.
  if (bypassesServiceWorker(url.pathname, url.search)) return;

  if (req.mode === "navigate") {
    event.respondWith(handleNavigation(req));
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(cacheFirst(req));
    return;
  }

  if (url.pathname.startsWith("/icons/") || url.pathname === "/manifest.webmanifest") {
    event.respondWith(networkFirstAsset(req));
  }
});

async function precacheShell(): Promise<void> {
  const cache = await caches.open(CACHE_NAME);
  await Promise.all(
    PRECACHE_ASSETS.map(async (assetUrl) => {
      try {
        const res = await fetch(new Request(assetUrl, { cache: "reload" }));
        if (res.ok) {
          await cache.put(assetUrl, res);
        }
      } catch {
        // Ignore individual asset failure during install.
      }
    }),
  );
}

async function cleanupOldCaches(): Promise<void> {
  const keys = await caches.keys();
  await Promise.all(
    keys
      .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
      .map((key) => caches.delete(key)),
  );
}

async function fetchWithTimeout(req: Request, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(req, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function handleNavigation(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const isHandoffNav = url.searchParams.has("handoff");
  try {
    const res = await fetchWithTimeout(req, NAVIGATE_TIMEOUT_MS);
    const contentType = res.headers.get("content-type") ?? "";
    if (res.ok && contentType.includes("text/html")) {
      if (!isHandoffNav) {
        const cache = await caches.open(CACHE_NAME);
        void cache.put("/index.html", res.clone()).catch(() => {});
        void cache.put("/", res.clone()).catch(() => {});
      }
      return res;
    }
    // Non-OK (e.g. 404/502/503 when serve stopped or URL invalid): fall back to cached app shell.
    const cached = await matchCachedShell();
    if (cached) return cached;
    return res;
  } catch {
    const cached = await matchCachedShell();
    if (cached) return cached;
    return new Response(
      "<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>teacode</title></head><body style='background:#050505;color:#e5e5e5;font-family:system-ui,sans-serif;padding:24px'><h2>Can't reach teacode</h2><p>Check your connection and Tailscale, then reload.</p></body></html>",
      { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
}

async function matchCachedShell(): Promise<Response | undefined> {
  const cache = await caches.open(CACHE_NAME);
  return (await cache.match("/index.html")) ?? (await cache.match("/")) ?? undefined;
}

async function cacheFirst(req: Request): Promise<Response> {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  if (res.ok) {
    void cache.put(req, res.clone()).catch(() => {});
  }
  return res;
}

async function networkFirstAsset(req: Request): Promise<Response> {
  const cache = await caches.open(CACHE_NAME);
  try {
    const res = await fetch(req);
    if (res.ok) {
      void cache.put(req, res.clone()).catch(() => {});
      return res;
    }
    const cached = await cache.match(req);
    return cached ?? res;
  } catch {
    const cached = await cache.match(req);
    if (cached) return cached;
    throw new Error("Asset unavailable offline");
  }
}

self.addEventListener("push", (event) => {
  event.waitUntil(handlePush(event));
});

async function handlePush(event: PushEvent): Promise<void> {
  const payload = parsePushData(event.data);
  const windowClients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });

  // The app already shows this session: nothing to tell.
  if (sessionOnScreen(payload, windowClients)) return;

  const maxActions = (self as unknown as { Notification?: { maxActions?: number } }).Notification?.maxActions ?? 0;
  const { title, options } = notificationFor(payload, { maxActions });
  await self.registration.showNotification(title, options);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // The body and "Open" both open the session.
  const data = (event.notification.data ?? {}) as Partial<NotificationData>;
  const url = notificationUrl({ url: data.url, sessionId: data.sessionId });
  event.waitUntil(focusOrOpen(url, data.sessionId));
});

/** Focus a window already open (the one on that session, if any) and show the session; else open one. */
async function focusOrOpen(targetPath: string, sessionId: string | undefined): Promise<void> {
  const fullUrl = new URL(targetPath, self.location.origin).href;
  const clients = (
    await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    })
  ).filter((c) => c.url.startsWith(self.location.origin));

  const client = (sessionId && clients.find((c) => sessionOfUrl(c.url) === sessionId)) || clients[0];
  if (client) {
    await client.focus().catch(() => client);
    if (sessionId && sessionOfUrl(client.url) !== sessionId) {
      // The app switches sessions itself, without a reload (lib/presence.ts listenForNotificationOpens).
      client.postMessage({ type: "teacode.openSession", sessionId });
    } else if (!sessionId && client.url !== fullUrl && "navigate" in client) {
      await client.navigate(fullUrl).catch(() => null);
    }
    return;
  }

  if (self.clients.openWindow) {
    await self.clients.openWindow(fullUrl);
  }
}

export {};
