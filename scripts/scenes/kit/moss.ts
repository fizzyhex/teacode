/** Moss: a mound heaped from little tufts, each with a lit crescent, so light gathers along the top and dies below. */
import { mix } from "./colour.ts";
import { polygons, type Pt } from "./path.ts";
import { clamp, fbm, lerp, rng } from "./random.ts";
import type { Group, Scene } from "./scene.ts";

export interface MossMound {
  seed: string;
  x0: number;
  x1: number;
  crest: (x: number) => number;
  /** How far below the crest tufts are still drawn; under that it's flat `ink`. */
  depth: number;
  /** The body reaches down to here. */
  bottom: number;
  /** Width of a tuft in the front rows. The back rows are about half that. */
  tuft: number;
  /** Light at a point of the surface, 0..1, before the fall-off towards the foot. */
  light: (x: number, y: number) => number;
  /** How deep the bright rim along the crest is. */
  rim?: number;
  /** Light left in patches below the rim: 0 keeps everything under it black, for ground that text sits on. */
  ember?: number;
  /** Size of the back row's tufts as a share of the front's. */
  far?: number;
  /** True where something in front covers the moss: no tufts are spent there. */
  hidden?: (x: number, y: number) => boolean;
  /** Only the tufts, over ground that's already painted. */
  bare?: boolean;
  /** Which side the light comes from: 1 right, -1 left. */
  from: number;
  /** Crescent colour from faint to full, tuft colour at the crest, and what it sinks into. */
  glow: (t: number) => string;
  flesh: string;
  ink: string;
}

const TONES = 5;
// A tuft seen from the front: a low dome. Small ones make do with fewer corners.
const dome = (xs: readonly number[]) => xs.map((x): Pt => [x, -Math.sqrt(Math.max(0, 1 - x * x))]);
const ROUND = dome([-1, -0.8, -0.32, 0.32, 0.8, 1]);
const SMALL = dome([-1, -0.62, 0.05, 0.68, 1]);

export function moss(scene: Scene, group: Group, m: MossMound): void {
  const r = rng(m.seed);
  const { rim = 60, far = 0.5, ember = 0.42 } = m;
  const patch = fbm(`${m.seed}/patch`, 3);
  const edge: Pt[] = [];
  for (let x = m.x0; x <= m.x1; x += 12) edge.push([x, m.crest(x) + 3]);
  if (!m.bare) scene.path(group, polygons([[...edge, [m.x1, m.bottom], [m.x0, m.bottom]]], 1), {
    fill: m.ink,
  });
  for (let d = 0; d < m.depth; ) {
    const t = d / m.depth;
    const size = m.tuft * lerp(far, 1, Math.min(1, t * 1.8));
    const shape = size < 25 ? SMALL : ROUND;
    const bodies: Pt[][][] = [[], [], []];
    const lit: Pt[][][] = Array.from({ length: TONES }, () => []);
    for (let x = m.x0 + r() * size; x < m.x1; x += size * r.range(0.55, 1)) {
      const y = m.crest(x) + d + r.bell() * size * 0.3;
      if (y > m.bottom || m.hidden?.(x, y - size)) continue;
      const w = (size / 2) * r.range(0.7, 1.2) * (1 + 0.35 * patch(x / 50 + 9, y / 50));
      const h = w * r.range(0.62, 1);
      const slope = Math.atan((m.crest(x + 8) - m.crest(x - 8)) / 16) * 0.55 + r.bell() * 0.2;
      const [c, s] = [Math.cos(slope), Math.sin(slope)];
      const put = ([px, py]: Pt): Pt => [x + px * w * c - py * h * s, y + px * w * s + py * h * c];
      const lightHere = m.light(x, y) * (Math.exp(-d / rim) + ember * (1 - t) * (0.65 + 0.9 * patch(x / 90 + 30, y / 60)));
      const tone = clamp(lightHere * (0.95 + 0.4 * patch(x / 70, y / 40)) + r.bell() * 0.1 * Math.min(1, lightHere * 4));
      // In the dark a tuft is only a missing bit of light, so most of them needn't be there.
      if (tone < 0.1) continue;
      bodies[Math.min(2, Math.floor(tone * 4))]!.push([...shape.map(put), put([0.7, 0.8]), put([-0.7, 0.8])]);
      // The crescent sits on the side the light comes from and is fatter the brighter it is.
      const fat = lerp(0.14, 0.44, tone);
      const arc = shape.slice(m.from > 0 ? 1 : 0, shape.length - (m.from > 0 ? 0 : 1));
      const inner = arc.slice(1, -1).map(([px, py]): Pt => [px * 0.9 - m.from * 0.04, py + fat * (1 - Math.abs(px - m.from * 0.2) * 0.55)]);
      lit[Math.min(TONES - 1, Math.floor(tone * TONES))]!.push([...arc.map(put), ...inner.reverse().map(put)]);
    }
    // A tuft in the shade is darker all over, not only along its edge.
    bodies.forEach((b, i) => scene.path(group, polygons(b, 1), { fill: mix(m.ink, m.flesh, (1 - clamp(t * 1.25) ** 0.7) * [0.35, 0.7, 1][i]!) }));
    lit.forEach((shapes, i) => scene.path(group, polygons(shapes, 1), { fill: m.glow((i + 0.5) / TONES) }));
    d += size * 0.42;
  }
}
