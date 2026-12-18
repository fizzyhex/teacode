// Favicon stand-ins (owner, 2026-12-18): Discord can't show a site's favicon
// inline, so each domain in a "viewing:" line gets an animated, line-boiled
// coloured circle instead, the owner's three-frame pixel art recoloured ten ways.
//
//  - The source frames (assets/discord/standins/source/favicon-stand-in-{1,2,3}.png)
//    are a grey (194) fill with a boiling white outline.
//  - Recolouring: the fill becomes the colour; pixels lighter than the fill blend
//    towards the outline shade, darker ones scale down from the colour. Alpha is kept.
//  - The shade is a darker, hue-shifted one (HSV: hue 18% of the way towards
//    250°, saturation ×1.15 + 0.05, value ×0.58); grey and dark keep a light
//    outline instead, the colour halfway to white (a dark one would vanish on
//    Discord's dark theme).
//  - Scaled ×2 nearest-neighbour to 128×128 and saved as a lossless animated
//    WebP, 150 ms a frame, looping (scripts/gen-favicon-standins.ts).
//
// The arithmetic follows the owner's preview script (Python colorsys and
// round-half-even) so the committed set is pixel-identical to the previews.
//
// pickStandin chooses a domain's colour from its fetched favicon.

import { inflateSync } from "node:zlib";

export const STANDIN_COLOURS = ["grey", "dark", "red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"] as const;
export type StandinColour = (typeof STANDIN_COLOURS)[number];

/** Each variant's fill. */
export const STANDIN_FILL: Readonly<Record<StandinColour, readonly [number, number, number]>> = {
  grey: [194, 194, 194],
  dark: [58, 58, 64],
  red: [229, 72, 77],
  orange: [247, 107, 21],
  yellow: [255, 197, 61],
  green: [70, 167, 88],
  teal: [18, 165, 148],
  blue: [62, 99, 221],
  purple: [142, 78, 198],
  pink: [214, 64, 159],
};

/** The source art's fill level: lighter pixels are outline, darker ones shading. */
const SOURCE_FILL = 194;
export const STANDIN_SCALE = 2;
export const STANDIN_FRAME_MS = 150;

/** Python's float `%` (the result takes the divisor's sign). */
function pyMod(a: number, b: number): number {
  let m = a % b;
  if (m !== 0 && b < 0 !== m < 0) m += b;
  return m;
}

/** Python's round(): halves go to the even neighbour. */
export function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** colorsys.rgb_to_hsv (0..1 in and out). */
export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const maxc = Math.max(r, g, b);
  const minc = Math.min(r, g, b);
  const v = maxc;
  if (minc === maxc) return [0, 0, v];
  const rangec = maxc - minc;
  const s = rangec / maxc;
  const rc = (maxc - r) / rangec;
  const gc = (maxc - g) / rangec;
  const bc = (maxc - b) / rangec;
  let h: number;
  if (r === maxc) h = bc - gc;
  else if (g === maxc) h = 2.0 + rc - bc;
  else h = 4.0 + gc - rc;
  h = pyMod(h / 6.0, 1.0);
  return [h, s, v];
}

/** colorsys.hsv_to_rgb (0..1 in and out). */
export function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  if (s === 0.0) return [v, v, v];
  let i = Math.trunc(h * 6.0);
  const f = h * 6.0 - i;
  const p = v * (1.0 - s);
  const q = v * (1.0 - s * f);
  const t = v * (1.0 - s * (1.0 - f));
  i = pyMod(i, 6);
  switch (i) {
    case 0:
      return [v, t, p];
    case 1:
      return [q, v, p];
    case 2:
      return [p, v, t];
    case 3:
      return [p, q, v];
    case 4:
      return [t, p, v];
    default:
      return [v, p, q];
  }
}

/** The outline colour of a variant (not rounded for grey and dark, as in the preview script). */
export function standinShade(colour: StandinColour): [number, number, number] {
  const c = STANDIN_FILL[colour];
  if (colour === "grey" || colour === "dark") return [(c[0] + 255) / 2, (c[1] + 255) / 2, (c[2] + 255) / 2];
  let [h, s, v] = rgbToHsv(c[0] / 255, c[1] / 255, c[2] / 255);
  const target = 250 / 360;
  const d = pyMod(target - h + 0.5, 1) - 0.5;
  h = pyMod(h + 0.18 * d, 1);
  s = Math.min(1, s * 1.15 + 0.05);
  v = v * 0.58;
  const rgb = hsvToRgb(h, s, v);
  return [roundHalfEven(rgb[0] * 255), roundHalfEven(rgb[1] * 255), roundHalfEven(rgb[2] * 255)];
}

export interface Rgba {
  width: number;
  height: number;
  /** RGBA, 4 bytes a pixel, not premultiplied. */
  data: Uint8Array;
}

/** One source frame recoloured (same size). The source is grey: its green channel is its level. */
export function recolourFrame(src: Rgba, colour: StandinColour): Rgba {
  const c = STANDIN_FILL[colour];
  const sh = standinShade(colour);
  const out = new Uint8Array(src.data.length);
  for (let i = 0; i < src.data.length; i += 4) {
    const g = src.data[i + 1]!;
    for (let k = 0; k < 3; k++) {
      let x: number;
      if (g >= SOURCE_FILL) {
        const t = (g - SOURCE_FILL) / (255 - SOURCE_FILL);
        x = c[k]! + (sh[k]! - c[k]!) * t;
      } else {
        x = (c[k]! * g) / SOURCE_FILL;
      }
      out[i + k] = roundHalfEven(x);
    }
    out[i + 3] = src.data[i + 3]!;
  }
  return { width: src.width, height: src.height, data: out };
}

/** Scales up by a whole factor, nearest-neighbour (the owner's rule for any upscale). */
export function scaleNearest(src: Rgba, factor: number): Rgba {
  const w = src.width * factor;
  const h = src.height * factor;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = Math.floor(y / factor);
    for (let x = 0; x < w; x++) {
      const s = (sy * src.width + Math.floor(x / factor)) * 4;
      const d = (y * w + x) * 4;
      out[d] = src.data[s]!;
      out[d + 1] = src.data[s + 1]!;
      out[d + 2] = src.data[s + 2]!;
      out[d + 3] = src.data[s + 3]!;
    }
  }
  return { width: w, height: h, data: out };
}

// --- PNG (decode: 8-bit greyscale, RGB, palette, grey+alpha and RGBA, not interlaced) ---

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

export function isPng(bytes: Uint8Array): boolean {
  return bytes.length > 8 && PNG_SIG.every((b, i) => bytes[i] === b);
}

/** Width and height from a PNG's header, or null. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (!isPng(bytes) || bytes.length < 24) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

export function decodePng(bytes: Uint8Array): Rgba {
  if (!isPng(bytes)) throw new Error("not a PNG");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let depth = 0;
  let type = 0;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const len = dv.getUint32(pos);
    const kind = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
    const body = bytes.subarray(pos + 8, pos + 8 + len);
    if (kind === "IHDR") {
      width = dv.getUint32(pos + 8);
      height = dv.getUint32(pos + 12);
      depth = body[8]!;
      type = body[9]!;
      interlace = body[12]!;
    } else if (kind === "PLTE") palette = body;
    else if (kind === "tRNS") trns = body;
    else if (kind === "IDAT") idat.push(body);
    else if (kind === "IEND") break;
    pos += 12 + len;
  }
  if (depth !== 8 || interlace !== 0) throw new Error(`unsupported PNG (depth ${depth}, interlace ${interlace})`);
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
  if (!channels) throw new Error(`unsupported PNG colour type ${type}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = new Uint8Array(height * stride);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const cur = px.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels]! : 0;
      const b = prev[x]!;
      const c = x >= channels ? prev[x - channels]! : 0;
      let v = line[x]!;
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 255;
    }
    prev = cur;
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * channels;
    const d = i * 4;
    if (type === 6) data.set(px.subarray(s, s + 4), d);
    else if (type === 2) {
      data.set(px.subarray(s, s + 3), d);
      data[d + 3] = 255;
    } else if (type === 0 || type === 4) {
      data[d] = data[d + 1] = data[d + 2] = px[s]!;
      data[d + 3] = type === 4 ? px[s + 1]! : 255;
    } else {
      const k = px[s]!;
      data[d] = palette?.[k * 3] ?? 0;
      data[d + 1] = palette?.[k * 3 + 1] ?? 0;
      data[d + 2] = palette?.[k * 3 + 2] ?? 0;
      data[d + 3] = trns && k < trns.length ? trns[k]! : 255;
    }
  }
  return { width, height, data };
}

// --- animated WebP (RIFF: VP8X + ANIM + one ANMF a frame, each holding a lossless VP8L) ---

function u24(n: number): number[] {
  return [n & 255, (n >> 8) & 255, (n >> 16) & 255];
}

function chunk(tag: string, body: Uint8Array): Uint8Array {
  const pad = body.length & 1;
  const out = new Uint8Array(8 + body.length + pad);
  out.set([...tag].map((ch) => ch.charCodeAt(0)), 0);
  new DataView(out.buffer).setUint32(4, body.length, true);
  out.set(body, 8);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The image chunk (VP8L) of a still lossless WebP file. */
export function stillWebpImageChunk(file: Uint8Array): Uint8Array {
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  let pos = 12;
  while (pos + 8 <= file.length) {
    const tag = String.fromCharCode(...file.subarray(pos, pos + 4));
    const len = dv.getUint32(pos + 4, true);
    if (tag === "VP8L" || tag === "VP8 ") return file.subarray(pos, pos + 8 + len + (len & 1));
    pos += 8 + len + (len & 1);
  }
  throw new Error("no image chunk in the WebP");
}

/**
 * Muxes still lossless WebP files (one a frame, all the canvas size) into an
 * animated WebP that loops forever: each frame replaces the last (no blending).
 */
export function muxAnimatedWebp(frames: Uint8Array[], width: number, height: number, frameMs: number): Uint8Array {
  const vp8x = new Uint8Array([0x12, 0, 0, 0, ...u24(width - 1), ...u24(height - 1)]); // alpha + animation
  const anim = new Uint8Array([0, 0, 0, 0, 0, 0]); // transparent background, loop forever
  const anmf = frames.map((f) =>
    chunk("ANMF", concat([new Uint8Array([...u24(0), ...u24(0), ...u24(width - 1), ...u24(height - 1), ...u24(frameMs), 0b10]), stillWebpImageChunk(f)])),
  );
  const body = concat([new TextEncoder().encode("WEBP"), chunk("VP8X", vp8x), chunk("ANIM", anim), ...anmf]);
  const out = new Uint8Array(8 + body.length);
  out.set(new TextEncoder().encode("RIFF"), 0);
  new DataView(out.buffer).setUint32(4, body.length, true);
  out.set(body, 8);
  return out;
}

// --- a domain's colour, from its favicon ---

/** Each coloured variant's hue (degrees), from its fill. */
const VARIANT_HUES: ReadonlyArray<[StandinColour, number]> = (["red", "orange", "yellow", "green", "teal", "blue", "purple", "pink"] as const).map(
  (c) => {
    const f = STANDIN_FILL[c];
    return [c, rgbToHsv(f[0] / 255, f[1] / 255, f[2] / 255)[0] * 360];
  },
);

/** Saturation and value a pixel needs to count as coloured. */
const MIN_SATURATION = 0.3;
const MIN_VALUE = 0.2;
/** The share of opaque pixels that must be coloured for the icon to get a colour. */
const MIN_COLOURED_SHARE = 0.15;

function hueDistance(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * The stand-in for a favicon (RGBA pixels, any size): its opaque pixels; when
 * enough are saturated, the variant nearest their dominant hue; otherwise grey
 * for a light icon and dark for a dark one. Grey when there's nothing to go on.
 */
export function pickStandin(img: Rgba): StandinColour {
  const bins = new Array<number>(36).fill(0);
  let opaque = 0;
  let coloured = 0;
  let lightness = 0;
  for (let i = 0; i < img.data.length; i += 4) {
    if (img.data[i + 3]! < 128) continue;
    opaque++;
    const r = img.data[i]! / 255;
    const g = img.data[i + 1]! / 255;
    const b = img.data[i + 2]! / 255;
    lightness += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const [h, s, v] = rgbToHsv(r, g, b);
    if (s >= MIN_SATURATION && v >= MIN_VALUE) {
      coloured++;
      bins[Math.floor(h * 36) % 36]! += s * v;
    }
  }
  if (opaque === 0) return "grey";
  if (coloured / opaque >= MIN_COLOURED_SHARE) {
    // The dominant hue: the heaviest 30° window of bins, its weighted mean.
    let best = 0;
    let bestWeight = -1;
    for (let i = 0; i < 36; i++) {
      const w = bins[(i + 35) % 36]! + bins[i]! + bins[(i + 1) % 36]!;
      if (w > bestWeight) {
        bestWeight = w;
        best = i;
      }
    }
    let x = 0;
    let y = 0;
    for (const j of [best - 1, best, best + 1]) {
      const k = (j + 36) % 36;
      const a = ((k + 0.5) * 10 * Math.PI) / 180;
      x += Math.cos(a) * bins[k]!;
      y += Math.sin(a) * bins[k]!;
    }
    const hue = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
    let pick: StandinColour = "grey";
    let nearest = Infinity;
    for (const [c, h] of VARIANT_HUES) {
      const d = hueDistance(hue, h);
      if (d < nearest) {
        nearest = d;
        pick = c;
      }
    }
    return pick;
  }
  return lightness / opaque >= 0.45 ? "grey" : "dark";
}

/** The share of an icon's pixels that must be see-through for it to count as "on a transparent background". */
const BACKING_MIN_CLEAR = 0.2;

/**
 * A favicon that is mostly dark on a transparent background (GitHub's): it
 * vanishes on a dark chip, so the chips put a small light square behind it.
 * "Mostly dark" is the stand-in analysis's own call (`pickStandin` says dark).
 */
export function needsLightBacking(img: Rgba): boolean {
  const pixels = img.data.length / 4;
  if (pixels === 0) return false;
  let clear = 0;
  for (let i = 3; i < img.data.length; i += 4) if (img.data[i]! < 128) clear++;
  return clear / pixels >= BACKING_MIN_CLEAR && pickStandin(img) === "dark";
}
