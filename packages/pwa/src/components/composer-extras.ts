// Composer helpers that need the DOM or the store: the prompt suggestion
// watch, and finding the pill under a click in the mirror.
import { useEffect } from "preact/hooks";
import { parseDeviceHandle } from "@teacode/protocol/mentions";
import type { Pill } from "../lib/pills.ts";
import { promptSuggestion, watchPromptSuggestions } from "../state/composer.ts";
import { keyboardWentDown } from "../lib/composer-chip.ts";

/**
 * Watches the session's prompt suggestion while this composer shows (and the
 * page is visible); returns the current suggestion.
 */
export function usePromptSuggestion(sessionId: string | undefined): string | null {
  useEffect(() => {
    if (!sessionId) return;
    let watching = false;
    const set = (on: boolean) => {
      if (on === watching) return;
      watching = on;
      void watchPromptSuggestions(sessionId, on);
    };
    const onVisibility = () => set(document.visibilityState !== "hidden");
    onVisibility();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      set(false);
    };
  }, [sessionId]);
  const s = promptSuggestion.value;
  return s && s.sessionId === sessionId ? s.suggestion : null;
}

/**
 * The pill a click at (x, y) landed on: the caret the browser placed is at or
 * inside a pill, and the point is over a pill in the mirror.
 */
export function pillAtPoint(
  mirror: HTMLElement | null,
  pills: readonly Pill[],
  caret: number,
  x: number,
  y: number,
): Pill | null {
  if (!mirror) return null;
  const pill = pills.find((p) => caret >= p.start && caret <= p.end);
  if (!pill) return null;
  for (const span of mirror.querySelectorAll(".cm-chip-model, .cm-chip-model-dev, .cm-chip-device")) {
    for (const r of span.getClientRects()) {
      if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top && y <= r.bottom) return pill;
    }
  }
  return null;
}

/**
 * The device pill under a point of the composer (for its right-click menu,
 * where the caret hasn't moved): the mirror's device chip there, matched to a
 * pill by its text.
 */
export function devicePillAtPoint(
  mirror: HTMLElement | null,
  text: string,
  pills: readonly Pill[],
  x: number,
  y: number,
): Pill | null {
  if (!mirror) return null;
  for (const span of mirror.querySelectorAll(".cm-chip-device")) {
    for (const r of span.getClientRects()) {
      if (x < r.left - 1 || x > r.right + 1 || y < r.top || y > r.bottom) continue;
      const shown = span.textContent ?? "";
      return pills.find((p) => parseDeviceHandle(p.handle) && text.slice(p.start, p.end).includes(shown)) ?? null;
    }
  }
  return null;
}

/**
 * Android's back gesture hides the keyboard but leaves the textarea focused,
 * so the composer would stay unfolded over nothing. When the visual viewport
 * grows back by a keyboard's height (same width: not a rotation) while the
 * textarea has focus on a touch screen, blur it.
 */
export function useBlurOnKeyboardHide(textarea: { current: HTMLTextAreaElement | null }): void {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !(window.matchMedia?.("(pointer: coarse)")?.matches ?? false)) return;
    let last = { w: vv.width, h: vv.height };
    const onResize = () => {
      const now = { w: vv.width, h: vv.height };
      const el = textarea.current;
      if (keyboardWentDown(last, now) && el && document.activeElement === el) el.blur();
      last = now;
    };
    vv.addEventListener("resize", onResize);
    return () => vv.removeEventListener("resize", onResize);
  }, [textarea]);
}

/** The pointer type of an event, when the browser says (Safari's clicks are plain MouseEvents). */
export function pointerTypeOf(e: Event): string | undefined {
  return "pointerType" in e ? String((e as PointerEvent).pointerType || "") || undefined : undefined;
}
