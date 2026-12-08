import { describe, expect, test } from "bun:test";
import { correctedScrollTop, HOLD_MS, USER_SCROLL_EVENTS } from "../src/lib/line-hold.ts";

describe("holding a toggled line in place", () => {
  test("scrolls by however far the line moved", () => {
    // The line slid 40px down the screen (content above it grew): scroll down 40.
    expect(correctedScrollTop(300, 120, 160, 1000)).toBe(340);
    // It slid up 25px (the page was clamped when a fold shrank it): scroll up 25.
    expect(correctedScrollTop(300, 120, 95, 1000)).toBe(275);
    // Where it should be: nothing to do.
    expect(correctedScrollTop(300, 120, 120, 1000)).toBe(300);
  });

  test("never leaves the page", () => {
    expect(correctedScrollTop(10, 120, 60, 1000)).toBe(0);
    expect(correctedScrollTop(990, 120, 160, 1000)).toBe(1000);
    // A page that doesn't scroll at all.
    expect(correctedScrollTop(0, 120, 160, 0)).toBe(0);
    expect(correctedScrollTop(0, 120, 160, -20)).toBe(0);
  });

  test("gives way to the reader's input, not to the scroll event its own correction fires", () => {
    expect([...USER_SCROLL_EVENTS].sort()).toEqual(["keydown", "pointerdown", "touchstart", "wheel"]);
    expect(USER_SCROLL_EVENTS as readonly string[]).not.toContain("scroll");
    // Long enough for the 200ms fold plus the folded rows' removal.
    expect(HOLD_MS).toBeGreaterThan(400);
  });
});
