/** A town at dusk: rows of tiled roofs among trees, lit windows, cypresses, chimneys. */
import { polygons, type Pt } from "./path.ts";
import { fbm, lerp, rng } from "./random.ts";
import type { Group, Scene } from "./scene.ts";
import { bush } from "./scrub.ts";

export interface RowPaint {
  wall: string;
  /** Roofs keep a little of the sky's light. */
  roof: string;
  /** The trees between and in front of the houses, and the ground below them. */
  tree: string;
  /** Lit panes; their glow takes the same colour. */
  lamp: string;
}

export interface TownRow {
  seed: string;
  crest: (x: number) => number;
  x0: number;
  x1: number;
  /** Width of an ordinary house. */
  size: number;
  /** The row's ground reaches down to here. */
  bottom: number;
  /** Chance (0..1) that a house at x has its lamps lit. */
  lit: (x: number) => number;
}

const box = (x: number, y: number, w: number, h: number): Pt[] => [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];

/** One row of the town, back to front: ground, houses, lamps, then the gardens before them. */
export function townRow(s: Scene, group: Group, t: TownRow, p: RowPaint): void {
  const r = rng(t.seed);
  const { size: u } = t;
  const [walls, roofs, stacks, trees]: Pt[][][] = [[], [], [], []];
  const lamps: Pt[][] = [];
  const halos: Pt[] = [];
  const crowd = fbm(`${t.seed}/crowd`, 2);
  const steps = 60;
  const ground = Array.from({ length: steps + 1 }, (_, i): Pt => [lerp(t.x0, t.x1, i / steps), t.crest(lerp(t.x0, t.x1, i / steps))]);

  for (let x = t.x0 + r() * u; x < t.x1; ) {
    const y = t.crest(x) + u * 0.12;
    // Built-up stretches alternate with gardens.
    if (crowd(x / (u * 7)) < -0.34) {
      trees.push(bush(`${t.seed}/g${trees.length}`, x, y + u * 0.1, u * r.range(0.6, 1), u * r.range(0.45, 0.85)));
      x += u * r.range(0.35, 0.6);
      continue;
    }
    const w = u * r.range(0.75, 1.45);
    const h = u * r.range(0.42, 0.72);
    const rise = u * r.range(0.2, 0.34);
    const eave = u * 0.07;
    walls.push(box(x, y - h, w, h + u * 0.4));
    if (r.chance(0.28)) roofs.push([[x - eave, y - h], [x + w / 2, y - h - rise * 1.2], [x + w + eave, y - h]]);
    else roofs.push([[x - eave, y - h + 1], [x + rise * r.range(0.4, 1), y - h - rise], [x + w - rise * r.range(0.4, 1), y - h - rise], [x + w + eave, y - h + 1]]);
    if (r.chance(0.6)) {
      const [cx, cw] = [x + w * r.range(0.25, 0.7), u * 0.09];
      stacks.push(box(cx, y - h - rise * 1.45, cw, rise * 0.8), box(cx - cw * 0.2, y - h - rise * 1.5, cw * 1.4, cw * 0.35));
    }
    if (r() < t.lit(x + w / 2)) {
      const n = 1 + Math.floor(r() * Math.min(3.6, (w / u) * 2.8));
      const [ww, wh] = [u * 0.115, u * r.range(0.16, 0.21)];
      const at = x + w * r.range(0.14, 0.3);
      for (let i = 0; i < n; i++) {
        const wx = at + i * ww * r.pick([1.7, 1.7, 2.6]);
        if (wx + ww < x + w - u * 0.05) lamps.push(box(wx, y - h + u * 0.13, ww, wh));
      }
      halos.push([at + (n * ww * 1.8) / 2, y - h + u * 0.2]);
    }
    if (r.chance(0.55)) trees.push(bush(`${t.seed}/t${trees.length}`, x + w * r.range(0.9, 1.1), y + u * 0.1, u * r.range(0.45, 0.8), u * r.range(0.4, 0.8)));
    x += w * r.range(0.92, 1.25);
  }
  const front: Pt[][] = [];
  for (let x = t.x0; x < t.x1; x += u * r.range(0.4, 0.8)) front.push(bush(`${t.seed}/f${front.length}`, x, t.crest(x) + u * 0.3, u * r.range(0.5, 1), u * r.range(0.14, 0.34)));

  s.path(group, polygons(walls, 1), { fill: p.wall });
  s.path(group, polygons(roofs, 1), { fill: p.roof });
  s.path(group, polygons(stacks, 2), { fill: p.wall });
  s.path(group, polygons([[...ground.map(([x, y]): Pt => [x, y + u * 0.2]), [t.x1, t.bottom], [t.x0, t.bottom]]], 1), { fill: p.tree });
  s.path(group, polygons(trees, 1), { fill: p.tree });
  if (halos.length) {
    const glow = s.def((id) => `<radialGradient id="${id}"><stop stop-color="${p.lamp}" stop-opacity=".42"/><stop offset=".4" stop-color="${p.lamp}" stop-opacity=".16"/><stop offset="1" stop-color="${p.lamp}" stop-opacity="0"/></radialGradient>`);
    s.add(group, `<g fill="url(#${glow})">${halos.map(([x, y]) => `<circle cx="${Math.round(x)}" cy="${Math.round(y)}" r="${Math.round(u * 0.55)}"/>`).join("")}</g>`);
    s.path(group, polygons(lamps, 2), { fill: p.lamp });
  }
  s.path(group, polygons(front, 1), { fill: p.tree });
}

/** A cypress: a tall flame, a little ragged, never quite even. */
export function cypress(seed: string, x: number, y: number, h: number, wide = 0.15): Pt[][] {
  const r = rng(seed);
  const n = fbm(`${seed}/edge`, 3, 0.6);
  const half = (t: number) => h * wide * 0.5 * Math.min(1, t * 1.9) ** 0.85 * lerp(1.05, 0.72, Math.max(0, t - 0.72) / 0.28);
  const lean = h * 0.02 * r.bell();
  const side = (dir: number) =>
    Array.from({ length: 26 }, (_, i): Pt => {
      const t = i / 25;
      // Tufts point upwards, so each one steps out and then draws back in.
      const tuft = 0.82 + 0.3 * ((t * 11 + dir * 0.3 + n(t * 4, dir)) % 1) + 0.16 * n(t * 9, dir * 3);
      return [x + lean * (1 - t) + dir * half(t) * tuft, y - h * (1 - t)];
    });
  return [[...side(-1).reverse(), [x + lean, y - h * 1.03], ...side(1)]];
}

/** A chimney stack with its cap and pots, standing on `y`. Every part overlaps the next. */
export function chimney(x: number, y: number, w: number, h: number, pots: number): Pt[][] {
  const out = [box(x - w / 2, y - h, w, h + w), box(x - w * 0.62, y - h, w * 1.24, w * 0.17), box(x - w * 0.55, y - h + w * 0.27, w * 1.1, w * 0.08)];
  for (let i = 0; i < pots; i++) {
    const px = x + (pots === 1 ? 0 : ((i / (pots - 1)) * 2 - 1) * w * 0.29);
    const pw = w * (pots === 1 ? 0.4 : 0.26);
    out.push([[px - pw * 0.42, y - h - w * 0.46], [px + pw * 0.42, y - h - w * 0.46], [px + pw * 0.5, y - h + 2], [px - pw * 0.5, y - h + 2]], box(px - pw * 0.58, y - h - w * 0.5, pw * 1.16, w * 0.09));
  }
  return out;
}
