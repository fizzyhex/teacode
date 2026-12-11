// Catalog entry -> a 128x128 emoji image for Discord: SVGs are tinted, padded to a
// square and rasterized to PNG; ready-made images (the animated bubbles) pass through.
import { createHash } from "node:crypto";
import { svgToPng } from "../raster.ts";
import { EMOJI_ASSETS } from "./assets.generated.ts";
import { EMOJI_CATALOG, type EmojiSpec } from "./catalog.ts";

export const EMOJI_SIZE = 128;
/** Space kept clear on each side, so glyphs don't touch the edge of the emoji cell. */
const PAD = 8;
/** Discord's limit for an emoji upload. */
export const EMOJI_MAX_BYTES = 256 * 1024;

export interface BuiltEmoji {
  spec: EmojiSpec;
  image: Uint8Array;
  mime: "image/png" | "image/gif" | "image/webp";
  /** sha256 of the image (so it also changes when the build recipe does). */
  hash: string;
}

/** The SVG for `spec`: currentColor replaced, rotated, centred and fitted into a padded square. */
export function emojiSvg(spec: EmojiSpec, source: string): string {
  const root = /<svg\b[^>]*>/.exec(source);
  const end = source.lastIndexOf("</svg>");
  if (!root || end < 0) throw new Error(`${spec.src}: not an SVG`);
  const vb = /viewBox="([^"]*)"/.exec(root[0])?.[1];
  if (!vb) throw new Error(`${spec.src}: no viewBox`);
  const [x, y, w, h] = vb.trim().split(/[\s,]+/).map(Number) as [number, number, number, number];
  const inner = source.slice(root.index + root[0].length, end).replaceAll("currentColor", spec.tint);
  const attrs = root[0]
    .slice(4, -1)
    .replace(/\s(?:width|height|x|y|style|preserveAspectRatio)="[^"]*"/g, "")
    .replace(/\sxmlns="[^"]*"/, "")
    .replaceAll("currentColor", spec.tint);
  const size = EMOJI_SIZE - 2 * PAD;
  const rot = spec.rotate ? ` transform="rotate(${spec.rotate} ${x + w / 2} ${y + h / 2})"` : "";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${EMOJI_SIZE}" height="${EMOJI_SIZE}" viewBox="0 0 ${EMOJI_SIZE} ${EMOJI_SIZE}">` +
    `<svg${attrs} x="${PAD}" y="${PAD}" width="${size}" height="${size}" preserveAspectRatio="xMidYMid meet"><g${rot}>${inner}</g></svg></svg>`
  );
}

/** Builds one emoji image. */
export async function buildEmoji(spec: EmojiSpec): Promise<BuiltEmoji> {
  const path = EMOJI_ASSETS[spec.src];
  if (!path) throw new Error(`no embedded asset for ${spec.src} (run scripts/gen-emoji-assets.ts)`);
  const svg = spec.src.endsWith(".svg");
  const image = svg
    ? await svgToPng(emojiSvg(spec, await Bun.file(path).text()), { width: EMOJI_SIZE })
    : new Uint8Array(await Bun.file(path).arrayBuffer());
  const ext = spec.src.slice(spec.src.lastIndexOf(".") + 1);
  const mime = svg || ext === "png" ? "image/png" : ext === "gif" ? "image/gif" : ext === "webp" ? "image/webp" : null;
  if (!mime) throw new Error(`${spec.src}: emoji images are SVG, PNG, GIF or WebP`);
  if (image.byteLength > EMOJI_MAX_BYTES) throw new Error(`${spec.name}: ${image.byteLength} bytes exceeds Discord's emoji limit`);
  return { spec, image, mime, hash: createHash("sha256").update(image).digest("hex") };
}

/** Builds the whole catalog (a spec that fails to build is skipped and reported through `onError`). */
export async function buildAllEmoji(
  catalog: readonly EmojiSpec[] = EMOJI_CATALOG,
  onError?: (spec: EmojiSpec, err: unknown) => void,
): Promise<BuiltEmoji[]> {
  const out: BuiltEmoji[] = [];
  for (const spec of catalog) {
    try {
      out.push(await buildEmoji(spec));
    } catch (err) {
      onError?.(spec, err);
    }
  }
  return out;
}
