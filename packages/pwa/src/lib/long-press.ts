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

/** How long after a long-pressed finger lifts its click is still part of the press. */
const LIFT_CLICK_MS = 400;

/** Set on a pointerdown an inner long-press took, so an outer one (a message around a chip) leaves it. */
const CLAIMED = "tcLongPressClaimed";

/**
 * The class a pressed element wears while the finger is down: no native text
 * selection or callout for that one press (styles.css), so the menu, not the
 * system's word selection, answers the held finger. A mouse never gets it, so
 * press-and-drag still selects text.
 */
export const PRESSING_CLASS = "is-pressing";

/** Every bound long-press's "let go", for cancelLongPresses. */
const held = new Set<() => void>();

/**
 * Something else took the finger (a row started sliding sideways before the
 * long-press's own tolerance noticed): no menu opens from this press.
 */
export function cancelLongPresses(): void {
  for (const cancel of held) cancel();
}

/**
 * Long-press on elements matching `selector` inside `root`, by touch only
 * (a mouse has its right button). Returns a function that unbinds it.
 * `onLongPress` gets the element, where the finger is (client pixels), and
 * what the finger first touched inside it.
 */
export function bindLongPress(
  root: HTMLElement,
  selector: string,
  onLongPress: (el: HTMLElement, x: number, y: number, origin: Element) => boolean | void,
): () => void {
  let target: HTMLElement | null = null;
  let origin: Element | null = null;
  const release = () => target?.classList.remove(PRESSING_CLASS);
  // A finger held long after the menu opened still lifts into a click: it's part of the press.
  let firedThisPress = false;
  let liftedAt = -Infinity;
  const press = new LongPress((x, y) => {
    firedThisPress = true;
    if (!target?.isConnected || !origin) return;
    // A small buzz where the device has one, as a native long-press gives (none when nothing opened).
    if (onLongPress(target, x, y, origin) !== false) navigator.vibrate?.(8);
  });
  const cancelHeld = () => {
    press.cancel();
    release();
  };
  held.add(cancelHeld);
  const onDown = (e: PointerEvent) => {
    if (e.pointerType === "mouse" || !e.isPrimary) return;
    // An inner long-press (a chip in a message) took this press already.
    const marks = e as unknown as Record<string, unknown>;
    if (marks[CLAIMED]) return;
    const start = e.target as Element | null;
    const el = start?.closest<HTMLElement>(selector);
    if (!start || !el || !root.contains(el)) return;
    // Text being typed keeps the system's own long-press (select, paste).
    if (start.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
    marks[CLAIMED] = true;
    release();
    firedThisPress = false;
    target = el;
    origin = start;
    el.classList.add(PRESSING_CLASS);
    press.down(e.clientX, e.clientY);
  };
  const onMove = (e: PointerEvent) => {
    if (!e.isPrimary) return;
    press.move(e.clientX, e.clientY);
    // Scrolling or dragging, not holding: the text is the user's again.
    if (!press.pending && !press.justFired()) release();
  };
  const onEnd = () => {
    press.up();
    release();
    if (firedThisPress) liftedAt = Date.now();
  };
  // A click or native menu right after a long-press is part of it.
  const swallow = (e: Event) => {
    // Android's own long-press menu came first: it is the menu, not ours.
    if (e.type === "contextmenu" && press.pending) press.cancel();
    const lifting = firedThisPress && Date.now() - liftedAt < LIFT_CLICK_MS;
    if (!press.justFired() && !lifting) return;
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
    held.delete(cancelHeld);
    press.cancel();
    release();
    root.removeEventListener("pointerdown", onDown);
    root.removeEventListener("pointermove", onMove);
    root.removeEventListener("pointerup", onEnd);
    root.removeEventListener("pointercancel", onEnd);
    root.removeEventListener("click", swallow, true);
    root.removeEventListener("contextmenu", swallow, true);
  };
}
