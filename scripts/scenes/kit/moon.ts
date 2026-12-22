/** Two moons: a slim young one, and a big half-lit one engraved with craters. */
import { mix } from "./colour.ts";
import { blobs, lines, polygons, taper, type Pt } from "./path.ts";
import { fbm, rng, smoothstep } from "./random.ts";
import { falloff, type Group, type Scene } from "./scene.ts";
import { dots, stipple } from "./stipple.ts";

/** A thin crescent whose horns reach past the half circle. `turn` is where its open side points, in degrees. */
export function slimMoon(scene: Scene, group: Group, at: Pt, r: number, turn: number, p: { lit: string; foot: string; glow: string }): void {
  scene.add(group, `<circle cx="${at[0]}" cy="${at[1]}" r="${r * 4.5}" fill="${scene.radial(at, r * 4.5, falloff(p.glow, 0.34, 2.6))}"/>`);
  // Two circles: the bite is a little smaller and moved over; they cross at the horns.
  const [r2, d] = [r * 0.86, r * 0.36];
  const x = (d * d + r * r - r2 * r2) / (2 * d);
  const y = Math.sqrt(r * r - x * x);
  const f = (v: number) => v.toFixed(1);
  const fill = scene.linear([-r, 0], [r * 0.5, 0], [[0, p.lit], [0.5, mix(p.lit, p.foot, 0.4)], [1, p.foot]]);
  scene.add(group, `<path transform="translate(${at[0]} ${at[1]})rotate(${turn})" fill="${fill}" d="M${f(x)} ${f(-y)}A${f(r)} ${f(r)} 0 1 0 ${f(x)} ${f(y)}A${f(r2)} ${f(r2)} 0 1 1 ${f(x)} ${f(-y)}z"/>`);
  const [c, s] = [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180)];
  const inside = (px: number, py: number) => Math.hypot(px - at[0], py - at[1]) < r * 0.96 && Math.hypot(px - at[0] - c * d, py - at[1] - s * d) > r2 * 1.03;
  const area = { x0: at[0] - r, x1: at[0] + r, y0: at[1] - r, y1: at[1] + r };
  dots(scene, group, stipple(`${scene.name}/moon`, area, 5, (px, py) => (inside(px, py) ? 0.42 : 0)), mix(p.foot, "#5a2a48", 0.35), 1.6, 0.4);
}

/** A big moon lit from the left, its dark side only just there. */
export function bigMoon(scene: Scene, group: Group, at: Pt, r: number, p: { lit: string; body: string; dark: string; glow: string }): void {
  const [cx, cy] = at;
  const rnd = rng(`${scene.name}/moon`);
  scene.add(group, `<circle cx="${cx}" cy="${cy}" r="${r * 3.4}" fill="${scene.radial([cx - r * 0.3, cy], r * 3.4, falloff(p.glow, 0.34, 2.6))}"/>`);
  scene.add(group, `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${p.dark}"/>`);
  // Light wraps round from the left limb: a ring gradient centred on the far side bends the terminator.
  const far: Pt = [cx + r * 0.9, cy - r * 0.12];
  const shine = scene.radial(far, r * 1.92, [[0.4, p.body, 0], [0.55, p.body, 0.28], [0.7, p.body, 0.75], [0.86, mix(p.body, p.lit, 0.55)], [1, p.lit]]);
  scene.add(group, `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${shine}"/>`);

  /** How lit a spot is, 0..1; nothing outside the disc. */
  const light = (x: number, y: number) => (Math.hypot(x - cx, y - cy) > r * 0.97 ? 0 : smoothstep(0.42, 0.98, Math.hypot(x - far[0], y - far[1]) / (r * 1.92)));

  // Seas: broad darker patches, foreshortened towards the limb.
  const n = fbm(`${scene.name}/sea`, 2);
  const patch = (x: number, y: number, a: number, b: number, k: number): Pt[] =>
    Array.from({ length: 11 }, (_, i): Pt => {
      const t = (i / 11) * Math.PI * 2;
      const q = 1 + 0.2 * n(k * 5 + Math.cos(t) * 1.4, Math.sin(t) * 1.4);
      return [cx + r * (x + Math.cos(t) * a * q), cy + r * (y + Math.sin(t) * b * q)];
    });
  scene.path(group, blobs([patch(-0.42, -0.42, 0.2, 0.25, 1), patch(-0.3, 0.1, 0.22, 0.2, 2), patch(-0.56, 0.42, 0.13, 0.17, 3), patch(-0.72, -0.06, 0.07, 0.16, 4)]), { fill: mix(p.body, p.dark, 0.55), "fill-opacity": 0.42 });

  // Craters: a dark bowl, a lit far wall, and rings of cuts round the larger ones.
  const bowls: Pt[][] = [];
  const walls: Pt[][] = [];
  const cuts: Pt[][] = [];
  const spots: [number, number, number][] = [[-0.62, 0.16, 0.13], [-0.36, -0.2, 0.1], [-0.5, 0.66, 0.1], [-0.7, -0.4, 0.075], [-0.2, 0.42, 0.12], [-0.3, -0.7, 0.09], [-0.84, 0.3, 0.05], [-0.06, 0.05, 0.08], [-0.42, 0.36, 0.05], [-0.55, -0.62, 0.05], [-0.1, -0.42, 0.07], [-0.16, 0.76, 0.06]];
  for (const [x, y, s] of spots) {
    const squash = Math.max(0.45, Math.sqrt(1 - x * x));
    const arc = (k: number, from: number, to: number, count = 9): Pt[] =>
      Array.from({ length: count }, (_, i): Pt => {
        const t = from + ((to - from) * i) / (count - 1);
        return [cx + r * (x + Math.cos(t) * s * k * squash), cy + r * (y + Math.sin(t) * s * k)];
      });
    bowls.push(taper(arc(0.92, Math.PI * 0.55, Math.PI * 1.45), r * s * 0.5));
    walls.push(taper(arc(1, -Math.PI * 0.5, Math.PI * 0.5), r * s * 0.3));
    if (s > 0.07) for (const k of [1.45, 1.85]) cuts.push(arc(k, rnd() * 6, rnd() * 3 + 7.5, 12));
  }
  for (let i = 0; i < 18; i++) {
    // Loose curls following the globe's curve.
    const lat = rnd.range(-0.92, 0.92);
    const w = Math.sqrt(1 - lat * lat);
    let [x, y] = [cx - r * w * rnd.range(0.1, 0.7), cy + r * lat];
    const line: Pt[] = [];
    for (let k = 0; k < 7; k++) {
      if (light(x, y) > 0.05) line.push([x, y]);
      const a = Math.PI / 2 + n(x / 26, y / 26) * 2.6;
      x += Math.cos(a) * 4;
      y += Math.sin(a) * 4;
    }
    if (line.length > 3) cuts.push(line);
  }
  scene.path(group, lines(cuts), { stroke: scene.radial(far, r * 1.92, [[0.42, p.lit, 0], [0.7, p.lit, 0.4], [1, mix(p.body, p.dark, 0.3), 0.4]]), "stroke-width": 1.7, "stroke-linecap": "round", fill: "none" });
  scene.path(group, polygons(bowls), { fill: p.dark, "fill-opacity": 0.5 });
  scene.path(group, polygons(walls), { fill: scene.radial(far, r * 1.92, [[0.45, p.lit, 0], [0.7, p.lit, 0.65], [1, "#ffffff", 0.6]]) });

  // The terminator breaks up into dots.
  const area = { x0: cx - r, x1: cx + r, y0: cy - r, y1: cy + r };
  dots(scene, group, stipple(`${scene.name}/moonlight`, area, 4.6, (x, y) => { const l = light(x, y); return l && 0.75 * l * (1 - l) * 2; }), p.lit, 1.7, 0.5);
  const limb = Array.from({ length: 25 }, (_, i): Pt => {
    const t = Math.PI * (0.56 + (0.9 * i) / 24);
    return [cx + Math.cos(t) * r * 0.975, cy + Math.sin(t) * r * 0.975];
  });
  scene.path(group, polygons([taper(limb, r * 0.075)]), { fill: mix(p.lit, "#ffffff", 0.35), "fill-opacity": 0.85 });
}
