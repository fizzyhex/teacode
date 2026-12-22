/** Seeded randomness and smooth noise. Same seed, same picture, on every machine. */

export interface Rng {
  /** 0..1 */
  (): number;
  range(lo: number, hi: number): number;
  chance(p: number): boolean;
  pick<T>(items: readonly T[]): T;
  /** Bell curve around 0, almost always within ±1. */
  bell(): number;
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Name the seed after the thing it draws ("dawn/pine-3"), so adding one shape never reshuffles the others. */
export function rng(seed: string): Rng {
  let a = hash(seed);
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return Object.assign(next, {
    range: (lo: number, hi: number) => lo + (hi - lo) * next(),
    chance: (p: number) => next() < p,
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!,
    bell: () => (next() + next() + next() - 1.5) / 1.5,
  });
}

const smooth = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
export const clamp = (v: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
/** 0 below `a`, 1 above `b`, eased between; `a` may be the larger one. */
export function smoothstep(a: number, b: number, v: number): number {
  const t = clamp((v - a) / (b - a));
  return t * t * (3 - 2 * t);
}

/** Noise over the plane, -1..1, one blob per unit. */
export function noise2(seed: string): (x: number, y: number) => number {
  const base = hash(seed);
  const at = (i: number, j: number) => {
    let h = base ^ Math.imul(i, 374761393) ^ Math.imul(j, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return (((h ^ (h >>> 16)) >>> 0) / 4294967295) * 2 - 1;
  };
  return (x, y) => {
    const i = Math.floor(x);
    const j = Math.floor(y);
    const u = smooth(x - i);
    const v = smooth(y - j);
    return lerp(lerp(at(i, j), at(i + 1, j), u), lerp(at(i, j + 1), at(i + 1, j + 1), u), v);
  };
}

/** Several octaves of noise2: big shapes with ever finer detail on them. Roughly -1..1. */
export function fbm(seed: string, octaves = 4, gain = 0.5): (x: number, y?: number) => number {
  const n = noise2(seed);
  let total = 0;
  for (let o = 0; o < octaves; o++) total += gain ** o;
  return (x, y = 0) => {
    let sum = 0;
    for (let o = 0; o < octaves; o++) sum += gain ** o * n(x * 2 ** o + o * 17.3, y * 2 ** o + o * 9.1);
    return (sum / total) * 1.5;
  };
}
