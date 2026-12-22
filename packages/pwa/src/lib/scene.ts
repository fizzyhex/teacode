// The landscapes behind a new session, one for each part of the day: the desktop's art, drawn the
// desktop's way (crates/teacode-ui/src/scene.rs has the reasons). Each is a vector drawing whose
// groups are placed on their own, then dithered down to a few colours in square dots. It comes as
// two pictures: the back (sky and distance) and the land in front, which stands on the composer.
//
// A phone's pane is far narrower than any the art was framed for, so there the middle slides over
// to keep the scene's subject (its sun, moon or mountain) in view.

import { VOID, type SceneName } from "./palette.ts";

declare const __TEACODE_SCENES__: Record<string, string> | undefined;

/** The composer's height with one line in it, and with enough of them for the tallest shade. */
const ONE_LINE = 82;
const MANY_LINES = 200;

/** The size the scenes are drawn on. */
export const ART_W = 2400;
export const ART_H = 1350;
/** A dot of the dither, in CSS pixels. */
export const DOT = 2;
/** Over how many CSS pixels the ground darkens to the page's colour, from its skyline down. */
const DARKENS_OVER = 58;
/** Below this many art units of visible width, the framing groups start to move apart. */
const ROOMY_W = 1700;
/** How much of the missing width each framing group gives up by sliding off its own edge. */
const YIELD = 0.28;
/** The same on a phone, where the words need all of the middle. */
const PHONE_YIELD = 0.38;
/** At this many visible art units and under, the subject is brought fully into view. */
const PHONE_W = 800;
const BACK = ["sky", "celestial", "far", "mid"];
const LAND = ["left", "right", "ground"];

/** Each scene's subject, in art units from the left, and where it goes on a phone, as a share of the width. */
const SUBJECT: Record<SceneName, readonly [x: number, at: number]> = {
  dawn: [1740, 0.7],
  forest: [1200, 0.5],
  coast: [694, 0.26],
  evening: [1612, 0.62],
  dusk: [690, 0.26],
  night: [704, 0.44],
};

/** How far down the sky the greeting stands: over the land in a wide pane, in the scene's calm on a phone. */
const WORDS_AT = 0.5;
const PHONE_WORDS_AT: Record<SceneName, number> = {
  dawn: 0.27,
  forest: 0.53,
  coast: 0.33,
  evening: 0.57,
  dusk: 0.73,
  night: 0.43,
};

/** About where each scene's ground closes across the middle, as a share of the art's height. */
export const NATURAL_SKYLINE: Record<SceneName, number> = {
  dawn: 0.75,
  forest: 0.82,
  coast: 0.805,
  evening: 0.79,
  dusk: 0.775,
  night: 0.755,
};

/** One scene as the build writes it: its colours, and its drawing by group. */
export interface SceneArt {
  palette: string[];
  defs: string;
  groups: Record<string, string>;
}

/** The parts of an authored scene (each top-level tag is on a line of its own). */
export function parseScene(svg: string): SceneArt {
  const palette = /data-palette="([^"]+)"/.exec(svg)?.[1]?.split(/\s+/) ?? [];
  const body = svg.slice(svg.indexOf(">") + 1, svg.lastIndexOf("</svg>"));
  const groups: Record<string, string> = {};
  let defs = "";
  const open = /<(defs|g id="([a-z]+)")[^>]*>/g;
  const depthTag = /<(\/?)(g|defs)\b[^>]*?(\/?)>/g;
  for (let m = open.exec(body); m; m = open.exec(body)) {
    // To the tag that closes this one.
    depthTag.lastIndex = m.index;
    let depth = 0;
    let end = body.length;
    for (let t = depthTag.exec(body); t; t = depthTag.exec(body)) {
      if (t[3]) continue;
      depth += t[1] ? -1 : 1;
      if (depth === 0) {
        end = depthTag.lastIndex;
        break;
      }
    }
    const source = body.slice(m.index, end);
    if (m[2]) groups[m[2]] = source;
    else defs += source;
    open.lastIndex = end;
  }
  return { palette, defs, groups };
}

export interface Placing {
  scale: number;
  top: number;
  left: number;
  middle: number;
  right: number;
}

/** From 0 in a roomy pane to 1 on a phone. */
function narrowness(width: number, height: number): number {
  const seen = width / Math.max(width / ART_W, height / ART_H);
  return Math.min(1, Math.max(0, (ROOMY_W - seen) / (ROOMY_W - PHONE_W)));
}

/** The middle of the greeting, as a share of the sky between the header and the skyline. */
export function wordsAt(scene: SceneName, width: number, height: number): number {
  return WORDS_AT + (PHONE_WORDS_AT[scene] - WORDS_AT) * narrowness(width, height);
}

/**
 * How far the shade behind a draft reaches above and below the skyline, in CSS pixels, for the
 * composer's height: a low bank for one line, a tall one for many. Much of the sky stays clear.
 */
export function shadeOver(composer: number, sky: number): { above: number; below: number } {
  const longer = Math.min(1, Math.max(0, (composer - ONE_LINE) / (MANY_LINES - ONE_LINE)));
  return { above: Math.round(Math.max(0, Math.min(70 + 130 * longer, sky * 0.6))), below: DARKENS_OVER + 12 };
}

/** Where the art's groups go in a pane: one scale for all, and an x offset each. */
export function place(width: number, height: number, scene: SceneName): Placing {
  const scale = Math.max(width / ART_W, height / ART_H);
  const narrow = narrowness(width, height);
  const slide = Math.max(0, ROOMY_W - width / scale) * (YIELD + (PHONE_YIELD - YIELD) * narrow) * scale;
  const [subject, at] = SUBJECT[scene];
  const centred = (width - ART_W * scale) / 2;
  const onSubject = Math.min(0, Math.max(width - ART_W * scale, width * at - subject * scale));
  return {
    scale,
    top: height - ART_H * scale,
    left: -slide,
    middle: centred + (onSubject - centred) * narrow,
    right: width - ART_W * scale + slide,
  };
}

/** The named groups placed for a pane, as an SVG of the pane's size. */
export function compose(art: SceneArt, width: number, height: number, scene: SceneName, names: readonly string[]): string {
  const p = place(width, height, scene);
  const parts = names
    .filter((n) => art.groups[n])
    .map((n) => {
      const x = n === "left" ? p.left : n === "right" ? p.right : p.middle;
      return `<g transform="matrix(${p.scale} 0 0 ${p.scale} ${x} ${p.top})">${art.groups[n]}</g>`;
    });
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${art.defs}${parts.join("")}</svg>`;
}

/** The 8x8 Bayer matrix, 0..1: thresholds spread as evenly as they can be. */
const BAYER = Float32Array.from({ length: 64 }, (_, i) => {
  let v = 0;
  for (let bit = 0; bit < 3; bit++) {
    const x = ((i & 7) >> bit) & 1;
    const y = ((i >> 3) >> bit) & 1;
    v = (v << 2) | ((x ^ y) << 1) | y;
  }
  return (v + 0.5) / 64;
});

const PAGE = parseInt(VOID.slice(1, 3), 16);

/** The page's colour first, then the scene's own, as r, g, b. */
export function paletteOf(art: SceneArt): Uint8Array {
  const all = [VOID, ...art.palette];
  return Uint8Array.from(all.flatMap((c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16))));
}

/** Gives soft edges a side, dot by dot: a dot of the land is there or it isn't. */
export function harden(px: Uint8ClampedArray, width: number): void {
  for (let i = 0, o = 0; o < px.length; i++, o += 4) {
    const a = px[o + 3]! / 255;
    if (a <= 0) continue;
    const x = i % width;
    const y = (i / width) | 0;
    px[o + 3] = (a - 0.5) * 2.4 + 0.5 > BAYER[(y & 7) * 8 + (x & 7)]! ? 255 : 0;
  }
}

/** The row from which the ground is closed all across the middle `words` dots. */
export function skylineOf(land: Uint8ClampedArray, width: number, words: number): number {
  const height = land.length / 4 / width;
  const from = Math.max(0, (width - words) >> 1);
  const to = Math.min(width, from + words);
  for (let y = height - 1; y >= 0; y--) {
    for (let x = from; x < to; x++) {
      if (land[(y * width + x) * 4 + 3] === 0) return Math.min(y + 1, Math.floor((height * 19) / 20));
    }
  }
  return 0;
}

/** Draws the opaque dots in the palette's colours, `darker` (0..=1, by row) of the way to the page's. */
export function dither(px: Uint8ClampedArray, width: number, palette: Uint8Array, darker: (y: number) => number): void {
  const SPREAD = 0.085 * 255;
  const colours = palette.length / 3;
  const height = px.length / 4 / width;
  for (let y = 0; y < height; y++) {
    const d = Math.min(1, Math.max(0, darker(y)));
    const k = d * d * (3 - 2 * d);
    // Nothing to spread once it is the page's colour.
    const reach = SPREAD * (1 - k * k);
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (px[o + 3] === 0) continue;
      const spread = (BAYER[(y & 7) * 8 + (x & 7)]! - 0.5) * reach;
      const r = px[o]! + (PAGE - px[o]!) * k + spread;
      const g = px[o + 1]! + (PAGE - px[o + 1]!) * k + spread;
      const b = px[o + 2]! + (PAGE - px[o + 2]!) * k + spread;
      let best = 0;
      let least = Infinity;
      for (let c = 0; c < colours; c++) {
        const dr = palette[c * 3]! - r;
        const dg = palette[c * 3 + 1]! - g;
        const db = palette[c * 3 + 2]! - b;
        const unlike = dr * dr * 0.3 + dg * dg * 0.5 + db * db * 0.2;
        if (unlike < least) {
          least = unlike;
          best = c;
        }
      }
      px[o] = palette[best * 3]!;
      px[o + 1] = palette[best * 3 + 1]!;
      px[o + 2] = palette[best * 3 + 2]!;
    }
  }
}

// ---- In the browser ------------------------------------------------------------------------------

const arts = new Map<SceneName, Promise<SceneArt>>();

function loadArt(scene: SceneName): Promise<SceneArt> {
  let art = arts.get(scene);
  if (!art) {
    const url = typeof __TEACODE_SCENES__ === "undefined" ? undefined : __TEACODE_SCENES__?.[scene];
    art = url
      ? fetch(url).then((res) => {
          if (!res.ok) throw new Error(`scene ${scene}: ${res.status}`);
          return res.json() as Promise<SceneArt>;
        })
      : Promise.reject(new Error("no scenes in this build"));
    // Offline or half-loaded: ask again next time.
    art.catch(() => arts.delete(scene));
    arts.set(scene, art);
  }
  return art;
}

async function rasterise(svg: string, width: number, height: number): Promise<CanvasRenderingContext2D> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image(width, height);
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("no canvas");
    ctx.drawImage(img, 0, 0, width, height);
    return ctx;
  } finally {
    URL.revokeObjectURL(url);
  }
}

const breathe = () => new Promise<void>((done) => setTimeout(done, 0));

/** A scene drawn for one pane size: two canvases a dot to a pixel, to be shown [`DOT`] times as large. */
export interface DrawnScene {
  scene: SceneName;
  back: HTMLCanvasElement;
  land: HTMLCanvasElement;
  /** How far down the land (in CSS pixels) no sky shows across the composer's width. */
  skyline: number;
}

/** The scene for a pane of `width` x `height` CSS pixels, with `words` of it taken up by the composer. */
export async function drawScene(scene: SceneName, width: number, height: number, words: number): Promise<DrawnScene> {
  const art = await loadArt(scene);
  const [w, h] = [Math.ceil(width / DOT), Math.ceil(height / DOT)];
  const palette = paletteOf(art);

  const back = await rasterise(compose(art, w, h, scene, BACK), w, h);
  const sky = back.getImageData(0, 0, w, h);
  dither(sky.data, w, palette, () => 0);
  back.putImageData(sky, 0, 0);
  // The page gets a turn between the two halves.
  await breathe();

  const land = await rasterise(compose(art, w, h, scene, LAND), w, h);
  const ground = land.getImageData(0, 0, w, h);
  harden(ground.data, w);
  const skyline = skylineOf(ground.data, w, Math.min(w, Math.ceil(words / DOT)));
  const over = Math.max(1, Math.min(DARKENS_OVER / DOT, (h - skyline) * 0.8));
  dither(ground.data, w, palette, (y) => (y + 1 - skyline) / over);
  land.putImageData(ground, 0, 0);
  return { scene, back: back.canvas, land: land.canvas, skyline: skyline * DOT };
}
