/** Hills: a hand-placed skyline, natural detail on it, trees along it, and shading that follows it. */
import { mix } from "./colour.ts";
import { openLines, polygons, type Pt } from "./path.ts";
import { clamp, fbm, lerp, rng, smoothstep, type Rng } from "./random.ts";
import { falloff, W, type Group, type Scene, type Stop } from "./scene.ts";
import { grainFill } from "./stipple.ts";

/** A smooth line through hand-placed points that never overshoots them (no accidental bumps). */
export function through(pts: readonly Pt[]): (x: number) => number {
  const slope = pts.map((p, i) => {
    if (i === 0 || i === pts.length - 1) return 0;
    const [a, c] = [pts[i - 1]!, pts[i + 1]!];
    const [l, r] = [(p[1] - a[1]) / (p[0] - a[0]), (c[1] - p[1]) / (c[0] - p[0])];
    return l * r <= 0 ? 0 : (2 * l * r) / (l + r);
  });
  // The ends keep running the way they were going.
  slope[0] = (pts[1]![1] - pts[0]![1]) / (pts[1]![0] - pts[0]![0]);
  const e = pts.length - 1;
  slope[e] = (pts[e]![1] - pts[e - 1]![1]) / (pts[e]![0] - pts[e - 1]![0]);
  return (x) => {
    if (x <= pts[0]![0]) return pts[0]![1] + slope[0]! * (x - pts[0]![0]);
    if (x >= pts[e]![0]) return pts[e]![1] + slope[e]! * (x - pts[e]![0]);
    const i = pts.findIndex((p) => p[0] > x) - 1;
    const [a, b] = [pts[i]!, pts[i + 1]!];
    const w = b[0] - a[0];
    const t = (x - a[0]) / w;
    const u = 1 - t;
    return a[1] * u * u * (1 + 2 * t) + slope[i]! * w * t * u * u + b[1] * t * t * (3 - 2 * t) - slope[i + 1]! * w * t * t * u;
  };
}

export interface RidgeShape {
  seed: string;
  /** The skyline, left to right. This is the drawing; the rest is texture on it. */
  pts: readonly Pt[];
  /** How far the natural detail strays from the line, in units. */
  rough: number;
  /** Width of its biggest bumps. */
  scale?: number;
  /** 0 rolling and soft, 1 broken into little crags. */
  crag?: number;
}

export interface Ridge {
  seed: string;
  x0: number;
  x1: number;
  /** Ground height at x. */
  crest: (x: number) => number;
}

export function ridge({ seed, pts, rough, scale = 260, crag = 0 }: RidgeShape): Ridge {
  const line = through(pts);
  const roll = fbm(`${seed}/roll`, 5, 0.48);
  const cut = fbm(`${seed}/crag`, 4, 0.55);
  const crest = (x: number) => line(x) + rough * (roll(x / scale) * (1 - crag * 0.5) + crag * (Math.abs(cut(x / (scale * 0.35))) * 1.6 - 0.5));
  return { seed, x0: pts[0]![0], x1: pts[pts.length - 1]![0], crest };
}

export interface Treeline {
  /** Height of an ordinary tree on it. */
  h: number;
  /** Distance between trees, as a share of h. */
  spacing?: number;
  /** 0 an even wood, 1 dense stands with bare ground between. */
  gaps?: number;
}

/** One small conifer as outline points, left foot to right foot. Detail grows with its size. */
function sapling(r: Rng, x: number, y: number, h: number): Pt[] {
  const half = h * r.range(0.17, 0.3);
  const lean = h * r.bell() * 0.06;
  if (h < 9) return [[x - half, y], [x + lean, y - h], [x + half, y]];
  // Each side has boughs of its own, some long, some broken: matching sides look like a cake decoration.
  const side = (dir: number): Pt[] => {
    const pts: Pt[] = [];
    const step = 1 / clamp(h / 7, 2, 7);
    for (let t = step * r.range(0.6, 1.1); t < 1; t += step * r.range(0.65, 1.35)) {
      const out = half * (0.12 + 0.88 * t) * r.range(0.6, 1.3);
      const yy = y - h * (1 - t * 0.95);
      const cx = x + lean * (1 - t);
      pts.push([cx + dir * out, yy + h * step * r.range(-0.05, 0.3)], [cx + dir * out * r.range(0.25, 0.6), yy + h * step * r.range(-0.1, 0.25)]);
    }
    return pts;
  };
  return [...side(-1).reverse(), [x + lean, y - h], ...side(1)];
}

/** A ridge's skyline from x0 to x1, with trees standing on it if asked. */
export function skyline(g: Ridge, trees?: Treeline, x0 = g.x0, x1 = g.x1, step = 7): Pt[] {
  const out: Pt[] = [];
  if (!trees) {
    for (let x = x0; x < x1 + step; x += step) out.push([Math.min(x, x1), g.crest(Math.min(x, x1))]);
    return out;
  }
  const r = rng(`${g.seed}/trees/${trees.h}/${x0}`);
  const stand = fbm(`${g.seed}/stand`, 3);
  const { h, spacing = 0.3, gaps = 0.35 } = trees;
  out.push([x0, g.crest(x0)]);
  for (let x = x0; x < x1; x += h * spacing * r.range(0.45, 1.6)) {
    // Mostly low tops crowded into one ragged canopy, with a few old trees standing clear of it.
    const thick = smoothstep(-0.7, 0.45, stand(x / (h * 12)));
    const tall = h * lerp(1 - gaps, 1, thick) * (r.chance(0.2) ? r.range(0.85, 1.3) : r.range(0.3, 0.72));
    out.push(...sapling(r, x, g.crest(x) + h * 0.15, tall));
  }
  out.push([x1, g.crest(x1)]);
  return out;
}

/** Closes a skyline into a filled body reaching down to `bottom`. Trees are rough enough for half units; `fine` is for bare slopes. */
export function body(top: readonly Pt[], bottom: number, fine = false): string {
  return polygons([[...top, [top[top.length - 1]![0], bottom], [top[0]![0], bottom]]], fine ? 10 : 2);
}

/**
 * The black slope the viewer stands on: a wooded edge, with the last of the haze caught just
 * under it so that trees painted over it in `ink` still show.
 */
export function foreground(scene: Scene, group: Group, g: Ridge, trees: Treeline, haze: string, ink: string, bottom: number, depth = 170): void {
  const { at, m } = tilt(g);
  const cx = (g.x0 + g.x1) / 2;
  const k = depth / (1 + m * m);
  const fill = scene.linear([cx, at(cx)], [cx - m * k, at(cx) + k], [[0, haze], [0.35, mix(haze, ink, 0.45)], [1, ink]]);
  scene.path(group, body(skyline(g, trees), bottom), { fill });
}

export interface RidgePaint {
  trees?: Treeline;
  /** Colour at the skyline, and the mist colour it dissolves into. */
  top: string;
  mist: string;
  /** How far below the skyline the mist has taken over. */
  depth: number;
  /** How far down the body goes: past the skyline of whatever stands in front. */
  bottom: number;
  /** Rows of paler trees (or rock folds, without trees) stepping down into the mist. */
  rows?: number;
  /** Strength of the print grain, 0 for none. */
  grain?: number;
  /** Gouge lines following the slope, about this many. */
  cuts?: number;
  /** Low sunlight on a bare far hill. Not for dark wooded ones: orange light over near-black goes olive. */
  light?: { at: Pt; r: number; colour: string; strength: number };
}

const SHADOW = "#0c0508";
const LIGHT = "#ffd2a8";

/** The straight line that fits the skyline best over the picture: the hill's own tilt. */
function tilt(g: Ridge): { at: (x: number) => number; m: number } {
  const [a, b] = [Math.max(0, g.x0), Math.min(W, g.x1)];
  const xs = Array.from({ length: 60 }, (_, i) => lerp(a, b, i / 59));
  const [mx, my] = [xs.reduce((s, x) => s + x, 0) / 60, xs.reduce((s, x) => s + g.crest(x), 0) / 60];
  const m = xs.reduce((s, x) => s + (x - mx) * (g.crest(x) - my), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  return { at: (x) => my + m * (x - mx), m };
}

/**
 * Paints a hill the way a screen print builds one. A gradient tilted with the hill does most of
 * the fade into mist; veils that follow the skyline correct it where the hill bends away from its
 * tilt; grain laid over in overlapping areas gets denser step by step; gouge lines go on last.
 */
export function paintRidge(scene: Scene, group: Group, g: Ridge, p: RidgePaint): void {
  const { rows = p.trees ? 1 : 0, grain = 1, cuts = 200 } = p;
  const { at, m } = tilt(g);
  const xs = Array.from({ length: 80 }, (_, i) => lerp(g.x0, g.x1, i / 79));
  const above = Math.min(0, ...xs.map((x) => g.crest(x) - at(x))) * 0.75;
  const cx = (g.x0 + g.x1) / 2;
  const reach = (p.depth * 1.15 - above) / Math.hypot(1, m);
  const [nx, ny] = [-m / Math.hypot(1, m), 1 / Math.hypot(1, m)];
  const from: Pt = [cx, at(cx) + above];
  const tone = (t: number) => mix(p.top, p.mist, t);
  const fade = [0, 0.03, 0.12, 0.27, 0.46, 0.65, 0.8, 0.88].map((t, i, all): Stop => [i / (all.length - 1), tone(t)]);
  scene.path(group, body(skyline(g, p.trees), p.bottom, !p.trees), { fill: scene.linear(from, [from[0] + nx * reach, from[1] + ny * reach], fade) });

  const wander = fbm(`${g.seed}/wander`, 4, 0.55);
  /** The skyline again, `t` of the way down into the mist, drifting as it goes. */
  const below = (t: number, seed: string, loose = 0.4): Ridge => ({
    ...g,
    seed: `${g.seed}/${seed}`,
    crest: (x) => g.crest(x) + p.depth * t * (1 + loose * wander(x / 230 + t * 4, t * 3)) + 5,
  });
  const veils = 5;
  for (let i = 1; i <= veils; i++) {
    const t = i / (veils + 1);
    scene.path(group, body(skyline(below(t, `veil${i}`), undefined, g.x0, g.x1, 24), p.bottom), { fill: p.mist, "fill-opacity": 0.08 });
  }
  for (let i = 1; i <= rows; i++) {
    const t = (i - 0.4) / rows;
    const trees = p.trees && { ...p.trees, h: Math.min(12, p.trees.h * 0.8), spacing: 0.9, gaps: 0.7 };
    scene.path(group, body(skyline(below(t * 0.8, `row${i}`, 0.6), trees, g.x0, g.x1, 14), p.bottom), { fill: p.mist, "fill-opacity": 0.1 });
  }

  if (p.light) {
    const { at: sun, r, colour, strength } = p.light;
    scene.path(group, body(skyline(g), Math.min(p.bottom, sun[1] + r), true), { fill: scene.radial(sun, r, falloff(colour, strength, 1.6)) });
  }

  if (grain) {
    // Shadow grain thins out from the skyline down, light grain thickens towards the mist.
    const band = (a: number, b: number) => polygons([[...skyline(below(a, "grain"), undefined, g.x0, g.x1, 24), ...skyline(below(b, "grain"), undefined, g.x0, g.x1, 24).reverse()]]);
    scene.path(group, band(0, 0.32), { fill: grainFill(scene, SHADOW, 0.34 * grain, 3) });
    scene.path(group, band(0.32, 0.68), { fill: grainFill(scene, SHADOW, 0.34 * grain, 1) });
    scene.path(group, body(skyline(below(0.5, "grain"), undefined, g.x0, g.x1, 24), p.bottom), { fill: grainFill(scene, LIGHT, 0.17 * grain, 3) });
  }

  if (cuts) scene.path(group, gouges(g, p, cuts), { stroke: mix(p.mist, "#ffe2c0", 0.12), "stroke-opacity": 0.12, "stroke-width": 1.6, "stroke-linecap": "round", fill: "none" });
}

/** Short lines running with the slope and curling a little, as a gouge would leave them. Thickest in the mist's edge. */
function gouges(g: Ridge, p: RidgePaint, count: number): string {
  const r = rng(`${g.seed}/cuts`);
  const curl = fbm(`${g.seed}/curl`, 3);
  const cuts: Pt[][] = [];
  const [a, b] = [Math.max(0, g.x0), Math.min(W, g.x1)];
  for (let i = 0; i < count; i++) {
    let [x, d] = [r.range(a, b), p.depth * (0.25 + 0.85 * r())];
    let y = g.crest(x) + d;
    const line: Pt[] = [[x, y]];
    const steps = 4 + Math.floor(r() * 6);
    for (let k = 0; k < steps; k++) {
      const slope = (g.crest(x + 12) - g.crest(x - 12)) / 24;
      const angle = Math.atan(slope) + curl(x / 90, y / 44) * 0.65;
      x += Math.cos(angle) * 9;
      y += Math.sin(angle) * 9;
      line.push([x, y]);
    }
    if (y > g.crest(x) + 6) cuts.push(line);
  }
  return openLines(cuts);
}
