/** Dusk, 20-23: the last light on a high peak, a young moon, pink cloud over blue hills. */
import { foreground, grainFill, H, mist, paintPines, ridge, rng, Scene, sink, streaks, VOID, W, type PineShape } from "../kit/index.ts";
import { paintBank } from "../kit/bank.ts";
import { paintHill } from "../kit/hill.ts";
import { slimMoon } from "../kit/moon.ts";
import { starfield } from "../kit/starfield.ts";
import { paintPeak, type PeakPaint } from "../kit/peak.ts";

const INK = "#070c13";
/** Where the greeting stands, kept free of stars that would read as punctuation. */
const GREETING = [[990, 340, 95], [1110, 340, 95], [1230, 340, 95], [1350, 340, 95], [1440, 340, 95]] as const;
const MOON = [690, 236] as const;

const ROCK: PeakPaint = {
  rock: "#2b4470", haze: "#7a6693", glow: "#ffb095", ember: "#ee7486", snow: "#5f78a6", deep: "#1c3157", fade: 850, bottom: 960, from: -1,
};

/** Trees down a slope: x, top, foot. */
function stand(seed: string, spots: readonly (readonly [number, number, number])[]): PineShape[] {
  const r = rng(seed);
  return spots.map(([x, top, foot]) => ({ x, y: foot, h: foot - top, spread: r.range(0.24, 0.31), ragged: r.range(0.1, 0.4), lean: r.bell() * 0.02 }));
}

/** What the app dithers this scene down to. Blue all the way down into the land. */
export const palette = [
  "#050505", "#0a1019", "#0d1626", "#12213a", "#1b3156", "#243a62", "#30406d", "#3f5585", // land, night blue, shaded rock
  "#574f82", "#6c6496", "#99618a", "#b87a96", "#d2718a", // mist and the violet band
  "#ee7486", "#f08e8e", "#ffb095", // horizon, cloud, lit snow
  "#f29e94", "#ffc9b3", "#e0e6ff", // moon and stars
];

export function draw(): Scene {
  const s = new Scene("dusk");

  s.rect("sky", 0, 0, W, 830, {
    fill: s.vertical(0, 780, [
      [0, "#0d1626"], [0.22, "#12213a"], [0.42, "#1b3156"], [0.58, "#30406d"], [0.68, "#574f82"], [0.78, "#99618a"], [0.88, "#d2718a"], [1, "#f08e8e"],
    ], 14),
  });
  starfield(s, "sky", { count: 120, y1: 420, cool: "#cfd8ff", warm: "#ffe6dc", opacity: 0.75, clear: [[...MOON, 64], ...GREETING], bright: [[1560, 236, 9], [330, 214, 8]] });
  streaks(s, "sky", "dusk/low", [[330, 560, 520, 20], [560, 616, 340, 12], [1660, 566, 420, 14], [2120, 530, 460, 18], [1880, 628, 420, 14]], "#7d5480", "#ff8f92", 0.6);
  s.rect("sky", 0, 0, W, 830, { fill: grainFill(s, "#050816", 0.2, 2) });

  slimMoon(s, "celestial", MOON, 54, -28, { lit: "#ffc9b4", foot: "#f0948f", glow: "#e58fa6" });
  const cloud = { lit: "#ea7f8d", shade: "#38446f", rim: "#ffae9f" };
  paintBank(s, "celestial", "dusk/right", {
    top: [[1500, 474], [1640, 420], [1800, 352], [1960, 292], [2120, 210], [2280, 152], [2440, 120]],
    deep: [[1500, 14], [1640, 60], [1800, 105], [1960, 140], [2120, 170], [2280, 190], [2440, 190]], puff: 36,
  }, { ...cloud, from: -1 });
  paintBank(s, "celestial", "dusk/left", {
    top: [[-40, 330], [120, 352], [260, 392], [400, 446], [540, 500]],
    deep: [[-40, 130], [120, 120], [260, 90], [400, 55], [540, 12]], puff: 32,
  }, { ...cloud, from: 1 });

  // Far: the peak left of the greeting, its shaded side towards the text, and a lesser one at the right.
  const far = ridge({ seed: "dusk/far", rough: 12, scale: 200, crag: 0.5, pts: [[0, 720], [260, 700], [520, 724], [1100, 740], [1400, 690], [1560, 660], [1720, 700], [1950, 650], [2150, 620], [2400, 600]] });
  paintHill(s, "far", far, { top: "#6c6496", mist: "#c67892", depth: 130, bottom: 850, veils: 2, grain: 0 });
  paintPeak(s, "far", "dusk/east", [[1245, 838], [1365, 758], [1455, 704], [1515, 654], [1565, 624], [1625, 562], [1665, 600], [1715, 626], [1765, 618], [1845, 678], [1945, 734], [2065, 818]], [
    { pts: [[1625, 562], [1617, 600], [1645, 646], [1639, 694], [1675, 768]], lit: [110, 130], dark: [60, 90], fall: [54, 30] },
    { pts: [[1625, 562], [1665, 600], [1715, 626], [1765, 618], [1845, 678]], dark: [30, 60], fall: [20, 34] },
    { pts: [[1765, 618], [1761, 654], [1785, 698], [1777, 758]], lit: [40, 80], dark: [50, 70] },
  ], ROCK);
  paintPeak(s, "far", "dusk/peak", [
    [40, 881], [200, 791], [310, 725], [400, 667], [450, 621], [500, 590], [548, 603], [596, 578], [640, 515], [690, 475], [726, 427], [768, 393], [800, 343], [832, 382], [872, 409], [908, 465], [960, 506], [1010, 560], [1070, 590], [1130, 603], [1200, 655], [1300, 712], [1420, 791], [1560, 859],
  ], [
    { pts: [[800, 343], [832, 382], [872, 409], [908, 465], [960, 506], [1010, 560], [1070, 590]], dark: [50, 100], fall: [14, 40] },
    { pts: [[872, 409], [880, 463], [916, 515], [920, 576], [960, 644]], dark: [60, 120], fall: [40, 30] },
    { pts: [[800, 343], [788, 391], [812, 443], [800, 497], [838, 560], [840, 633], [890, 723]], lit: [150, 250], dark: [70, 130], fall: [48, 30] },
    { pts: [[690, 475], [676, 522], [700, 578], [688, 637], [724, 712], [730, 780]], lit: [120, 210], dark: [50, 90], fall: [54, 34] },
    { pts: [[500, 590], [492, 633], [516, 678], [510, 734], [540, 791]], lit: [70, 150], dark: [40, 90], fall: [58, 36] },
    { pts: [[1010, 562], [1016, 600], [1050, 640], [1060, 690], [1100, 740]], dark: [60, 110], fall: [44, 34] },
  ], ROCK);

  // Mid: blue wooded hills, with mist lying pink between them.
  const west = ridge({ seed: "dusk/west", rough: 16, scale: 260, pts: [[0, 690], [180, 676], [360, 704], [560, 752], [820, 790], [1150, 836], [1500, 920]] });
  paintHill(s, "mid", west, { trees: { h: 14 }, top: "#243a62", mist: "#8a6d99", depth: 190, bottom: 985, veils: 2, cuts: 90, cut: "#d59ab4" });
  const east = ridge({ seed: "dusk/east", rough: 16, scale: 260, pts: [[860, 940], [1100, 838], [1330, 772], [1560, 742], [1760, 738], [1950, 712], [2150, 716], [2400, 670]] });
  paintHill(s, "mid", east, { trees: { h: 17 }, top: "#203457", mist: "#8a6d99", depth: 220, bottom: 1060, veils: 2, cuts: 90, cut: "#d59ab4" });
  mist(s, "mid", [1150, 940], 640, 70, "#d98ba3", 0.5);
  const middle = ridge({ seed: "dusk/middle", rough: 14, scale: 240, pts: [[0, 880], [380, 910], [760, 960], [1040, 950], [1300, 935], [1600, 965], [1900, 1010], [2400, 1030]] });
  paintHill(s, "mid", middle, { trees: { h: 24 }, top: "#152543", mist: "#6d5f8c", depth: 200, bottom: 1200, cuts: 110, cut: "#c993b4" });

  // Left: a low dark shoulder. Right: the pines.
  const shoulder = ridge({ seed: "dusk/shoulder", rough: 14, pts: [[-20, 900], [200, 938], [420, 998], [640, 1058], [860, 1112], [1060, 1160]] });
  foreground(s, "left", shoulder, { h: 46, spacing: 0.24, gaps: 0.25 }, "#0e192c", INK, H);
  const slope = ridge({ seed: "dusk/slope", rough: 12, pts: [[1330, 1190], [1560, 1110], [1780, 1040], [2000, 970], [2200, 900], [2420, 820]] });
  paintPines(s, "right", "dusk/behind", stand("dusk/behind", [[2236, 690, 940], [2110, 780, 980], [1986, 850, 1010]]), "#14233e");
  foreground(s, "right", slope, { h: 48, spacing: 0.24, gaps: 0.2 }, "#0e192c", INK, H);
  paintPines(s, "right", "dusk/pines", stand("dusk/pines", [
    [2404, 450, 880], [2306, 540, 920], [2190, 660, 960], [2072, 740, 1000], [1960, 820, 1040], [1846, 890, 1075], [1750, 950, 1090], [1648, 996, 1120], [1556, 1044, 1140],
  ]), INK);

  const floor = ridge({ seed: "dusk/floor", rough: 14, pts: [[0, 1140], [500, 1150], [900, 1135], [1250, 1140], [1700, 1140], [2400, 1130]] });
  foreground(s, "ground", floor, { h: 54, spacing: 0.24, gaps: 0.3 }, "#080d15", "#06080c", H, 110);
  sink(s, "ground", VOID, 1150, 1330);
  return s;
}
