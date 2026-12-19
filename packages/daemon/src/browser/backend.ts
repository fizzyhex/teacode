// Which browser serves a `tc browser` command of an unsandboxed session (a
// sandboxed one has none): the desktop app's WebView2 tabs, or the daemon's
// headless Chrome (headless.ts).
//  - A headless tab named with `-t` (`…:browser:h-<n>`): headless.
//  - A Discord session: headless, always. Its people watch through Discord's
//    Preview Page, not a desktop window.
//  - No desktop client connected that can run browser commands: headless.
//  - Otherwise the desktop, except that a command naming no tab goes on with the
//    headless tab the session already has open when it has no desktop tab (it
//    opened one while the desktop was away).

import { isHeadlessTabId } from "./headless.ts";

export type BrowserBackend = "desktop" | "headless";

export function chooseBrowserBackend(o: {
  surface?: string;
  action: string;
  tabId?: string;
  /** A connected desktop client can run browser commands. */
  desktopAvailable: boolean;
  /** The session has a headless tab open now. */
  headlessOpen: boolean;
  /** Desktop tabs the session has. */
  desktopTabs: number;
}): BrowserBackend {
  if (isHeadlessTabId(o.tabId)) return "headless";
  if (o.surface === "discord" || o.surface === "voice" || o.surface === "voice-text") return "headless";
  if (!o.desktopAvailable) return "headless";
  if (o.tabId?.trim()) return "desktop";
  if (o.action !== "new" && o.headlessOpen && o.desktopTabs === 0) return "headless";
  return "desktop";
}
