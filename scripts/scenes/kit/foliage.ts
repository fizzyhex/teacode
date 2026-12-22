/** Leaves, sprigs, branches, ferns and grass. All return closed shapes; paint many as one path. */
import { blobs, polygons, taper, type Pt } from "./path.ts";
import { clamp, lerp, type Rng } from "./random.ts";
import type { Group, Scene } from "./scene.ts";

const polar = (from: Pt, angle: number, along: number, side = 0): Pt => [from[0] + Math.cos(angle) * along - Math.sin(angle) * side, from[1] + Math.sin(angle) * along + Math.cos(angle) * side];
const RAD = Math.PI / 180;

/** One smooth leaf: rounded near the stalk, drawn out to a point, bent a little to one side. Angles here are radians. */
export function leaf(r: Rng, from: Pt, angle: number, len: number, width = 0.42): Pt[] {
  const bend = len * r.range(-0.1, 0.1);
  const half = (len * width) / 2;
  const at = (t: number, side: number) => polar(from, angle, len * t, side * half * r.range(0.9, 1.1) + bend * Math.sin(t * Math.PI));
  return [from, at(0.16, 0.72), at(0.38, 1), at(0.66, 0.72), at(0.87, 0.26), at(1, 0), at(0.86, -0.24), at(0.64, -0.7), at(0.36, -1), at(0.15, -0.7)];
}

/** A stem's course: starts at `from`, heads along `angle`, and turns by `bend` over its length (degrees). */
export function stem(from: Pt, angle: number, len: number, bend: number, steps = 12): Pt[] {
  const pts: Pt[] = [from];
  for (let i = 0; i < steps; i++) pts.push(polar(pts[i]!, (angle + bend * ((i + 0.5) / steps)) * RAD, len / steps));
  return pts;
}

function along(line: readonly Pt[], t: number): { at: Pt; angle: number } {
  const f = clamp(t) * (line.length - 1);
  const i = Math.min(line.length - 2, Math.floor(f));
  const [a, b] = [line[i]!, line[i + 1]!];
  return { at: [lerp(a[0], b[0], f - i), lerp(a[1], b[1], f - i)], angle: Math.atan2(b[1] - a[1], b[0] - a[0]) };
}

export interface Foliage {
  /** Straight-edged shapes (stems), and smooth ones (leaves). */
  wood: Pt[][];
  leaves: Pt[][];
}

/** A twig with leaves in uneven pairs and one at the end. */
export function sprig(r: Rng, line: readonly Pt[], pairs: number, leafLen: number, thick = 3, width = 0.46): Foliage {
  const wood = [taper(line, thick, thick, 0.6)];
  const leaves: Pt[][] = [];
  for (let i = 0; i < pairs; i++) {
    for (const side of [-1, 1]) {
      if (i && r.chance(0.08)) continue;
      const t = lerp(0.25, 0.93, (i + r.range(0, 0.6)) / pairs);
      const p = along(line, t);
      const a = p.angle + side * r.range(0.6, 1.15);
      const stalk = polar(p.at, a, leafLen * 0.14);
      wood.push(taper([p.at, polar(p.at, a, leafLen * 0.08), stalk], 1.6, 1.6, 1.2));
      leaves.push(leaf(r, stalk, a + r.bell() * 0.35, leafLen * r.range(0.72, 1.15) * lerp(1.05, 0.8, t), width));
    }
  }
  const tip = along(line, 1);
  leaves.push(leaf(r, tip.at, tip.angle + r.bell() * 0.2, leafLen, width));
  return { wood, leaves };
}

/** A tree's branch: it forks as it goes and every end carries leaves. `depth` 2 is a bough, 3 a small crown. */
export function branch(r: Rng, from: Pt, angle: number, len: number, thick: number, leafLen: number, depth = 2): Foliage {
  const line = stem(from, angle, len, r.range(-28, 28));
  if (!depth) return sprig(r, line, clamp(Math.round(len / (leafLen * 0.62)), 2, 6), leafLen, thick);
  const out: Foliage = { wood: [taper(line, thick * 0.9, thick, thick * 0.45)], leaves: [] };
  const forks = 3 + Math.floor(r() * 2);
  for (let i = 0; i < forks; i++) {
    const p = along(line, lerp(0.35, 1, (i + r() * 0.5) / (forks - 0.5)));
    const side = i % 2 ? 1 : -1;
    const next = branch(r, p.at, p.angle / RAD + side * r.range(18, 52), len * r.range(0.45, 0.68), thick * 0.5, leafLen, depth - 1);
    out.wood.push(...next.wood);
    out.leaves.push(...next.leaves);
  }
  return out;
}

/** Leaves spread like a hand's fingers from one point, for undergrowth. `angle` in degrees is where the middle one points. */
export function palmate(r: Rng, at: Pt, angle: number, len: number, count = 5, width = 0.34): Pt[][] {
  return Array.from({ length: count }, (_, i) => {
    const k = i / (count - 1) - 0.5;
    return leaf(r, at, (angle + k * 210 + r.bell() * 10) * RAD, len * (1 - Math.abs(k) * 0.75) * r.range(0.88, 1.1), width);
  });
}

/** A fern frond along `line`: leaflets in pairs, each cut into teeth, shrinking to the tip. */
export function frond(r: Rng, line: readonly Pt[], reach: number, thick = 4): Foliage {
  const wood = [taper(line, thick, thick, 0.8)];
  const leaves: Pt[][] = [];
  const length = line.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - line[i]![0], p[1] - line[i]![1]), 0);
  const count = clamp(Math.round(length / (reach * 0.27)), 10, 34);
  for (let i = 0; i < count; i++) {
    const t = 0.1 + (i / count) * 0.89;
    const p = along(line, t);
    // Longest a third of the way up.
    const size = reach * Math.min(1, 0.45 + t * 2) * (1 - t) ** 0.72 * r.range(0.9, 1.08) + reach * 0.05;
    for (const side of [-1, 1]) {
      const a = p.angle + side * lerp(1.3, 0.75, t) + r.bell() * 0.08;
      const teeth = clamp(Math.round(size / 8), 2, 10);
      const droop = side * 0.12;
      const spine = (u: number) => polar(p.at, a + droop * u, size * u);
      const edge = (s: number): Pt[] =>
        Array.from({ length: teeth }, (_, k): Pt[] => {
          const u = (k + 0.25) / teeth;
          const half = size * 0.13 * (1 - u) ** 0.65 + 0.8;
          // Teeth lean towards the leaflet's tip.
          return [polar(spine(u), a, 0, s * half * 0.45), polar(spine(Math.min(1, u + 0.72 / teeth)), a, 0, s * half * r.range(0.9, 1.15))];
        }).flat();
      leaves.push([p.at, ...edge(1), spine(1.04), ...edge(-1).reverse()]);
    }
  }
  return { wood, leaves };
}

/** A tuft of grass blades. */
export function grass(r: Rng, at: Pt, h: number, count: number, spread = 0.5): Pt[][] {
  return Array.from({ length: count }, () => {
    const a = -90 + r.bell() * 90 * spread;
    return taper(stem([at[0] + r.bell() * h * 0.2, at[1]], a, h * r.range(0.45, 1), (a + 90) * r.range(0.6, 1.8), 5), 2.6, 2.4, 0.3);
  });
}

/** Paints foliage as at most two paths. `smooth` is false for ferns and other toothed shapes. */
export function paintFoliage(scene: Scene, group: Group, parts: readonly Foliage[], fill: string, wood = fill, smooth = true): void {
  scene.path(group, polygons(parts.flatMap((p) => p.wood), 2), { fill: wood });
  const leaves = parts.flatMap((p) => p.leaves);
  scene.path(group, smooth ? blobs(leaves, 2) : polygons(leaves, 2), { fill });
}
