/** Conifers drawn bough by bough. Every tree is its own; none is a stamped copy. */
import { polygons, type Pt } from "./path.ts";
import { clamp, fbm, lerp, rng, type Rng } from "./random.ts";
import type { Group, Scene } from "./scene.ts";

export interface PineShape {
  x: number;
  /** Where the trunk meets the ground, and how tall it stands above that. */
  y: number;
  h: number;
  /** Widest half-width as a share of h: 0.2 a spire, 0.34 an old spreading tree. */
  spread?: number;
  /** 0..1: how many boughs are broken short or missing. */
  ragged?: number;
  /** Top bend, as a share of h: wind, or searching for light. */
  lean?: number;
  /** Nothing below this height is drawn: for feet that stand behind something. */
  floor?: number;
}

/** A spray of needles: narrow where it leaves the bough, fullest past the middle, blunt at the end. */
function spray(from: Pt, angle: number, len: number, width: number): Pt[] {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const at = (along: number, side: number): Pt => [from[0] + c * along - s * side, from[1] + s * along + c * side];
  return [at(-width * 0.4, 0), at(len * 0.55, -width * 0.52), at(len, -width * 0.12), at(len * 0.94, width * 0.22), at(len * 0.45, width * 0.54)];
}

/**
 * One bough: it leaves the trunk, sags under its own weight and lifts at the tip. Sprays fan off
 * it, short ones above, longer ones hanging below: chunky on purpose, since single needles turn to
 * fuzz at the size this is seen. Sprays inside `heart` would be lost in the tree's own mass, so
 * they are left out.
 */
function bough(r: Rng, root: Pt, len: number, thick: number, rise: number, heart: number): Pt[][] {
  const n = clamp(Math.round(len / (thick * 0.42)), 2, 6);
  const sag = len * r.range(0.05, 0.2);
  const lift = len * r.range(0.08, 0.26);
  const spine = (t: number): Pt => [root[0] + len * t, root[1] - rise * len * t + sag * Math.sin(t * 2.4) - lift * t ** 3];
  const heading = (t: number) => Math.atan2(spine(t + 0.05)[1] - spine(t - 0.05)[1], len * 0.1);
  const mid = spine(0.5);
  const tip = spine(0.96);
  const out: Pt[][] = [
    [[root[0] - 3, root[1] - thick * 0.45], [mid[0], mid[1] - thick * 0.2], tip, [mid[0], mid[1] + thick * 0.34], [root[0] - 3, root[1] + thick * 0.75]],
  ];
  const width = thick * 0.42;
  for (let i = 0; i < n; i++) {
    const t = lerp(0.24, 0.98, (i + r() * 0.7) / n);
    if (len * t < heart) continue;
    const size = thick * lerp(1.15, 0.8, t);
    const a = heading(t);
    out.push(spray(spine(t), a + r.range(0.35, 0.95) * lerp(1.15, 0.7, t), size * r.range(0.75, 1.35), width * r.range(0.8, 1.2)));
    if (i % 2 || r.chance(0.45)) out.push(spray(spine(t), a - r.range(0.3, 0.75), size * r.range(0.45, 0.85), width * r.range(0.7, 1)));
  }
  out.push(spray(spine(0.9), heading(0.95) - r.range(-0.1, 0.3), thick * r.range(0.6, 1), width));
  return out;
}

/** How far the boughs reach at t (0 top, 1 ground): a slim leader, then widening. */
const envelope = (t: number) => 0.008 + 0.992 * t ** 1.12;

/** The closed shapes of one pine, to be merged into a path with its neighbours. */
export function pine(seed: string, { x, y, h, spread = 0.28, ragged = 0.25, lean = 0, floor = Infinity }: PineShape): Pt[][] {
  const r = rng(seed);
  const wobble = fbm(`${seed}/side`, 2);
  const shapes: Pt[][] = [];
  const trunk = (t: number): Pt => [x + lean * h * (1 - t) ** 2 + h * 0.006 * wobble(t * 5, 9), y - h * (1 - t)];
  const gap = lerp(0.082, 0.062, clamp(h / 450));

  // The dark heart of the tree: boughs seen end-on. Sky only shows through towards the edges.
  const heart = (dir: number) =>
    Array.from({ length: 40 }, (_, i): Pt => {
      const t = i / 39;
      const [tx, ty] = trunk(t);
      const reach = spread * h * envelope(t) * (i % 2 ? r.range(0.12, 0.26) : r.range(0.24, 0.4));
      return [tx + dir * (0.4 + h * 0.004 * Math.min(1, t * 6) + reach * Math.min(1, t * 4)), ty + (i ? h * gap * 0.12 * r.bell() : 0)];
    });
  shapes.push([...heart(-1).reverse(), ...heart(1)]);

  for (const dir of [-1, 1]) {
    for (let t = 0.05 + r() * 0.02; t < 1; t += gap * (0.45 + 0.85 * t) * r.range(0.7, 1.3)) {
      // Each side fills out and thins on its own, which is what stops it being a Christmas tree.
      let len = spread * h * envelope(t) * (1 + 0.28 * wobble(t * 6, dir * 5)) * r.range(0.74, 1.12);
      if (t > 0.18 && r.chance(ragged * 0.5)) len *= r.range(0.35, 0.65);
      const thick = h * gap * (0.3 + 0.75 * t) * lerp(0.6, 1, clamp(t * 4)) * r.range(0.8, 1.25);
      const rise = lerp(0.7, -0.36, clamp(t * 1.6)) + r.bell() * 0.14;
      const [tx, ty] = trunk(t);
      if (ty > floor) break;
      // Drawn to the right and mirrored, then wound the same way round: shapes that wind against
      // each other would cut holes where they overlap.
      for (const s of bough(r, [0, ty], Math.max(len, 2), thick, rise, spread * h * envelope(t) * 0.22)) {
        shapes.push(dir > 0 ? s.map((p): Pt => [tx + p[0], p[1]]) : s.map((p): Pt => [tx - p[0], p[1]]).reverse());
      }
    }
  }
  return shapes;
}

/** Paints a stand of pines in one fill. */
export function paintPines(scene: Scene, group: Group, seed: string, trees: readonly PineShape[], fill: string): void {
  // Big trees are drawn to whole units and small ones to halves: finer is bytes nobody can see.
  for (const big of [true, false]) {
    const shapes = trees.flatMap((t, i) => (t.h > 260 === big ? pine(`${seed}/${i}`, t) : []));
    scene.path(group, polygons(shapes, big ? 1 : 2), { fill });
  }
}
