// A mermaid diagram (or an SVG block's picture) in a frame you can zoom and pan (lib/diagramZoom.ts has the
// maths): + and - in the block's header, pinch on touch, Ctrl+wheel (a trackpad's
// pinch too), drag to pan once zoomed, double-click or double-tap for 200%.
// At fit, touch scrolls the page as usual.

import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  canPan,
  clampView,
  FIT,
  layoutFor,
  panBy,
  stepZoom,
  toggleZoom,
  wheelFactor,
  zoomAbout,
  type Layout,
  type View,
} from "../lib/diagramZoom.ts";

/** Each block's zoom, by block; in memory only, and kept across the re-mounts a streaming reply causes. */
const remembered = new Map<string, View>();
const MAX_REMEMBERED = 300;

function remember(key: string, view: View): void {
  remembered.delete(key);
  if (view.zoom === 1 && view.x === 0 && view.y === 0) return;
  remembered.set(key, view);
  if (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.keys().next().value!);
}

/** A move under this is a tap, not a drag. */
const TAP_SLOP = 5;
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_PX = 28;
/** How long a button's zoom eases, as long as the CSS transition. */
const EASE_MS = 180;

/** Keeps a pointer's moves coming after it leaves the frame; a pointer that is already gone is no matter. */
function capture(el: HTMLElement, id: number, on: boolean): void {
  try {
    if (on) el.setPointerCapture(id);
    else if (el.hasPointerCapture(id)) el.releasePointerCapture(id);
  } catch {
    /* the pointer is not active (it was lifted already) */
  }
}

export interface DiagramView {
  view: View;
  layout: Layout | null;
  frameRef: { current: HTMLDivElement | null };
  /** Eased changes (buttons, double-tap) set this for the length of the transition. */
  easing: boolean;
  pannable: boolean;
  zoomIn(): void;
  zoomOut(): void;
  fit(): void;
}

/**
 * The zoom state of one diagram block (`key`) and its frame's size, with the
 * gestures wired onto the frame while it is on screen (`active`).
 */
export function useDiagramView(key: string, natural: { width: number; height: number } | null, active: boolean) {
  const frameRef = useRef<HTMLDivElement>(null);
  const [frameWidth, setFrameWidth] = useState(0);
  const [view, setView] = useState<View>(() => remembered.get(key) ?? FIT);
  const [easing, setEasing] = useState(false);
  const easeTimer = useRef(0);

  const layout = natural && frameWidth > 0 ? layoutFor(natural.width, natural.height, frameWidth) : null;
  const latest = useRef({ view, layout });
  latest.current = { view, layout };

  // The frame's width, before the first paint and whenever the column resizes.
  useLayoutEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const measure = () => setFrameWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [active]);

  // Another block (or the same one, re-keyed): its own zoom.
  const shownKey = useRef(key);
  useEffect(() => {
    if (shownKey.current === key) return;
    shownKey.current = key;
    setView(remembered.get(key) ?? FIT);
  }, [key]);
  useEffect(() => () => window.clearTimeout(easeTimer.current), []);

  const commit = useCallback(
    (next: View, eased = false) => {
      const { layout: l } = latest.current;
      const clamped = l ? clampView(next, l) : next;
      remember(key, clamped);
      latest.current.view = clamped;
      setView(clamped);
      if (eased) {
        setEasing(true);
        window.clearTimeout(easeTimer.current);
        easeTimer.current = window.setTimeout(() => setEasing(false), EASE_MS);
      } else {
        setEasing(false);
      }
    },
    [key],
  );

  // The gestures. Wheel is attached by hand: the browser's own page zoom is only
  // stopped by a listener that isn't passive.
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const centre = (clientX: number, clientY: number) => {
      const r = el.getBoundingClientRect();
      return { x: clientX - (r.left + r.width / 2), y: clientY - (r.top + r.height / 2) };
    };
    const onWheel = (e: WheelEvent) => {
      const { view: v, layout: l } = latest.current;
      if (!e.ctrlKey || !l) return; // plain wheel scrolls the page
      e.preventDefault();
      const p = centre(e.clientX, e.clientY);
      commit(zoomAbout(v, v.zoom * wheelFactor(e.deltaY, e.deltaMode), p.x, p.y, l));
    };
    el.addEventListener("wheel", onWheel, { passive: false });

    const pointers = new Map<number, { x: number; y: number }>();
    let pinch: { dist: number; x: number; y: number } | null = null;
    let tap: { x: number; y: number; moved: boolean } | null = null;
    let lastTap: { x: number; y: number; at: number } | null = null;
    let tappedTwiceAt = -Infinity;

    const pinchNow = () => {
      const [a, b] = [...pointers.values()];
      return { dist: Math.hypot(a!.x - b!.x, a!.y - b!.y) || 1, ...centre((a!.x + b!.x) / 2, (a!.y + b!.y) / 2) };
    };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      capture(el, e.pointerId, true);
      if (pointers.size === 1) tap = { x: e.clientX, y: e.clientY, moved: false };
      else {
        pinch = pinchNow();
        if (tap) tap.moved = true;
      }
    };
    const onMove = (e: PointerEvent) => {
      const prev = pointers.get(e.pointerId);
      const { view: v, layout: l } = latest.current;
      if (!prev || !l) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size >= 2 && pinch) {
        e.preventDefault();
        const now = pinchNow();
        const moved = zoomAbout(v, v.zoom * (now.dist / pinch.dist), pinch.x, pinch.y, l);
        commit(panBy(moved, now.x - pinch.x, now.y - pinch.y, l));
        pinch = now;
      } else if (pointers.size === 1 && tap) {
        if (!tap.moved && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > TAP_SLOP) tap.moved = true;
        if (tap.moved && canPan(v, l)) {
          e.preventDefault();
          commit(panBy(v, e.clientX - prev.x, e.clientY - prev.y, l));
        }
      }
    };
    const onUp = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return;
      capture(el, e.pointerId, false);
      pinch = null;
      const { view: v, layout: l } = latest.current;
      // A mouse's double-click is the browser's own (below); touch and pen tap twice.
      const wasTap = e.type === "pointerup" && e.pointerType !== "mouse" && tap && !tap.moved && pointers.size === 0;
      if (pointers.size === 0) {
        const t = tap;
        tap = null;
        if (wasTap && t && l) {
          const now = performance.now();
          if (lastTap && now - lastTap.at < DOUBLE_TAP_MS && Math.hypot(t.x - lastTap.x, t.y - lastTap.y) < DOUBLE_TAP_PX) {
            lastTap = null;
            tappedTwiceAt = now;
            const p = centre(t.x, t.y);
            commit(toggleZoom(v, p.x, p.y, l), true);
          } else {
            lastTap = { x: t.x, y: t.y, at: now };
          }
        } else {
          lastTap = null;
        }
      } else if (tap) {
        // One finger left after a pinch: it pans, never taps.
        tap.moved = true;
      }
    };
    const onDoubleClick = (e: MouseEvent) => {
      const { view: v, layout: l } = latest.current;
      // Some touch browsers send a dblclick after a double-tap too: that one is already done.
      if (!l || performance.now() - tappedTwiceAt < 700) return;
      const p = centre(e.clientX, e.clientY);
      commit(toggleZoom(v, p.x, p.y, l), true);
    };
    el.addEventListener("pointerdown", onDown);
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
    el.addEventListener("dblclick", onDoubleClick);
    return () => {
      el.removeEventListener("dblclick", onDoubleClick);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("pointerdown", onDown);
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
    };
  }, [commit, active]);

  const stepBy = (dir: 1 | -1) => {
    const { view: v, layout: l } = latest.current;
    if (!l) return;
    commit(zoomAbout(v, stepZoom(v.zoom, dir), 0, 0, l), true);
  };

  const shown = layout ? clampView(view, layout) : view;
  const state: DiagramView = {
    view: shown,
    layout,
    frameRef,
    easing,
    pannable: !!layout && canPan(shown, layout),
    zoomIn: () => stepBy(1),
    zoomOut: () => stepBy(-1),
    fit: () => commit({ ...FIT }, true),
  };
  return state;
}

/** The diagram, drawn at `view`'s zoom: resized (so the SVG stays sharp), not scaled as a bitmap. */
export function DiagramFrame({
  state,
  url,
  width,
  height,
  alt = "Diagram",
  class: extra,
  onBroken,
  picture,
  children,
}: {
  state: DiagramView;
  /** The image; unused when `picture` is given. */
  url: string;
  width: number;
  height: number;
  alt?: string;
  /** Extra class for the frame: an SVG block's sits on a checkerboard. */
  class?: string;
  /** The browser could not decode the picture. */
  onBroken?(): void;
  /** Drawn in place of an `<img>` of `url`, sized and zoomed like one: an SVG block's drawings while it streams. */
  picture?: HTMLElement;
  children?: ComponentChildren;
}) {
  const { view, layout } = state;
  const cls = ["md-mermaid-view"];
  if (extra) cls.push(extra);
  if (layout) cls.push("is-measured");
  if (state.pannable) cls.push("is-pannable");
  if (state.easing) cls.push("is-easing");
  const style: Record<string, string> = layout
    ? {
        width: `${layout.width * view.zoom}px`,
        height: `${layout.height * view.zoom}px`,
        transform: `translate(calc(-50% + ${view.x}px), calc(-50% + ${view.y}px))`,
      }
    : { width: `${width}px`, aspectRatio: `${width} / ${height}` };
  return (
    <div class={cls.join(" ")} ref={state.frameRef} style={layout ? { height: `${layout.frameHeight}px` } : undefined}>
      {picture ? (
        <PictureSlot picture={picture} alt={alt} style={style} />
      ) : (
        <img src={url} alt={alt} draggable={false} onError={onBroken} style={style} />
      )}
      {children}
    </div>
  );
}

/** Holds `picture`, an element kept outside the component (it outlives re-mounts), moved in here. */
function PictureSlot({ picture, alt, style }: { picture: HTMLElement; alt: string; style: Record<string, string> }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = ref.current;
    if (slot && picture.parentElement !== slot) slot.append(picture);
  }, [picture]);
  return <div ref={ref} class="md-picture" role="img" aria-label={alt} style={style} />;
}
