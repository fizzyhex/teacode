// Long-press for touch screens. iOS Safari never fires `contextmenu` on a
// long-press (it shows its own callout instead), so a chip's menu needs its
// own: a finger held still for LONG_PRESS_MS opens it. Moving more than
// MOVE_TOLERANCE_PX first (a scroll, a drag) or lifting early (a tap) cancels
// it, so taps and scrolling are untouched. After a long-press the click that
// follows the finger lifting is swallowed, and so is a native `contextmenu`
// that lands in the same gesture (Android fires both).

export const LONG_PRESS_MS = 500;
export const MOVE_TOLERANCE_PX = 10;
/** How long after a long-press its trailing click or contextmenu is ignored. */
export const SWALLOW_MS = 800;

export interface LongPressClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: LongPressClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/**
 * The gesture on its own, with no DOM: `down` starts a press, `move` and
 * `up` / `cancel` end it early, and `fire` runs once it has been held.
 */
export class LongPress {
  private timer: unknown = null;
  private start: { x: number; y: number } | null = null;
  private firedAt = -Infinity;

  constructor(
    private readonly fire: (x: number, y: number) => void,
    private readonly clock: LongPressClock = realClock,
    private readonly ms = LONG_PRESS_MS,
    private readonly tolerance = MOVE_TOLERANCE_PX,
  ) {}

  /** Whether a press is being held now. */
  get pending(): boolean {
    return this.timer !== null;
  }

  down(x: number, y: number): void {
    this.cancel();
    this.start = { x, y };
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      const at = this.start!;
      this.start = null;
      this.firedAt = this.clock.now();
      this.fire(at.x, at.y);
    }, this.ms);
  }

  move(x: number, y: number): void {
    if (!this.start) return;
    if (Math.hypot(x - this.start.x, y - this.start.y) > this.tolerance) this.cancel();
  }

  up(): void {
    this.cancel();
  }

  cancel(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    this.start = null;
  }

  /** Whether a click or contextmenu now belongs to a long-press that just fired (and should be ignored). */
  justFired(): boolean {
    return this.clock.now() - this.firedAt < SWALLOW_MS;
  }
}

/**
 * Long-press on elements matching `selector` inside `root`, by touch only
 * (a mouse has its right button). Returns a function that unbinds it.
 * `onLongPress` gets the element and where the finger is, in client pixels.
 */
export function bindLongPress(
  root: HTMLElement,
  selector: string,
  onLongPress: (el: HTMLElement, x: number, y: number) => void,
): () => void {
  let target: HTMLElement | null = null;
  const press = new LongPress((x, y) => {
    if (!target?.isConnected) return;
    // A small buzz where the device has one, as a native long-press gives.
    navigator.vibrate?.(8);
    onLongPress(target, x, y);
  });
  const onDown = (e: PointerEvent) => {
    if (e.pointerType === "mouse" || !e.isPrimary) return;
    const el = (e.target as Element | null)?.closest<HTMLElement>(selector);
    if (!el || !root.contains(el)) return;
    target = el;
    press.down(e.clientX, e.clientY);
  };
  const onMove = (e: PointerEvent) => {
    if (e.isPrimary) press.move(e.clientX, e.clientY);
  };
  const onEnd = () => press.up();
  // A click or native menu right after a long-press is part of it.
  const swallow = (e: Event) => {
    // Android's own long-press menu came first: it is the menu, not ours.
    if (e.type === "contextmenu" && press.pending) press.cancel();
    if (!press.justFired()) return;
    const el = (e.target as Element | null)?.closest(selector);
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
  };
  root.addEventListener("pointerdown", onDown);
  root.addEventListener("pointermove", onMove, { passive: true });
  root.addEventListener("pointerup", onEnd);
  // The browser took the gesture over (it scrolls): never a long-press.
  root.addEventListener("pointercancel", onEnd);
  root.addEventListener("click", swallow, true);
  root.addEventListener("contextmenu", swallow, true);
  return () => {
    press.cancel();
    root.removeEventListener("pointerdown", onDown);
    root.removeEventListener("pointermove", onMove);
    root.removeEventListener("pointerup", onEnd);
    root.removeEventListener("pointercancel", onEnd);
    root.removeEventListener("click", swallow, true);
    root.removeEventListener("contextmenu", swallow, true);
  };
}
