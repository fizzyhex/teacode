import { signal } from "@preact/signals";
import { isIOS, isStandalonePwa } from "./format.ts";
import { INSTALL_COOKIE, installCookie, readCookie } from "./reinstall.ts";
import { consumeHandoffParam, readHandoffParam } from "./routing.ts";
import type { DaemonRpcClient } from "./rpc.ts";

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

const HANDOFF_SESSION_KEY = "teacode.pwa.handoff.v1";

/** Captured Chromium/Android install prompt, when available. */
export const deferredInstallPrompt = signal<BeforeInstallPromptEvent | null>(null);
/** Whether the user is running in a regular browser tab (not yet installed as a PWA). */
export const canOfferInstall = signal<boolean>(false);
/** Set true when iOS reloads onto a handoff URL after tapping Install, so the tip opens automatically. */
export const installTipRequested = signal<boolean>(false);

let handoffExpiresAt = 0;
let listenersBound = false;

function loadSessionHandoff(): { token: string; expiresAt: number } | null {
  try {
    const raw = window.sessionStorage.getItem(HANDOFF_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { token?: string; expiresAt?: number };
    if (typeof parsed.token === "string" && typeof parsed.expiresAt === "number") {
      return { token: parsed.token, expiresAt: parsed.expiresAt };
    }
  } catch {
    // ignore
  }
  return null;
}

function saveSessionHandoff(token: string, expiresAt: number): void {
  try {
    window.sessionStorage.setItem(HANDOFF_SESSION_KEY, JSON.stringify({ token, expiresAt }));
  } catch {
    // ignore
  }
}

/**
 * iOS 17.2+ copies a site's cookies (only cookies) into a new Home Screen app,
 * so the install handoff rides in one too: the new app signs in even if iOS
 * launches it without the handoff URL. Only an installed app reads it.
 */
function writeInstallCookie(token: string, expiresAt: number): void {
  if (typeof document === "undefined") return;
  try {
    document.cookie = installCookie(token, (expiresAt - Date.now()) / 1000, window.location.protocol === "https:");
  } catch {
    // ignore
  }
}

/** The install handoff a new Home Screen app inherited as a cookie, removed as it's read. */
export function takeInstallCookie(): string | null {
  if (typeof document === "undefined") return null;
  try {
    const token = readCookie(document.cookie, INSTALL_COOKIE);
    if (token) writeInstallCookie("", 0);
    return token;
  } catch {
    return null;
  }
}

function clearSessionHandoff(): void {
  try {
    window.sessionStorage.removeItem(HANDOFF_SESSION_KEY);
  } catch {
    // ignore
  }
}

export function initInstallListeners(): void {
  if (typeof window === "undefined" || listenersBound) return;
  listenersBound = true;
  canOfferInstall.value = !isStandalonePwa();

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt.value = e as BeforeInstallPromptEvent;
    canOfferInstall.value = true;
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt.value = null;
    canOfferInstall.value = false;
    clearInstallHandoff();
  });
}

/**
 * Swap `<link rel="manifest">` between `/manifest.webmanifest` and
 * `/manifest.webmanifest?handoff=<token>` (effective on Android/Chromium).
 */
export function setManifestHandoffToken(token: string | null): void {
  if (typeof document === "undefined") return;
  const href = token
    ? `/manifest.webmanifest?handoff=${encodeURIComponent(token)}`
    : "/manifest.webmanifest";
  let link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "manifest";
    document.head.appendChild(link);
  }
  if (link.getAttribute("href") !== href) {
    link.setAttribute("href", href);
  }
}

/**
 * Ensure this browser tab is ready to transfer its owner session when added to
 * the Home Screen.
 *
 * On iOS Safari, `<link rel="manifest">` is only parsed on initial HTML load
 * and WebClips may also bookmark `window.location.href`. So on iOS we perform a
 * single top-level navigation to `/?handoff=<token>` where the server renders
 * the matching `<link rel="manifest" href="/manifest.webmanifest?handoff=<token>">`
 * directly in the initial HTML.
 */
export async function prepareInstallHandoff(
  rpc: DaemonRpcClient,
  opts: { force?: boolean; openTip?: boolean } = {},
): Promise<boolean> {
  if (typeof window === "undefined" || isStandalonePwa()) return false;

  const ios = isIOS();
  if (ios) {
    const urlToken = readHandoffParam();
    const cached = loadSessionHandoff();
    const fresh =
      Boolean(urlToken) &&
      cached?.token === urlToken &&
      cached.expiresAt - Date.now() > 2 * 60_000;
    if (fresh && !opts.force) {
      return true;
    }
    try {
      const res = await rpc.call<{ token: string; expiresAt: number }>("auth.handoff.create", {});
      if (res?.token) {
        handoffExpiresAt = res.expiresAt;
        saveSessionHandoff(res.token, res.expiresAt);
        writeInstallCookie(res.token, res.expiresAt);
        const nextUrl = new URL(window.location.href);
        nextUrl.pathname = "/";
        nextUrl.searchParams.set("handoff", res.token);
        if (opts.openTip) nextUrl.searchParams.set("install", "1");
        else nextUrl.searchParams.delete("install");
        window.location.replace(nextUrl.href);
        return true;
      }
    } catch {
      // Non-fatal: user can still pair manually if handoff minting fails.
    }
    return false;
  }

  // Android / desktop Chromium: updating <link rel="manifest"> dynamically works without reload.
  if (!opts.force && handoffExpiresAt - Date.now() > 2 * 60_000) {
    return true;
  }
  try {
    const res = await rpc.call<{ token: string; expiresAt: number }>("auth.handoff.create", {});
    if (res?.token) {
      handoffExpiresAt = res.expiresAt;
      setManifestHandoffToken(res.token);
      return true;
    }
  } catch {
    // Non-fatal
  }
  return false;
}

export function clearInstallHandoff(): void {
  handoffExpiresAt = 0;
  clearSessionHandoff();
  takeInstallCookie();
  setManifestHandoffToken(null);
  consumeHandoffParam();
}

/**
 * Trigger the native install prompt on Android/Chromium if available, or prepare
 * the server-rendered handoff URL on iOS Safari.
 */
export async function triggerInstallPrompt(rpc: DaemonRpcClient): Promise<"prompted" | "manual"> {
  if (isIOS() && !isStandalonePwa()) {
    const urlToken = readHandoffParam();
    const cached = loadSessionHandoff();
    const stillValid =
      Boolean(urlToken) &&
      cached?.token === urlToken &&
      cached.expiresAt - Date.now() > 2 * 60_000;
    if (!stillValid) {
      await prepareInstallHandoff(rpc, { force: true, openTip: true });
    }
    return "manual";
  }

  await prepareInstallHandoff(rpc, { force: true });
  const promptEvent = deferredInstallPrompt.value;
  if (promptEvent) {
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice.outcome === "accepted") {
        deferredInstallPrompt.value = null;
        canOfferInstall.value = false;
      }
      return "prompted";
    } catch {
      // Fall through to manual instructions.
    }
  }
  return "manual";
}
