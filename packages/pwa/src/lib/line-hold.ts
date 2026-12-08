// Holds a toggled "Worked for …" line where it is on screen while its tool
// calls open or fold below it. Rows below the line are below it in the flow,
// so this is mostly automatic; what it prevents is the chat following the
// bottom (SessionView) and the browser clamping the scroll when a fold shrinks
// the page. Each frame it measures the line and puts the scroll back by the
// difference. It gives way the moment the reader scrolls, which it learns from
// input events (wheel, touch, pointer, keys), never from `scroll`, which its own
// correction fires.

/** Where to scroll to bring a line that moved from `recordedTop` to `currentTop` back, within the page. */
export function correctedScrollTop(
  scrollTop: number,
  recordedTop: number,
  currentTop: number,
  maxScrollTop: number,
): number {
  return Math.min(Math.max(scrollTop + (currentTop - recordedTop), 0), Math.max(maxScrollTop, 0));
}

/** How long the line is held after a toggle: the animation, plus the folded rows' removal. */
export const HOLD_MS = 600;

/** Input that means the reader is scrolling (or about to). */
export const USER_SCROLL_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

let current: ((finished?: boolean) => void) | null = null;
let suspended = false;

/** Whether a line is being held now: the chat must not follow the bottom meanwhile. */
export function lineHoldActive(): boolean {
  return current !== null;
}

/**
 * Whether following the bottom is off: a toggle holds the line, and the page
 * may stay within reach of the bottom (a short fold), so "near the bottom" must
 * not bring the chat back down. Back on when the reader reaches the very end.
 */
export function followSuspended(): boolean {
  return suspended;
}

export function resumeFollow(): void {
  suspended = false;
}

/** The nearest ancestor that scrolls vertically. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const overflow = getComputedStyle(p).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/**
 * Keeps `line` at the same place on screen for the next `ms` (or until the
 * reader scrolls), by scrolling its scroller back after each layout.
 */
export function holdLine(line: HTMLElement, ms: number = HOLD_MS): void {
  current?.(false);
  const scroller = scrollerOf(line);
  if (!scroller || typeof requestAnimationFrame !== "function") return;
  suspended = true;
  const recordedTop = line.getBoundingClientRect().top;
  const until = performance.now() + ms;
  let frame = 0;
  let timer = 0;
  const correct = () => {
    const top = line.getBoundingClientRect().top;
    if (Math.abs(top - recordedTop) > 0.5) {
      scroller.scrollTop = correctedScrollTop(
        scroller.scrollTop,
        recordedTop,
        top,
        scroller.scrollHeight - scroller.clientHeight,
      );
    }
  };
  const stop = (finished = true) => {
    cancelAnimationFrame(frame);
    window.clearInterval(timer);
    for (const type of USER_SCROLL_EVENTS) window.removeEventListener(type, onReader, true);
    if (current === stop) current = null;
    // The page may have grown (or shrunk) without the scroll moving, which fires no
    // `scroll`: let whoever tracks "at the bottom" look again. Not when the reader
    // took over: their own scroll says where they are.
    if (finished) scroller.dispatchEvent(new Event("scroll"));
  };
  const onReader = () => stop(false);
  current = stop;
  // Capture phase on the window: sees the reader's input wherever it lands. The
  // toggle's own pointerdown/keydown came before the hold started.
  for (const type of USER_SCROLL_EVENTS) window.addEventListener(type, onReader, { capture: true, passive: true });
  // Every frame; the timer covers a page whose frames are held back (a tab in the
  // background), so the line is put right whenever the page next lays out.
  const step = () => {
    if (!line.isConnected) return stop();
    correct();
    if (performance.now() >= until) return stop();
    frame = requestAnimationFrame(step);
  };
  timer = window.setInterval(() => {
    if (!line.isConnected || performance.now() >= until) return;
    correct();
  }, 32);
  frame = requestAnimationFrame(step);
}
