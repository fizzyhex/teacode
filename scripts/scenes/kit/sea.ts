/** Open water: long thin bands of light that shorten and close up towards the horizon, and foam. */
import { polygons, taper, type Pt } from "./path.ts";
import { fbm, lerp, rng, smoothstep } from "./random.ts";
import type { Group, Scene } from "./scene.ts";

export interface Glint {
  /** Horizon, and the nearest water that's drawn. */
  y0: number;
  y1: number;
  x0: number;
  x1: number;
  /** How many marks, and how likely one is at a place (0..1). */
  count: number;
  where?: (x: number, y: number) => number;
  /** Thickest a mark gets, nearest the viewer. */
  thick: number;
  /** Length of the marks nearest the viewer. */
  len: number;
}

/** Marks of light or shade lying flat on the water. */
export function glints(seed: string, g: Glint): Pt[][] {
  const r = rng(seed);
  const band = fbm(`${seed}/band`, 3, 0.55);
  const out: Pt[][] = [];
  for (let tries = 0; out.length < g.count && tries < g.count * 30; tries++) {
    const near = r() ** 1.25;
    const y = lerp(g.y0, g.y1, near);
    const x = r.range(g.x0, g.x1);
    // Bands far wider than they are high: that is what makes it lie down flat.
    const streaky = smoothstep(-0.15, 0.6, band(x / (160 + 340 * near), (y - g.y0) / (4 + 20 * near)));
    if (r() > streaky * (g.where?.(x, y) ?? 1)) continue;
    const len = g.len * lerp(0.16, 1, near) * r.range(0.35, 1.25);
    const sway = g.thick * lerp(0.2, 1, near) * r.bell() * 0.7;
    const line = [0, 0.2, 0.5, 0.8, 1].map((t): Pt => [x + (t - 0.5) * len, y + sway * Math.sin(t * Math.PI * 1.6)]);
    out.push(taper(line, g.thick * lerp(0.2, 1, near) * r.range(0.5, 1.1)));
  }
  return out;
}

/** Foam lying along a line of rocks or a breaker: a broken bright edge with loose strands seaward. */
export function foam(scene: Scene, group: Group, seed: string, line: readonly Pt[], thick: number, colour: string, opacity = 0.95): void {
  const r = rng(seed);
  const n = fbm(`${seed}/edge`, 3, 0.6);
  const out: Pt[][] = [];
  const total = line[line.length - 1]![0] - line[0]![0];
  const y = (x: number) => {
    const i = Math.max(1, line.findIndex((p) => p[0] >= x));
    const [a, b] = [line[i - 1]!, line[i]!];
    return lerp(a[1], b[1], (x - a[0]) / (b[0] - a[0] || 1));
  };
  for (let row = 0; row < 4; row++) {
    for (let x = line[0]![0] + r() * 30; x < line[line.length - 1]![0]; ) {
      // Strands shorten and thin out towards both ends of the line.
      const mid = Math.sin(Math.PI * Math.min(1, Math.max(0.06, (x - line[0]![0]) / total))) ** 0.6;
      const len = thick * r.range(5, 17) * (row ? 0.8 : 1.3) * mid;
      const drop = row * thick * r.range(0.7, 1.5);
      const steps = 6;
      const pts = Array.from({ length: steps + 1 }, (_, i): Pt => {
        const px = x + (i / steps) * len;
        return [px, y(Math.min(px, line[line.length - 1]![0])) + drop + n(px / 26, row * 3) * thick * 0.5];
      });
      out.push(taper(pts, thick * lerp(0.4, 1, mid) * (row ? r.range(0.16, 0.5) : r.range(0.6, 1.1))));
      x += len * (row ? r.range(0.9, 2.2) : r.range(0.6, 0.95));
    }
  }
  scene.path(group, polygons(out), { fill: colour, "fill-opacity": opacity });
}
