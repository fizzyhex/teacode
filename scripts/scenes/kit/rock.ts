/**
 * Rock and open slopes cut the way a wood engraver cuts them. A patch of ground is hung between two
 * hand-placed edges, and every mark on it (rib, stratum, gouge) is laid in the patch's own
 * directions, so the marks bend with the form and it reads as solid without any soft shading.
 */
import { polygons, taper, type Pt } from "./path.ts";
import { clamp, fbm, lerp, rng, type Rng } from "./random.ts";
import type { Group, Scene } from "./scene.ts";

/** A smooth course through points, read by the share of its length: 0 the first point, 1 the last. */
export function course(pts: readonly Pt[]): (t: number) => Pt {
  const fine: Pt[] = [];
  const at = (i: number) => pts[clamp(i, 0, pts.length - 1)]!;
  for (let i = 0; i < pts.length - 1; i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    for (let k = 0; k < 12; k++) {
      const t = k / 12;
      const f = (n: 0 | 1) => 0.5 * (2 * b[n] + (c[n] - a[n]) * t + (2 * a[n] - 5 * b[n] + 4 * c[n] - d[n]) * t * t + (3 * b[n] - a[n] - 3 * c[n] + d[n]) * t ** 3);
      fine.push([f(0), f(1)]);
    }
  }
  fine.push(at(pts.length - 1));
  const run = [0];
  for (let i = 1; i < fine.length; i++) run.push(run[i - 1]! + Math.hypot(fine[i]![0] - fine[i - 1]![0], fine[i]![1] - fine[i - 1]![1]));
  const total = run[run.length - 1]!;
  return (t) => {
    const s = clamp(t) * total;
    const i = clamp(run.findIndex((v) => v >= s), 1, fine.length - 1);
    const k = (s - run[i - 1]!) / (run[i]! - run[i - 1]! || 1);
    return [lerp(fine[i - 1]![0], fine[i]![0], k), lerp(fine[i - 1]![1], fine[i]![1], k)];
  };
}

export interface PatchShape {
  seed: string;
  /** Upper and lower edges, both drawn in the same direction. */
  top: readonly Pt[];
  foot: readonly Pt[];
  /** 1 straight down from edge to edge; above 1 it drops steeply first and runs out at the foot. */
  splay?: number;
  /** How far marks wander off the straight way down, as a share of the width. */
  wander?: number;
  /** Raggedness of the two edges, in units. */
  rough?: number;
}

export interface Patch {
  seed: string;
  /** `u` runs along the edges, `v` from the top (0) to the foot (1). */
  at: (u: number, v: number) => Pt;
  outline: Pt[];
}

export function patch({ seed, top, foot, splay = 1, wander = 0.03, rough = 4 }: PatchShape): Patch {
  const [a, b] = [course(top), course(foot)];
  const stray = fbm(`${seed}/stray`, 3);
  const edge = fbm(`${seed}/edge`, 4, 0.6);
  const at = (u: number, v: number): Pt => {
    const s = u + wander * stray(u * 5, v * 2.2) * Math.sin(Math.PI * clamp(v)) ** 0.7;
    const [p, q] = [a(s), b(s)];
    return [lerp(p[0], q[0], v ** splay), lerp(p[1], q[1], v ** (1 / splay))];
  };
  const side = (line: (t: number) => Pt, k: number) =>
    Array.from({ length: 90 }, (_, i): Pt => {
      const [x, y] = line(i / 89);
      return [x + rough * 0.5 * edge(i / 5, k + 7), y + rough * edge(i / 5, k)];
    });
  return { seed, at, outline: [...side(a, 0), ...side(b, 30).reverse()] };
}

export interface Marks {
  count: number;
  /** Which way they run: `down` the fall of the rock, or `along` its beds. */
  way: "down" | "along";
  /** Shortest and longest, as a share of the patch. */
  len: readonly [number, number];
  /** Thickness in units. */
  width: readonly [number, number];
  /** Where they may start: 0..1 chance at each place. All over if left out. */
  where?: (u: number, v: number) => number;
}

/** Tapered cuts following the patch. */
export function marks(p: Patch, name: string, m: Marks): Pt[][] {
  const r = rng(`${p.seed}/${name}`);
  const out: Pt[][] = [];
  for (let tries = 0; out.length < m.count && tries < m.count * 12; tries++) {
    const [u, v] = [r(), r()];
    if (m.where && r() > m.where(u, v)) continue;
    const len = r.range(...m.len);
    const steps = clamp(Math.round(len * 16), 4, 10);
    const drift = r.bell() * 0.05;
    const line = Array.from({ length: steps + 1 }, (_, i): Pt => {
      const t = (i / steps) * len;
      return m.way === "down" ? p.at(u + drift * t, Math.min(1, v + t)) : p.at(Math.min(1, u + t), clamp(v + drift * t));
    });
    out.push(taper(line, r.range(...m.width)));
  }
  return out;
}

/**
 * The lit side of each buttress: a long facet hanging from the edge, with a clean back and a
 * broken front. `reach` is how wide it is as a share of the patch.
 */
export function facet(p: Patch, r: Rng, u: number, reach: number, v0: number, v1: number): Pt[] {
  const steps = 14;
  const n = fbm(`${p.seed}/facet/${u.toFixed(3)}`, 3, 0.6);
  const back: Pt[] = [];
  const front: Pt[] = [];
  const lean = r.bell() * reach * 0.8;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const v = lerp(v0, v1, t);
    const wide = reach * Math.sin(Math.PI * clamp(t * 0.93 + 0.07)) ** 0.8;
    back.push(p.at(u + lean * t + reach * 0.12 * n(t * 3, 4), v));
    front.push(p.at(u + lean * t - wide * (0.75 + 0.55 * n(t * 5)), v));
  }
  return [...front, ...back.reverse()];
}

export interface StackPaint {
  lit: string;
  shade: string;
  line: string;
}

/** A rock standing in the water: a lit side, a shaded one and a broken arris between them. */
export function stack(scene: Scene, group: Group, seed: string, peak: Pt, left: Pt, right: Pt, p: StackPaint): void {
  const r = rng(seed);
  const n = fbm(`${seed}/edge`, 3, 0.6);
  const size = right[0] - left[0];
  const edge = (a: Pt, b: Pt, k: number, bulge: number, count = 11): Pt[] =>
    Array.from({ length: count }, (_, i): Pt => {
      const t = i / (count - 1);
      const w = Math.sin(Math.PI * t) * size;
      return [lerp(a[0], b[0], t) + w * 0.05 * n(t * 6, k), lerp(a[1], b[1], t) + w * (bulge + 0.07 * n(t * 6, k + 3))];
    });
  const [l, d] = [edge(left, peak, 1, 0.05), edge(peak, right, 5, 0.04)];
  const foot: Pt = [lerp(left[0], right[0], 0.58), Math.max(left[1], right[1]) + size * 0.03];
  const arris = edge(peak, foot, 9, 0, 9);
  scene.path(group, polygons([[...l, ...d, foot]]), { fill: p.shade });
  scene.path(group, polygons([[...l, ...arris]]), { fill: p.lit });
  const cuts = Array.from({ length: Math.round(size / 9) }, () => {
    const t = r() * 0.75;
    const from = arris[Math.floor(t * 8)]!;
    const s = r.chance(0.6) ? -1 : 1;
    const len = size * r.range(0.1, 0.24) * (0.4 + t);
    const start: Pt = [from[0] + s * size * r.range(0, 0.2) * t, from[1] + size * 0.02];
    return taper([start, [start[0] + s * len * 0.35, start[1] + len * 0.35], [start[0] + s * len * 0.6, Math.min(foot[1], start[1] + len * 0.9)]], size * 0.014 + 0.8);
  });
  scene.path(group, polygons(cuts), { fill: p.line, "fill-opacity": 0.75 });
}
