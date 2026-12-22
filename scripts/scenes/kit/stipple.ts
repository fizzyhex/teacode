/** Print grain: scattered dots whose density, never their opacity, makes the tone. */
import { dotData, specks, type Pt } from "./path.ts";
import { rng } from "./random.ts";
import type { Group, Scene } from "./scene.ts";

export interface Area {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

/**
 * Dots over an area, thinned by `density` (0..1 at each point). The threshold runs evenly over
 * neighbouring cells, so half density looks like an even half tone rather than random clumps.
 */
export function stipple(seed: string, area: Area, spacing: number, density: (x: number, y: number) => number): Pt[] {
  const r = rng(seed);
  const pts: Pt[] = [];
  const [ox, oy] = [Math.floor(r() * 999), Math.floor(r() * 999)];
  for (let j = 0, y = area.y0; y < area.y1; j++, y += spacing * 0.87) {
    for (let i = 0, x = area.x0 + (j % 2 ? spacing / 2 : 0); x < area.x1; i++, x += spacing) {
      const px = x + r.bell() * spacing * 0.55;
      const py = y + r.bell() * spacing * 0.55;
      const even = (52.9829189 * ((0.06711056 * (i + ox) + 0.00583715 * (j + oy)) % 1)) % 1;
      if (even * 0.75 + r() * 0.25 < density(px, py)) pts.push([px, py]);
    }
  }
  return pts;
}

/**
 * Paints dots in three sizes, so the grain looks inked rather than generated. `size` is the middle
 * one, in units; under 1.4 they're lost at normal pane sizes.
 */
export function dots(scene: Scene, group: Group, pts: readonly Pt[], colour: string, size: number, opacity = 1): void {
  const sizes = [0.75, 1, 1.35];
  sizes.forEach((k, n) => {
    const some = pts.filter((_, i) => [0, 1, 1, 0, 2, 1, 0][i % 7] === n);
    scene.path(group, dotData(some), {
      stroke: colour,
      "stroke-width": size * k,
      "stroke-linecap": "round",
      fill: "none",
      // Not `opacity`: that makes resvg paint each path on a layer of its own, several times slower.
      "stroke-opacity": opacity === 1 ? undefined : opacity,
    });
  });
}

const TILE = [276, 252] as const;

/**
 * All-over grain as a fill for any shape. `level` 1..3 is its density; the colour is usually a
 * see-through black or a warm white, shared between shapes, because each new one costs a tile.
 * The specks themselves are stored once. It also hides the banding dark gradients show in 8 bits.
 */
export function grainFill(scene: Scene, colour: string, opacity: number, level: 1 | 2 | 3 = 2): string {
  const [w, h] = TILE;
  const all = stipple("grain", { x0: 0, x1: w - 2, y0: 0, y1: h - 2 }, 3.1, () => 0.5).map(([x, y]): Pt => [Math.min(w - 2, Math.max(0, x)), Math.min(h - 2, Math.max(0, y))]);
  const pick = rng("grain/pick");
  const layers: Pt[][] = [[], [], []];
  for (const p of all) layers[Math.floor(pick() * 3)]!.push(p);
  const uses = layers
    .slice(0, level)
    .map((pts) => `<use href="#${scene.def((id) => `<path id="${id}" d="${specks(pts)}"/>`)}"/>`)
    .join("");
  const id = scene.def((id) => `<pattern id="${id}" patternUnits="userSpaceOnUse" width="${w}" height="${h}"><g fill="${colour}" fill-opacity="${opacity}">${uses}</g></pattern>`);
  return `url(#${id})`;
}
