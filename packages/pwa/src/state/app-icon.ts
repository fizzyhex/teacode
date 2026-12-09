/**
 * The app icon (Devices -> This device -> App icon): a daemon setting, so the
 * desktop app and this page on the same device agree. The page's favicon and
 * touch icon follow it at once; an installed app's home-screen icon comes from
 * the manifest the daemon serves, so it changes only when the app is
 * reinstalled (or, on Android, when Chrome next updates it).
 */
import { effect } from "@preact/signals";
import type { DaemonSettingsInfo } from "@teacode/protocol";
import {
  DEFAULT_APP_ICON,
  appIconHasForm,
  appIconHomeScreenUrl,
  appIconUrl,
  type AppIcon,
} from "@teacode/protocol/app-icon";
import { daemonSettings, rpc, showToast } from "./store.ts";

/** The chosen icon, or the default when the daemon has none (or predates the setting). */
export function currentAppIcon(settings: DaemonSettingsInfo = daemonSettings.value): AppIcon {
  const icon = settings.appIcon ?? DEFAULT_APP_ICON;
  return appIconHasForm(icon.variant, icon.form) ? icon : { ...icon, form: "detailed" };
}

export async function setAppIcon(icon: AppIcon): Promise<void> {
  const before = daemonSettings.value;
  daemonSettings.value = { ...before, appIcon: icon };
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.set", { appIcon: icon });
    if (res) daemonSettings.value = res;
  } catch (err) {
    daemonSettings.value = before;
    showToast(err instanceof Error ? err.message : "Could not change the app icon.");
  }
}

/**
 * Points the page's icon links at the chosen icon's PNGs: the tab keeps a shape's
 * transparency, the touch icon (iOS home screen) gets its backed PNG.
 */
function applyToDocument(icon: AppIcon): void {
  if (typeof document === "undefined") return;
  const set = (selector: string, href: string) => {
    const link = document.head.querySelector<HTMLLinkElement>(selector);
    if (link && link.getAttribute("href") !== href) link.setAttribute("href", href);
  };
  set('link[rel="icon"]', appIconUrl(icon, 32));
  set('link[rel="apple-touch-icon"]', appIconHomeScreenUrl(icon, 256));
}

let started = false;

/** Keeps the favicon in step with the setting (once, from main). */
export function startAppIconSync(): void {
  if (started) return;
  started = true;
  // Until the daemon says (and for guests, who never hear), the page keeps the
  // icon the daemon put in index.html.
  effect(() => {
    const settings = daemonSettings.value;
    if (settings.appIcon) applyToDocument(currentAppIcon(settings));
  });
}
