/** Light and air: sun and moon with their glow, stars, soft mist. */
import { mix } from "./colour.ts";
import { blobs, type Pt } from "./path.ts";
import { fbm, rng, smoothstep } from "./random.ts";
import { falloff, H, W, type Group, type Scene } from "./scene.ts";
import { dots, stipple } from "./stipple.ts";

export interface SunPaint {
  at: Pt;
  r: number;
  /** Disc colour at its top and at its foot, where the air reddens it. */
  top: string;
  foot: string;
  /** Glow colour, its reach in radii, and how strong it is next to the disc. */
  glow: string;
  reach?: number;
  strength?: number;
}

/** A low sun (or a full moon): wide glow, tight halo, then the disc with a printed grain on it. */
export function sun(scene: Scene, group: Group, p: SunPaint): void {
  const { at, r, reach = 8, strength = 0.55 } = p;
  const wide = scene.radial(at, r * reach, falloff(p.glow, strength, 2.4), r * reach * 0.7);
  scene.rect(group, at[0] - r * reach, at[1] - r * reach * 0.7, r * reach * 2, r * reach * 1.4, { fill: wide });
  const tight = scene.radial(at, r * 2.3, falloff(mix(p.glow, p.top, 0.5), strength, 2));
  scene.add(group, `<circle cx="${at[0]}" cy="${at[1]}" r="${r * 2.3}" fill="${tight}"/>`);
  const disc = scene.linear([at[0], at[1] - r], [at[0], at[1] + r], [[0, p.top], [0.45, mix(p.top, p.foot, 0.3)], [1, p.foot]]);
  scene.add(group, `<circle cx="${at[0]}" cy="${at[1]}" r="${r}" fill="${disc}"/>`);
  const area = { x0: at[0] - r, x1: at[0] + r, y0: at[1] - r, y1: at[1] + r };
  const speck = stipple(`${scene.name}/sun`, area, 5, (x, y) => {
    const d = Math.hypot(x - at[0], y - at[1]) / r;
    return d > 0.96 ? 0 : 0.2 + 0.5 * smoothstep(-0.4, 1, (y - at[1]) / r) + 0.25 * smoothstep(0.6, 1, d);
  });
  dots(scene, group, speck, p.foot, 1.6, 0.5);
}

/** A crescent: the disc with a bite taken by another circle. `bite` 0..1 is how much is dark, `turn` where it points (degrees). */
export function crescent(scene: Scene, group: Group, at: Pt, r: number, bite: number, turn: number, fill: string, glow: string): void {
  const halo = scene.radial(at, r * 4, falloff(glow, 0.3, 2.4));
  scene.add(group, `<circle cx="${at[0]}" cy="${at[1]}" r="${r * 4}" fill="${halo}"/>`);
  // Both arcs meet at the horns; the inner one is rounder the thinner the moon.
  const horn = r * 0.995;
  const inner = r / Math.max(0.35, bite);
  scene.add(group, `<path transform="translate(${at[0]} ${at[1]})rotate(${turn})" fill="${fill}" d="M0 ${-horn}A${r} ${r} 0 1 0 0 ${horn}A${inner.toFixed(1)} ${inner.toFixed(1)} 0 0 1 0 ${-horn}z"/>`);
}

/** Stars thin out towards `y1`; a few are bigger. */
export function stars(scene: Scene, group: Group, count: number, y1: number, colour: string, opacity: number): void {
  const r = rng(`${scene.name}/stars`);
  const patch = fbm(`${scene.name}/starfield`, 3);
  const pts: Pt[] = [];
  while (pts.length < count) {
    const [x, y] = [r() * W, r() ** 1.35 * y1];
    if (r() < 0.55 + 0.6 * patch(x / 260, y / 200)) pts.push([x, y]);
  }
  dots(scene, group, pts, colour, 2.2, opacity);
}

/** A long soft bank of mist, brightest along its middle. */
export function mist(scene: Scene, group: Group, at: Pt, rx: number, ry: number, colour: string, strength: number, turn = 0): void {
  const fill = scene.radial(at, rx, falloff(colour, strength, 1.7), ry, turn);
  scene.add(group, `<ellipse cx="${at[0]}" cy="${at[1]}" rx="${rx}" ry="${ry}"${turn ? ` transform="rotate(${turn} ${at[0]} ${at[1]})"` : ""} fill="${fill}"/>`);
}

/**
 * Long flat clouds near a low sun: billowed along the top, flat and lit along the bottom, drawn
 * out to nothing at the ends. Each spot is a middle, a length and a thickness.
 */
export function streaks(scene: Scene, group: Group, seed: string, spots: readonly (readonly [number, number, number, number])[], shade: string, lit: string, opacity = 0.6): void {
  const r = rng(seed);
  const n = fbm(`${seed}/edge`, 3, 0.4);
  spots.forEach(([cx, cy, len, thick], k) => {
    const slivers: Pt[][] = [];
    for (let j = 0; j < 3; j++) {
      const l = j ? len * r.range(0.3, 0.6) : len;
      const x0 = cx - l / 2 + (j ? r.bell() * len * 0.5 : 0);
      const y = cy + (j ? r.range(-0.8, 1) * thick : 0);
      const t0 = thick * (j ? 0.5 : 1);
      const steps = Math.max(10, Math.round(l / 20));
      const edge = (up: boolean): Pt[] =>
        Array.from({ length: steps + 1 }, (_, i): Pt => {
          const t = i / steps;
          const taper = Math.sin(Math.PI * t ** 0.8) ** 1.3;
          const puff = up ? -(0.3 + 1.1 * Math.abs(n((t * l) / 46, k * 9 + j))) : 0.16 + 0.3 * n((t * l) / 60, k * 9 + j + 5);
          return [x0 + l * t, y + n((t * l) / 260, k + j * 3) * thick * 0.5 + puff * taper * t0];
        });
      slivers.push([...edge(true), ...edge(false).reverse()]);
    }
    const fill = scene.linear([0, cy - thick], [0, cy + thick * 0.7], [[0, shade, opacity * 0.5], [0.6, mix(shade, lit, 0.5), opacity * 0.8], [1, lit, opacity]]);
    scene.path(group, blobs(slivers, 2), { fill });
  });
}

/** Everything below `from` sinks to the app's background by `to`. Last thing in `ground`. */
export function sink(scene: Scene, group: Group, colour: string, from: number, to: number): void {
  const steps = 8;
  const fade = Array.from({ length: steps + 1 }, (_, i) => [i / steps, colour, smoothstep(0, 1, i / steps)] as const);
  scene.rect(group, 0, from, W, H - from, { fill: scene.linear([0, from], [0, to], fade) });
}
