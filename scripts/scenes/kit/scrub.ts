/** Coastal scrub and garden trees: rounded crowns far off, crowns of blunt sprays close by. */
import type { Pt } from "./path.ts";
import { fbm, lerp, rng, type Rng } from "./random.ts";

/** A lumpy dome standing on the ground, as one smooth shape. */
export function bush(seed: string, x: number, y: number, w: number, h: number): Pt[] {
  const n = fbm(seed, 3, 0.6);
  const steps = 11;
  const pts = Array.from({ length: steps }, (_, i): Pt => {
    const a = Math.PI * (1 - i / (steps - 1));
    const k = 1 + 0.3 * n(i * 0.8, 2);
    return [x + Math.cos(a) * (w / 2) * k, y - Math.sin(a) ** 0.8 * h * k];
  });
  return [...pts, [x + w * 0.3, y + h * 0.35], [x - w * 0.3, y + h * 0.35]];
}

/** Bushes along a line, crowding into thickets and thinning out between them. */
export function scrub(seed: string, crest: (x: number) => number, x0: number, x1: number, size: number, gaps = 0.3): Pt[][] {
  const r = rng(seed);
  const thick = fbm(`${seed}/thick`, 3);
  const out: Pt[][] = [];
  for (let x = x0; x < x1; x += size * r.range(0.35, 0.9)) {
    const t = thick(x / (size * 9));
    if (t < gaps * 2 - 1) continue;
    const s = size * r.range(0.55, 1.25) * lerp(0.75, 1.15, t * 0.5 + 0.5);
    out.push(bush(`${seed}/${out.length}`, x, crest(x) + s * 0.12, s * r.range(1, 1.7), s * r.range(0.5, 0.8)));
  }
  return out;
}

/** A rosette of blunt leaves, seen as one star-like shape. `up` is where it faces, in radians. */
function rosette(r: Rng, at: Pt, up: number, len: number): Pt[] {
  const blades = 6 + Math.floor(r() * 2);
  const out: Pt[] = [];
  const to = (a: number, k: number): Pt => [at[0] + Math.cos(a) * len * k, at[1] + Math.sin(a) * len * k];
  for (let i = 0; i < blades; i++) {
    const a = up + ((i + 0.5) / blades - 0.5) * 4 + r.bell() * 0.12;
    const k = r.range(0.7, 1.05);
    out.push(to(a - 0.3, 0.5), to(a - 0.1, k), to(a + 0.1, k * 0.97));
  }
  out.push(to(up + Math.PI - 0.6, 0.5), to(up + Math.PI + 0.6, 0.5));
  return out;
}

/** A shrub close by: tiers of leafy boughs reaching out and up from a solid heart. Straight-edged shapes. */
export function shrub(seed: string, x: number, y: number, h: number, leafLen: number, wide = 0.8): Pt[][] {
  const r = rng(seed);
  const out: Pt[][] = [];
  const tiers = Math.max(3, Math.round(h / (leafLen * 0.95)));
  const lean = r.bell() * h * 0.12;
  let last = leafLen * 0.3;
  for (let i = 0; i <= tiers; i++) {
    const t = i / tiers; // 0 the tip, 1 the foot
    const yy = y - (h - leafLen) * (1 - t);
    const cx = x + lean * (1 - t);
    // Each side of each tier has its own reach, which is what makes it a wild shrub and not a cone.
    const [l, d] = [h * wide * t ** 0.85 * r.range(0.6, 1.2), h * wide * t ** 0.85 * r.range(0.6, 1.2)];
    out.push([[cx - last * 0.7, yy - h / tiers], [cx + last * 0.7, yy - h / tiers], [cx + d * 0.8, yy + leafLen * 0.3], [cx - l * 0.8, yy + leafLen * 0.3]]);
    last = Math.min(l, d);
    for (const [side, reach] of [[-1, l], [1, d]] as const) {
      const count = Math.max(1, Math.round((reach / leafLen) * 1.3));
      for (let k = 0; k < count; k++) {
        const s = count === 1 ? 1 : 1 - (k / count) * 0.85;
        if (k > 1 && t > 0.5) break; // Further in it would only be lost in the mass.
        const at: Pt = [cx + side * s * reach, yy - s * leafLen * 0.15 + r.bell() * leafLen * 0.3];
        out.push(rosette(r, at, -Math.PI / 2 + side * s * Math.min(0.95, t * 2) + r.bell() * 0.25, leafLen * r.range(0.72, 1.05)));
      }
    }
  }
  return out;
}
