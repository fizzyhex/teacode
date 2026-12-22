/** A night sky with depth: a crowd of faint stars, fewer bright ones, and a handful that sparkle. */
import { mix } from "./colour.ts";
import { polygons, type Pt } from "./path.ts";
import { fbm, rng } from "./random.ts";
import { falloff, W, type Group, type Scene } from "./scene.ts";
import { dots } from "./stipple.ts";

export interface StarfieldPaint {
  count: number;
  /** They thin out towards this height. */
  y1: number;
  /** Two tints, cool and warm. */
  cool: string;
  warm: string;
  opacity: number;
  /** Bright ones placed by hand: x, y, size. */
  bright?: readonly (readonly [number, number, number])[];
  /** Circles kept empty: the moon's dark side is still in the way. x, y, r. */
  clear?: readonly (readonly [number, number, number])[];
}

export function starfield(scene: Scene, group: Group, p: StarfieldPaint): void {
  const r = rng(`${scene.name}/starfield`);
  const patch = fbm(`${scene.name}/patches`, 3);
  const free = (x: number, y: number) => !(p.clear ?? []).some(([cx, cy, cr]) => Math.hypot(x - cx, y - cy) < cr);
  const sets: [Pt[], Pt[], Pt[]] = [[], [], []];
  for (let n = 0; n < p.count; ) {
    const [x, y] = [r() * W, r() ** 1.25 * p.y1];
    if (r() > 0.5 + 0.75 * patch(x / 240, y / 170) || !free(x, y)) continue;
    // Magnitudes as in a real sky: for every bright star several dim ones.
    const m = r();
    sets[m < 0.68 ? 0 : m < 0.93 ? 1 : 2].push([x, y]);
    n++;
  }
  dots(scene, group, sets[0], p.cool, 1.7, p.opacity * 0.5);
  dots(scene, group, sets[1], p.cool, 3.2, p.opacity * 0.8);
  dots(scene, group, sets[2], p.warm, 4.4, p.opacity);
  const glints: Pt[][] = [];
  for (const [x, y, size] of p.bright ?? []) {
    scene.add(group, `<circle cx="${x}" cy="${y}" r="${size * 2.6}" fill="${scene.radial([x, y], size * 2.6, falloff(p.warm, 0.4 * p.opacity, 2.4, 5))}"/>`);
    // Four thin points round a small heart.
    glints.push(Array.from({ length: 16 }, (_, i): Pt => {
      const a = (i / 16) * Math.PI * 2;
      const k = i % 4 === 0 ? size * (i % 8 ? 1.25 : 0.95) : i % 2 === 0 ? size * 0.2 : size * 0.21;
      return [x + Math.sin(a) * k, y - Math.cos(a) * k];
    }));
  }
  scene.path(group, polygons(glints), { fill: mix(p.warm, "#ffffff", 0.45), "fill-opacity": Math.min(1, p.opacity * 1.15) });
}
