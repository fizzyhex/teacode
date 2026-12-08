import { describe, expect, test } from "bun:test";
import {
  ACTION_WIDTH,
  COMMIT_FRACTION,
  DIRECTION_SLOP_PX,
  FLICK_VELOCITY,
  OPEN_FRACTION,
  ROW_SPRING,
  UNCOMMIT_FRACTION,
  VelocityTracker,
  actionEdges,
  dragOffset,
  isCommitted,
  lockDirection,
  openOffset,
  projectOffset,
  releaseTarget,
  rubberBand,
  springSettled,
  springStep,
  type SpringState,
} from "../src/lib/swipe.ts";

const W = 375;

describe("lockDirection", () => {
  test("waits for the slop before deciding", () => {
    expect(lockDirection(-DIRECTION_SLOP_PX + 1, 2, false)).toBeNull();
    expect(lockDirection(0, 0, false)).toBeNull();
  });

  test("sideways left on a closed row is a swipe", () => {
    expect(lockDirection(-12, 3, false)).toBe("x");
  });

  test("mostly vertical is a scroll, never a swipe", () => {
    expect(lockDirection(-9, 12, false)).toBe("y");
    expect(lockDirection(-10, 10, true)).toBe("y");
  });

  test("rightwards: a closed row hands it on, an open row closes with it", () => {
    expect(lockDirection(14, 1, false)).toBe("y");
    expect(lockDirection(14, 1, true)).toBe("x");
  });
});

describe("rubberBand and dragOffset", () => {
  test("follows the finger 1:1 between closed and full width", () => {
    expect(dragOffset(0, W)).toBe(0);
    expect(dragOffset(120, W)).toBe(120);
    expect(dragOffset(W, W)).toBe(W);
  });

  test("resists past either end, more the further it goes, and never runs away", () => {
    const a = dragOffset(-20, W);
    const b = dragOffset(-200, W);
    expect(a).toBeLessThan(0);
    expect(a).toBeGreaterThan(-20);
    expect(b).toBeLessThan(a);
    expect(-b).toBeLessThan(200 * 0.6);
    expect(dragOffset(W + 50, W)).toBeGreaterThan(W);
    expect(dragOffset(W + 50, W)).toBeLessThan(W + 50);
    expect(rubberBand(1e9, W)).toBeLessThanOrEqual(W);
    expect(rubberBand(-5, W)).toBe(0);
  });

  test("starts at the finger's own rate (no jump at the edge)", () => {
    // d/dx of the band at 0 is c: a small pull moves about c times as far.
    expect(rubberBand(1, W)).toBeCloseTo(0.55, 1);
  });
});

describe("open offset and projection", () => {
  test("the actions take their own width, but never most of the row", () => {
    expect(openOffset(2, W)).toBe(2 * ACTION_WIDTH);
    expect(openOffset(2, 200)).toBe(120);
  });

  test("a release coasts further the faster it goes", () => {
    expect(projectOffset(50, 0)).toBe(50);
    expect(projectOffset(50, 500)).toBeGreaterThan(100);
    expect(projectOffset(50, -500)).toBeLessThan(0);
  });
});

describe("isCommitted (with hysteresis)", () => {
  test("enters past the commit line", () => {
    expect(isCommitted(W * (COMMIT_FRACTION - 0.01), W, false)).toBe(false);
    expect(isCommitted(W * (COMMIT_FRACTION + 0.01), W, false)).toBe(true);
  });

  test("stays committed until back under the lower line", () => {
    const between = W * ((COMMIT_FRACTION + UNCOMMIT_FRACTION) / 2);
    expect(isCommitted(between, W, true)).toBe(true);
    expect(isCommitted(between, W, false)).toBe(false);
    expect(isCommitted(W * (UNCOMMIT_FRACTION - 0.01), W, true)).toBe(false);
  });

  test("a row with no width never commits", () => {
    expect(isCommitted(10, 0, false)).toBe(false);
  });
});

describe("releaseTarget", () => {
  const at = (fraction: number, velocity = 0, committed = false) =>
    releaseTarget({ offset: W * fraction, velocity, width: W, committed });

  test("slow releases go by distance", () => {
    expect(at(OPEN_FRACTION - 0.05)).toBe("closed");
    expect(at(OPEN_FRACTION + 0.02)).toBe("open");
    expect(at(0.6)).toBe("open");
  });

  test("a fast flick opens or closes after only a short way", () => {
    expect(at(0.05, FLICK_VELOCITY + 50)).toBe("open");
    expect(at(0.5, -(FLICK_VELOCITY + 50))).toBe("closed");
  });

  test("a gentle push past a short distance still opens by its projection", () => {
    expect(at(0.2, 300)).toBe("open");
    expect(at(0.2, 50)).toBe("closed");
  });

  test("only the committed state deletes; a flick never does by itself", () => {
    expect(at(0.75, 0, true)).toBe("delete");
    expect(at(0.5, 5000)).toBe("open");
  });
});

describe("VelocityTracker", () => {
  test("measures px/s over the recent window", () => {
    const t = new VelocityTracker();
    for (let i = 0; i <= 10; i++) t.add(i * 10, -i * 5);
    expect(t.velocity(100)).toBeCloseTo(-500, 0);
  });

  test("a finger that has rested has no velocity", () => {
    const t = new VelocityTracker();
    t.add(0, 0);
    t.add(16, -40);
    expect(t.velocity(16)).toBeLessThan(0);
    expect(t.velocity(400)).toBe(0);
  });

  test("old samples drop out of the window", () => {
    const t = new VelocityTracker();
    t.add(0, 0);
    t.add(10, -200);
    t.add(500, -200);
    t.add(520, -210);
    expect(t.velocity(520)).toBeCloseTo(-500, 0);
  });

  test("one sample is not a velocity", () => {
    const t = new VelocityTracker();
    t.add(0, 0);
    expect(t.velocity(0)).toBe(0);
  });
});

describe("springStep", () => {
  const run = (from: SpringState, target: number, seconds: number, fps = 60) => {
    let s = from;
    let peak = s.x;
    for (let i = 0; i < seconds * fps; i++) {
      s = springStep(s, target, 1 / fps, ROW_SPRING);
      peak = Math.max(peak, s.x);
    }
    return { s, peak };
  };

  test("comes to rest at the target in well under half a second", () => {
    const { s } = run({ x: 0, v: 0 }, 152, 0.45);
    expect(springSettled(s, 152)).toBe(true);
  });

  test("carries the release velocity: a flick overshoots a little, never wildly", () => {
    const { peak } = run({ x: 100, v: 2000 }, 152, 1);
    expect(peak).toBeGreaterThan(152);
    expect(peak).toBeLessThan(152 + 40);
  });

  test("a long frame is split up and stays stable", () => {
    const s = springStep({ x: 0, v: 0 }, 100, 0.1);
    expect(Number.isFinite(s.x)).toBe(true);
    expect(s.x).toBeGreaterThan(0);
    expect(s.x).toBeLessThan(140);
  });

  test("settled means close and nearly still", () => {
    expect(springSettled({ x: 99.8, v: 1 }, 100)).toBe(true);
    expect(springSettled({ x: 99.8, v: 200 }, 100)).toBe(false);
    expect(springSettled({ x: 97, v: 0 }, 100)).toBe(false);
  });
});

describe("actionEdges", () => {
  test("two actions share the revealed width evenly", () => {
    expect(actionEdges(152, 2, 0)).toEqual([152, 76]);
  });

  test("committed, Delete reaches the row's edge and covers Rename", () => {
    expect(actionEdges(300, 2, 1)).toEqual([300, 300]);
    const half = actionEdges(300, 2, 0.5);
    expect(half[1]).toBe(225);
  });

  test("closed, nothing shows", () => {
    expect(actionEdges(0, 2, 0)).toEqual([0, 0]);
  });
});
