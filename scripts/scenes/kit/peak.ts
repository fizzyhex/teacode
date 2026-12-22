/**
 * Snowy peaks in the last light. The skyline and the spurs running down from it are drawn by hand;
 * each spur gets streaks of lit snow on the side facing the light and of shadow on the other.
 */
import { mix } from "./colour.ts";
import { polygons, type Pt } from "./path.ts";
import { clamp, fbm, lerp, rng } from "./random.ts";
import type { Group, Scene, Stop } from "./scene.ts";

export interface Spur {
  /** From the crest down towards the viewer. */
  pts: readonly Pt[];
  /** How far the lit streaks reach at the top of the spur and at its foot. None for a spur the light never reaches. */
  lit?: readonly [number, number];
  /** The same for the shadow side; none if left out. */
  dark?: readonly [number, number];
  /** Fall line of the lit side in degrees from straight down, at the top and at the foot. */
  fall?: readonly [number, number];
}

export interface PeakPaint {
  /** Rock in shade at the summit, and the haze its foot dissolves into. */
  rock: string;
  haze: string;
  /** Snow facing the light, at the summit and near the haze. */
  glow: string;
  ember: string;
  /** Snow in shade, and the darkest rock. */
  snow: string;
  deep: string;
  /** Heights where the haze has taken over, and where the body ends. */
  fade: number;
  bottom: number;
  /** -1 light from the left, 1 from the right. */
  from: -1 | 1;
}

/** Evenly spaced points along a line, roughened a little like broken rock. */
function broken(seed: string, pts: readonly Pt[], step: number, rough: number): Pt[] {
  const n = fbm(seed, 3, 0.6);
  const out: Pt[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const [a, b] = [pts[i]!, pts[i + 1]!];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.round(len / step));
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      const j = k ? rough * n(i * 3.1 + t * (len / 26)) : 0;
      out.push([lerp(a[0], b[0], t) - ((b[1] - a[1]) / len) * j, lerp(a[1], b[1], t) + ((b[0] - a[0]) / len) * j]);
    }
  }
  out.push(pts[pts.length - 1]!);
  return out;
}

export function paintPeak(scene: Scene, group: Group, seed: string, crest: readonly Pt[], spurs: readonly Spur[], p: PeakPaint): void {
  const top = broken(`${seed}/crest`, crest, 9, 5);
  const summit = Math.min(...crest.map((c) => c[1]));
  const down = (stops: readonly Stop[]) => scene.linear([0, summit], [0, p.fade], stops);
  const [first, last] = [top[0]!, top[top.length - 1]!];
  scene.path(group, polygons([[...top, [last[0], p.bottom], [first[0], p.bottom]]]), {
    fill: down([[0, p.rock], [0.35, mix(p.rock, p.haze, 0.18)], [0.7, mix(p.rock, p.haze, 0.6)], [1, p.haze]]),
  });
  /** Height of the skyline, so that no streak pokes out of it. */
  const sky = (x: number) => {
    const i = top.findIndex((q) => q[0] > x);
    if (i <= 0) return i ? last[1] : first[1];
    const [a, b] = [top[i - 1]!, top[i]!];
    return lerp(a[1], b[1], (x - a[0]) / (b[0] - a[0] || 1));
  };

  /** A streak from the spur down the fall line: broad where it starts, forked and pointed at its end. */
  const streak = (r: ReturnType<typeof rng>, at: Pt, angle: number, len: number, wide: number, next?: Pt): Pt[] => {
    const bend = r.bell() * 0.35;
    const steps = Math.max(3, Math.round(len / 17));
    const [l, m]: [Pt[], Pt[]] = [[], []];
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const a = angle + bend * t;
      const x = at[0] + Math.sin(a) * len * t;
      const y = at[1] + Math.cos(a) * len * t;
      const half = wide * (1 - t) ** 0.75 * (i ? r.range(0.55, 1.25) : 0.9);
      const [nx, ny] = [Math.cos(a) * half, -Math.sin(a) * half];
      const inside = (q: Pt): Pt => [q[0], Math.max(q[1], sky(q[0]) + 1)];
      l.push(inside([x - nx, y - ny]));
      m.push(inside([x + nx, y + ny]));
    }
    // Streaks that hang off a spur share its line exactly, which keeps the spur one clean edge.
    if (next) {
      const flip = (next[0] - at[0]) * Math.cos(angle) - (next[1] - at[1]) * Math.sin(angle) < 0;
      [l[0], m[0]] = flip ? [next, at] : [at, next];
    }
    // Always wound the same way, or overlapping streaks would cut holes in each other.
    const ring = [...l, ...m.reverse()];
    const area = ring.reduce((s, q, i) => s + q[0] * ring[(i + 1) % ring.length]![1] - q[1] * ring[(i + 1) % ring.length]![0], 0);
    return area < 0 ? ring.reverse() : ring;
  };

  const lit: Pt[][] = [];
  const ribs: Pt[][] = [];
  const dark: Pt[][] = [];
  const pale: Pt[][] = [];
  spurs.forEach((s, k) => {
    const r = rng(`${seed}/spur${k}`);
    const reach = fbm(`${seed}/reach${k}`, 3, 0.6);
    const line = broken(`${seed}/line${k}`, s.pts, 8, 7);
    const [f0, f1] = s.fall ?? [48, 24];
    line.forEach((at, i) => {
      const t = i / (line.length - 1);
      const angle = (lerp(f0, f1, t) * Math.PI) / 180;
      // Long tongues between short ones: gullies hold the snow, ribs shed it.
      const long = clamp(0.62 + 0.75 * reach(i / 3.2), 0.12, 1.25);
      const next = line[i + 1];
      if (s.lit) {
        const len = lerp(s.lit[0], s.lit[1], t) * long;
        lit.push(streak(r, at, p.from * angle, len, r.range(5, 8.5), next));
        if (i > 1 && r.chance(0.5)) {
          const d = len * r.range(0.1, 0.5);
          const a = p.from * (angle + r.bell() * 0.12);
          ribs.push(streak(r, [at[0] + Math.sin(a) * d, at[1] + Math.cos(a) * d], a, len * r.range(0.3, 0.6), r.range(1.8, 4)));
        }
      }
      if (s.dark) {
        const wide = lerp(s.dark[0], s.dark[1], t);
        dark.push(streak(r, at, -p.from * angle * r.range(0.7, 1.05), wide * clamp(0.6 + 0.8 * reach(i / 3.2, 7), 0.15, 1.2), r.range(4, 8), next));
        if (r.chance(0.4)) {
          const a = -p.from * angle * r.range(0.8, 1.1);
          const d = wide * r.range(0.15, 0.7);
          pale.push(streak(r, [at[0] + Math.sin(a) * d, at[1] + Math.cos(a) * d], a, wide * r.range(0.25, 0.6), r.range(1.5, 3.4)));
        }
      }
    });
  });
  const shadow = down([[0, p.deep], [0.5, p.deep, 0.75], [0.95, p.deep, 0]]);
  scene.path(group, polygons(dark, 2), { fill: shadow });
  scene.path(group, polygons(pale, 2), { fill: down([[0, p.snow, 0.9], [0.5, p.snow, 0.6], [0.95, p.snow, 0]]) });
  scene.path(group, polygons(lit, 2), { fill: down([[0, p.glow], [0.3, mix(p.glow, p.ember, 0.35)], [0.62, p.ember, 0.9], [0.95, p.ember, 0]]) });
  scene.path(group, polygons(ribs, 2), { fill: down([[0, p.rock, 0.85], [0.6, p.rock, 0.6], [0.95, p.rock, 0]]) });
}
