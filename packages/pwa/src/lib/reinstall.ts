/**
 * Reinstalling the installed app to pick up a new home-screen icon
 * (research: .claude/handoff/research-pwa-reinstall.md).
 *
 * 1. The installed app (standalone) knows the icon it was installed with: the
 *    daemon's manifest start_url carries `?icon=`, and the first launch records
 *    it (or, for an app installed before that, the icon set at its first launch).
 * 2. After the icon changes in the Devices sheet, the app offers to open
 *    teacode in the real browser. It mints a 5-minute, single-use
 *    `auth.handoff.browser` token and puts it in the URL fragment (never the
 *    query, so it reaches no server log); the browser redeems it for its own
 *    token for the same device, so the app keeps working, and strips it.
 * 3. The browser shows the install steps. A new install signs in on its own:
 *    the browser tab's install handoff (lib/install.ts) rides in the manifest
 *    start_url and, for iOS 17.2+ which copies cookies into a new Home Screen
 *    app, in a short-lived cookie too. Redeeming it rotates the device's token,
 *    which signs out the old app and the browser tab.
 */

export type ReinstallPlatform = "ios" | "android" | "other";

export const INSTALLED_ICON_KEY = "teacode.pwa.installedIcon.v1";
/** Set by an installed app that opened itself in the browser: { at, icon }. */
export const REINSTALL_OPENED_KEY = "teacode.pwa.reinstall.opened.v1";
/** sessionStorage in the browser tab the app opened: show the install steps. */
export const REINSTALL_LANDING_KEY = "teacode.pwa.reinstall.landing.v1";
/** A browser tab's install handoff for a new iOS Home Screen app (iOS 17.2+ copies cookies at install). */
export const INSTALL_COOKIE = "teacode_install";
/** How long an old app that opened its browser explains a failed sign-in as the move. */
export const MOVED_NOTE_MS = 2 * 24 * 60 * 60_000;

const FRAGMENT_PREFIX = "reinstall=";
const TOKEN_RE = /^[A-Za-z0-9_-]{16,256}$/;

export function reinstallPlatform(ua: string, maxTouchPoints = 0, platform = ""): ReinstallPlatform {
  if (/iPhone|iPad|iPod/i.test(ua) || (platform === "MacIntel" && maxTouchPoints > 1)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "other";
}

/**
 * Whether to offer the reinstall when the picker closes (Done) or the Devices
 * sheet does: only in the installed app, only after the icon changed during
 * this visit, only if it now differs from the one the app was installed with,
 * and once per chosen icon.
 */
export function shouldOfferReinstall(opts: {
  standalone: boolean;
  iconAtOpen: string | null;
  current: string;
  installed: string | null;
  offeredFor: string | null;
}): boolean {
  if (!opts.standalone || !opts.installed) return false;
  if (opts.iconAtOpen === null || opts.iconAtOpen === opts.current) return false;
  if (opts.current === opts.installed) return false;
  return opts.offeredFor !== opts.current;
}

/** The `#reinstall=<token>` fragment's token, if the hash is one. */
export function parseReinstallFragment(hash: string): string | null {
  const clean = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!clean.startsWith(FRAGMENT_PREFIX)) return null;
  let token: string;
  try {
    token = decodeURIComponent(clean.slice(FRAGMENT_PREFIX.length)).trim();
  } catch {
    return null;
  }
  return TOKEN_RE.test(token) ? token : null;
}

/** The plain URL the browser should open: this origin, with the token in the fragment. */
export function reinstallPageUrl(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, "")}/#${FRAGMENT_PREFIX}${encodeURIComponent(token)}`;
}

/**
 * What the installed app navigates to so the page opens in the real browser,
 * not in itself (a same-origin link or window.open stays in the app):
 *  - iOS: `x-safari-https://` (iOS 17+, undocumented; opens Safari).
 *  - Android: an `intent://` URL aimed at the browser that installed the app,
 *    since an in-scope https link would just come back to the app. The page's
 *    fragment sits before `#Intent;` (Intent.parseUri splits on the last `#`);
 *    if a browser drops it, storage is shared on Android, so the tab is signed in anyway.
 *  - Anything else: the plain URL in a new window.
 */
export function browserLaunchUrl(platform: ReinstallPlatform, pageUrl: string, ua = ""): string {
  const url = new URL(pageUrl);
  if (platform === "ios") return `x-safari-${url.protocol.replace(":", "")}://${url.host}${url.pathname}${url.search}${url.hash}`;
  if (platform === "android") {
    const pkg = /SamsungBrowser/i.test(ua) ? "com.sec.android.app.sbrowser" : "com.android.chrome";
    const scheme = url.protocol.replace(":", "");
    return `intent://${url.host}${url.pathname}${url.search}${url.hash}#Intent;scheme=${scheme};package=${pkg};end`;
  }
  return pageUrl;
}

/** `?icon=<id>` from an installed app's launch URL (the manifest start_url), if it names one. */
export function launchIconParam(search: string): string | null {
  const icon = new URLSearchParams(search).get("icon")?.trim() ?? "";
  return /^[a-z0-9-]{1,64}$/.test(icon) ? icon : null;
}

/** A cookie's value from a `document.cookie` string. */
export function readCookie(cookies: string, name: string): string | null {
  for (const part of cookies.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const value = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(value) || null;
    } catch {
      return null;
    }
  }
  return null;
}

/** The Set-Cookie string for the install handoff (empty token: delete it). */
export function installCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  const value = token ? encodeURIComponent(token) : "";
  const age = token ? Math.max(0, Math.floor(maxAgeSeconds)) : 0;
  return `${INSTALL_COOKIE}=${value}; Max-Age=${age}; Path=/; SameSite=Strict${secure ? "; Secure" : ""}`;
}

/** Whether an old app's failed sign-in should be explained as the move to a new install. */
export function movedRecently(raw: string | null, now: number): boolean {
  if (!raw) return false;
  try {
    const at = (JSON.parse(raw) as { at?: unknown }).at;
    return typeof at === "number" && now - at >= 0 && now - at < MOVED_NOTE_MS;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// At launch (state/store.ts initStore) and storage
// ---------------------------------------------------------------------------

function safeStorage(kind: "local" | "session"): Storage | null {
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * The browser tab an installed app opened: take `#reinstall=<token>` out of
 * the URL (and history) before anything reads it, and remember to show the
 * install steps in this tab.
 */
export function takeReinstallFragment(): string | null {
  if (typeof window === "undefined") return null;
  if (!window.location.hash.startsWith(`#${FRAGMENT_PREFIX}`)) return null;
  const token = parseReinstallFragment(window.location.hash);
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  if (!token) return null;
  safeStorage("session")?.setItem(REINSTALL_LANDING_KEY, String(Date.now()));
  return token;
}

/**
 * An installed app's launch: the manifest start_url names the icon it was
 * installed with (`?icon=`). Recorded, then dropped from the address.
 */
export function captureLaunchIcon(standalone: boolean): void {
  if (typeof window === "undefined") return;
  const icon = launchIconParam(window.location.search);
  if (!icon) return;
  if (standalone) saveInstalledIcon(icon);
  const url = new URL(window.location.href);
  url.searchParams.delete("icon");
  window.history.replaceState(null, "", url.pathname + url.search + url.hash);
}

export function loadInstalledIcon(): string | null {
  return safeStorage("local")?.getItem(INSTALLED_ICON_KEY) ?? null;
}

export function saveInstalledIcon(icon: string): void {
  safeStorage("local")?.setItem(INSTALLED_ICON_KEY, icon);
}

export function isReinstallLanding(): boolean {
  return Boolean(safeStorage("session")?.getItem(REINSTALL_LANDING_KEY));
}

export function endReinstallLanding(): void {
  safeStorage("session")?.removeItem(REINSTALL_LANDING_KEY);
}

export function markReinstallOpened(icon: string): void {
  safeStorage("local")?.setItem(REINSTALL_OPENED_KEY, JSON.stringify({ at: Date.now(), icon }));
}

/** An old installed app whose sign-in failed after it opened the browser to be reinstalled. */
export function wasMovedToNewInstall(): boolean {
  return movedRecently(safeStorage("local")?.getItem(REINSTALL_OPENED_KEY) ?? null, Date.now());
}
