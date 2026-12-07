/// <reference lib="webworker" />

declare const self: ServiceWorkerGlobalScope;

interface PushPayload {
  title?: string;
  body?: string;
  url?: string;
  tag?: string;
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  event.waitUntil(handlePush(event));
});

async function handlePush(event: PushEvent): Promise<void> {
  const windowClients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });

  // Suppress notification when any TeaCode window is currently focused.
  if (windowClients.some((client) => client.focused)) {
    return;
  }

  let payload: PushPayload = {};
  if (event.data) {
    try {
      payload = event.data.json() as PushPayload;
    } catch {
      const text = event.data.text();
      if (text) payload = { body: text };
    }
  }

  const title = payload.title || "teacode";
  const body = payload.body || "Update from teacode";
  const url = typeof payload.url === "string" && payload.url.startsWith("/") ? payload.url : "/";

  await self.registration.showNotification(title, {
    body,
    tag: payload.tag,
    icon: "/icons/icon-256.png",
    badge: "/icons/icon-128.png",
    data: { url },
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data as { url?: string } | undefined;
  const targetUrl =
    typeof data?.url === "string" && data.url.startsWith("/") ? data.url : "/";

  event.waitUntil(focusOrOpen(targetUrl));
});

async function focusOrOpen(targetPath: string): Promise<void> {
  const fullUrl = new URL(targetPath, self.location.origin).href;
  const clients = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });

  for (const client of clients) {
    if (client.url.startsWith(self.location.origin) && "focus" in client) {
      await client.focus();
      if ("navigate" in client && client.url !== fullUrl) {
        try {
          await client.navigate(fullUrl);
        } catch {
          // Some browsers restrict navigate on controlled clients; focus still succeeded.
        }
      }
      return;
    }
  }

  if (self.clients.openWindow) {
    await self.clients.openWindow(fullUrl);
  }
}

export {};
