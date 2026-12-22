/** Forest, 08-12: a shaft of morning light comes down through the leaves onto a mossy clearing. Teal shade, gold light. */
import { course, cutLeaf, deg, fern, Leaves, limb, on, sameWay, type Fern, type FernShape } from "../kit/botany.ts";
import {
  body, clamp, dots, falloff, fbm, grainFill, grass, H, leaf, lerp, mix, polygons, ramp, ridge, rng, Scene, sink, smoothstep, stipple, taper, through, VOID, W,
  type Group, type Pt, type Ridge, type Rng,
} from "../kit/index.ts";
import { moss, type MossMound } from "../kit/moss.ts";

/** What the app's dither may use, darkest first: the page, teal air, moss, the shaft seen over the air, gold. */
export const palette = [
  "#050505", "#060d0d", "#0a1716", "#141d12", "#0c2020", "#112b2a", "#25301a", "#183835",
  "#20463f", "#3f4a24", "#2b544b", "#3d6352", "#626a2e", "#5e6d50", "#50715a", "#7d7b54",
  "#8a8437", "#958b5b", "#a58a3c", "#b09b60", "#c9a548", "#e8c25a", "#ffe08a", "#fff0b8",
];

const INK = "#050c0c";
/** Leaves from deep shade to full sun. */
const leafTone = ramp([[0, "#1d3a30"], [0.3, "#5c6a3a"], [0.6, "#b5983f"], [0.85, "#e8c25a"], [1, "#ffe08a"]]);
const mossTone = ramp([[0, "#17251a"], [0.3, "#4c5a29"], [0.6, "#a89836"], [0.85, "#e6c552"], [1, "#ffe891"]]);

/**
 * The shaft: where it enters, and the middle of the pool it makes. It keeps right of the greeting,
 * and lands high enough to clear the near ground when the app raises that (by up to 500 units).
 */
const FROM: Pt = [2090, -40];
const POOL: Pt = [1530, 752];

/** A wood seen from afar: round crowns crowded together, now and then a spire. */
function canopy(g: Ridge, h: number, spires = 0.05): Pt[] {
  const r = rng(`${g.seed}/crowns`);
  const age = fbm(`${g.seed}/age`, 3);
  const out: Pt[] = [[g.x0, g.crest(g.x0)]];
  for (let x = g.x0; x < g.x1; ) {
    const y = g.crest(x);
    if (r.chance(spires)) {
      const t = h * r.range(1.1, 1.8);
      out.push([x, y], [x + t * 0.08, y - t * 0.4], [x + t * 0.05, y - t * 0.42], [x + t * 0.17, y - t], [x + t * 0.28, y - t * 0.42], [x + t * 0.25, y - t * 0.4], [x + t * 0.34, y]);
      x += t * 0.34;
      continue;
    }
    // Old broad crowns stand in groups with scrub between them.
    const old = clamp(0.5 + 0.9 * age(x / (h * 9)));
    const w = h * r.range(0.4, 0.8) * lerp(0.5, 1.7, old);
    const top = h * lerp(0.15, 1, old) * r.range(0.6, 1.1);
    const lop = r.range(0.7, 1.4);
    const n = h > 30 ? 15 : h > 16 ? 7 : 4;
    for (let k = 0; k <= n; k++) out.push([x + (w * k) / n, y - top * (0.35 + 0.65 * Math.sin(Math.PI * ((k + 0.3) / (n + 0.6)) ** lop)) - Math.abs(r.bell()) * h * 0.14 - (k % 2 && h > 30 ? h * 0.09 : 0)]);
    x += w * r.range(0.8, 1);
  }
  out.push([g.x1, g.crest(g.x1)]);
  return out;
}

function ferns(s: Scene, group: Group, parts: readonly Fern[], fill: string, stem: string, rib?: string): void {
  s.path(group, polygons(sameWay(parts.flatMap((p) => p.stems)), 2), { fill: stem });
  s.path(group, polygons(sameWay(parts.flatMap((p) => p.leaflets)), 1), { fill });
  if (rib) s.path(group, polygons(sameWay(parts.flatMap((p) => p.ribs)), 2), { fill: rib });
}

const frond = (seed: string, pts: readonly Pt[], shape: FernShape) => fern(rng(`forest/${seed}`), course(pts, 60), shape);

/** A twig with big leaves in pairs. Fills `leaves`, gives back its wood. */
function twig(r: Rng, leaves: Leaves, pts: readonly Pt[], pairs: number, len: number, tone: (x: number, y: number) => number, sun: number, thick = 4, veins = 4): Pt[][] {
  const line = course(pts, 24);
  const wood = [limb(line, thick, 1.6)];
  const put = (at: Pt, a: number, l: number) => {
    const foot: Pt = [at[0] + Math.cos(a) * l * 0.16, at[1] + Math.sin(a) * l * 0.16];
    wood.push(taper([at, foot], 2, 2, 1.4));
    leaves.add(cutLeaf(r, foot, a, l, { width: r.range(0.46, 0.58), sun, veins }), tone(foot[0], foot[1]) + r.bell() * 0.13);
  };
  for (let i = 0; i < pairs; i++) {
    for (const side of [-1, 1]) {
      const p = on(line, lerp(0.34, 0.95, (i + (side > 0 ? 0.3 : 0)) / pairs));
      put(p.at, p.angle + side * r.range(0.75, 1.15), len * r.range(0.75, 1.08) * lerp(1.05, 0.85, i / pairs));
    }
  }
  const end = on(line, 1);
  put(end.at, end.angle + r.bell() * 0.2, len * 1.12);
  return wood;
}

export function draw(): Scene {
  const s = new Scene("forest");

  s.rect("sky", 0, 0, W, 760, {
    fill: s.vertical(0, 740, [[0, "#081413"], [0.2, "#0a1b1b"], [0.42, "#0f2727"], [0.62, "#183835"], [0.8, "#2a5049"], [0.92, "#3e6153"], [1, "#4f7059"]], 14),
  });
  s.rect("sky", 0, 0, W, 760, { fill: grainFill(s, "#020807", 0.3, 2) });

  // Far: hills going under in the morning haze.
  const hill = (g: Ridge, trees: number, top: string, haze: string, depth: number, bottom: number) => {
    const y = Math.min(...Array.from({ length: 40 }, (_, i) => g.crest(lerp(g.x0, g.x1, i / 39))));
    s.path("far", body(canopy(g, trees), bottom), { fill: s.vertical(y - trees, y + depth, [[0, top], [0.35, mix(top, haze, 0.25)], [1, haze]], 6) });
  };
  hill(ridge({ seed: "forest/h1", rough: 12, scale: 200, pts: [[0, 540], [300, 510], [560, 500], [800, 545], [1050, 590], [1300, 606], [1600, 580], [1900, 540], [2150, 500], [2400, 490]] }), 24, "#254943", "#4a6c57", 170, 720);
  hill(ridge({ seed: "forest/h2", rough: 14, scale: 240, pts: [[0, 560], [260, 560], [520, 572], [760, 614], [1000, 655], [1300, 676], [1560, 656], [1800, 610], [2060, 570], [2400, 550]] }), 24, "#183633", "#3d5d4e", 170, 740);

  // The shaft: soft air first, then a few cut rays, then dust.
  const [dx, dy] = [POOL[0] - FROM[0], POOL[1] - FROM[1]];
  const long = Math.hypot(dx, dy);
  const turn = (Math.atan2(dy, dx) * 180) / Math.PI;
  const at = (t: number, side: number): Pt => [FROM[0] + dx * t + (dy / long) * side, FROM[1] + dy * t - (dx / long) * side];
  const soft = s.radial(at(0.25, 0), 960, falloff("#e9bd62", 0.42, 1.9), 300, turn);
  s.path("far", polygons([[at(-0.2, -300), at(1, -300), at(1, 300), at(-0.2, 300)]], 1), { fill: soft });
  const across = (half: number, strength: number) =>
    s.linear(at(0.5, -half), at(0.5, half), Array.from({ length: 11 }, (_, i) => [i / 10, "#f6c969", strength * Math.sin((Math.PI * i) / 10) ** 1.6] as const));
  const ray = (a0: number, a1: number, b0: number, b1: number): Pt[] => [at(-0.05, a0), at(1.0, b0), at(1.0, b1), at(-0.05, a1)];
  s.path("far", polygons([ray(-180, 180, -105, 105)], 1), { fill: across(155, 0.46) });
  s.path("far", polygons([ray(-115, -66, -66, -36), ray(-38, 42, -22, 26), ray(72, 96, 44, 56), ray(122, 168, 72, 96)], 1), { fill: "#ffdf92", "fill-opacity": 0.1 });
  const beam = (x: number, y: number) => {
    const [px, py] = [x - FROM[0], y - FROM[1]];
    const t = (px * dx + py * dy) / long / long;
    const side = (px * dy - py * dx) / long;
    return Math.exp(-((side / lerp(140, 85, clamp(t))) ** 2)) * smoothstep(1.06, 0.9, t);
  };
  dots(s, "far", stipple("forest/dust", { x0: 1300, x1: 2300, y0: 0, y1: 740 }, 12, (x, y) => 0.5 * beam(x, y)), "#ffe3a0", 1.6, 0.3);

  // Mid: the wood closing in on both sides. It stays when the near ground is raised, so it holds the frame then.
  const thicket = (seed: string, pts: readonly Pt[]) => {
    const e = ridge({ seed, rough: 22, scale: 150, pts });
    s.path("mid", body(canopy(e, 46, 0.03), 840), { fill: s.vertical(330, 760, [[0, "#0a1e1d"], [0.5, "#112d2b"], [1, "#284b3f"]], 6) });
  };
  thicket("forest/w", [[-20, 330], [150, 400], [320, 490], [470, 590], [620, 670], [740, 720]]);
  thicket("forest/e", [[1760, 720], [1860, 660], [1960, 580], [2100, 480], [2240, 400], [2420, 340]]);

  // The clearing: moss all the way, brightest where the shaft lands.
  const floor = ridge({ seed: "forest/floor", rough: 5, scale: 160, pts: [[0, 712], [600, 708], [1000, 702], [1300, 698], [1700, 700], [2400, 712]] });
  const near = (x: number, y: number, reach: number) => Math.exp(-(((x - POOL[0]) / reach) ** 2) - ((y - POOL[1]) / 330) ** 2);
  const west = through([[80, 860], [220, 800], [380, 700], [530, 645], [680, 652], [800, 706], [920, 772], [1060, 850], [1200, 940], [1340, 1040], [1480, 1160]]);
  const east = through([[1330, 1160], [1440, 1050], [1560, 960], [1700, 880], [1840, 812], [1980, 770], [2120, 770], [2280, 800], [2400, 830]]);
  const sill = through([[0, 1150], [400, 1138], [760, 1146], [1060, 1158], [1330, 1160], [1600, 1146], [1950, 1136], [2400, 1150]]);
  s.path("mid", body(canopy(floor, 9, 0), 1200), { fill: s.vertical(695, 1060, [[0, "#2b3c28"], [0.25, "#1e2b1d"], [1, "#0a1412"]], 6) });
  s.add("mid", `<ellipse cx="${POOL[0]}" cy="${POOL[1]}" rx="560" ry="105" fill="${s.radial(POOL, 560, falloff("#f3c95f", 0.9, 1.8), 105)}"/>`);
  moss(s, "mid", {
    seed: "forest/lawn", x0: 760, x1: 2060, crest: (x) => floor.crest(x) + 3, depth: 400, bottom: 1140, tuft: 56, far: 0.34, rim: 900, from: 1,
    // The greeting stands over the left half, so the light is let go quickly on that side.
    light: (x, y) => Math.exp(-(((x - POOL[0]) / (x < POOL[0] ? 175 : 330)) ** 2) - ((y - POOL[1]) / 75) ** 2) + 0.3 * Math.exp(-(((x - 1500) / 330) ** 2) - ((y - 830) / 130) ** 2) + (y < 840 ? 0.1 : 0), bare: true,
    glow: mossTone, flesh: "#4a4f27", ink: "#0d1a14",
    hidden: (x, y) => y > Math.min(x < 1480 ? west(x) : 9999, x > 1330 ? east(x) : 9999) + 12,
  });
  s.add("mid", `<ellipse cx="${POOL[0]}" cy="${POOL[1] - 8}" rx="330" ry="62" fill="${s.radial([POOL[0], POOL[1] - 8], 330, falloff("#ffdc80", 0.85, 1.5), 62)}"/>`);
  // Sunflecks lying on it.
  const g = rng("forest/flecks");
  const flecks: Pt[][] = [];
  for (let i = 0; i < 70; i++) {
    const v = g();
    const [x, y, l] = [POOL[0] + 50 + g.bell() * 290, lerp(708, 800, v), lerp(4, 13, v) * g.range(0.7, 1.5)];
    flecks.push(taper([[x - l, y], [x, y - 1], [x + l, y + g.bell() * 2]], lerp(1.8, 4.6, v)));
  }
  s.path("mid", polygons(sameWay(flecks), 2), { fill: "#fff0b8" });

  const mound = (group: Group, seed: string, line: (x: number) => number, [x0, x1]: Pt, o: Pick<MossMound, "depth" | "bottom" | "tuft" | "from" | "light" | "hidden" | "rim" | "ember"> & { flesh?: string; ink?: string }) => {
    const lump = fbm(`forest/${seed}/lump`, 3);
    moss(s, group, { seed: `forest/${seed}`, x0, x1, crest: (x) => line(x) + lump(x / 70) * 9, glow: mossTone, flesh: "#26331c", ink: "#081210", ...o });
  };
  // The near ground: one black land from edge to edge. Light only catches its rim, because words are typed on it.
  const left = through([[-20, 880], [120, 900], [280, 960], [440, 1030], [600, 1090], [760, 1132], [900, 1165]]);
  const right = through([[1560, 1168], [1720, 1138], [1880, 1100], [2040, 1040], [2180, 970], [2300, 925], [2420, 900]]);
  const below = (x: number, y: number) => y > sill(x) + 10;
  mound("mid", "west", west, [80, 1480], { depth: 330, bottom: 1200, tuft: 50, from: 1, light: (x, y) => lerp(0.3, 0.74, smoothstep(380, 760, x)) + 0.4 * near(x, y, 480), hidden: (x, y) => below(x, y) || y > (x < 900 ? left(x) + 10 : x > 1330 ? east(x) + 14 : 9999) });
  mound("mid", "east", east, [1330, 2400], { depth: 300, bottom: 1200, tuft: 50, from: -1, light: (x, y) => lerp(0.62, 0.35, smoothstep(1800, 2300, x)) + 0.5 * near(x, y, 480), hidden: (x, y) => below(x, y) || (x > 1980 && y > right(x - 0) + 40) });

  const hang = "#17352f";
  ferns(s, "left", [
    frond("b1", [[-40, 330], [100, 250], [280, 260], [430, 360]], { reach: 120, tooth: 22 }),
    frond("b3", [[-30, 740], [110, 600], [280, 580], [410, 680]], { reach: 110, tooth: 22 }),
    frond("b4", [[-30, 980], [130, 830], [300, 800], [440, 880]], { reach: 95, tooth: 22 }),
  ], hang, hang);
  const gilt = s.linear([-20, 0], [720, 0], [[0, "#46562f"], [0.25, "#94823e"], [0.6, "#d9b657"], [1, "#fbdc84"]]);
  ferns(s, "left", [
    frond("f1", [[-40, 450], [110, 296], [310, 190], [510, 178], [670, 232], [770, 330]], { reach: 142, thick: 10 }),
    frond("f2", [[-40, 640], [100, 512], [270, 460], [430, 500], [540, 620]], { reach: 122, thick: 8 }),
    frond("f3", [[-40, 860], [60, 762], [190, 730], [290, 772], [348, 850]], { reach: 100, thick: 7 }),
  ], gilt, gilt, "#17332d");

  const plants = new Leaves(4);
  const pr = rng("forest/plants");
  const stalks: Pt[][] = [];
  /** A whorl of leaves seen from the side: the ones pointing at us or away are foreshortened. */
  const whorl = (at: Pt, len: number, angles: readonly number[], tone: number) => {
    for (const a of angles) {
      const [c, k] = [Math.cos(deg(a)), Math.sin(deg(a)) * 0.72];
      const l = len * Math.hypot(c, k) * pr.range(0.88, 1.08);
      plants.add(cutLeaf(pr, at, Math.atan2(k, c), l, { teeth: 10, width: 0.4, veins: 6, sun: c > 0 ? -1 : 1, bend: c * 0.45 }), tone + pr.bell() * 0.2 + c * 0.08);
    }
  };
  const stalk = (pts: readonly Pt[], thick = 6) => {
    const line = course(pts, 24);
    stalks.push(limb(line, thick, 2.5));
    return line;
  };
  /** Leaves lower down a stem, so a plant is a plant and not a little palm tree. */
  const pair = (line: readonly Pt[], t: number, len: number, tone: number, sides: readonly number[] = [-1, 1]) => {
    for (const side of sides) {
      const p = on(line, t + side * 0.03);
      const a = p.angle + side * pr.range(0.95, 1.3);
      const foot: Pt = [p.at[0] + Math.cos(a) * len * 0.22, p.at[1] + Math.sin(a) * len * 0.22];
      stalks.push(taper([p.at, foot], 2.6, 2.6, 1.6));
      plants.add(cutLeaf(pr, foot, a, len * pr.range(0.85, 1.1), { teeth: 9, width: 0.44, veins: 5, sun: side, bend: side * 0.6 }), tone + pr.bell() * 0.2);
    }
  };
  const tall = stalk([[470, 1070], [476, 980], [452, 900], [414, 835]]);
  pair(tall, 0.36, 66, 0.72);
  pair(tall, 0.64, 76, 0.62, [1]);
  whorl(on(tall, 1).at, 126, [-118, -62, -12, 28, 78, 150, 196], 0.8);
  const small = stalk([[540, 1095], [548, 1035], [564, 990], [552, 935]], 5);
  pair(small, 0.45, 52, 0.95, [-1]);
  whorl(on(small, 1).at, 86, [-104, -46, 4, 48, 130, 190], 0.95);
  const shady = stalk([[236, 1000], [226, 920], [196, 862]]);
  whorl(on(shady, 1).at, 108, [-104, -40, 8, 60, 140, 200], 0.42);
  s.path("left", polygons(sameWay(stalks), 2), { fill: "#a08a42" });
  plants.paint(s, "left", leafTone, "#0f211c");
  mound("left", "bank-w", left, [-20, 900], { depth: 70, bottom: H, tuft: 36, rim: 20, ember: 0, from: 1, light: (x) => lerp(0.3, 0.9, smoothstep(0, 620, x)), hidden: below, flesh: "#1b2816", ink: INK });

  // Right: a tree leaning into the light, and the wood's own dark behind it.
  const dark = rng("forest/crown");
  const roof: Pt[][] = [];
  while (roof.length < 130) {
    const [x, y] = [dark.range(1700, 2440), dark.range(-40, 1000)];
    // Thick in the corner, open where the light comes through.
    const deep = smoothstep(2150, 2420, x + 0.12 * (300 - y) + 60 * dark.bell());
    if (dark() < deep) roof.push(leaf(dark, [x, y], dark.range(0.2, 2.9), dark.range(70, 116), 0.62));
  }
  s.path("right", polygons(sameWay(roof), 1), { fill: "#0b1f1e" });

  const wood: Pt[][] = [];
  const arm = (pts: readonly Pt[], from: number, to: number) => {
    const line = course(pts, 30);
    wood.push(limb(line, from, to));
    return line;
  };
  arm([[2430, 1160], [2380, 900], [2310, 660], [2220, 450], [2100, 270], [1980, 130], [1870, 30], [1780, -60]], 120, 14);
  arm([[2240, 500], [2250, 350], [2300, 210], [2315, 60], [2360, -40]], 44, 14);
  arm([[2340, 760], [2360, 600], [2425, 480]], 44, 18);
  const crown = new Leaves(2);
  const limbs: Pt[][] = [
    [[2110, 285], [1990, 246], [1890, 246], [1790, 214]],
    [[1985, 135], [1870, 134], [1770, 104], [1700, 124]],
    [[1890, 50], [1790, 44], [1710, 4]],
    [[2160, 350], [2170, 230], [2120, 100], [2150, -20]],
    [[2300, 210], [2230, 130], [2210, 20]],
    [[2300, 210], [2370, 180], [2435, 200]],
    [[2360, 600], [2300, 490], [2330, 380]],
    [[2255, 360], [2330, 310], [2400, 330]],
    [[2330, 720], [2230, 640], [2130, 630], [2060, 660]],
    [[2400, 540], [2400, 640], [2360, 740]],
  ];
  const shadeTone = () => dark();
  for (const l of limbs) {
    wood.push(...twig(dark, crown, l, 4, 78, shadeTone, 1, 15, 0));
    const line = course(l, 10);
    for (const t of [0.45, 0.72]) {
      const p = on(line, t);
      const a = p.angle + (dark.chance(0.5) ? 1 : -1) * dark.range(0.5, 1);
      const [c, k] = [Math.cos(a), Math.sin(a)];
      wood.push(...twig(dark, crown, [p.at, [p.at[0] + c * 50, p.at[1] + k * 50], [p.at[0] + c * 95 + 6, p.at[1] + k * 95 + 16]], 2, 70, shadeTone, 1, 6, 0));
    }
  }

  const sprays = new Leaves(4);
  const sr = rng("forest/sprays");
  const sunny = (x: number, y: number) => 0.5 + 0.55 * beam(x, y) + 0.25 * smoothstep(2300, 2000, x);
  const twigs = [
    twig(sr, sprays, [[2205, 430], [2110, 395], [2000, 425], [1910, 495]], 3, 86, sunny, 1, 7),
    twig(sr, sprays, [[2335, 800], [2230, 742], [2130, 764], [2050, 835]], 3, 82, sunny, 1, 7),
    twig(sr, sprays, [[2370, 960], [2290, 890], [2210, 895], [2160, 940]], 2, 70, sunny, 1, 6),
    twig(sr, sprays, [[2000, 250], [1920, 274], [1850, 344]], 2, 66, sunny, 1, 5),
    // A seedling on the bank, where the light just reaches.
    twig(sr, sprays, [[1900, 1110], [1896, 1040], [1912, 975], [1900, 925]], 3, 56, () => 0.85, 1, 5),
  ];
  s.path("right", polygons(sameWay(twigs.flat()), 2), { fill: s.linear([2080, 0], [2290, 0], [[0, "#6a6638"], [1, "#0a1716"]]) });
  sprays.paint(s, "right", leafTone, "#1a2a1c");
  s.path("right", polygons(sameWay(wood), 1), { fill: "#071313" });
  crown.paint(s, "right", ramp([[0, "#091918"], [1, "#12302a"]]), INK, 0.45);
  mound("right", "bank-e", right, [1560, 2420], { depth: 70, bottom: H, tuft: 36, rim: 20, ember: 0, from: -1, light: (x) => lerp(0.95, 0.25, smoothstep(1850, 2350, x)), hidden: below, flesh: "#1b2816", ink: INK });

  // Low plants along the middle, so the edge is undergrowth and not a wall.
  const w = rng("forest/weeds");
  const weeds: Pt[][] = [];
  for (const [x, h, n] of [[770, 70, 8], [846, 50, 6], [980, 40, 5], [1040, 56, 7], [1176, 36, 6], [1290, 44, 6], [1392, 58, 8], [1440, 38, 5], [1560, 70, 9], [1640, 46, 6], [1700, 34, 5]] as const) weeds.push(...grass(w, [x, sill(x) + 8], h, n, 0.55));
  s.path("ground", polygons(sameWay(weeds), 2), { fill: INK });
  /** A small fern: a few fronds from one crown, never two alike. */
  const tuft = (x: number, h: number, leans: readonly number[]) =>
    leans.map((lean, i) => {
      const tall = h * (1 - 0.22 * Math.abs(lean)) * w.range(0.8, 1.05);
      const [x0, y0] = [x + i * 3, sill(x) + 12];
      return fern(w, course([[x0, y0], [x0 + lean * h * 0.22, y0 - tall * 0.6], [x0 + lean * h * 0.62, y0 - tall * 0.96], [x0 + lean * h * 1.05, y0 - tall * 0.82]], 24), { reach: h * 0.3, thick: 3, bare: 0.14, tooth: 0, gap: 0.3 });
    });
  ferns(s, "ground", [...tuft(806, 104, [-0.9, 0.35, 1]), ...tuft(1010, 60, [-0.6, 0.9]), ...tuft(1478, 92, [-1, -0.25]), ...tuft(1572, 128, [-0.75, 0.2, 0.95]), ...tuft(1690, 70, [-0.5, 0.8])], INK, INK);
  mound("ground", "sill", sill, [0, 2400], { depth: 50, bottom: H, tuft: 33, rim: 14, ember: 0, from: 1, light: (x) => 0.75 * Math.exp(-(((x - 1330) / 420) ** 2)), flesh: "#182314", ink: INK });
  sink(s, "ground", VOID, 1190, 1330);
  return s;
}
