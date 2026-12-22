/**
 * Hills for the night-time scenes: the same build-up as `paintRidge`, with cool grain of its own
 * colour, swirling cuts in the mist, and about a third of the painting.
 */
import { mix } from "./colour.ts";
import { openLines, polygons, type Pt } from "./path.ts";
import { fbm, lerp, rng } from "./random.ts";
import { body, skyline, type Ridge, type Treeline } from "./ridge.ts";
import { W, type Group, type Scene, type Stop } from "./scene.ts";
import { grainFill } from "./stipple.ts";

export interface HillPaint {
  trees?: Treeline;
  /** Colour at the skyline, and the mist it dissolves into. */
  top: string;
  mist: string;
  depth: number;
  bottom: number;
  /** Bands of mist following the skyline. */
  veils?: number;
  /** Strength of the dark grain under the skyline, 0 for none. */
  grain?: number;
  /** Swirling cuts in the mist: how many, and in what colour. */
  cuts?: number;
  cut?: string;
}

/** The straight line that fits a skyline best, for a gradient that leans with the hill. */
function lean(g: Ridge): { mid: Pt; m: number; high: number } {
  const [a, b] = [Math.max(0, g.x0), Math.min(W, g.x1)];
  const pts = Array.from({ length: 50 }, (_, i): Pt => [lerp(a, b, i / 49), g.crest(lerp(a, b, i / 49))]);
  const [mx, my] = [0, 1].map((k) => pts.reduce((s, p) => s + p[k]!, 0) / 50) as [number, number];
  const m = pts.reduce((s, p) => s + (p[0] - mx) * (p[1] - my), 0) / pts.reduce((s, p) => s + (p[0] - mx) ** 2, 0);
  return { mid: [mx, my], m, high: Math.min(0, ...pts.map((p) => p[1] - my - m * (p[0] - mx))) * 0.7 };
}

export function paintHill(scene: Scene, group: Group, g: Ridge, p: HillPaint): void {
  const { veils = 3, grain = 1, cuts = 0, cut = p.mist } = p;
  const { mid, m, high } = lean(g);
  const n = Math.hypot(1, m);
  const reach = (p.depth * 1.15 - high) / n;
  const from: Pt = [mid[0], mid[1] + high];
  const fade = [0, 0.04, 0.16, 0.34, 0.56, 0.76, 0.9].map((t, i, all): Stop => [i / (all.length - 1), mix(p.top, p.mist, t)]);
  scene.path(group, body(skyline(g, p.trees), p.bottom, !p.trees), { fill: scene.linear(from, [from[0] - (m / n) * reach, from[1] + reach / n], fade) });

  const wander = fbm(`${g.seed}/wander`, 4, 0.55);
  const below = (t: number, loose = 0.45): Ridge => ({ ...g, crest: (x) => g.crest(x) + p.depth * t * (1 + loose * wander(x / 230 + t * 4, t * 3)) + 5 });
  const edge = (t: number) => skyline(below(t), undefined, g.x0, g.x1, 24);
  for (let i = 1; i <= veils; i++) scene.path(group, body(edge(i / (veils + 0.8)), p.bottom), { fill: p.mist, "fill-opacity": 0.13 });
  if (grain) scene.path(group, polygons([[...edge(0), ...edge(0.5).reverse()]]), { fill: grainFill(scene, "#05060f", 0.24 * grain, 2) });
  if (cuts) swirls(scene, group, `${g.seed}/swirls`, cuts, cut, (r) => {
    const x = r.range(Math.max(0, g.x0), Math.min(W, g.x1));
    return [x, g.crest(x) + p.depth * r.range(0.35, 1.15)];
  }, (x) => Math.atan((g.crest(x + 20) - g.crest(x - 20)) / 40));
}

/**
 * Engraved strokes drifting with the mist, curling only a little: anything tighter looks like
 * stray hairs. `spot` picks where each begins, `along` is the lie of the land there.
 */
export function swirls(scene: Scene, group: Group, seed: string, count: number, colour: string, spot: (r: ReturnType<typeof rng>) => Pt, along: (x: number) => number, opacity = 0.16, width = 2.2): void {
  const r = rng(seed);
  const flow = fbm(`${seed}/flow`, 2);
  const out: Pt[][] = [];
  for (let i = 0; i < count; i++) {
    let [x, y] = spot(r);
    const line: Pt[] = [[x, y]];
    const steps = 3 + Math.floor(r() ** 1.6 * 9);
    for (let k = 0; k < steps; k++) {
      const a = along(x) * 0.8 + flow(x / 90, y / 40) * 0.6;
      x += Math.cos(a) * 10;
      y += Math.sin(a) * 10;
      line.push([x, y]);
    }
    out.push(line);
  }
  scene.path(group, openLines(out), { stroke: colour, "stroke-opacity": opacity, "stroke-width": width, "stroke-linecap": "round", fill: "none" });
}
