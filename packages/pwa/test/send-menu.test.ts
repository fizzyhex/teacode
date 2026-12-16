import { describe, expect, test } from "bun:test";
import { deliveryPopoverText, shouldShowDeliveryTicks } from "../src/lib/delivery.ts";
import { isContextMenuKey, LongPress, SEND_LONG_PRESS_MS } from "../src/lib/send-menu.ts";

/** Timers the test fires by hand. */
function fakeTimers() {
  let pending: { fn: () => void; ms: number } | null = null;
  return {
    timers: {
      set: (fn: () => void, ms: number) => (pending = { fn, ms }),
      clear: () => (pending = null),
    },
    get pending() {
      return pending;
    },
    fire() {
      const p = pending;
      pending = null;
      p?.fn();
    },
  };
}

describe("send button long press", () => {
  test("a tap sends: the click goes through", () => {
    const t = fakeTimers();
    let opened = 0;
    const press = new LongPress(() => opened++, SEND_LONG_PRESS_MS, t.timers);
    press.down(10, 10);
    expect(t.pending?.ms).toBe(450);
    press.up();
    expect(t.pending).toBeNull();
    expect(press.takeClick()).toBe(true);
    expect(opened).toBe(0);
  });

  test("a long press opens the menu and swallows the click that ends it, once", () => {
    const t = fakeTimers();
    let opened = 0;
    const press = new LongPress(() => opened++, SEND_LONG_PRESS_MS, t.timers);
    press.down(10, 10);
    t.fire();
    expect(opened).toBe(1);
    press.up();
    expect(press.takeClick()).toBe(false);
    // The next tap sends again.
    press.down(10, 10);
    press.up();
    expect(press.takeClick()).toBe(true);
  });

  test("moving past the slop is a scroll, not a press", () => {
    const t = fakeTimers();
    let opened = 0;
    const press = new LongPress(() => opened++, SEND_LONG_PRESS_MS, t.timers);
    press.down(10, 10);
    press.move(14, 14);
    expect(t.pending).not.toBeNull();
    press.move(30, 10);
    expect(t.pending).toBeNull();
    expect(opened).toBe(0);
  });

  test("a touch contextmenu event that beats the timer still swallows the click", () => {
    const t = fakeTimers();
    const press = new LongPress(() => {}, SEND_LONG_PRESS_MS, t.timers);
    press.down(0, 0);
    press.markFired();
    expect(t.pending).toBeNull();
    expect(press.takeClick()).toBe(false);
    expect(press.takeClick()).toBe(true);
  });

  test("Shift+F10 and the context-menu key open it from the keyboard", () => {
    expect(isContextMenuKey({ key: "ContextMenu", shiftKey: false })).toBe(true);
    expect(isContextMenuKey({ key: "F10", shiftKey: true })).toBe(true);
    expect(isContextMenuKey({ key: "F10", shiftKey: false })).toBe(false);
    expect(isContextMenuKey({ key: "Enter", shiftKey: true })).toBe(false);
  });
});

describe("delivery popover copy", () => {
  const time = (iso: string) => iso.slice(11, 16);
  const sent = "2026-01-01T10:18:00Z";
  const read = "2026-01-01T10:20:00Z";

  test("sent without follow-up: waiting, then read; ticks show throughout", () => {
    const pending = { delivery: "unread" as const, timestamp: sent, noFollowUp: true };
    expect(shouldShowDeliveryTicks(pending)).toBe(true);
    expect(deliveryPopoverText(pending, time)).toEqual({
      primary: "Waiting for the next turn",
      secondary: "Sent without follow-up at 10:18",
    });
    const done = { delivery: "read" as const, readAt: read, timestamp: sent, noFollowUp: true };
    expect(shouldShowDeliveryTicks(done)).toBe(true);
    expect(deliveryPopoverText(done, time)).toEqual({ primary: "Read 10:20", secondary: "Sent without follow-up at 10:18" });
  });

  test("steers keep their copy", () => {
    expect(deliveryPopoverText({ delivery: "unread", timestamp: sent }, time)).toEqual({
      primary: "Unread",
      secondary: "Delivered 10:18",
    });
    expect(deliveryPopoverText({ delivery: "read", readAt: read, timestamp: sent }, time)).toEqual({
      primary: "Read 10:20",
      secondary: "Sent 10:18",
    });
  });

  test("a steer the agent holds for its next step: queued, ticks shown", () => {
    const queued = { delivery: "queued" as const, timestamp: sent };
    expect(shouldShowDeliveryTicks(queued)).toBe(true);
    expect(deliveryPopoverText(queued, time)).toEqual({ primary: "Queued", secondary: "The agent reads it at its next step · Sent 10:18" });
  });
});
