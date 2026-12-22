/** Night, 23-05: an observatory at work above violet hills, under a big half-lit moon and a sky full of stars. */
import { dots, fbm, foreground, grainFill, H, mist, paintPines, ridge, rng, Scene, sink, stipple, VOID, W, type PineShape } from "../kit/index.ts";
import { paintHill } from "../kit/hill.ts";
import { bigMoon } from "../kit/moon.ts";
import { observatory } from "../kit/observatory.ts";
import { starfield } from "../kit/starfield.ts";

const INK = "#0a0810";
/** Where the greeting stands, kept free of stars that would read as punctuation. */
const GREETING = [[960, 340, 95], [1080, 340, 95], [1200, 340, 95], [1320, 340, 95], [1440, 340, 95]] as const;
const MOON = [704, 288] as const;
const MOON_R = 98;

/** Trees down a slope: x, top, foot. */
function stand(seed: string, spots: readonly (readonly [number, number, number])[]): PineShape[] {
  const r = rng(seed);
  return spots.map(([x, top, foot]) => ({ x, y: foot, h: foot - top, spread: r.range(0.28, 0.36), ragged: r.range(0.1, 0.4), lean: r.bell() * 0.02 }));
}

/** What the app dithers this scene down to. Violet from the land to the horizon. */
export const palette = [
  "#050505", "#0d0a13", "#0e0c1b", "#161229", "#241a3d", "#302048", "#3d2452", // land and upper sky
  "#50294f", "#643363", "#7a3b69", "#93436f", "#a94f78", "#bd5578", "#d76c82", // the climb to magenta
  "#8d6379", "#ff9d45", "#ffde8f", // the dome and its lamplight
  "#ffbfb8", "#ede0ff", // moon and stars
];

export function draw(): Scene {
  const s = new Scene("night");

  s.rect("sky", 0, 0, W, 830, {
    fill: s.vertical(0, 780, [
      [0, "#0e0c1b"], [0.2, "#161229"], [0.4, "#241a3d"], [0.56, "#3d2452"], [0.7, "#643363"], [0.82, "#93436f"], [0.92, "#bd5578"], [1, "#d76c82"],
    ], 14),
  });
  // The Milky Way: nothing but dust, denser along a slanting line and torn by a dark rift.
  const drift = fbm("night/drift", 4, 0.55);
  const way = stipple("night/way", { x0: 780, x1: 2400, y0: 0, y1: 520 }, 7.5, (x, y) => {
    const d = (y - (560 - (x - 780) * 0.42) + 60 * drift(x / 260, 3)) / 105;
    const rift = Math.exp(-(((d - 0.12 - 0.3 * drift(x / 150, 9)) / 0.2) ** 2));
    return Math.max(0, 0.42 * Math.exp(-d * d) * (0.75 + 0.7 * drift(x / 90, y / 60)) * (1 - 0.8 * rift) * Math.min(1, (x - 780) / 500));
  });
  dots(s, "sky", way, "#c79ad6", 1.7, 0.42);
  starfield(s, "sky", {
    count: 520, y1: 570, cool: "#e6d8ff", warm: "#ffdcc8", opacity: 0.85, clear: [[...MOON, MOON_R + 7], ...GREETING],
    bright: [[466, 340, 13], [1600, 214, 15], [1770, 356, 9], [236, 238, 11], [2060, 262, 12], [1040, 178, 9]],
  });
  s.rect("sky", 0, 0, W, 830, { fill: grainFill(s, "#05060f", 0.2, 2) });

  bigMoon(s, "celestial", MOON, MOON_R, { lit: "#ffc0b8", body: "#d1788d", dark: "#1a142b", glow: "#c97aa4" });

  // Far: two bare ranges almost the colour of the sky.
  const far = ridge({ seed: "night/far", rough: 12, scale: 200, crag: 0.4, pts: [[0, 700], [200, 660], [420, 600], [560, 576], [700, 600], [900, 676], [1100, 726], [1400, 716], [1700, 690], [2000, 700], [2400, 660]] });
  paintHill(s, "far", far, { top: "#8a4275", mist: "#d9708a", depth: 140, bottom: 850, veils: 2, grain: 0 });
  const dome = ridge({ seed: "night/dome", rough: 14, scale: 230, crag: 0.3, pts: [[500, 900], [760, 800], [1000, 724], [1240, 664], [1450, 606], [1610, 580], [1790, 610], [2020, 680], [2400, 740]] });
  paintHill(s, "far", dome, { top: "#65345f", mist: "#cb6485", depth: 190, bottom: 1030, cuts: 90, cut: "#ffb3b8" });

  // Mid: wooded hills, the mist between them carrying the last magenta.
  const west = ridge({ seed: "night/west", rough: 16, scale: 260, pts: [[0, 640], [160, 652], [330, 690], [560, 780], [800, 860], [1100, 920], [1500, 990]] });
  paintHill(s, "mid", west, { trees: { h: 15 }, top: "#3c2147", mist: "#a94f78", depth: 220, bottom: 1020, veils: 2, cuts: 80, cut: "#f29bae" });
  mist(s, "mid", [1230, 930], 640, 66, "#e27a92", 0.5);
  const middle = ridge({ seed: "night/middle", rough: 14, scale: 240, pts: [[0, 960], [400, 985], [760, 975], [1000, 935], [1240, 915], [1500, 940], [1800, 990], [2400, 1000]] });
  paintHill(s, "mid", middle, { trees: { h: 24 }, top: "#271734", mist: "#83406a", depth: 200, bottom: 1200, cuts: 100, cut: "#e58aa6" });

  // Left: a long dark slope running down into the valley.
  const bank = ridge({ seed: "night/bank", rough: 14, pts: [[-20, 850], [180, 880], [400, 945], [620, 1025], [840, 1092], [1080, 1160]] });
  foreground(s, "left", bank, { h: 44, spacing: 0.24, gaps: 0.2 }, "#181022", INK, H);

  // Right: the observatory on its knoll, tall pines behind it and a row of them stepping down the hill.
  const hill = ridge({ seed: "night/hill", rough: 9, pts: [[1300, 1190], [1500, 1130], [1690, 1064], [1840, 980], [1950, 890], [2020, 852], [2110, 846], [2210, 844], [2310, 812], [2420, 770]] });
  observatory(s, "right", [2134, 852], 112, { lit: "#8d6379", dark: "#2b1c30", ink: "#120c18", lamp: "#ffdf8e", amber: "#ff9d45" });
  foreground(s, "right", hill, { h: 30, spacing: 0.22, gaps: 0.15 }, "#181022", INK, H);
  paintPines(s, "right", "night/pines", stand("night/pines", [
    [2408, 500, 900], [2328, 590, 900], [2258, 716, 890], [1984, 764, 930], [1908, 846, 990], [1816, 910, 1040], [1730, 960, 1080], [1640, 1010, 1110], [1548, 1050, 1140],
  ]), INK);

  const floor = ridge({ seed: "night/floor", rough: 14, pts: [[0, 1140], [500, 1145], [900, 1140], [1250, 1130], [1700, 1140], [2400, 1130]] });
  foreground(s, "ground", floor, { h: 54, spacing: 0.24, gaps: 0.3 }, "#0d0a13", "#08070b", H, 110);
  sink(s, "ground", VOID, 1150, 1330);
  return s;
}
