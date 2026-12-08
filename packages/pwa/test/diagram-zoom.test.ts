import { describe, expect, test } from "bun:test";
import {
  canPan,
  clampView,
  clampZoom,
  FIT,
  FIT_MAX_HEIGHT,
  FRAME_PAD,
  layoutFor,
  MAX_ZOOM,
  MIN_ZOOM,
  panBy,
  percent,
  stepZoom,
  toggleZoom,
  wheelFactor,
  zoomAbout,
} from "../src/lib/diagramZoom.ts";

// A 400x200 diagram in a 500px frame: it fits at its own size.
const wide = layoutFor(400, 200, 500);

describe("zoom levels", () => {
  test("clamp to 25%..400%", () => {
    expect(clampZoom(0.01)).toBe(MIN_ZOOM);
    expect(clampZoom(40)).toBe(MAX_ZOOM);
    expect(clampZoom(1.7)).toBe(1.7);
    expect(clampZoom(Number.NaN)).toBe(1);
  });

  test("steps are 1.25x and stop at the ends", () => {
    expect(stepZoom(1, 1)).toBeCloseTo(1.25);
    expect(stepZoom(1, -1)).toBeCloseTo(0.8);
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
    let z = 1;
    for (let i = 0; i < 20; i++) z = stepZoom(z, 1);
    expect(z).toBe(MAX_ZOOM);
    for (let i = 0; i < 20; i++) z = stepZoom(z, -1);
    expect(z).toBe(MIN_ZOOM);
  });

  test("stepping out and back in lands on exactly fit", () => {
    expect(stepZoom(stepZoom(1, 1), -1)).toBe(1);
    expect(stepZoom(stepZoom(stepZoom(stepZoom(1, 1), 1), -1), -1)).toBe(1);
    expect(stepZoom(stepZoom(stepZoom(1, -1), -1), 1)).not.toBe(1);
  });

  test("a mouse notch is one step, a pinch is finer", () => {
    expect(wheelFactor(-100)).toBeCloseTo(1.25);
    expect(wheelFactor(100)).toBeCloseTo(0.8);
    expect(wheelFactor(-3)).toBeLessThan(1.01);
    expect(wheelFactor(-3)).toBeGreaterThan(1);
    expect(wheelFactor(-100000)).toBeCloseTo(1.25 ** 1.5);
    expect(wheelFactor(-1, 1)).toBeCloseTo(wheelFactor(-16));
  });

  test("percent reads whole numbers", () => {
    expect(percent(1)).toBe(100);
    expect(percent(1.5625)).toBe(156);
    expect(percent(0.25)).toBe(25);
  });
});

describe("fit", () => {
  test("a diagram that fits is not stretched", () => {
    expect(wide.width).toBe(400);
    expect(wide.height).toBe(200);
    expect(wide.frameHeight).toBe(200 + 2 * FRAME_PAD);
  });

  test("a wide diagram shrinks to the frame's width", () => {
    const l = layoutFor(1000, 500, 500);
    expect(l.width).toBeCloseTo(500 - 2 * FRAME_PAD);
    expect(l.height / l.width).toBeCloseTo(0.5);
  });

  test("a tall diagram shrinks to the height cap", () => {
    const l = layoutFor(300, 1600, 800);
    expect(l.height).toBeCloseTo(FIT_MAX_HEIGHT);
    expect(l.frameHeight).toBe(FIT_MAX_HEIGHT + 2 * FRAME_PAD);
  });

  test("a frame with no room still gives a size", () => {
    expect(layoutFor(300, 100, 0).width).toBeGreaterThan(0);
  });
});

describe("zoom about a point", () => {
  test("the point under the cursor stays put", () => {
    // The diagram point under (px, py) is (px - x) / zoom: it must not move.
    const view = { zoom: 1.5, x: 20, y: -10 };
    const [px, py] = [60, 25];
    const next = zoomAbout(view, 2.5, px, py, wide);
    const before = [(px - view.x) / view.zoom, (py - view.y) / view.zoom];
    const after = [(px - next.x) / next.zoom, (py - next.y) / next.zoom];
    expect(after[0]).toBeCloseTo(before[0]!);
    expect(after[1]).toBeCloseTo(before[1]!);
  });

  test("zooming about the centre only scales", () => {
    expect(zoomAbout(FIT, 2, 0, 0, wide)).toEqual({ zoom: 2, x: 0, y: 0 });
  });

  test("zooming in off-centre pulls that point toward the cursor", () => {
    const next = zoomAbout(FIT, 2, 150, 60, wide);
    expect(next.zoom).toBe(2);
    expect(next.x).toBe(-150);
    expect(next.y).toBe(-60);
  });

  test("never past the clamps, and fit snaps back to centre", () => {
    expect(zoomAbout(FIT, 99, 10, 10, wide).zoom).toBe(MAX_ZOOM);
    expect(zoomAbout(FIT, 0.001, 10, 10, wide).zoom).toBe(MIN_ZOOM);
    expect(zoomAbout({ zoom: 2, x: -150, y: -60 }, 1, 150, 60, wide)).toEqual({ zoom: 1, x: 0, y: 0 });
  });
});

describe("pan", () => {
  test("a diagram that fits cannot be panned", () => {
    expect(canPan(FIT, wide)).toBe(false);
    expect(panBy(FIT, 50, 50, wide)).toEqual(FIT);
  });

  test("zoomed in, it pans up to its edges (plus the padding)", () => {
    const z = { zoom: 2, x: 0, y: 0 };
    expect(canPan(z, wide)).toBe(true);
    const far = panBy(z, 9999, -9999, wide);
    // 800 shown + 28 padding - 500 frame, half of it each way.
    expect(far.x).toBe(164);
    expect(far.y).toBe(-(400 + 2 * FRAME_PAD - wide.frameHeight) / 2);
  });

  test("zooming out from a pan re-centres a diagram that now fits", () => {
    expect(clampView({ zoom: 0.5, x: 200, y: 90 }, wide)).toEqual({ zoom: 0.5, x: 0, y: 0 });
  });
});

describe("double-click", () => {
  test("goes from fit to 200% about the point, and back", () => {
    const up = toggleZoom(FIT, 40, 10, wide);
    expect(up.zoom).toBe(2);
    expect(up.x).toBe(-40);
    expect(toggleZoom(up, 0, 0, wide)).toEqual(FIT);
  });

  test("from any other zoom it returns to fit", () => {
    expect(toggleZoom({ zoom: 3, x: 10, y: 5 }, 0, 0, wide)).toEqual(FIT);
    expect(toggleZoom({ zoom: 0.5, x: 0, y: 0 }, 0, 0, wide)).toEqual(FIT);
  });
});
