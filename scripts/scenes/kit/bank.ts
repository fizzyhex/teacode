/** Long banks of cloud, engraved: puffs piled along a climbing line, each wound with a spiral, dissolving underneath. */
import { mix } from "./colour.ts";
import { blobs, lines, polygons, taper, type Pt } from "./path.ts";
import { clamp, fbm, lerp, rng, smoothstep } from "./random.ts";
import { through } from "./ridge.ts";
import type { Group, Scene } from "./scene.ts";
import { dots, stipple } from "./stipple.ts";

export interface BankShape {
  /** The line along its top, left to right, and how deep the cloud is under each point. */
  top: readonly Pt[];
  deep: readonly Pt[];
  /** Size of a middling puff. */
  puff: number;
}

export interface BankPaint {
  lit: string;
  /** What it falls away to: a step lighter than the sky behind. */
  shade: string;
  /** The brightest rims. */
  rim: string;
  /** -1 light from the left, 1 from the right. */
  from: -1 | 1;
}

interface Puff {
  x: number;
  y: number;
  r: number;
  /** 0 along the top, 1 where it dissolves. */
  v: number;
  light: number;
}

export function paintBank(scene: Scene, group: Group, seed: string, b: BankShape, p: BankPaint): void {
  const r = rng(seed);
  const n = fbm(`${seed}/heap`, 3);
  const [top, deep] = [through(b.top), through(b.deep)];
  const [x0, x1] = [b.top[0]![0], b.top[b.top.length - 1]![0]];
  const puffs: Puff[] = [];
  for (let row = 0; row < 7; row++) {
    const v = row / 6;
    for (let x = x0 + r() * b.puff; x < x1; ) {
      const d = deep(x);
      const rad = Math.min(b.puff * r.range(0.6, 1.3), d * 0.34 + 4) * lerp(1.05, 0.95, v);
      // Big heaps along the top edge, so the outline has steps and hollows as well as scallops.
      const heave = n(x / (b.puff * 5)) * d * 0.3 * (1 - v);
      puffs.push({ x: x + r.bell() * rad * 0.3, y: top(x) - heave + rad + v * d + r.bell() * rad * 0.4, r: rad, v, light: clamp(1.02 - v * 0.95 + 0.35 * n(x / (b.puff * 4), 5 + v * 2)) });
      x += rad * r.range(0.95, 1.5);
      if (rad * 6 > d && row > 3) x += rad;
    }
  }

  const steps = 7;
  const slant = p.from < 0 ? 'x1=".2" x2=".8" y2="1"' : 'x1=".8" x2=".2" y2="1"';
  const fills = Array.from({ length: steps }, (_, i) => {
    const l = i / (steps - 1);
    const [hi, lo] = [mix(p.shade, p.lit, 0.15 + 0.85 * l), mix(p.shade, p.lit, l * 0.5)];
    const a = smoothstep(-0.05, 0.6, l);
    const stop = (o: number, c: string, k: number) => `<stop offset="${o}" stop-color="${c}" stop-opacity="${Math.round(k * a * 100) / 100}"/>`;
    return scene.def((id) => `<linearGradient id="${id}" ${slant}>${stop(0, hi, 1)}${stop(0.5, mix(lo, hi, 0.45), 0.96)}${stop(1, lo, 0.35)}</linearGradient>`);
  });
  for (const q of puffs) {
    const wob = r() * 9;
    const ring = Array.from({ length: 8 }, (_, i): Pt => {
      const a = (i / 8) * Math.PI * 2;
      const k = q.r * (1 + 0.08 * n(wob + Math.cos(a), Math.sin(a) * 1.3));
      return [q.x + Math.cos(a) * k, q.y + Math.sin(a) * k];
    });
    scene.path(group, blobs([ring], 2), { fill: `url(#${fills[Math.round(q.light * (steps - 1))]})` });
  }

  // Lines go on last, cut off wherever a puff in front covers them, so they can share a few paths.
  const cuts: Pt[][][] = [[], [], []];
  const rims: Pt[][] = [];
  puffs.forEach((q, i) => {
    const over = puffs.slice(i + 1).filter((o) => Math.hypot(o.x - q.x, o.y - q.y) < o.r + q.r);
    const seen = (line: Pt[]) => {
      const parts: Pt[][] = [[]];
      for (const pt of line) {
        if (over.some((o) => Math.hypot(o.x - pt[0], o.y - pt[1]) < o.r * 0.98)) parts.push([]);
        else parts[parts.length - 1]!.push(pt);
      }
      return parts.filter((s) => s.length > 2);
    };
    const dir = p.from < 0 ? 1 : -1;
    const start = (p.from < 0 ? Math.PI : 0) - dir * r.range(0.1, 0.9);
    const wind = (from: number, to: number, sweep: number, count: number): Pt[] =>
      Array.from({ length: count }, (_, k): Pt => {
        const t = k / (count - 1);
        const a = start + dir * sweep * t;
        const rad = q.r * lerp(from, to, t ** 0.85);
        return [q.x + Math.cos(a) * rad, q.y + Math.sin(a) * rad];
      });
    const level = q.light > 0.62 ? 0 : q.light > 0.3 ? 1 : 2;
    if (q.light > 0.06) cuts[level]!.push(...seen(wind(0.98, 0.2, r.range(7, 10), 22)));
    if (q.light > 0.45) for (const s of seen(wind(0.97, 0.95, r.range(2.4, 3.4), 11))) if (s.length > 4) rims.push(taper(s, q.r * 0.13));
  });
  cuts.forEach((c, i) => scene.path(group, lines(c, 2), { stroke: mix(p.rim, p.shade, [0.1, 0.25, 0.4][i]!), "stroke-opacity": [0.6, 0.45, 0.28][i], "stroke-width": clamp(b.puff * 0.065, 1.6, 2.8), "stroke-linecap": "round", fill: "none" }));
  scene.path(group, polygons(rims, 2), { fill: p.rim, "fill-opacity": 0.8 });

  const tops = b.top.map((t) => t[1]);
  const area = { x0, x1, y0: Math.min(...tops), y1: Math.max(...b.top.map((t) => t[1] + deep(t[0]) * 1.5)) };
  const dust = stipple(`${seed}/dust`, area, 8, (x, y) => {
    const d = (y - top(x)) / (deep(x) + b.puff);
    return 0.5 * smoothstep(0.45, 0.85, d) * smoothstep(1.35, 0.95, d) * smoothstep(x0, x0 + 90, x) * smoothstep(x1, x1 - 90, x);
  });
  dots(scene, group, dust, mix(p.shade, p.lit, 0.5), 1.9, 0.4);
}
