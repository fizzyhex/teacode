/** Coast, 12-17: a golden headland over a teal sea, the sun high beside it. Teal and gold. */
import { engravedCloud } from "../kit/engraved.ts";
import { facet, marks, patch, stack } from "../kit/rock.ts";
import { scrub, shrub } from "../kit/scrub.ts";
import { foam, glints } from "../kit/sea.ts";
import {
  blobs, body, falloff, grainFill, H, lerp, paintRidge, polygons, ridge, rng, Scene, sink, skyline, smoothstep, streaks, sun, through, VOID, W,
  type Group, type Pt,
} from "../kit/index.ts";

const INK = "#070d0f";
/** The horizon. High, because the near land rises over everything below about y 750 while someone writes. */
const SEA = 600;
const SUN: Pt = [694, 236];
const FOAM = "#fbe3b4";

/** What the app may dither with: night-blue to teal, the shaded hill, the lit rock, foam and sun. */
export const palette = [
  "#050505", "#070d0f", "#062029", "#0a3341", "#114858", "#1c5a68", "#2b6d76", "#45868a", "#6fa298", "#dccb9c", "#fbe3b4",
  "#18221f", "#2d3832", "#454a3d", "#5f4a30", "#8a5a30", "#b5743a", "#dd984c", "#f5b868", "#ffd98a", "#2f5a60", "#5a7568", "#8a7f6e", "#c09372",
];

export function draw(): Scene {
  const s = new Scene("coast");

  s.rect("sky", 0, 0, W, SEA + 4, {
    fill: s.vertical(0, SEA, [[0, "#061d27"], [0.28, "#09303d"], [0.56, "#144b59"], [0.76, "#235c66"], [0.87, "#3d787d"], [0.94, "#729c8f"], [0.98, "#a8ae8e"], [1, "#d8c194"]], 14),
  });
  s.rect("sky", 0, 0, 1400, SEA, { fill: s.radial([SUN[0], SUN[1] + 60], 760, falloff("#a9b884", 0.26, 2.2), 460) });
  s.rect("sky", 0, 0, W, SEA, { fill: grainFill(s, "#04141a", 0.2, 2) });
  streaks(s, "sky", "coast/low", [[870, 452, 340, 11], [1680, 498, 420, 12], [2020, 462, 380, 14]], "#5f867f", "#edc58e", 0.6);
  const cloud = { lit: "#f4b678", mid: "#a58a72", shade: "#2c5860", dark: "#8f5a3a", pale: "#c9a47c", from: -1 };
  engravedCloud(s, "sky", "coast/west", { base: [[60, 352], [600, 392]], heads: [[150, 304, 44], [222, 254, 48], [286, 224, 54], [352, 262, 44], [410, 308, 36], [462, 338, 28], [512, 362, 22], [560, 378, 16], [96, 330, 30]] }, { ...cloud, from: 1 });
  engravedCloud(s, "sky", "coast/east", { base: [[1630, 408], [2070, 372]], heads: [[1666, 396, 15], [1708, 380, 21], [1760, 352, 32], [1820, 332, 30], [1868, 292, 42], [1928, 252, 48], [1990, 254, 40], [2040, 292, 32], [2060, 340, 26]] }, cloud);
  engravedCloud(s, "sky", "coast/east2", { base: [[1910, 458], [2400, 408]], heads: [[1940, 442, 20], [1992, 418, 30], [2048, 386, 34], [2102, 344, 42], [2160, 296, 46], [2222, 268, 52], [2282, 296, 44], [2340, 336, 44], [2386, 370, 30]] }, cloud);

  sun(s, "celestial", { at: SUN, r: 50, top: "#ffd98a", foot: "#f9b85c", glow: "#ead9a0", strength: 0.55, reach: 5 });

  // Far: hills across the bay. The nearer cape is dark enough in the middle to carry the greeting.
  const isle = ridge({ seed: "coast/isle", rough: 9, scale: 220, crag: 0.45, pts: [[1340, 612], [1540, 580], [1730, 540], [1880, 516], [2050, 536], [2200, 520], [2400, 488]] });
  paintRidge(s, "far", isle, { top: "#2a5e67", mist: "#7a9f92", depth: 120, bottom: SEA + 2, grain: 0, cuts: 50 });
  const cape = ridge({ seed: "coast/cape", rough: 9, scale: 200, crag: 0.45, pts: [[480, 590], [700, 536], [880, 500], [1040, 492], [1200, 514], [1400, 546], [1600, 582], [1730, 604]] });
  paintRidge(s, "far", cape, { top: "#225058", mist: "#4c7c7d", depth: 130, bottom: SEA + 2, grain: 0, cuts: 60 });
  for (const g of [isle, cape]) s.path("far", body(skyline(g, undefined, g.x0, g.x1, 14), SEA), { fill: grainFill(s, "#04141a", 0.2, 2) });

  sea(s);
  headland(s);
  land(s);
  return s;
}

function sea(s: Scene): void {
  s.rect("mid", 0, SEA, W, 1240 - SEA, { fill: s.vertical(SEA, 1200, [[0, "#38747c"], [0.05, "#225e69"], [0.2, "#194f5b"], [0.55, "#113b46"], [1, "#08191f"]]) });
  // The horizon's bright line dims in the middle, where the greeting may cross it.
  s.rect("mid", 0, SEA - 1, W, 3, { fill: s.linear([600, 0], [1800, 0], [[0, "#f3d9a4", 0.8], [0.35, "#f3d9a4", 0.2], [0.65, "#f3d9a4", 0.2], [1, "#f3d9a4", 0.8]]) });
  const water = { y0: SEA + 4, y1: 1190, x0: 0, x1: W };
  // The middle of the near water stays quiet: the greeting stands there while the land is raised.
  const calm = (x: number, y: number) => 1 - Math.exp(-(((x - 1200) / 330) ** 2)) * smoothstep(860, 790, y);
  s.path("mid", polygons(glints("coast/dark", { ...water, count: 220, thick: 9, len: 300 }), 1), { fill: "#0b2f3a", "fill-opacity": 0.4 });
  s.path("mid", polygons(glints("coast/pale", { ...water, count: 240, thick: 5, len: 230, where: calm }), 1), { fill: "#7fbcb4", "fill-opacity": 0.42 });
  const lane = (x: number, y: number) => {
    const t = (y - SEA) / 420;
    return calm(x, y) * Math.exp(-(((x - lerp(1790, 1560, t)) / lerp(230, 480, t)) ** 2)) * smoothstep(1080, 900, y);
  };
  s.path("mid", polygons(glints("coast/gold", { ...water, count: 290, thick: 8, len: 200, where: lane }), 1), { fill: FOAM, "fill-opacity": 0.85 });
  foam(s, "mid", "coast/breaker", [[1500, 690], [1760, 682], [2090, 692]], 7, FOAM, 0.9);
  foam(s, "mid", "coast/breaker2", [[1800, 736], [2100, 727], [2400, 738]], 8, FOAM, 0.85);
  foam(s, "mid", "coast/breaker3", [[980, 890], [1300, 880], [1700, 892]], 9, FOAM, 0.75);
}

/** All of it stands still while the near land rises, so its best parts lie above y 750. */
function headland(s: Scene): void {
  const shade = (d: Pt[][], fill: string, a: number) => s.path("mid", polygons(d, 2), { fill, "fill-opacity": a });

  // Back slope: in its own shade, falling to the sea.
  const crest: Pt[] = [[-30, 350], [110, 370], [240, 398], [355, 436], [455, 470], [555, 499], [655, 528], [748, 564], [820, 606], [872, 650], [912, 690]];
  const back = patch({ seed: "coast/back", top: crest, foot: [[-30, 720], [260, 700], [480, 690], [650, 692], [750, 700], [850, 704], [944, 704]], splay: 1.35, wander: 0.04, rough: 6 });
  s.path("mid", polygons([back.outline], 2), { fill: s.linear([370, 420], [600, 740], [[0, "#3a4139"], [0.45, "#3f3e33"], [1, "#4f4533"]]) });
  shade(marks(back, "ribs", { count: 34, way: "down", len: [0.3, 0.7], width: [7, 22], where: (u) => smoothstep(0.55, 0.75, u) }), "#1b2726", 0.75);
  shade(marks(back, "lit", { count: 44, way: "down", len: [0.2, 0.5], width: [2, 6], where: (u) => smoothstep(0.55, 0.75, u) }), "#a8794a", 0.6);
  // Strips of dry grass between the thickets, only just in the light.
  const strip = patch({ seed: "coast/strip", rough: 4, top: [[-30, 384], [120, 408], [255, 440], [380, 474]], foot: [[-30, 410], [120, 428], [262, 456], [380, 477]] });
  s.path("mid", polygons([strip.outline], 2), { fill: s.linear([0, 0], [380, 0], [[0, "#8f6438"], [0.6, "#a87340"], [1, "#6b5136"]]) });
  shade(marks(strip, "beds", { count: 14, way: "along", len: [0.1, 0.3], width: [2, 4] }), "#5c4329", 0.8);
  const top = through(crest);
  s.path("mid", blobs(scrub("coast/crest", (x) => top(x) + 5, -30, 760, 29, 0.1), 1), { fill: "#17211f" });
  s.path("mid", blobs(scrub("coast/thicket", (x) => top(x) + 50 + 9 * Math.sin(x / 60), -30, 410, 27, 0.35), 1), { fill: "#1e2925" });

  // The upper meadow, in full sun. Woods stand along its upper edge and shade its lower one.
  const meadow = patch({
    seed: "coast/meadow", rough: 4, wander: 0.03,
    top: [[-30, 428], [130, 450], [270, 482], [405, 513], [550, 546], [675, 572], [756, 590]],
    foot: [[-30, 468], [110, 502], [230, 554], [345, 594], [480, 616], [600, 632], [690, 632]],
  });
  s.path("mid", polygons([meadow.outline], 2), { fill: s.linear([0, 430], [700, 610], [[0, "#b9743a"], [0.35, "#dd964a"], [1, "#f2b562"]]) });
  shade(marks(meadow, "folds", { count: 9, way: "along", len: [0.16, 0.4], width: [7, 17], where: (_, v) => v }), "#b06c33", 0.55);
  shade(marks(meadow, "beds", { count: 40, way: "along", len: [0.05, 0.22], width: [1.5, 3.2] }), "#8a4f28", 0.7);
  shade(marks(meadow, "shine", { count: 24, way: "along", len: [0.08, 0.25], width: [2, 5], where: (_, v) => 1 - v }), "#ffd48a", 0.7);
  const verge = through([[-30, 434], [130, 456], [270, 488], [405, 518], [550, 548]]);
  s.path("mid", blobs(scrub("coast/verge", verge, -30, 530, 22, 0.42), 1), { fill: "#1e2925" });
  s.path("mid", blobs(scrub("coast/lone", (x) => verge(x) + 50 + 12 * Math.sin(x / 40), 60, 530, 13, 0.62), 2), { fill: "#4a3522" });

  // A wooded fold in the shade between the meadows, paler row by row as the haze gathers in it.
  const fold = through([[-30, 480], [110, 512], [210, 552], [310, 588], [400, 604]]);
  ([["#2b3530", 0, 28], ["#364039", 26, 30], ["#434b40", 54, 33], ["#4f5444", 84, 33]] as const).forEach(([c, dy, size], i) => {
    const line = (x: number) => fold(x) + dy;
    const xs = Array.from({ length: 24 }, (_, k): Pt => [lerp(-30, 376, k / 23), line(lerp(-30, 376, k / 23))]);
    s.path("mid", polygons([[...xs, [376, 640], [-30, 640]]], 1), { fill: c });
    s.path("mid", blobs(scrub(`coast/fold/${i}`, line, -30, 376 - i * 36, size, 0), 1), { fill: c });
  });

  // Where the meadow spills over the edge and runs down to the rocks.
  const spill = patch({ seed: "coast/spill", rough: 5, splay: 1.3, top: [[380, 597], [515, 602], [630, 594], [742, 588]], foot: [[600, 746], [680, 742], [770, 726], [856, 704]] });
  s.path("mid", polygons([spill.outline], 2), { fill: s.linear([550, 590], [770, 740], [[0, "#efac56"], [0.55, "#d58d43"], [1, "#a86a36"]]) });
  shade(marks(spill, "gully", { count: 11, way: "down", len: [0.45, 0.85], width: [10, 24], where: (u) => 0.25 + 0.75 * u }), "#7d4d2b", 0.85);
  shade(marks(spill, "crease", { count: 20, way: "down", len: [0.2, 0.5], width: [2, 6] }), "#5a3a25", 0.8);
  shade(marks(spill, "shine", { count: 22, way: "down", len: [0.2, 0.55], width: [3, 8] }), "#fbc673", 0.8);

  // Lower meadow, running out to the near cliff's edge.
  const low = patch({ seed: "coast/low", rough: 4, wander: 0.03, top: [[-30, 600], [110, 594], [235, 589], [345, 584], [445, 602]], foot: [[-30, 800], [90, 800], [190, 790], [310, 760], [480, 700]] });
  s.path("mid", polygons([low.outline], 2), { fill: s.linear([0, 640], [360, 590], [[0, "#a86a35"], [0.45, "#dd984a"], [1, "#f4b866"]]) });
  shade(marks(low, "folds", { count: 9, way: "along", len: [0.2, 0.5], width: [8, 20], where: (_, v) => (v < 0.7 ? 1 : 0) }), "#b8733a", 0.6);
  shade(marks(low, "beds", { count: 34, way: "along", len: [0.08, 0.25], width: [1.5, 3.4], where: (_, v) => (v < 0.8 ? 1 : 0) }), "#8a4f28", 0.7);
  s.path("mid", blobs(scrub("coast/low", () => 602, -30, 200, 26, 0.2), 2), { fill: "#3a4037" });

  // The near cliff: its face turned from the sun.
  const lip: Pt[] = [[150, 642], [235, 612], [312, 594], [380, 586], [435, 594], [470, 622], [512, 636], [542, 668], [602, 702], [662, 748]];
  const cliff = patch({ seed: "coast/cliff", rough: 8, splay: 1.25, wander: 0.05, top: lip, foot: [[250, 780], [345, 784], [420, 782], [490, 778], [555, 772], [615, 764], [678, 752]] });
  s.path("mid", polygons([cliff.outline], 2), { fill: s.linear([350, 590], [540, 780], [[0, "#2a2e29"], [0.6, "#3f382c"], [1, "#5d4730"]]) });
  const r = rng("coast/facets");
  const cut = (n: number, lo: number, hi: number, v1: number) => Array.from({ length: n }, (_, i) => facet(cliff, r, (i + r.range(0.5, 0.95)) / n, r.range(lo, hi), r.range(0, 0.06), r.range(v1, 1)));
  shade(cut(8, 0.05, 0.085, 0.8), "#6e4e30", 0.95);
  shade(cut(9, 0.02, 0.045, 0.5), "#a8713d", 0.95);
  shade(marks(cliff, "shade", { count: 40, way: "down", len: [0.2, 0.6], width: [3, 11] }), "#161f1e", 0.8);
  shade(marks(cliff, "lit", { count: 40, way: "down", len: [0.1, 0.35], width: [2, 4.5] }), "#dc9c55", 0.75);

  const rock = { lit: "#b47b43", shade: "#2b2b26", line: "#1b201d" };
  stack(s, "mid", "coast/r3", [846, 666], [790, 706], [906, 709], rock);
  stack(s, "mid", "coast/r2", [796, 694], [728, 732], [862, 735], rock);
  foam(s, "mid", "coast/f2", [[700, 742], [840, 738], [920, 722], [1010, 728]], 6, FOAM);
  stack(s, "mid", "coast/r1b", [686, 744], [654, 768], [732, 770], rock);
  stack(s, "mid", "coast/r1", [748, 726], [696, 772], [822, 774], rock);
  foam(s, "mid", "coast/f1", [[520, 792], [680, 780], [820, 782], [1040, 790]], 8, FOAM);

  // The hillside between the cliff and the land we stand on: seen only before that land rises.
  const flank = through([[-30, 742], [90, 752], [200, 786], [320, 836], [440, 896], [560, 946], [700, 996], [860, 1050], [1000, 1110]]);
  const row = (dy: number) => Array.from({ length: 36 }, (_, i): Pt => [lerp(-30, 1000, i / 35), flank(lerp(-30, 1000, i / 35)) + dy]);
  s.path("mid", polygons([[...row(0), [1000, 1240], [-30, 1240]]], 1), { fill: s.linear([200, 760], [60, 1060], [[0, "#2a342e"], [1, "#0f1716"]]) });
  s.path("mid", blobs(scrub("coast/flank", flank, -30, 960, 38, 0.05), 1), { fill: "#29332d" });
  s.path("mid", blobs(scrub("coast/flank2", (x) => flank(x) + 76, -30, 760, 48, 0.15), 1), { fill: "#1a2320" });
}

/** The near land: one dark bank from edge to edge, lowest in the middle. The words are written on it. */
function land(s: Scene): void {
  const plot = (group: Group, name: string, pts: Pt[], tall: (x: number) => number, apart = 1) => {
    const line = through(pts);
    const [x0, x1] = [pts[0]![0], pts[pts.length - 1]![0]];
    const edge = Array.from({ length: 40 }, (_, i): Pt => [lerp(x0, x1, i / 39), line(lerp(x0, x1, i / 39))]);
    s.path(group, polygons([[...edge, [x1, H], [x0, H]]], 1), { fill: INK });
    const r = rng(`coast/${name}`);
    const shrubs: Pt[][] = [];
    for (let x = x0 + 40, i = 0; x < x1 - 20; i++) {
      const h = tall(x) * r.range(0.55, 1.25);
      shrubs.push(...shrub(`coast/${name}/${i}`, x, line(x) + h * 0.12, h, 15 + h * 0.11));
      x += h * apart * r.range(0.7, 1.3);
    }
    s.path(group, polygons(shrubs, 1), { fill: INK });
    s.path(group, polygons(scrub(`coast/${name}/low`, (x) => line(x) + 3, x0, x1, 24, 0), 1), { fill: INK });
  };
  plot("left", "west", [[-30, 1026], [120, 1046], [300, 1080], [500, 1110], [700, 1130], [900, 1146], [1060, 1180], [1200, 1290]], (x) => lerp(128, 44, smoothstep(0, 900, x)));
  plot("right", "bank", [[1240, 1290], [1380, 1190], [1540, 1146], [1760, 1124], [1960, 1094], [2160, 1054], [2430, 1000]], (x) => lerp(42, 128, smoothstep(1500, 2400, x)));
  plot("ground", "floor", [[-20, 1166], [600, 1158], [980, 1146], [1240, 1142], [1500, 1150], [2420, 1162]], () => 38, 2.4);
  sink(s, "ground", VOID, 1170, 1320);
}
