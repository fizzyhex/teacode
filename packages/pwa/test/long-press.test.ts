import { describe, expect, test } from "bun:test";
import { LONG_PRESS_MS, LongPress, MOVE_TOLERANCE_PX, SWALLOW_MS, type LongPressClock } from "../src/lib/long-press.ts";
import { highlightLines } from "../src/lib/viewer.ts";

/** A clock the test winds by hand. */
function fakeClock() {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: LongPressClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id) => void timers.delete(id as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, t] of [...timers]) {
      if (t.at <= now) {
        timers.delete(id);
        t.fn();
      }
    }
  };
  return { clock, advance, pending: () => timers.size };
}

function setup() {
  const c = fakeClock();
  const fired: Array<[number, number]> = [];
  const press = new LongPress((x, y) => fired.push([x, y]), c.clock);
  return { ...c, fired, press };
}

describe("long-press", () => {
  test("a finger held still for the delay opens the menu, where it was pressed", () => {
    const { press, advance, fired } = setup();
    press.down(100, 200);
    advance(LONG_PRESS_MS - 1);
    expect(fired).toEqual([]);
    expect(press.pending).toBe(true);
    press.move(103, 204); // a small wobble is still a press
    advance(1);
    expect(fired).toEqual([[100, 200]]);
    expect(press.pending).toBe(false);
  });

  test("a tap (lifted early) never opens it, and its click is left alone", () => {
    const { press, advance, fired, pending } = setup();
    press.down(10, 10);
    advance(200);
    press.up();
    advance(LONG_PRESS_MS);
    expect(fired).toEqual([]);
    expect(pending()).toBe(0);
    expect(press.justFired()).toBe(false);
  });

  test("moving past the tolerance (a scroll) cancels it", () => {
    const { press, advance, fired } = setup();
    press.down(10, 10);
    press.move(10, 10 + MOVE_TOLERANCE_PX + 1);
    advance(LONG_PRESS_MS * 2);
    expect(fired).toEqual([]);
    // The browser taking over the gesture cancels it too.
    press.down(10, 10);
    press.cancel();
    advance(LONG_PRESS_MS);
    expect(fired).toEqual([]);
  });

  test("the click and native menu right after a long-press are swallowed, then clicks work again", () => {
    const { press, advance } = setup();
    press.down(0, 0);
    advance(LONG_PRESS_MS);
    expect(press.justFired()).toBe(true);
    press.up();
    advance(SWALLOW_MS - 1);
    expect(press.justFired()).toBe(true);
    advance(1);
    expect(press.justFired()).toBe(false);
  });

  test("a new press replaces one still held", () => {
    const { press, advance, fired } = setup();
    press.down(1, 1);
    advance(300);
    press.down(50, 50);
    advance(300);
    expect(fired).toEqual([]);
    advance(200);
    expect(fired).toEqual([[50, 50]]);
  });
});

describe("viewer lines", () => {
  test("highlighted per line, with tokens that span lines split at each line end", () => {
    const html = highlightLines("ts", ["const a = 1; /* one", "two */ let b = \"<x>\";"]);
    expect(html).toHaveLength(2);
    expect(html[0]).toContain('<span class="hl-keyword">const</span>');
    expect(html[0]).toContain('<span class="hl-comment">/* one</span>');
    expect(html[1]!.startsWith('<span class="hl-comment">two */</span>')).toBe(true);
    expect(html[1]).toContain("&lt;x&gt;");
    expect(highlightLines("", ["<b>", ""])).toEqual(["&lt;b&gt;", ""]);
  });
});
