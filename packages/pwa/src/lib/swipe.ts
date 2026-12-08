// The maths of a list row's swipe actions (iOS Mail style), with no DOM:
// which way a gesture is going, how far the row may follow the finger, where
// it settles when let go, and the spring that takes it there. Offsets are the
// distance the row has moved left, in px (0 = closed, positive = open).

/** Movement (px) before a gesture is called horizontal or vertical. */
export const DIRECTION_SLOP_PX = 8;
/** A horizontal gesture must be this much more sideways than up or down. */
export const DIRECTION_RATIO = 1.15;
/** Released past this share of the row, it opens (or stays open). */
export const OPEN_FRACTION = 0.35;
/** Dragged past this share of the row, letting go deletes. */
export const COMMIT_FRACTION = 0.68;
/** Back under this share, the delete is called off (a little lower: no flicker at the line). */
export const UNCOMMIT_FRACTION = 0.62;
/** A flick at least this fast (px/s) opens or closes whatever the distance. */
export const FLICK_VELOCITY = 450;
/** How far a release coasts, as iOS projects a scroll (UIScrollView's normal rate). */
export const DECELERATION_RATE = 0.995;
/** iOS's rubber-band constant. */
export const RUBBER_BAND_C = 0.55;
/** Width of each revealed action button (px). */
export const ACTION_WIDTH = 76;

export type Direction = "x" | "y" | null;

/**
 * Which way the gesture is going once it has moved past the slop: "x" claims
 * it for the row, "y" leaves it to the list's scroll, null means not yet.
 * A closed row only swipes left (right is the system's back gesture), so a
 * rightward start there is handed off as "y" (not ours).
 */
export function lockDirection(dx: number, dy: number, open: boolean, slop = DIRECTION_SLOP_PX): Direction {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (Math.max(ax, ay) < slop) return null;
  if (ax < ay * DIRECTION_RATIO) return "y";
  if (!open && dx > 0) return "y";
  return "x";
}

/**
 * iOS's rubber band: how far content moves when pulled `overshoot` px past
 * its end, inside a view `dimension` px long. Never more than `dimension`.
 */
export function rubberBand(overshoot: number, dimension: number, c = RUBBER_BAND_C): number {
  if (overshoot <= 0 || dimension <= 0) return 0;
  return (1 - 1 / ((overshoot * c) / dimension + 1)) * dimension;
}

/**
 * Where the row sits for a raw drag offset (start offset minus finger dx):
 * 1:1 between closed and the row's full width, rubber-banded past either end.
 */
export function dragOffset(raw: number, width: number): number {
  if (raw < 0) return -rubberBand(-raw, width);
  if (raw > width) return width + rubberBand(raw - width, width);
  return raw;
}

/** Width of the actions when the row rests open. */
export function openOffset(actionCount: number, width: number): number {
  return Math.min(actionCount * ACTION_WIDTH, width * 0.6);
}

/** Where a released gesture would coast to, at `velocity` px/s (positive = leftwards). */
export function projectOffset(offset: number, velocity: number, rate = DECELERATION_RATE): number {
  return offset + ((velocity / 1000) * rate) / (1 - rate);
}

/**
 * Whether the row is in its "will delete" state, with hysteresis: entered past
 * COMMIT_FRACTION, left only back under UNCOMMIT_FRACTION.
 */
export function isCommitted(offset: number, width: number, wasCommitted: boolean): boolean {
  if (width <= 0) return false;
  const f = offset / width;
  return wasCommitted ? f >= UNCOMMIT_FRACTION : f >= COMMIT_FRACTION;
}

export type ReleaseTarget = "closed" | "open" | "delete";

/**
 * Where the row goes when let go. Delete only from the committed state (a
 * flick never deletes by itself); otherwise a quick flick picks its own
 * direction, and a slow release goes by where it would coast to.
 */
export function releaseTarget(opts: {
  offset: number;
  velocity: number;
  width: number;
  committed: boolean;
}): ReleaseTarget {
  const { offset, velocity, width, committed } = opts;
  if (committed) return "delete";
  if (velocity >= FLICK_VELOCITY) return "open";
  if (velocity <= -FLICK_VELOCITY) return "closed";
  return projectOffset(offset, velocity) >= width * OPEN_FRACTION ? "open" : "closed";
}

// ---------------------------------------------------------------------------
// Velocity
// ---------------------------------------------------------------------------

/** Samples newer than this (ms) set the release velocity. */
export const VELOCITY_WINDOW_MS = 100;

/** Finger velocity from recent samples (px/s, positive when `x` grows). */
export class VelocityTracker {
  private samples: Array<{ t: number; x: number }> = [];

  reset(): void {
    this.samples = [];
  }

  add(t: number, x: number): void {
    this.samples.push({ t, x });
    const cutoff = t - VELOCITY_WINDOW_MS;
    while (this.samples.length > 2 && this.samples[0]!.t < cutoff) this.samples.shift();
  }

  /** Velocity at time `now`; 0 when the finger has rested since the last move. */
  velocity(now: number): number {
    const s = this.samples;
    if (s.length < 2) return 0;
    const last = s[s.length - 1]!;
    if (now - last.t > VELOCITY_WINDOW_MS) return 0;
    const first = s[0]!;
    const dt = last.t - first.t;
    if (dt <= 0) return 0;
    return ((last.x - first.x) / dt) * 1000;
  }
}

// ---------------------------------------------------------------------------
// Spring
// ---------------------------------------------------------------------------

export interface SpringConfig {
  stiffness: number;
  damping: number;
  mass: number;
}

/** Quick and barely overshooting: the row settling under the finger's last push. */
export const ROW_SPRING: SpringConfig = { stiffness: 520, damping: 42, mass: 1 };
/** Softer, for the Delete button stretching over Rename and back. */
export const COMMIT_SPRING: SpringConfig = { stiffness: 700, damping: 48, mass: 1 };

export interface SpringState {
  x: number;
  /** Units per second. */
  v: number;
}

/** Longest step taken at once (s); a long frame is split so the spring stays stable. */
const MAX_STEP_S = 1 / 120;

/** Advance a damped spring towards `target` by `dt` seconds (semi-implicit Euler). */
export function springStep(state: SpringState, target: number, dt: number, cfg: SpringConfig = ROW_SPRING): SpringState {
  let { x, v } = state;
  let left = Math.max(0, Math.min(dt, 0.1));
  while (left > 0) {
    const h = Math.min(left, MAX_STEP_S);
    const force = -cfg.stiffness * (x - target) - cfg.damping * v;
    v += (force / cfg.mass) * h;
    x += v * h;
    left -= h;
  }
  return { x, v };
}

/** Whether a spring has come to rest at `target` (within half a pixel, nearly still). */
export function springSettled(state: SpringState, target: number, epsilon = 0.5): boolean {
  return Math.abs(state.x - target) < epsilon && Math.abs(state.v) < epsilon * 20;
}

// ---------------------------------------------------------------------------
// Layout of the revealed actions
// ---------------------------------------------------------------------------

/**
 * Where each action's leading edge sits, in px left of the row's trailing
 * edge, for a row moved `offset` px. The actions share the revealed area
 * evenly (the last one, Delete, nearest the edge); as `commit` goes 0 → 1
 * Delete's edge slides to the row's edge and covers the rest.
 */
export function actionEdges(offset: number, count: number, commit: number): number[] {
  const share = Math.max(0, offset) / count;
  const edges: number[] = [];
  for (let i = 0; i < count; i++) {
    const even = offset - i * share;
    edges.push(i === count - 1 ? even + (offset - even) * commit : even);
  }
  return edges;
}
