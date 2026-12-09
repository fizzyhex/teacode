// Composer helpers that need the DOM or the store: the prompt suggestion
// watch, and finding the pill under a click in the mirror.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { parseDeviceHandle } from "@teacode/protocol/mentions";
import type { Pill } from "../lib/pills.ts";
import { promptSuggestion, watchPromptSuggestions } from "../state/composer.ts";
import { fitComposerRow, keyboardWentDown, type RowFit } from "../lib/composer-chip.ts";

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

// The chips' fixed parts, as styles.css draws them (.composer-chip, .folder-chip).
/** Padding 10 + 12, border 2, the 16px glyph and its 7px gap. */
const CHIP_CHROME = 47;
/** The gap before the reasoning. */
const EFFORT_GAP = 6;
/** Padding 9 + 10, border 2, the 14px icon and its 5px gap. */
const FOLDER_CHROME = 40;
/** The 16px X, its 5px gap, less its -4px margin. */
const FOLDER_CLEAR = 17;
/** .folder-chip's max-width (14rem) less its chrome: longer names truncate there. */
const FOLDER_TEXT_MAX = 224 - FOLDER_CHROME;

let measureCtx: CanvasRenderingContext2D | null | undefined;
function textWidth(text: string, font: string): number {
  if (measureCtx === undefined) measureCtx = document.createElement("canvas").getContext("2d");
  if (!measureCtx) return text.length * 7.5;
  measureCtx.font = font;
  return measureCtx.measureText(text).width;
}

/** The composer row's free width and font, measured by useRowRoom. */
export interface RowRoom {
  room: number;
  family: string;
  gap: number;
}

/**
 * The width the composer's row leaves its settings and folder chips: the
 * row's own width (not the window's), so a phone in landscape, a tablet or a
 * wide window has room for the folder chip and a narrow one doesn't. Runs
 * before Composer's early returns; the row may mount later.
 */
export function useRowRoom(toolbar: { current: HTMLElement | null }): RowRoom | null {
  const [room, setRoom] = useState<RowRoom | null>(null);
  const observed = useRef<{ el: HTMLElement; ro: ResizeObserver } | null>(null);
  useLayoutEffect(() => {
    const el = toolbar.current;
    if (observed.current?.el === el) return;
    observed.current?.ro.disconnect();
    observed.current = null;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const style = getComputedStyle(el);
      const gap = Number.parseFloat(style.columnGap) || 6;
      const plus = el.querySelector<HTMLElement>(".composer-plus-wrap")?.offsetWidth ?? 0;
      const actions = el.querySelector<HTMLElement>(".composer-actions")?.offsetWidth ?? 0;
      const next = { room: el.clientWidth - plus - actions - 2 * gap, family: style.fontFamily, gap };
      setRoom((prev) => (prev && Math.abs(prev.room - next.room) < 0.5 && prev.family === next.family ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    observed.current = { el, ro };
  });
  useEffect(() => () => observed.current?.ro.disconnect(), []);
  return room;
}

/** fitComposerRow for the chips' text in `room` (no room measured yet: no folder). */
export function composerRowFit(
  room: RowRoom | null,
  text: { name: string | null; effort: string | null; folder: string | null; clearable: boolean },
): RowFit {
  if (!room) return { folder: false, effort: true };
  const font = (px: number) => `${px}px ${room.family}`;
  return fitComposerRow({
    room: room.room,
    chip: CHIP_CHROME + (text.name ? textWidth(text.name, font(13)) : 0),
    effort: text.name && text.effort ? EFFORT_GAP + textWidth(text.effort, font(12)) : 0,
    folder: text.folder
      ? room.gap + FOLDER_CHROME + Math.min(FOLDER_TEXT_MAX, textWidth(text.folder, font(13))) + (text.clearable ? FOLDER_CLEAR : 0)
      : 0,
  });
}

/** The pointer type of an event, when the browser says (Safari's clicks are plain MouseEvents). */
export function pointerTypeOf(e: Event): string | undefined {
  return "pointerType" in e ? String((e as PointerEvent).pointerType || "") || undefined : undefined;
}
