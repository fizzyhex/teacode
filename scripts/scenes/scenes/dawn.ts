/** Dawn, 05-08: the sun clears a misty valley, seen from under tall pines. Red to near-black. */
import {
  birds, dots, falloff, foreground, grainFill, H, mist, paintPines, paintRidge, ridge, rng, Scene, sink, stars, stipple, streaks, sun, VOID, W,
  type PineShape, type Pt,
} from "../kit/index.ts";

const INK = "#0a0f11";
const SUN: Pt = [1740, 652];

const sunlight = (r: number, strength: number) => ({ at: SUN, r, colour: "#ff8a5c", strength });

/** Trees standing along a slope, tallest at the frame's edge. */
function stand(seed: string, spots: readonly (readonly [number, number, number])[]): PineShape[] {
  const r = rng(seed);
  return spots.map(([x, top, foot]) => ({ x, y: foot, h: foot - top, spread: r.range(0.25, 0.32), ragged: r.range(0.1, 0.45), lean: r.bell() * 0.02 }));
}

/** What the app dithers this scene down to. The dark steps are close together and lean to purple: any grey there turns the sky green. */
export const palette = [
  "#050505", "#0b0a0e", "#141319", "#1c171f", "#251a22", "#302027", "#3b232b", "#48272d", // land and the purple-black sky
  "#5f2e33", "#7a3539", "#963e40", "#b34846", "#ca5249", "#e15d50", "#ee6b55", "#fb7a5a", // the reds, evenly up to the horizon
  "#ff8f66", "#ffa862", "#ffc873", // the sun and its glow
  "#ffd9c4", // stars
];

export function draw(): Scene {
  const s = new Scene("dawn");

  // Sky: dark for most of its height so the greeting sits on it, the heat packed into the last third.
  s.rect("sky", 0, 0, W, 800, {
    fill: s.vertical(0, 760, [
      [0, "#141419"], [0.2, "#1c181e"], [0.36, "#2b1e24"], [0.5, "#48272d"], [0.64, "#7a3539"], [0.77, "#b34846"], [0.88, "#e15d50"], [1, "#fb7a5a"],
    ], 14),
  });
  s.rect("sky", 900, 240, 1500, 560, { fill: s.radial([SUN[0], 770], 1100, falloff("#ff8a5c", 0.36, 2.2), 520) });
  stars(s, "sky", 70, 330, "#ffd9c4", 0.32);
  streaks(s, "sky", "dawn/low", [[2190, 500, 520, 20], [2010, 556, 300, 11], [470, 506, 460, 16], [760, 556, 260, 9]], "#8c4143", "#ff9a72", 0.42);
  s.rect("sky", 0, 0, W, 800, { fill: grainFill(s, "#0c0508", 0.21, 3) });
  // Grain gathers where light meets dark: a ring of sparks round the sun, thinning outwards.
  const sparks = stipple("dawn/sparks", { x0: SUN[0] - 420, x1: SUN[0] + 420, y0: 400, y1: 740 }, 5.5, (x, y) => 0.75 * Math.exp(-(((Math.hypot(x - SUN[0], (y - SUN[1]) * 1.25) - 60) / 170) ** 2)));
  dots(s, "sky", sparks, "#ffb488", 1.4, 0.36);

  sun(s, "celestial", { at: SUN, r: 74, top: "#ffc873", foot: "#ff8350", glow: "#ff8a55", strength: 0.6, reach: 4.5 });

  birds(s, "celestial", [
    { at: [1662, 446], span: 46, bank: -8, lift: 0.5 },
    { at: [1604, 486], span: 40, bank: 4, lift: 0.36 },
    { at: [1552, 506], span: 30, bank: -4, lift: 0.55 },
  ], INK);

  // Far: bare ridges, more air than rock.
  const horizon = ridge({ seed: "dawn/horizon", rough: 12, scale: 180, crag: 0.5, pts: [[0, 676], [260, 652], [470, 690], [760, 706], [1000, 676], [1230, 704], [1500, 688], [1640, 706], [1760, 698], [1900, 680], [2080, 640], [2400, 628]] });
  paintRidge(s, "far", horizon, { top: "#cf5b50", mist: "#ff8a68", depth: 110, bottom: 820, grain: 0.7, cuts: 110, light: sunlight(300, 0.45) });
  const shoulder = ridge({ seed: "dawn/shoulder", rough: 16, scale: 240, crag: 0.4, pts: [[0, 668], [220, 640], [400, 588], [540, 566], [690, 594], [880, 668], [1080, 722], [1350, 780], [1600, 830]] });
  paintRidge(s, "far", shoulder, { top: "#75373b", mist: "#f27560", depth: 170, bottom: 860, cuts: 110 });
  const saddle = ridge({ seed: "dawn/saddle", rough: 14, scale: 220, crag: 0.45, pts: [[700, 860], [1000, 806], [1300, 770], [1530, 742], [1690, 722], [1830, 672], [1960, 634], [2110, 652], [2400, 600]] });
  paintRidge(s, "far", saddle, { top: "#833b3f", mist: "#f67a60", depth: 150, bottom: 930, cuts: 110, light: sunlight(340, 0.34) });

  // Mid: wooded hills with mist lying between them.
  const west = ridge({ seed: "dawn/west", rough: 16, scale: 260, pts: [[0, 740], [300, 730], [520, 716], [700, 744], [940, 812], [1220, 880], [1600, 950]] });
  paintRidge(s, "mid", west, { trees: { h: 13 }, top: "#462b30", mist: "#e76a5a", depth: 200, bottom: 965 });
  const east = ridge({ seed: "dawn/east", rough: 18, scale: 260, pts: [[860, 990], [1180, 915], [1480, 846], [1700, 786], [1880, 704], [2040, 634], [2170, 600], [2290, 604], [2400, 566]] });
  paintRidge(s, "mid", east, { trees: { h: 19 }, top: "#33252a", mist: "#de6657", depth: 260, bottom: 1060 });
  mist(s, "mid", [1180, 885], 620, 60, "#ff9272", 0.5);
  mist(s, "mid", [1980, 930], 520, 70, "#ff8a68", 0.3, -22);
  const middle = ridge({ seed: "dawn/middle", rough: 14, scale: 240, pts: [[0, 900], [420, 905], [760, 930], [1040, 912], [1280, 896], [1560, 918], [1880, 975], [2400, 1010]] });
  paintRidge(s, "mid", middle, { trees: { h: 24 }, top: "#241c20", mist: "#c4584d", depth: 210, bottom: 1190 });

  // Left: the pines we stand under.
  const bank = ridge({ seed: "dawn/bank", rough: 10, pts: [[-20, 640], [150, 730], [330, 850], [520, 960], [700, 1050], [900, 1130], [1060, 1200]] });
  paintPines(s, "left", "dawn/behind", stand("dawn/behind", [
    [74, 470, 760], [190, 520, 800], [300, 600, 860], [402, 690, 930], [492, 770, 980], [574, 850, 1020],
  ]), "#2a1b1f");
  foreground(s, "left", bank, { h: 48, spacing: 0.24, gaps: 0.2 }, "#1c1417", INK, H);
  paintPines(s, "left", "dawn/pines", stand("dawn/pines", [
    [22, 395, 800], [128, 268, 850], [246, 408, 900], [352, 540, 960], [446, 640, 1000], [532, 724, 1040], [612, 800, 1070], [688, 872, 1100], [770, 948, 1130], [850, 1010, 1160],
  ]), INK);

  // Right: a lower dark slope, so the light stays open on that side.
  const slope = ridge({ seed: "dawn/slope", rough: 12, pts: [[1430, 1185], [1580, 1118], [1840, 1030], [2080, 930], [2260, 850], [2420, 776]] });
  foreground(s, "right", slope, { h: 60, spacing: 0.22, gaps: 0.25 }, "#171214", INK, H);

  const floor = ridge({ seed: "dawn/floor", rough: 14, pts: [[0, 1140], [500, 1150], [900, 1140], [1250, 1125], [1700, 1140], [2400, 1130]] });
  foreground(s, "ground", floor, { h: 56, spacing: 0.24, gaps: 0.3 }, "#090b0c", "#070809", H, 110);
  s.rect("ground", 0, 1180, W, H - 1180, { fill: grainFill(s, VOID, 0.6) });
  sink(s, "ground", VOID, 1150, 1330);
  return s;
}
