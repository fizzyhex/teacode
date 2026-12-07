import { createHash } from "node:crypto";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { getDefaultStoragePaths } from "../storage/paths.ts";
import type { CanonicalMessage, ToolResultMedia } from "./types.ts";

/**
 * Turns an image on disk into something every vision model accepts cheaply.
 *
 * Phone photos are routinely 8000+ px and several MB; Anthropic rejects
 * images over 8000 px or 5 MB, other vendors silently downscale them after
 * paying to upload them. Images already inside the budget are sent as-is;
 * anything else is resized (longest side ≤ 2048 px) and re-encoded with
 * Bun's built-in `Bun.Image` (libjpeg-turbo / libspng / libwebp).
 */

/** Longest side sent to a model. Claude, Gemini and GPT all tile/scale at or below this. */
export const MODEL_IMAGE_MAX_SIDE = 2048;
/** Images at or under this size (and side) are passed through untouched. */
export const MODEL_IMAGE_PASSTHROUGH_BYTES = 512 * 1024;
/** Re-encodes above this size get another, smaller pass. */
const MODEL_IMAGE_TARGET_BYTES = 800 * 1024;
/** Refuse to decode anything claiming more pixels than this (~100 MP). */
const MAX_DECODE_PIXELS = 100_000_000;
/** Hard cap for an image we can't decode but would otherwise pass through. */
const RAW_FALLBACK_MAX_BYTES = 5 * 1024 * 1024;

const PASSTHROUGH_FORMATS = new Set(["jpeg", "png", "webp"]);
const FORMAT_MIME: Record<string, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
};
const MIME_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" };

export interface PreparedImage {
  bytes: Uint8Array;
  mimeType: string;
  width?: number;
  height?: number;
  /** True when the bytes are the original file, untouched. */
  original: boolean;
  /** Source file size in bytes. */
  sourceBytes: number;
  sourceWidth?: number;
  sourceHeight?: number;
}

interface CacheEntry {
  key: string;
  value: PreparedImage | null;
}

const CACHE_LIMIT = 24;
const cache = new Map<string, CacheEntry>();

function cacheKey(path: string): string | null {
  try {
    const st = statSync(path);
    return `${path}\0${st.size}\0${st.mtimeMs}`;
  } catch {
    return null;
  }
}

async function encode(
  source: Uint8Array,
  format: "jpeg" | "png" | "webp",
  maxSide: number,
  quality: number,
): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  let img = new Bun.Image(source, { maxPixels: MAX_DECODE_PIXELS }).resize(maxSide, maxSide, {
    fit: "inside",
    withoutEnlargement: true,
  });
  if (format === "jpeg") img = img.jpeg({ quality });
  else if (format === "png") img = img.png({ compressionLevel: 9 });
  else img = img.webp({ quality });
  const bytes = await img.bytes();
  const md = await new Bun.Image(bytes).metadata();
  return { bytes, width: md.width, height: md.height };
}

async function prepareUncached(path: string, mimeHint?: string): Promise<PreparedImage | null> {
  const source = new Uint8Array(await readFile(path));
  if (source.length === 0) return null;
  let md: { width: number; height: number; format: string };
  try {
    md = await new Bun.Image(source, { maxPixels: MAX_DECODE_PIXELS }).metadata();
  } catch {
    // Not decodable here (unusual codec, damaged file): send it raw if it is small.
    if (source.length > RAW_FALLBACK_MAX_BYTES || !mimeHint?.startsWith("image/")) return null;
    return { bytes: source, mimeType: mimeHint, original: true, sourceBytes: source.length };
  }
  const base = { sourceBytes: source.length, sourceWidth: md.width, sourceHeight: md.height };
  const longest = Math.max(md.width, md.height);
  if (PASSTHROUGH_FORMATS.has(md.format) && longest <= MODEL_IMAGE_MAX_SIDE && source.length <= MODEL_IMAGE_PASSTHROUGH_BYTES) {
    return { ...base, bytes: source, mimeType: FORMAT_MIME[md.format]!, width: md.width, height: md.height, original: true };
  }
  try {
    // Photos stay JPEG; screenshots and anything with possible transparency stay lossless when that fits.
    if (md.format === "jpeg" || md.format === "heic" || md.format === "avif") {
      let out = await encode(source, "jpeg", MODEL_IMAGE_MAX_SIDE, 82);
      if (out.bytes.length > MODEL_IMAGE_TARGET_BYTES) out = await encode(source, "jpeg", 1568, 72);
      return { ...base, ...out, mimeType: "image/jpeg", original: false };
    }
    let out = await encode(source, "png", MODEL_IMAGE_MAX_SIDE, 0);
    let mimeType = "image/png";
    if (out.bytes.length > MODEL_IMAGE_TARGET_BYTES) {
      out = await encode(source, "webp", MODEL_IMAGE_MAX_SIDE, 85);
      mimeType = "image/webp";
      if (out.bytes.length > MODEL_IMAGE_TARGET_BYTES) out = await encode(source, "webp", 1568, 75);
    }
    return { ...base, ...out, mimeType, original: false };
  } catch {
    if (source.length > RAW_FALLBACK_MAX_BYTES || !FORMAT_MIME[md.format]) return null;
    return { ...base, bytes: source, mimeType: FORMAT_MIME[md.format]!, width: md.width, height: md.height, original: true };
  }
}

/**
 * Model-ready bytes for the image at `path` (resized/re-encoded only when
 * needed), or null when it can't be read or made small enough. Cached by
 * path, size and mtime, since history images are re-sent every turn.
 */
export async function prepareImageForModel(path: string, mimeHint?: string): Promise<PreparedImage | null> {
  const key = cacheKey(path);
  if (!key) return null;
  const hit = cache.get(path);
  if (hit && hit.key === key) {
    cache.delete(path);
    cache.set(path, hit);
    return hit.value;
  }
  let value: PreparedImage | null;
  try {
    value = await prepareUncached(path, mimeHint);
  } catch {
    value = null;
  }
  cache.set(path, { key, value });
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  return value;
}

/**
 * Like {@link prepareImageForModel}, but returns a file path (for transports
 * that take local image paths): the original when it is already model-ready,
 * else a derivative written under TeaCode's tmp root.
 */
export async function prepareImageFile(path: string, mimeHint?: string): Promise<{ path: string; prepared: PreparedImage } | null> {
  const prepared = await prepareImageForModel(path, mimeHint);
  if (!prepared) return null;
  if (prepared.original) return { path, prepared };
  const key = cacheKey(path) ?? path;
  const name = `${createHash("sha256").update(key).digest("hex").slice(0, 24)}.${MIME_EXT[prepared.mimeType] ?? "img"}`;
  const dir = join(getDefaultStoragePaths().tmpRoot, "model-images");
  const out = join(dir, name);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(out, prepared.bytes);
  } catch {
    return null;
  }
  return { path: out, prepared };
}

/** One-line description of what was sent, e.g. "2048×1152 image/jpeg, 145KB (from 8064×4536, 4.6MB)". */
export function describePreparedImage(p: PreparedImage): string {
  const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`);
  const dims = p.width && p.height ? `${p.width}×${p.height} ` : "";
  const from =
    p.original || !p.sourceWidth ? "" : ` (downscaled from ${p.sourceWidth}×${p.sourceHeight}, ${kb(p.sourceBytes)})`;
  return `${dims}${p.mimeType}, ${kb(p.bytes.length)}${from}`;
}

/** Image attachments of the newest user message, for transports that take images in the prompt. */
export function latestUserImages(messages: CanonicalMessage[]): ToolResultMedia[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== "user") continue;
    return (m.media ?? []).filter((x) => x.kind === "image");
  }
  return [];
}

/** Appended to a prompt whose attached images travel as native image blocks. */
export function inlineImagesNote(count: number): string {
  return count === 1
    ? "(The attached image is included in this message as an image; look at it directly rather than with `tc read`.)"
    : `(The ${count} attached images are included in this message as images; look at them directly rather than with \`tc read\`.)`;
}
