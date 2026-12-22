/** Plants seen close to: ferns cut leaflet by leaflet, and leaves with a lit half, a shaded half and veins. */
import { mix } from "./colour.ts";
import { polygons, taper, type Pt } from "./path.ts";
import { clamp, lerp, type Rng } from "./random.ts";
import type { Group, Scene } from "./scene.ts";

const RAD = Math.PI / 180;
/** From `p`, `u` along `angle` (radians) and `v` to its right. */
const step = (p: Pt, angle: number, u: number, v = 0): Pt => [p[0] + Math.cos(angle) * u - Math.sin(angle) * v, p[1] + Math.sin(angle) * u + Math.cos(angle) * v];

/** Winds every shape the same way round, so overlaps in one path add up and never cut holes. */
export function sameWay(shapes: readonly Pt[][]): Pt[][] {
  return shapes.map((s) => {
    let area = 0;
    for (let i = 0; i < s.length; i++) {
      const [a, b] = [s[i]!, s[(i + 1) % s.length]!];
      area += a[0] * b[1] - b[0] * a[1];
    }
    return area < 0 ? [...s].reverse() : s;
  });
}

/** An even smooth course through a few hand-placed points: stems, trunks, the spine of a frond. */
export function course(pts: readonly Pt[], steps = 40): Pt[] {
  const raw: Pt[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const [a, b, c, d] = [pts[Math.max(0, i - 1)]!, pts[i]!, pts[i + 1]!, pts[Math.min(pts.length - 1, i + 2)]!];
    for (let k = 0; k < 24; k++) {
      const t = k / 24;
      const f = (n: 0 | 1) => 0.5 * (2 * b[n] + (c[n] - a[n]) * t + (2 * a[n] - 5 * b[n] + 4 * c[n] - d[n]) * t * t + (3 * b[n] - a[n] - 3 * c[n] + d[n]) * t ** 3);
      raw.push([f(0), f(1)]);
    }
  }
  raw.push(pts[pts.length - 1]!);
  const run = [0];
  for (let i = 1; i < raw.length; i++) run.push(run[i - 1]! + Math.hypot(raw[i]![0] - raw[i - 1]![0], raw[i]![1] - raw[i - 1]![1]));
  const total = run[run.length - 1]!;
  let i = 0;
  return Array.from({ length: steps + 1 }, (_, k): Pt => {
    const want = (total * k) / steps;
    while (i < raw.length - 2 && run[i + 1]! < want) i++;
    const t = clamp((want - run[i]!) / (run[i + 1]! - run[i]! || 1));
    return [lerp(raw[i]![0], raw[i + 1]![0], t), lerp(raw[i]![1], raw[i + 1]![1], t)];
  });
}

/** Where a line is at 0..1 of its length, and which way it heads (radians). */
export function on(line: readonly Pt[], t: number): { at: Pt; angle: number } {
  const f = clamp(t) * (line.length - 1);
  const i = Math.min(line.length - 2, Math.floor(f));
  const [a, b] = [line[i]!, line[i + 1]!];
  return { at: [lerp(a[0], b[0], f - i), lerp(a[1], b[1], f - i)], angle: Math.atan2(b[1] - a[1], b[0] - a[0]) };
}

/** A limb: thick at its foot, thin at its tip, with a little knuckle in it. */
export function limb(line: readonly Pt[], from: number, to: number): Pt[] {
  const side = (s: number) =>
    line.map((_, i): Pt => {
      const t = i / (line.length - 1);
      const { at, angle } = on(line, t);
      return step(at, angle, 0, (s * lerp(from, to, t ** 0.8)) / 2);
    });
  return [...side(1), ...side(-1).reverse()];
}

export interface Fern {
  stems: Pt[][];
  leaflets: Pt[][];
  /** The groove down each leaflet, painted in the colour behind it. */
  ribs: Pt[][];
}

export interface FernShape {
  /** Length of the longest leaflet. */
  reach: number;
  /** Thickness of the stem at its foot. */
  thick?: number;
  /** Share of the stem that's bare at the foot. */
  bare?: number;
  /** Units per tooth: smaller is finer, and more bytes. 0 leaves the leaflets whole, for small ferns in silhouette. */
  tooth?: number;
  /** Distance between leaflets as a share of `reach`. */
  gap?: number;
}

/** One frond along `line`: leaflets either side, themselves cut into teeth that lean to the tip. */
export function fern(r: Rng, line: readonly Pt[], { reach, thick = 6, bare = 0.12, tooth = 11, gap = 0.33 }: FernShape): Fern {
  const length = line.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - line[i]![0], p[1] - line[i]![1]), 0);
  const out: Fern = { stems: [limb(line, thick, 1)], leaflets: [], ribs: [] };
  let t = bare;
  for (let i = 0; t < 0.99 && i < 90; i++) {
    const along = (t - bare) / (1 - bare);
    const size = reach * Math.min(1, 0.5 + along * 2.2) * (1 - along) ** 0.62 + reach * 0.06;
    for (const side of [-1, 1]) {
      const p = on(line, t + (side > 0 ? 0 : (gap * reach * 0.3) / length));
      const a0 = p.angle + side * (lerp(1.32, 0.72, along ** 0.8) + r.bell() * 0.07);
      const len = size * r.range(0.9, 1.08);
      // Leaflets hook towards the frond's tip.
      const hook = -side * 0.32;
      const mid = (u: number): Pt => step(p.at, a0 + hook * u * 0.5, len * u);
      if (!tooth) {
        const w = len * 0.15 + 0.4;
        out.leaflets.push([p.at, step(mid(0.25), a0, 0, w), step(mid(0.6), a0, 0, w * 0.72), mid(1), step(mid(0.6), a0, 0, -w * 0.72), step(mid(0.25), a0, 0, -w)]);
        continue;
      }
      const teeth = Math.round(clamp(len / tooth, 2, 14));
      const half = (u: number) => len * 0.17 * Math.min(1, 0.6 + u * 2.4) * (1 - u) ** 0.78 + 0.5;
      const edge = (s: number): Pt[] => {
        const pts: Pt[] = [];
        for (let k = 0; k < teeth; k++) {
          const u = k / teeth;
          const a = a0 + hook * u;
          const w = half(u) * r.range(0.92, 1.1);
          const c = mid(u);
          pts.push(step(c, a, len * 0.012, s * w * 0.42), step(c, a, (len / teeth) * 0.5, s * w * 0.98), step(c, a, (len / teeth) * 1.12, s * w * 0.95));
        }
        return pts;
      };
      out.leaflets.push([p.at, ...edge(1), mid(1.05), ...edge(-1).reverse()]);
      if (len > 26) out.ribs.push([step(p.at, a0, len * 0.06, 1.3), mid(0.4), mid(0.86), step(p.at, a0, len * 0.06, -1.3)]);
    }
    t += (gap * reach * lerp(1, 0.42, along)) / length;
  }
  return out;
}

export interface LeafShape {
  lit: Pt[];
  shade: Pt[];
  veins: Pt[][];
}

export interface LeafCut {
  width?: number;
  /** Teeth along each edge; 0 is a smooth leaf. */
  teeth?: number;
  /** Which half catches the light: 1 the right of its heading, -1 the left. */
  sun?: number;
  /** Side veins per half. */
  veins?: number;
  /** Bend over the length, in radians. */
  bend?: number;
}

/** A leaf in two halves either side of its midrib. `angle` in radians. */
export function cutLeaf(r: Rng, from: Pt, angle: number, len: number, cut: LeafCut = {}): LeafShape {
  const { width = 0.46, teeth = 0, sun = 1, veins = 4, bend = r.bell() * 0.35 } = cut;
  const mid = (u: number): Pt => step(from, angle + bend * u, len * u);
  const head = (u: number) => angle + bend * u * 1.6;
  const half = (u: number) => ((len * width) / 2) * Math.sin(Math.PI * u ** 0.74) ** 0.92 * (1 - 0.16 * u);
  const edge = (s: number): Pt[] => {
    const pts: Pt[] = [];
    // Leaves without veins are in shadow: fewer corners do.
    const n = veins ? 9 : 6;
    if (!teeth) for (let k = 1; k < n; k++) pts.push(step(mid(k / n), head(k / n), 0, s * half(k / n)));
    for (let k = 0; k < teeth; k++) {
      const u = 0.1 + (0.86 * k) / teeth;
      const v = u + 0.86 / teeth;
      pts.push(step(mid(u), head(u), 0, s * half(u) * 0.86), step(mid(v), head(v), 0, s * (half(v) + len * 0.02)));
    }
    return pts;
  };
  const rib = [from, mid(0.35), mid(0.7), mid(1)];
  const side = (s: number): Pt[] => [from, ...edge(s), mid(1), ...rib.slice(1, 3).reverse()];
  const lines: Pt[][] = [taper([step(from, angle, -1), mid(0.45), mid(0.94)], len * 0.026 + 0.5, len * 0.03 + 0.6, 0.3)];
  for (let k = 0; k < veins; k++) {
    for (const s of [-1, 1]) {
      const u = lerp(0.16, 0.68, (k + (s > 0 ? 0.35 : 0)) / Math.max(1, veins - 1));
      const w = half(u) * 0.8;
      const a = mid(u);
      const b = step(a, head(u), w * 0.95, s * w * 0.86);
      const c = step(a, head(u), len * 0.02 + 0.9);
      lines.push([a, b, c]);
    }
  }
  return { lit: side(sun), shade: side(-sun), veins: lines };
}

/** Gathers leaves by tone (0 dark, 1 full light), so a whole plant costs a few flat fills. */
export class Leaves {
  private bins: { lit: Pt[][]; shade: Pt[][]; veins: Pt[][] }[];
  constructor(private readonly tones: number = 4) {
    this.bins = Array.from({ length: tones }, () => ({ lit: [], shade: [], veins: [] }));
  }
  add(leaf: LeafShape, tone: number): void {
    const b = this.bins[Math.min(this.tones - 1, Math.floor(clamp(tone) * this.tones))]!;
    b.lit.push(leaf.lit);
    b.shade.push(leaf.shade);
    b.veins.push(...leaf.veins);
  }
  /** `colour(tone)` is the lit half; the other half is `contrast` of the way to `dark`, which also cuts the veins. */
  paint(scene: Scene, group: Group, colour: (tone: number) => string, dark: string, contrast = 0.36, vein = 0.62): void {
    this.bins.forEach((b, i) => {
      const c = colour((i + 0.5) / this.tones);
      scene.path(group, polygons(sameWay(b.lit), 2), { fill: c });
      scene.path(group, polygons(sameWay(b.shade), 2), { fill: mix(c, dark, contrast) });
      scene.path(group, polygons(sameWay(b.veins), 2), { fill: mix(c, dark, vein) });
    });
  }
}

export const deg = (d: number) => d * RAD;
