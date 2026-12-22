/** Heaped clouds in the concept's engraved style: round puffs piled up, each with a curl cut into it. */
import { mix } from "./colour.ts";
import { blobs, lines, polygons, taper, type Pt } from "./path.ts";
import { clamp, fbm, lerp, rng, smoothstep } from "./random.ts";
import type { Group, Scene } from "./scene.ts";
import { dots, stipple } from "./stipple.ts";

export interface CloudShape {
  /** Middle of the base, and its size. */
  at: Pt;
  w: number;
  h: number;
  /** Where along the width the tallest heap stands, 0..1. */
  peak?: number;
  /** Rise of the base from left to right, in units: banks of cloud climb across the sky. */
  climb?: number;
}

export interface CloudPaint {
  /** Colour facing the light, and the colour it falls away to. Take `shade` from the sky behind, a little lighter. */
  lit: string;
  shade: string;
  /** The cut lines. A step darker than `lit`. */
  line: string;
  /** -1 light from the left, 1 from the right. */
  from: number;
  opacity?: number;
}

export function cumulus(scene: Scene, group: Group, seed: string, c: CloudShape, p: CloudPaint): void {
  const r = rng(seed);
  const n = fbm(`${seed}/heap`, 3);
  const { peak: top = 0.55, climb: rise = 0 } = c;
  const { opacity = 1 } = p;
  const x0 = c.at[0] - c.w / 2;
  const base = (t: number) => c.at[1] - rise * (t - 0.5);
  /** Height of the heap above its base: one main tower, broken into lesser ones. */
  const heap = (t: number) => c.h * Math.max(0.08, (t < top ? smoothstep(-0.08, top, t) : smoothstep(1.08, top, t)) * (0.78 + 0.5 * n(t * 5)));

  interface Puff {
    x: number;
    y: number;
    r: number;
    light: number;
    /** Near the base, where the cloud thins. */
    low: boolean;
  }
  const puffs: Puff[] = [];
  const size = c.h * 0.145;
  const rows = 7;
  for (let row = 0; row < rows; row++) {
    const v = 1 - row / (rows - 1); // 1 along the top edge, 0 at the base
    let t = r() * 0.03;
    while (t < 1) {
      const tall = heap(t);
      const rad = clamp(size * lerp(0.75, 1.15, tall / c.h) * r.range(0.7, 1.35), c.h * 0.05, tall * 0.62 + c.h * 0.04) * lerp(0.7, 1, v);
      const [x, y] = [x0 + t * c.w, base(t) - Math.max(0, tall - rad) * v + r.bell() * rad * 0.5];
      const side = p.from < 0 ? 1 - t : t;
      puffs.push({ x, y, r: rad, light: clamp(0.2 + 0.55 * side + 0.5 * v * (tall / c.h) - 0.3 * (1 - v) + 0.16 * r.bell()), low: v < 0.4 });
      t += (rad / c.w) * r.range(0.8, 1.6);
    }
  }

  // Every puff is bright along its top and fades out below, into the puff in front or, at the base,
  // into the sky. Shaded by its own box, so a handful of shared gradients serves them all.
  const steps = 6;
  const slant = p.from < 0 ? 'x1=".25" x2=".75" y2="1"' : 'x1=".75" x2=".25" y2="1"';
  const fills = Array.from({ length: steps }, (_, i) => {
    const l = i / (steps - 1);
    const [hi, mid, lo] = [mix(p.shade, p.lit, l), mix(p.shade, p.lit, l * 0.75), mix(p.shade, p.lit, l * 0.4)];
    return scene.def((id) => `<linearGradient id="${id}" ${slant}><stop offset="0" stop-color="${hi}"/><stop offset=".45" stop-color="${mid}" stop-opacity=".95"/><stop offset=".95" stop-color="${lo}" stop-opacity="0"/></linearGradient>`);
  });
  for (const q of puffs) {
    const wob = r() * 9;
    const ring = Array.from({ length: 9 }, (_, i): Pt => {
      const a = (i / 9) * Math.PI * 2;
      const k = q.r * (1 + 0.09 * n(wob + Math.cos(a), Math.sin(a) * 1.3));
      return [q.x + Math.cos(a) * k, q.y + Math.sin(a) * k * 0.92];
    });
    scene.path(group, blobs([ring]), { fill: `url(#${fills[Math.round(q.light * (steps - 1))]})`, "fill-opacity": opacity * (q.low ? 0.7 : 1) });
    // The curl: a line winding in from the rim, then a bright edge on the side facing the light.
    const turn = p.from < 0 ? 1 : -1;
    const start = (p.from < 0 ? Math.PI * 0.95 : Math.PI * 0.05) + r.bell() * 0.5;
    const curl = (from: number, to: number, sweep: number): Pt[] =>
      Array.from({ length: 9 }, (_, i): Pt => {
        const a = start + turn * sweep * (i / 8);
        const k = q.r * lerp(from, to, (i / 8) ** 0.8);
        return [q.x + Math.cos(a) * k, q.y + Math.sin(a) * k * 0.92];
      });
    const cuts = [curl(0.8, 0.2, r.range(4.4, 6.4))];
    if (q.r > c.h * 0.11) cuts.push(curl(0.62, 0.42, 2.6));
    scene.path(group, lines(cuts), { stroke: p.line, "stroke-opacity": lerp(0.2, 0.7, q.light) * (q.low ? 0.5 : 1), "stroke-width": clamp(q.r * 0.055, 1.1, 2.4), "stroke-linecap": "round", fill: "none" });
    if (q.light > 0.3) scene.path(group, polygons([taper(curl(0.95, 0.93, 2.7), q.r * 0.1)]), { fill: mix(p.lit, "#ffffff", 0.18), "fill-opacity": lerp(0, 0.7, q.light) });
  }

  // The base breaks up into dots as it fades.
  const area = { x0, x1: x0 + c.w, y0: c.at[1] - Math.abs(rise) / 2 - c.h * 0.4, y1: c.at[1] + Math.abs(rise) / 2 + c.h * 0.32 };
  const dust = stipple(`${seed}/dust`, area, 5.5, (x, y) => {
    const t = (x - x0) / c.w;
    const d = (y - base(t)) / c.h;
    return 0.6 * smoothstep(0, 0.12, t) * smoothstep(1, 0.88, t) * smoothstep(-0.35, 0, d) * smoothstep(0.3, 0.02, d);
  });
  dots(scene, group, dust, mix(p.shade, p.lit, 0.35), 1.7, 0.45);
}
