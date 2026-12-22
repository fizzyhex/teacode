/** A small observatory at work: ribbed dome, the slit open on a lit room, one window burning. */
import { mix } from "./colour.ts";
import { openLines, polygons, taper, type Pt } from "./path.ts";
import { falloff, type Group, type Scene } from "./scene.ts";
import { grainFill } from "./stipple.ts";

export interface ObservatoryPaint {
  /** Metal and stone where the sky lights them, and in shade. */
  lit: string;
  dark: string;
  ink: string;
  /** Lamplight, its heart and its edge. */
  lamp: string;
  amber: string;
}

/** `at` is the middle of the wall's foot, `r` the dome's radius. */
export function observatory(scene: Scene, group: Group, at: Pt, r: number, p: ObservatoryPaint): void {
  const [cx, foot] = at;
  const wall = r * 0.66;
  const base = foot - wall;
  const rad = (d: number) => (d * Math.PI) / 180;
  /** A point on the dome: `lon` -90 left edge, 0 facing us, 90 right edge; `up` 0 the base, 90 the crown. */
  const on = (lon: number, up: number, k = 1): Pt => [cx + r * k * Math.sin(rad(lon)) * Math.cos(rad(up)), base - r * 0.98 * k * Math.sin(rad(up))];
  const meridian = (lon: number, a = 0, b = 90, k = 1): Pt[] => Array.from({ length: 15 }, (_, i) => on(lon, a + ((b - a) * i) / 14, k));
  const gore = (l0: number, l1: number, a = 0, b = 90, k = 1): Pt[] => [...meridian(l0, a, b, k), ...meridian(l1, a, b, k).reverse()];

  // Lamplight spilling into the air in front of the slit.
  const spill: Pt = [cx - r * 0.72, base - r * 0.55];
  scene.add(group, `<circle cx="${spill[0]}" cy="${spill[1]}" r="${r * 1.7}" fill="${scene.radial(spill, r * 1.7, falloff(p.amber, 0.34, 2.2))}"/>`);

  const across = (a: number) => scene.linear([cx - r * a, 0], [cx + r * a, 0], [[0, mix(p.dark, p.lit, 0.55)], [0.2, p.dark], [0.42, mix(p.dark, p.lit, 0.5)], [0.62, mix(p.dark, p.lit, 0.9)], [0.82, mix(p.dark, p.lit, 0.45)], [1, p.dark]]);
  scene.path(group, polygons([gore(-90, 90)]), { fill: across(1) });
  scene.path(group, openLines([-8, 12, 31, 49, 66, 80].map((l) => meridian(l, 0, 84)), 10), { stroke: p.ink, "stroke-opacity": 0.55, "stroke-width": 2.6, fill: "none" });
  scene.path(group, openLines([-5.5, 14.5, 33.5, 51, 67.6].map((l) => meridian(l, 0, 82)), 10), { stroke: p.lit, "stroke-opacity": 0.45, "stroke-width": 1.8, fill: "none" });

  // The slit: a lit gore, the far wall's ribs inside it, and its two raised rails.
  const lamp = scene.linear([cx - r * 0.7, base], [cx - r * 0.1, base - r], [[0, p.lamp], [0.45, mix(p.lamp, p.amber, 0.35)], [1, mix(p.amber, p.dark, 0.35)]]);
  scene.path(group, polygons([gore(-72, -27, 3, 88)]), { fill: lamp });
  scene.path(group, openLines([meridian(-58, 4, 84), meridian(-43, 4, 84)], 10), { stroke: mix(p.amber, p.dark, 0.35), "stroke-opacity": 0.6, "stroke-width": 2.2, fill: "none" });
  scene.path(group, polygons([gore(-29, -20, 0, 90, 1.03), gore(-78, -71, 0, 90, 1.02)]), { fill: p.ink });
  scene.path(group, polygons([gore(-20, -17.5, 0, 88, 1.03)]), { fill: p.lit, "fill-opacity": 0.55 });
  // Where the shutter has slid over the crown: a thin raised rail following the curve.
  const rail = taper(Array.from({ length: 15 }, (_, i): Pt => {
    const a = rad(112 - (50 * i) / 14);
    return [cx + Math.cos(a) * r * 1.02, base - Math.sin(a) * r * 1.0];
  }), r * 0.075, r * 0.02, r * 0.05);
  scene.path(group, polygons([rail]), { fill: p.ink });

  // Wall, windows, cornice.
  const box = (x: number, y: number, w: number, h: number): Pt[] => [[cx + x * r, y], [cx + (x + w) * r, y], [cx + (x + w) * r, y + h], [cx + x * r, y + h]];
  scene.path(group, polygons([box(-0.97, base, 1.94, wall * 1.4)]), { fill: across(0.97) });
  scene.path(group, polygons([box(-0.97, base, 1.94, r * 0.16)]), { fill: p.ink, "fill-opacity": 0.5 });
  scene.path(group, polygons([-0.72, 0.34, 0.68].map((x, i) => box(x, base + r * 0.25, [0.13, 0.15, 0.1][i]!, r * 0.26))), { fill: p.ink, "fill-opacity": 0.9 });
  const win: Pt = [cx - r * 0.13, base + r * 0.38];
  scene.add(group, `<circle cx="${win[0]}" cy="${win[1]}" r="${r * 0.62}" fill="${scene.radial(win, r * 0.62, falloff(p.amber, 0.5, 2))}"/>`);
  scene.path(group, polygons([box(-0.23, base + r * 0.21, 0.2, r * 0.34)]), { fill: p.ink });
  scene.path(group, polygons([box(-0.205, base + r * 0.235, 0.068, r * 0.13), box(-0.122, base + r * 0.235, 0.068, r * 0.13), box(-0.205, base + r * 0.38, 0.068, r * 0.145), box(-0.122, base + r * 0.38, 0.068, r * 0.145)]), { fill: p.lamp });
  scene.path(group, polygons([box(-1.08, base - r * 0.04, 2.16, r * 0.11)]), { fill: across(1.08) });
  scene.path(group, polygons([box(-1.08, base - r * 0.045, 2.16, r * 0.024)]), { fill: mix(p.lit, "#ffffff", 0.12), "fill-opacity": 0.7 });
  scene.path(group, polygons([box(-1.08, base + r * 0.05, 2.16, r * 0.03)]), { fill: p.ink, "fill-opacity": 0.8 });
  scene.path(group, polygons([gore(-14, 90), box(-0.97, base, 1.94, wall)]), { fill: grainFill(scene, "#05060f", 0.24, 2) });
}
