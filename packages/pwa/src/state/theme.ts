/**
 * The colours in use (lib/palette.ts): the scheme picked on this device, and the scene of the
 * hour. Both are set as style properties on the page, which eases between them (styles.css).
 */
import { effect, signal } from "@preact/signals";
import { LOOK_VARS, VOID, lookOf, sceneAt, type Look, type SceneName, type Scheme } from "../lib/palette.ts";

const SCHEME_KEY = "teacode.pwa.scheme.v1";
/** How often the clock is looked at; the hour also turns when the page is shown again. */
const LOOK_EVERY_MS = 15_000;

/** What isn't a scheme this version knows is the default one. */
export function readScheme(stored: string | null): Scheme {
  return stored === "adaptive" ? "adaptive" : "lamplight";
}

function storedScheme(): Scheme {
  try {
    return readScheme(window.localStorage.getItem(SCHEME_KEY));
  } catch {
    return "lamplight";
  }
}

export const scheme = signal<Scheme>("lamplight");
/** The scene of the hour, and the time the home view shows (to the minute). */
export const scene = signal<SceneName>("forest");
export const minute = signal(0);

export function chooseScheme(next: Scheme): void {
  scheme.value = next;
  try {
    window.localStorage.setItem(SCHEME_KEY, next);
  } catch {
    // Private mode: it holds until the page is closed.
  }
}

function readClock(): void {
  const now = new Date();
  scene.value = sceneAt(now.getHours());
  minute.value = Math.floor(now.getTime() / 60_000);
}

/** Sets the colours before anything is drawn, then follows the clock. */
export function startTheme(): void {
  scheme.value = storedScheme();
  readClock();
  const root = document.documentElement;
  effect(() => {
    const look = lookOf(scheme.value, scene.value);
    for (const [ink, name] of Object.entries(LOOK_VARS)) root.style.setProperty(name, look[ink as keyof Look]);
  });
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", VOID);
  // The first colours are simply there; later ones ease in.
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.add("look-eases")));

  setInterval(readClock, LOOK_EVERY_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) readClock();
  });
  // Picked in another tab.
  window.addEventListener("storage", (e) => {
    if (e.key === SCHEME_KEY) scheme.value = readScheme(e.newValue);
  });
}
