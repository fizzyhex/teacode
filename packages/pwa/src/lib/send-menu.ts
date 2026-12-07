// The send button's menu ("Send without follow-up"): long-press on touch,
// right-click with a mouse, Shift+F10 or the context-menu key from the keyboard.

/** How long a press on the send button must last to open its menu. */
export const SEND_LONG_PRESS_MS = 450;
/** A finger that moves further than this is scrolling, not pressing. */
export const SEND_PRESS_SLOP_PX = 10;

/** The keys that open a focused button's context menu. */
export function isContextMenuKey(e: Pick<KeyboardEvent, "key" | "shiftKey">): boolean {
  return e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey);
}

interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Tells a long press from a tap. `down` starts it, `move` cancels it past the
 * slop, `up` ends it; once the press fired, the click that follows is
 * swallowed (`takeClick` returns false), so a long press never also sends.
 */
export class LongPress {
  private timer: unknown = null;
  private start: { x: number; y: number } | null = null;
  private fired = false;

  constructor(
    private readonly onLongPress: () => void,
    private readonly ms = SEND_LONG_PRESS_MS,
    private readonly timers: Timers = realTimers,
  ) {}

  down(x: number, y: number): void {
    this.cancel();
    this.fired = false;
    this.start = { x, y };
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.fired = true;
      this.onLongPress();
    }, this.ms);
  }

  move(x: number, y: number): void {
    if (!this.start || this.timer === null) return;
    const dx = x - this.start.x;
    const dy = y - this.start.y;
    if (dx * dx + dy * dy > SEND_PRESS_SLOP_PX * SEND_PRESS_SLOP_PX) this.cancel();
  }

  up(): void {
    this.cancel();
  }

  /** Something else (a context-menu event) opened the menu: swallow the next click too. */
  markFired(): void {
    this.cancel();
    this.fired = true;
  }

  /** Whether a click should act (false right after a long press, which it consumes). */
  takeClick(): boolean {
    if (!this.fired) return true;
    this.fired = false;
    return false;
  }

  cancel(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    this.start = null;
  }
}
