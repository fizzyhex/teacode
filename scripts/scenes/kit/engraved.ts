/**
 * Clouds with their heads placed by hand, each puff cut with arcs that hug its lit rim and wind
 * into a curl. `cumulus` in cloud.ts heaps itself up; this one is for a cloud whose outline matters.
 */
import { mix, ramp } from "./colour.ts";
import { blobs, lines, type Pt } from "./path.ts";
import { clamp, fbm, lerp, rng, smoothstep } from "./random.ts";
import type { Group, Scene } from "./scene.ts";

export interface EngravedCloud {
  /** The heads standing against the sky: x, y, radius. Any order. */
  heads: readonly (readonly [number, number, number])[];
  /** The line the cloud rests on, left to right. */
  base: readonly [Pt, Pt];
}

export interface EngravedPaint {
  lit: string;
  /** Between the two: keeps the turn from light to shade warm instead of grey. */
  mid: string;
  /** The far side, a little lighter than the sky behind it. */
  shade: string;
  /** Cut lines on the lit puffs, and on the shaded ones, where they turn pale. */
  dark: string;
  pale: string;
  /** -1 light from the left, 1 from the right. */
  from: number;
}

const LEVELS = 7;

export function engravedCloud(scene: Scene, group: Group, seed: string, c: EngravedCloud, p: EngravedPaint): void {
  const r = rng(seed);
  const n = fbm(`${seed}/shape`, 2);
  const [a, b] = c.base;
  const base = (x: number) => lerp(a[1], b[1], (x - a[0]) / (b[0] - a[0]));
  const heads = c.heads.map(([x, y, rad]) => ({ x, y, r: rad }));
  const topAt = (x: number) => Math.min(base(x), ...heads.map((h) => (Math.abs(x - h.x) < h.r ? h.y - Math.sqrt(h.r ** 2 - (x - h.x) ** 2) : Infinity)));
  const high = Math.max(...heads.map((h) => base(h.x) - h.y + h.r));

  // Lesser puffs fill the body under the heads, row by row towards the viewer and the base.
  const puffs = heads.map((h) => ({ ...h, deep: 0 }));
  const small = heads.reduce((s, h) => s + h.r, 0) / heads.length;
  const rows = Math.max(2, Math.round(high / (small * 0.8)));
  for (let row = 1; row <= rows; row++) {
    for (let x = a[0] + r() * small; x < b[0]; ) {
      const [top, foot] = [topAt(x), base(x)];
      const rad = small * r.range(0.58, 1.02) * lerp(1, 0.75, row / rows);
      const y = foot - (1 - row / rows) * high * 0.85 + r.bell() * rad * 0.3;
      if (y - rad * 0.55 > top && foot - top > rad * 0.6) puffs.push({ x, y: Math.min(y, foot - rad * 0.35), r: rad, deep: clamp((y - top) / high) });
      x += rad * r.range(0.95, 1.6);
    }
  }
  puffs.sort((q, w) => q.y - q.r * 0.3 - (w.y - w.r * 0.3));

  // Shaded by each puff's own box, so the levels are shared.
  const slant = p.from < 0 ? 'x1=".2" x2=".75" y2="1"' : 'x1=".8" x2=".25" y2="1"';
  const tone = ramp([[0, p.shade], [0.55, p.mid], [1, p.lit]]);
  const fill = (level: number, soft: boolean) => {
    const l = level / (LEVELS - 1);
    const [hi, lo] = [tone(l), tone(l * 0.5)];
    return scene.def((id) => `<linearGradient id="${id}" ${slant}><stop offset=".1" stop-color="${hi}"/><stop offset=".55" stop-color="${mix(hi, lo, 0.4)}"/><stop offset="1" stop-color="${lo}"${soft ? ' stop-opacity="0"' : ""}/></linearGradient>`);
  };
  // A puff whose whole rim lies under nearer ones can't be seen.
  const hidden = puffs.map((q, i) => {
    const nearer = puffs.slice(i + 1).filter((o) => Math.hypot(o.x - q.x, o.y - q.y) < o.r + q.r);
    const rim = Array.from({ length: 12 }, (_, k): Pt => [q.x + Math.cos((k * Math.PI) / 6) * q.r, q.y + Math.sin((k * Math.PI) / 6) * q.r * 0.9]);
    return rim.every(([x, y]) => nearer.some((o) => Math.hypot(x - o.x, y - o.y) < o.r * 0.93));
  });
  const glint = mix(p.lit, "#fff3d8", 0.4);
  const out: string[] = [];
  puffs.forEach((q, index) => {
    if (hidden[index]) return;
    const across = (q.x - a[0]) / (b[0] - a[0]);
    const side = p.from < 0 ? 1 - across : across;
    const low = smoothstep(q.r * 2.4, q.r * 0.6, base(q.x) - q.y);
    const light = clamp(0.5 + 0.62 * side - 0.85 * q.deep - 0.35 * low * (1 - side * 0.5) + 0.14 * r.bell());
    const wob = r() * 9;
    const at = (t: number, share: number): Pt => {
      const k = q.r * share * (1 + 0.07 * n(wob + Math.cos(t), Math.sin(t)));
      return [q.x + Math.cos(t) * k * 1.04, q.y + Math.sin(t) * k * 0.94];
    };
    const ring = Array.from({ length: 8 }, (_, i) => at((i / 8) * Math.PI * 2, 1));
    out.push(`<path fill="url(#${fill(Math.round(light * (LEVELS - 1)), low > 0.45)})" d="${blobs([ring], 1)}"/>`);

    // Arcs just inside the rim on the lit side, the innermost winding in on itself.
    const turn = p.from < 0 ? 1 : -1;
    const start = (p.from < 0 ? Math.PI * 0.86 : Math.PI * 0.14) + r.bell() * 0.35;
    const arc = (from: number, to: number, skip: number, sweep: number, steps: number): Pt[] =>
      Array.from({ length: steps }, (_, i) => at(start + turn * (skip + sweep * (i / (steps - 1))), lerp(from, to, (i / (steps - 1)) ** 0.85)));
    const line = (cuts: Pt[][], colour: string, opacity: number, width: number) =>
      out.push(`<path stroke="${colour}" stroke-opacity="${opacity.toFixed(2).slice(1)}" stroke-width="${width.toFixed(1)}" d="${lines(cuts, 1)}"/>`);
    const cuts = [arc(0.62, 0.12, 0.1, r.range(4.4, 5.8), 6)];
    if (q.r > small * 0.7) cuts.push(arc(0.8, 0.78, r.range(0, 0.5), r.range(1.7, 2.6), 4));
    const bright = light > 0.42;
    line(cuts, bright ? p.dark : p.pale, bright ? lerp(0.35, 0.8, light) : lerp(0.3, 0.5, light) * (1 - low * 0.4), clamp(q.r * 0.06, 1.4, 3));
    // The rim itself catches the light.
    line([arc(0.95, 0.95, -0.25, r.range(2.3, 2.9), 5)], glint, lerp(0.12, 0.85, light) * (1 - low * 0.5), clamp(q.r * 0.07, 1.5, 3.4));
  });
  // One line of markup: the previewer reads a line starting with a closing tag as the end of the scene's group.
  scene.add(group, `<g fill="none" stroke-linecap="round">${out.join("")}</g>`);
}
