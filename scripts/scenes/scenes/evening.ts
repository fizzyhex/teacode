/** Evening, 17-20: the sun goes down behind the hills and a town lights its windows. Orange to near-black. */
import { course, marks, patch } from "../kit/rock.ts";
import { bush, scrub } from "../kit/scrub.ts";
import { chimney, cypress, townRow } from "../kit/town.ts";
import {
  blobs, body, falloff, grainFill, H, leaf, lerp, paintRidge, polygons, ridge, rng, Scene, sink, skyline, smoothstep, streaks, sun, taper, through, VOID, W,
  type Group, type Pt, type Rng,
} from "../kit/index.ts";

const INK = "#0b0809";
const LAMP = "#ffbe45";
const SUN: Pt = [1612, 500];
const GRAIN = ["#1a0705", 0.22, 2] as const;

/** What the app may dither with: aubergine to orange for the sky, browns for the town, lamps and sun. */
export const palette = [
  "#050505", "#0b0809", "#170d0f", "#211216", "#32191b", "#48201e", "#5f2820", "#762e22", "#8f3623", "#a53e25", "#bb4727", "#d05429",
  "#e2652e", "#f27a38", "#ff9446", "#ffb05a", "#ffcb72", "#ffbe45", "#2b1413", "#3b1b18", "#84392c", "#a94b30",
];

export function draw(): Scene {
  const s = new Scene("evening");

  s.rect("sky", 0, 0, W, 620, {
    fill: s.vertical(0, 610, [[0, "#1d1115"], [0.2, "#32191b"], [0.4, "#5d2720"], [0.58, "#8f3623"], [0.74, "#a43d24"], [0.84, "#ba4825"], [0.93, "#dc5a28"], [1, "#f57a34"]], 14),
  });
  s.rect("sky", 800, 130, 1600, 490, { fill: s.radial([SUN[0], SUN[1] + 60], 760, falloff("#ff8a3a", 0.55, 2), 400) });
  streaks(s, "sky", "evening/high", [[1960, 236, 560, 20], [2120, 300, 380, 14], [1800, 268, 240, 9]], "#7d3325", "#e8683a", 0.6);
  streaks(s, "sky", "evening/low", [[1860, 398, 520, 17], [1180, 420, 420, 11], [620, 372, 480, 14], [2160, 440, 340, 12]], "#a94427", "#ff8b48", 0.55);
  s.rect("sky", 0, 0, W, 600, { fill: grainFill(s, ...GRAIN) });
  sun(s, "celestial", { at: SUN, r: 76, top: "#ffd577", foot: "#ff9a45", glow: "#ff8f3e", strength: 0.65, reach: 4.2 });

  // Far: bare hills in the last light.
  const hills = [
    { g: ridge({ seed: "evening/back", rough: 10, scale: 220, crag: 0.45, pts: [[560, 580], [900, 536], [1150, 512], [1350, 516], [1580, 534], [1800, 512], [2050, 526], [2400, 478]] }), top: "#a5432a", mist: "#d8602f", depth: 120, bottom: 640 },
    { g: ridge({ seed: "evening/big", rough: 12, scale: 260, crag: 0.45, pts: [[0, 462], [170, 440], [380, 404], [560, 424], [760, 470], [980, 520], [1220, 566], [1500, 604], [1700, 640]] }), top: "#80352a", mist: "#c4522c", depth: 170, bottom: 690 },
    { g: ridge({ seed: "evening/near", rough: 12, scale: 200, pts: [[700, 640], [1000, 596], [1240, 574], [1500, 590], [1760, 566], [2000, 584], [2200, 560], [2400, 540]] }), top: "#6d2d25", mist: "#a94529", depth: 130, bottom: 720 },
    { g: ridge({ seed: "evening/spur", rough: 12, scale: 180, pts: [[0, 512], [200, 526], [420, 552], [640, 586], [900, 622], [1200, 650], [1500, 690]] }), top: "#5a2722", mist: "#8f3d28", depth: 140, bottom: 740 },
  ];
  hills.forEach(({ g, ...p }, i) => {
    paintRidge(s, "far", g, { ...p, grain: 0, cuts: 60, trees: i < 2 ? undefined : { h: 9, spacing: 0.7, gaps: 0.6 } });
    s.path("far", body(skyline(g, undefined, g.x0, g.x1, 14), p.bottom), { fill: grainFill(s, ...GRAIN) });
  });

  town(s);
  land(s);
  return s;
}

/** The town climbs both sides of the valley. Its lamps leave the middle to the greeting. */
function town(s: Scene): void {
  const aside = (x: number) => smoothstep(330, 620, Math.abs(x - 1200));
  const rows: { pts: Pt[]; size: number; wall: string; roof: string; tree: string; bottom: number; lit: (x: number) => number }[] = [
    { pts: [[0, 588], [300, 600], [600, 626], [900, 656], [1200, 668], [1500, 652], [1800, 630], [2100, 618], [2400, 606]], size: 30, wall: "#5c2820", roof: "#76332a", tree: "#46201c", bottom: 730, lit: (x) => 0.55 * aside(x) },
    { pts: [[0, 632], [300, 648], [620, 676], [900, 704], [1200, 716], [1500, 700], [1800, 676], [2100, 662], [2400, 650]], size: 46, wall: "#482019", roof: "#632a21", tree: "#321817", bottom: 840, lit: (x) => 0.85 * aside(x) },
    { pts: [[0, 700], [300, 716], [620, 742], [900, 778], [1200, 790], [1500, 774], [1800, 738], [2100, 724], [2400, 712]], size: 62, wall: "#371816", roof: "#50231d", tree: "#231212", bottom: 930, lit: () => 0.85 },
    { pts: [[0, 800], [400, 826], [800, 860], [1200, 872], [1600, 856], [2000, 830], [2400, 814]], size: 84, wall: "#271213", roof: "#3b1b18", tree: "#180d0f", bottom: 1040, lit: () => 0.75 },
    { pts: [[0, 936], [400, 956], [800, 986], [1200, 1000], [1600, 984], [2000, 958], [2400, 946]], size: 112, wall: "#1b0e0f", roof: "#291414", tree: "#110a0b", bottom: 1240, lit: () => 0.6 },
  ];
  rows.forEach(({ pts, size, bottom, lit, ...paint }, i) => {
    townRow(s, "mid", { seed: `evening/row${i}`, crest: through(pts), x0: -20, x1: W + 20, size, bottom, lit }, { ...paint, lamp: i ? LAMP : "#ffa03e" });
    if (i === 1) s.path("mid", polygons([...cypress("evening/c1", 338, 724, 226), ...cypress("evening/c2", 402, 728, 168), ...cypress("evening/c3", 1838, 734, 150), ...cypress("evening/c4", 786, 742, 118)], 2), { fill: "#1c0f10" });
  });
}

/** The near land: garden and roofs, one dark shape from edge to edge. The words are written on it. */
function land(s: Scene): void {
  const ground = (group: Group, name: string, pts: Pt[], size: (x: number) => number) => {
    const line = through(pts);
    const [x0, x1] = [pts[0]![0], pts[pts.length - 1]![0]];
    const edge = Array.from({ length: 40 }, (_, i): Pt => [lerp(x0, x1, i / 39), line(lerp(x0, x1, i / 39))]);
    s.path(group, polygons([[...edge, [x1, H], [x0, H]]], 1), { fill: INK });
    const r = rng(`evening/${name}`);
    const crowns: Pt[][] = [];
    for (let x = x0 + 10; x < x1; ) {
      const h = size(x) * r.range(0.45, 1.2);
      crowns.push(bush(`evening/${name}/${crowns.length}`, x, line(x) + h * 0.1, h * r.range(1.1, 1.8), h));
      x += h * r.range(0.5, 1.1);
    }
    s.path(group, blobs(crowns, 1), { fill: INK });
  };
  ground("left", "garden", [[-30, 1022], [140, 1044], [330, 1080], [540, 1112], [760, 1134], [960, 1152], [1120, 1200], [1220, 1300]], (x) => lerp(74, 34, smoothstep(0, 900, x)));
  tree(s);
  ground("right", "yard", [[1260, 1300], [1400, 1190], [1560, 1146], [1760, 1112], [1960, 1086], [2160, 1060], [2430, 1050]], () => 40);
  houses(s);
  ground("ground", "floor", [[-20, 1160], [600, 1156], [980, 1144], [1240, 1140], [1500, 1148], [2420, 1160]], () => 32);
  sink(s, "ground", VOID, 1170, 1320);
}

/** Leaves in pairs along a hanging twig, one at its tip. */
function twig(r: Rng, from: Pt, angle: number, len: number, pairs: number, size: number, out: { wood: Pt[][]; leaves: Pt[][] }): void {
  const bend = r.range(10, 40) * (Math.cos((angle * Math.PI) / 180) > 0 ? 1 : -1);
  const line: Pt[] = [from];
  for (let i = 0; i < 6; i++) {
    const a = ((angle + (bend * i) / 6) * Math.PI) / 180;
    line.push([line[i]![0] + (Math.cos(a) * len) / 6, line[i]![1] + (Math.sin(a) * len) / 6]);
  }
  out.wood.push(taper(line, 5, 6, 1.6));
  const heading = (i: number) => Math.atan2(line[i]![1] - line[i - 1]![1], line[i]![0] - line[i - 1]![0]);
  for (let k = 0; k < pairs; k++) {
    const i = Math.min(6, 2 + Math.round((k / pairs) * 5));
    for (const side of [-1, 1]) {
      if (r.chance(0.1)) continue;
      const a = heading(i) + side * r.range(0.65, 1.15);
      const stalk: Pt = [line[i]![0] + Math.cos(a) * size * 0.16, line[i]![1] + Math.sin(a) * size * 0.16];
      out.wood.push(taper([line[i]!, [(line[i]![0] + stalk[0]) / 2, (line[i]![1] + stalk[1]) / 2], stalk], 3, 3, 2.4));
      out.leaves.push(leaf(r, stalk, a + r.bell() * 0.3, size * r.range(0.75, 1.1), 0.54));
    }
  }
  out.leaves.push(leaf(r, line[6]!, heading(6) + r.bell() * 0.2, size * r.range(0.95, 1.2), 0.5));
}

/** The tree at the left edge. It is drawn standing low, because the land lifts it by a quarter of the pane. */
function tree(s: Scene): void {
  const r = rng("evening/tree");
  const out = { wood: [] as Pt[][], leaves: [] as Pt[][] };
  const limb = (pts: Pt[], thick: number, end = 5) => {
    const line = limbLine(pts);
    out.wood.push(taper(line, thick * 0.9, thick, end));
    return line;
  };
  limb([[-14, 1120], [-8, 960], [4, 820], [40, 740], [96, 672]], 62, 34);
  const main = limb([[40, 745], [96, 672], [232, 566], [400, 484], [512, 452], [600, 462], [668, 492]], 32);
  const up = limb([[60, 720], [104, 610], [150, 480], [250, 380], [340, 330]], 26);
  const high = limb([[392, 488], [470, 420], [590, 384], [700, 400], [772, 430]], 13);
  const back = limb([[10, 800], [20, 640], [40, 480], [110, 360]], 26);
  const at = (line: Pt[], t: number) => line[Math.round(t * (line.length - 1))]!;
  // Where a twig leaves its limb, which way it heads, how long it is and how many pairs of leaves it bears.
  const twigs: [Pt, number, number, number][] = [
    [at(main, 1), 38, 90, 3], [at(main, 0.86), 62, 100, 3], [at(main, 0.86), -40, 70, 2], [at(main, 0.72), 70, 96, 3], [at(main, 0.66), -62, 90, 3], [at(main, 0.52), 58, 120, 3],
    [at(main, 0.5), -70, 90, 3], [at(main, 0.36), 44, 130, 4], [at(main, 0.34), -80, 80, 3], [at(main, 0.2), 34, 140, 4], [at(main, 0.05), 48, 120, 4], [at(main, 0.12), -30, 90, 3],
    [at(high, 1), 30, 90, 3], [at(high, 0.82), 66, 84, 3], [at(high, 0.78), -36, 70, 2], [at(high, 0.55), 72, 76, 2], [at(high, 0.5), -60, 90, 3], [at(high, 0.25), -78, 90, 3],
    [at(up, 1), -10, 110, 4], [at(up, 1), -70, 90, 3], [at(up, 0.85), 40, 110, 3], [at(up, 0.72), -20, 120, 4], [at(up, 0.6), 30, 100, 3], [at(up, 0.55), -120, 90, 3], [at(up, 0.42), -5, 110, 3], [at(up, 0.35), 200, 80, 3], [at(up, 0.8), -100, 100, 3],
    [at(back, 1), -30, 110, 4], [at(back, 1), -95, 100, 3], [at(back, 0.85), 20, 110, 3], [at(back, 0.7), 10, 90, 3], [at(back, 0.55), 200, 80, 3], [at(back, 0.5), 20, 80, 3], [at(back, 0.4), 160, 60, 2],
  ];
  // The crown closes up towards the edge of the picture, where no sky comes through.
  for (let i = 0; i < 34; i++) {
    const [a, k] = [r.range(0, 360), r() ** 0.6];
    twigs.push([[52 + Math.cos(a) * 120 * k, 470 + Math.sin(a) * 150 * k], r.range(-160, 40), r.range(60, 100), 3]);
  }
  for (const [from, angle, len, pairs] of twigs) twig(r, from, angle + r.bell() * 8, len, pairs, r.range(46, 58), out);
  s.path("left", polygons(out.wood, 1), { fill: INK });
  s.path("left", blobs(out.leaves, 1), { fill: INK });
}

/** A smooth line through limb points, close enough for a brush mark. */
function limbLine(pts: readonly Pt[]): Pt[] {
  const at = course(pts);
  return Array.from({ length: 22 }, (_, i) => at(i / 21));
}

/** Roofs stepping up to the right edge; the last house has someone home. */
function houses(s: Scene): void {
  const part = (d: Pt[][], fill: string) => s.path("right", polygons(d, 2), { fill });
  const [wall, tile, course, rim] = ["#0e090a", "#22110f", "#5a2719", "#9a4323"];
  /** A pitched roof seen from the side: a slab with rows of tiles catching the last light. */
  const roof = (seed: string, top: [Pt, Pt], foot: [Pt, Pt], rows: number) => {
    const p = patch({ seed, top, foot, rough: 1.5, wander: 0 });
    part([p.outline], tile);
    part(marks(p, "tiles", { count: rows, way: "along", len: [0.12, 0.4], width: [2.5, 5], where: (_, v) => (v > 0.12 && v < 0.94 ? 1 : 0) }), course);
    part([taper(Array.from({ length: 14 }, (_, i) => p.at(i / 13, 0.01)), 3.5, 2, 3)], rim);
  };

  // Low hipped house.
  part([...chimney(1716, 1046, 19, 30, 2), ...chimney(1784, 1044, 19, 34, 2)], wall);
  part([[[1590, 1098], [1668, 1044], [1812, 1040], [1880, 1088], [1880, 1240], [1614, 1240], [1614, 1100]]], wall);
  // Long roof running down from the tall house.
  part([...chimney(1972, 984, 46, 58, 2), ...chimney(2052, 950, 30, 84, 1), ...chimney(1876, 1020, 11, 22, 1), ...chimney(1900, 1012, 11, 26, 1)], wall);
  part([[[1838, 1040], [2130, 930], [2130, 1240], [1838, 1240]]], wall);
  roof("evening/long", [[1822, 1036], [2130, 906]], [[1846, 1050], [2130, 962]], 26);
  // The tall house.
  part([...chimney(2176, 818, 50, 70, 2), ...chimney(2262, 782, 36, 84, 1), ...chimney(2346, 750, 38, 112, 1)], wall);
  part([[[2114, 846], [2430, 740], [2430, H], [2114, H]]], wall);
  roof("evening/tall", [[2086, 850], [2430, 706]], [[2106, 866], [2430, 774]], 34);
  part([[[2078, 846], [2092, 842], [2118, 868], [2114, 880], [2100, 874]]], wall);

  // The lit window, high in the wall so that it stays clear of the words.
  const [x, y, w, h] = [2184, 912, 62, 88];
  s.rect("right", x - 130, y - 110, w + 260, h + 220, { fill: s.radial([x + w / 2, y + h / 2], 130, falloff("#ff9a35", 0.34, 1.8)) });
  part([[[x - 5, y - 5], [x + w + 5, y - 5], [x + w + 5, y + h + 8], [x - 5, y + h + 8]]], "#1d0f0c");
  const pane = s.linear([x, y], [x, y + h], [[0, "#ffb43c"], [1, "#ff8f2a"]]);
  const [pw, ph] = [w / 2 - 4, h / 2 - 4];
  for (const [i, j] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) s.rect("right", x + i * (pw + 8), y + j * (ph + 8), pw, ph, { fill: pane });
  s.path("right", polygons(scrub("evening/hedge", () => 1082, 1860, 2430, 40, 0), 1), { fill: INK });
}
