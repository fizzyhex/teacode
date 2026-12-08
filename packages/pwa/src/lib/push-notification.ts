// How the service worker turns a push payload into a system notification.
// Pure, so it's tested without a service worker (test/push-notification.test.ts).

import { parseHashRoute } from "./routing.ts";

export const APP_ICON = "/icons/icon-256.png";
/** Android draws the badge from its alpha channel alone: the cup's silhouette. */
export const APP_BADGE = "/icons/icon-128.png";

/** What the daemon's push service sends (daemon push-service.ts PushPayload); older daemons send less. */
export interface PushPayload {
  title?: string;
  /** The lead sentence(s). */
  body?: string;
  /** "📄 report.pdf" lines, shown under the body. */
  fileLines?: string[];
  url?: string;
  /** One per session (protocol notification-content.ts notificationTag). */
  tag?: string;
  kind?: "handoff" | "question" | "failure";
  sessionId?: string;
  timestamp?: number;
  actions?: Array<{ id?: string; title?: string }>;
}

/** The NotificationOptions the DOM typings leave out (Chromium and Firefox support them). */
export interface RichNotificationOptions extends NotificationOptions {
  renotify?: boolean;
  timestamp?: number;
  actions?: Array<{ action: string; title: string }>;
}

export interface NotificationData {
  url: string;
  sessionId?: string;
}

/** A push's data as JSON, or a bare text body from something older. */
export function parsePushData(data: { json(): unknown; text(): string } | null | undefined): PushPayload {
  if (!data) return {};
  try {
    const parsed = data.json();
    return parsed && typeof parsed === "object" ? (parsed as PushPayload) : {};
  } catch {
    const text = data.text();
    return text ? { body: text } : {};
  }
}

/** The app path a notification opens: same-origin paths only. */
export function notificationUrl(payload: PushPayload): string {
  if (typeof payload.url === "string" && payload.url.startsWith("/") && !payload.url.startsWith("//")) return payload.url;
  if (payload.sessionId) return `/#session=${encodeURIComponent(payload.sessionId)}`;
  return "/";
}

/** Which session a window's URL shows, if any. */
export function sessionOfUrl(url: string): string | null {
  try {
    const route = parseHashRoute(new URL(url).hash);
    return route.kind === "session" ? route.sessionId : null;
  } catch {
    return null;
  }
}

/**
 * The title and options to show. Web notifications are plain text, so the
 * file lines go under the body on their own lines. "Reply" is never offered:
 * no browser has inline reply for web notifications, and a button that only
 * opens the app would be a second "Open".
 */
export function notificationFor(
  payload: PushPayload,
  platform: { maxActions: number },
): { title: string; options: RichNotificationOptions } {
  const lines = Array.isArray(payload.fileLines) ? payload.fileLines.filter((l) => typeof l === "string" && l) : [];
  const body = [payload.body || "Update from teacode", ...lines].join("\n");
  const options: RichNotificationOptions = {
    body,
    icon: APP_ICON,
    badge: APP_BADGE,
    data: { url: notificationUrl(payload), ...(payload.sessionId ? { sessionId: payload.sessionId } : {}) } satisfies NotificationData,
  };
  if (payload.tag) {
    // One per session: the newer replaces the older, and still alerts.
    options.tag = payload.tag;
    options.renotify = true;
  }
  if (typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp)) options.timestamp = payload.timestamp;
  if (platform.maxActions > 0 && payload.actions?.some((a) => a.id === "open")) {
    options.actions = [{ action: "open", title: payload.actions.find((a) => a.id === "open")?.title || "Open" }];
  }
  return { title: payload.title || "teacode", options };
}

/**
 * Whether to stay quiet: a window has this very session on screen. Any other
 * window (or a hidden one) still gets the notification.
 */
export function sessionOnScreen(
  payload: PushPayload,
  windows: ReadonlyArray<{ url: string; visibilityState?: DocumentVisibilityState; focused?: boolean }>,
): boolean {
  if (!payload.sessionId) return false;
  return windows.some((w) => w.visibilityState === "visible" && sessionOfUrl(w.url) === payload.sessionId);
}
