/**
 * Reinstalling for a new home-screen icon (the flow: lib/reinstall.ts).
 *  - In the installed app: after the icon changes in the Devices sheet (the
 *    picker's Done, or closing the sheet), offer to open teacode in the browser.
 *  - In the browser tab that opens: the install steps, until Done.
 */
import { effect, signal } from "@preact/signals";
import { appIconId } from "@teacode/protocol/app-icon";
import { isStandalonePwa } from "../lib/format.ts";
import {
  browserLaunchUrl,
  endReinstallLanding,
  isReinstallLanding,
  loadInstalledIcon,
  markReinstallOpened,
  reinstallPageUrl,
  reinstallPlatform,
  saveInstalledIcon,
  shouldOfferReinstall,
  type ReinstallPlatform,
} from "../lib/reinstall.ts";
import { currentAppIcon } from "./app-icon.ts";
import { daemonSettings, devicesSheetOpen, principal, rpc, showToast } from "./store.ts";

export type ReinstallView =
  | { kind: "offer"; platform: ReinstallPlatform }
  | { kind: "landing"; platform: ReinstallPlatform };

export const reinstallView = signal<ReinstallView | null>(null);
/** The browser page's URL once the app tried to open it, for when the browser didn't come up. */
export const reinstallFallbackUrl = signal<string | null>(null);
export const reinstallBusy = signal(false);

let iconAtOpen: string | null = null;
let offeredFor: string | null = null;
let started = false;

export function thisPlatform(): ReinstallPlatform {
  if (typeof navigator === "undefined") return "other";
  return reinstallPlatform(navigator.userAgent || "", navigator.maxTouchPoints || 0, navigator.platform || "");
}

/** The browser the app was installed from, by name. */
export function browserName(platform: ReinstallPlatform): string {
  if (platform === "ios") return "Safari";
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent || "";
  if (/SamsungBrowser/i.test(ua)) return "Samsung Internet";
  if (/EdgA?\//i.test(ua)) return "Edge";
  if (platform === "android" || /Chrome\//i.test(ua)) return "Chrome";
  return "the browser";
}

function iconNow(): string {
  return appIconId(currentAppIcon(daemonSettings.value));
}

function maybeOffer(): void {
  const current = iconNow();
  const offer = shouldOfferReinstall({
    standalone: isStandalonePwa(),
    iconAtOpen,
    current,
    installed: loadInstalledIcon(),
    offeredFor,
  });
  iconAtOpen = current;
  if (!offer) return;
  offeredFor = current;
  reinstallFallbackUrl.value = null;
  reinstallView.value = { kind: "offer", platform: thisPlatform() };
}

/** The app icon picker's Done. */
export function noteIconPickerDone(): void {
  maybeOffer();
}

export function dismissReinstall(): void {
  if (reinstallView.value?.kind === "landing") endReinstallLanding();
  reinstallView.value = null;
  reinstallFallbackUrl.value = null;
}

/**
 * Open teacode in the real browser, signed in as this device without a code:
 * a one-time 5-minute token in the URL fragment. This app keeps its own token.
 */
export async function openInBrowser(): Promise<void> {
  if (reinstallBusy.value) return;
  reinstallBusy.value = true;
  try {
    const res = await rpc.call<{ token: string; expiresAt: number }>("auth.handoff.browser", {});
    const platform = thisPlatform();
    const page = reinstallPageUrl(window.location.origin, res.token);
    markReinstallOpened(iconNow());
    const target = browserLaunchUrl(platform, page, navigator.userAgent || "");
    if (platform === "other") window.open(target, "_blank", "noopener");
    else window.location.href = target;
    // Still here after a moment: the browser didn't take it. Offer the link to paste instead.
    window.setTimeout(() => {
      if (document.visibilityState === "visible" && reinstallView.value?.kind === "offer") {
        reinstallFallbackUrl.value = page;
      }
    }, 1500);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Couldn't open teacode in the browser.");
  } finally {
    reinstallBusy.value = false;
  }
}

export async function copyFallbackLink(): Promise<void> {
  const url = reinstallFallbackUrl.value;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    showToast("Link copied. It works once, for 5 minutes.");
  } catch {
    showToast("Couldn't copy the link.");
  }
}

/** Once, from main: track the installed icon, the Devices sheet, and the browser landing. */
export function startReinstallTracking(): void {
  if (started || typeof window === "undefined") return;
  started = true;

  effect(() => {
    // An app installed before its start URL named the icon: the icon at its first launch.
    const known = daemonSettings.value.appIcon !== undefined;
    if (!known || principal.value?.kind !== "owner" || !isStandalonePwa()) return;
    if (!loadInstalledIcon()) saveInstalledIcon(iconNow());
  });

  let wasOpen = false;
  effect(() => {
    const open = devicesSheetOpen.value;
    if (open && !wasOpen) iconAtOpen = iconNow();
    if (!open && wasOpen) maybeOffer();
    wasOpen = open;
  });

  effect(() => {
    // Changed back to the installed icon: nothing to do any more.
    const view = reinstallView.value;
    if (view?.kind === "offer" && daemonSettings.value.appIcon && iconNow() === loadInstalledIcon()) {
      reinstallView.value = null;
    }
  });

  effect(() => {
    if (principal.value?.kind !== "owner" || isStandalonePwa() || !isReinstallLanding()) return;
    if (!reinstallView.value) reinstallView.value = { kind: "landing", platform: thisPlatform() };
  });
}
