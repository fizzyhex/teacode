// SVG -> lossless WebP, in-process: resvg (wasm) draws, libwebp (wasm, via
// @jsquash/webp) encodes. Both .wasm files are embedded as `type: "file"`
// imports, so this works from source and from inside a `bun build --compile`
// binary alike (Bun.file reads the embedded copy from its virtual FS).
import resvgWasmPath from "@resvg/resvg-wasm/index_bg.wasm" with { type: "file" };
import webpWasmPath from "@jsquash/webp/codec/enc/webp_enc_simd.wasm" with { type: "file" };
import plexRegularPath from "./fonts/IBMPlexSans-Regular.ttf" with { type: "file" };
import plexSemiBoldPath from "./fonts/IBMPlexSans-SemiBold.ttf" with { type: "file" };
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { init as initWebp, default as encodeWebp } from "@jsquash/webp/encode.js";

export interface SvgToWebpOptions {
  /** Output width in px (height follows the aspect ratio). Default: the SVG's own width. */
  width?: number;
  /** CSS colour painted behind the drawing. Default: transparent. */
  background?: string;
  /**
   * Raw font files (ttf/otf). resvg-wasm cannot see system fonts, so SVG text
   * draws only in fonts given here. Default: the embedded IBM Plex Sans (OFL),
   * which also answers to every generic/unknown family.
   */
  fonts?: Uint8Array[];
}

const PLEX = "IBM Plex Sans";
let ready: Promise<void> | undefined;
let defaultFonts: Promise<Uint8Array[]> | undefined;

/** The embedded font files (read once; Bun.file reads the compiled binary's virtual FS too). */
function embeddedFonts(): Promise<Uint8Array[]> {
  defaultFonts ??= Promise.all([plexRegularPath, plexSemiBoldPath].map(async (p) => new Uint8Array(await Bun.file(p).arrayBuffer())));
  return defaultFonts;
}

function load(): Promise<void> {
  ready ??= (async () => {
    const [resvg, webp] = await Promise.all([Bun.file(resvgWasmPath).arrayBuffer(), Bun.file(webpWasmPath).arrayBuffer()]);
    await Promise.all([initWasm(new WebAssembly.Module(resvg)), initWebp(new WebAssembly.Module(webp))]);
  })();
  ready.catch(() => (ready = undefined));
  return ready;
}

/** Rasterizes `svg` and returns a PNG file. */
export async function svgToPng(svg: string, opts: SvgToWebpOptions = {}): Promise<Uint8Array> {
  const [, fonts] = await Promise.all([load(), opts.fonts ? Promise.resolve(opts.fonts) : embeddedFonts()]);
  const resvg = new Resvg(svg, {
    ...(opts.width ? { fitTo: { mode: "width" as const, value: opts.width } } : {}),
    ...(opts.background ? { background: opts.background } : {}),
    font: { loadSystemFonts: false, fontBuffers: fonts, defaultFontFamily: PLEX, sansSerifFamily: PLEX },
  });
  const img = resvg.render();
  try {
    return img.asPng();
  } finally {
    img.free();
    resvg.free();
  }
}

/** Rasterizes `svg` and returns a lossless WebP file. */
export async function svgToWebp(svg: string, opts: SvgToWebpOptions = {}): Promise<Uint8Array> {
  const [, fonts] = await Promise.all([load(), opts.fonts ? Promise.resolve(opts.fonts) : embeddedFonts()]);
  const resvg = new Resvg(svg, {
    ...(opts.width ? { fitTo: { mode: "width" as const, value: opts.width } } : {}),
    ...(opts.background ? { background: opts.background } : {}),
    font: {
      loadSystemFonts: false,
      fontBuffers: fonts,
      ...(opts.fonts ? {} : { defaultFontFamily: PLEX, sansSerifFamily: PLEX, serifFamily: PLEX, monospaceFamily: PLEX }),
    },
  });
  const img = resvg.render();
  try {
    const pixels = new Uint8ClampedArray(img.pixels);
    const out = await encodeWebp({ data: pixels, width: img.width, height: img.height } as ImageData, {
      lossless: 1,
      exact: 1,
      quality: 100,
    });
    return new Uint8Array(out);
  } finally {
    img.free();
    resvg.free();
  }
}

/** Encodes RGBA pixels (not premultiplied) as a lossless WebP that keeps every pixel exactly. */
export async function rgbaToWebp(data: Uint8Array, width: number, height: number): Promise<Uint8Array> {
  await load();
  const out = await encodeWebp({ data: new Uint8ClampedArray(data), width, height } as ImageData, { lossless: 1, exact: 1, quality: 100 });
  return new Uint8Array(out);
}

/**
 * Draws a raster image (PNG, JPEG or GIF bytes) or an SVG at `size`×`size`,
 * fitted and centred: a PNG of it and its pixels (RGBA, not premultiplied).
 * `nearest`: scaled up nearest-neighbour (pixel art, small icons).
 */
export async function rasterizeIcon(
  bytes: Uint8Array,
  mime: string,
  size: number,
  opts: { nearest?: boolean } = {},
): Promise<{ png: Uint8Array; pixels: Uint8Array }> {
  await load();
  const svg =
    mime === "image/svg+xml"
      ? new TextDecoder().decode(bytes)
      : `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
        `<image width="${size}" height="${size}" preserveAspectRatio="xMidYMid meet"${opts.nearest ? ' image-rendering="optimizeSpeed"' : ""} ` +
        `href="data:${mime};base64,${Buffer.from(bytes).toString("base64")}"/></svg>`;
  const resvg = new Resvg(svg, { fitTo: { mode: "width", value: size }, font: { loadSystemFonts: false } });
  const img = resvg.render();
  try {
    if (img.width === 0 || img.height === 0) throw new Error("empty image");
    // resvg's pixels are premultiplied.
    const pixels = new Uint8Array(img.pixels);
    for (let i = 0; i < pixels.length; i += 4) {
      const a = pixels[i + 3]!;
      if (a === 0 || a === 255) continue;
      for (let k = 0; k < 3; k++) pixels[i + k] = Math.min(255, Math.round((pixels[i + k]! * 255) / a));
    }
    return { png: img.asPng(), pixels };
  } finally {
    img.free();
    resvg.free();
  }
}
