#!/usr/bin/env bun
/**
 * `bun run scripts/gen-favicon-standins.ts`: rebuilds the Discord favicon
 * stand-ins, assets/discord/standins/standin-<colour>-128.webp, from the
 * owner's three frames in assets/discord/standins/source/. The recolour is in
 * packages/daemon/src/discord/emoji/standins.ts; the upscale is ×2
 * nearest-neighbour; each is a lossless animated WebP at 150 ms a frame.
 * Re-run scripts/gen-emoji-assets.ts afterwards if the set of files changed.
 * The output is pixel-identical to the owner's previews (2026-12-18).
 */
import path from "node:path";
import { rgbaToWebp } from "../packages/daemon/src/discord/raster.ts";
import {
  decodePng,
  muxAnimatedWebp,
  recolourFrame,
  scaleNearest,
  STANDIN_COLOURS,
  STANDIN_FRAME_MS,
  STANDIN_SCALE,
} from "../packages/daemon/src/discord/emoji/standins.ts";

const ROOT = path.resolve(import.meta.dir, "..");
const DIR = path.join(ROOT, "assets/discord/standins");
const SOURCE = path.join(DIR, "source");

const frames = await Promise.all(
  [1, 2, 3].map(async (i) => decodePng(new Uint8Array(await Bun.file(path.join(SOURCE, `favicon-stand-in-${i}.png`)).arrayBuffer()))),
);
for (const colour of STANDIN_COLOURS) {
  const stills: Uint8Array[] = [];
  let size = 0;
  for (const f of frames) {
    const big = scaleNearest(recolourFrame(f, colour), STANDIN_SCALE);
    size = big.width;
    stills.push(await rgbaToWebp(big.data, big.width, big.height));
  }
  const out = muxAnimatedWebp(stills, size, size, STANDIN_FRAME_MS);
  const name = `standin-${colour}-${size}.webp`;
  await Bun.write(path.join(DIR, name), out);
  console.log(`wrote assets/discord/standins/${name} (${out.length} bytes)`);
}
