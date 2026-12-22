import { open } from "node:fs/promises";
import { extname, resolve } from "node:path";
import type { ReflectionPicture } from "@teacode/protocol";
import { isNonLocalPath } from "@teacode/protocol/file-links";
import { transcriptFileAbs } from "../server/web.ts";
import type { LoggedPicture } from "./picture-log.ts";

/** What the clients can show. */
const SHOWN = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
/** Smaller than this either way is an icon or a swatch, not a picture. */
const MIN_SIDE = 96;
const MAX_BYTES = 40 * 1024 * 1024;
/** Enough of a file for its size in pixels (a photo's can come after its metadata) and to know a copy of it. */
const HEAD = 64 * 1024;

/**
 * Looks at the files behind logged pictures, remembering each until it
 * changes. Null for one that's gone, can't be shown or is too small.
 */
export class PictureFiles {
  private readonly seen = new Map<string, { size: number; mtimeMs: number; print: string | null }>();

  /** The file's contents in short, the same for a copy of it. */
  async print(path: string): Promise<string | null> {
    if (isNonLocalPath(path) || !SHOWN.has(extname(path).toLowerCase())) return null;
    const file = await open(path, "r").catch(() => null);
    if (!file) return null;
    try {
      const { size, mtimeMs } = await file.stat();
      const known = this.seen.get(path);
      if (known && known.size === size && known.mtimeMs === mtimeMs) return known.print;
      let print: string | null = null;
      if (size > 0 && size <= MAX_BYTES) {
        const head = Buffer.alloc(Math.min(size, HEAD));
        const { bytesRead } = await file.read(head, 0, head.length, 0);
        const box = pixelSize(head.subarray(0, bytesRead));
        if (box && Math.min(box.width, box.height) >= MIN_SIDE) print = `${size}:${Bun.hash(head).toString(36)}`;
      }
      this.seen.set(path, { size, mtimeMs, print });
      return print;
    } catch {
      return null;
    } finally {
      await file.close();
    }
  }
}

/** Up to `limit` of `logged` that can be shown, newest first; none whose print is in `shown`, which gains theirs. */
export async function showablePictures(
  logged: readonly LoggedPicture[],
  session: { id: string; title: string; cwd?: string },
  files: PictureFiles,
  limit: number,
  shown = new Set<string>(),
): Promise<ReflectionPicture[]> {
  const out: ReflectionPicture[] = [];
  for (const pic of [...logged].sort((a, b) => b.at.localeCompare(a.at))) {
    if (out.length >= limit) break;
    const path = resolve(transcriptFileAbs(pic.path.replaceAll("\\", "/"), session));
    const print = await files.print(path);
    if (!print || shown.has(print)) continue;
    shown.add(print);
    out.push({ path, at: pic.at, source: pic.source, sessionId: session.id, sessionTitle: session.title });
  }
  return out;
}

/**
 * A picture's size from the start of its file, by its bytes and not its name;
 * null for anything that isn't one of the formats shown.
 */
export function pixelSize(b: Buffer): { width: number; height: number } | null {
  const tag = (at: number, text: string) => b.length >= at + text.length && b.toString("latin1", at, at + text.length) === text;
  if (tag(0, "\x89PNG\r\n\x1a\n") && b.length >= 24) return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if ((tag(0, "GIF87a") || tag(0, "GIF89a")) && b.length >= 10) return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (tag(0, "BM") && b.length >= 26) return { width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) };
  if (tag(0, "RIFF") && tag(8, "WEBP") && b.length >= 30) {
    if (tag(12, "VP8X")) return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    if (tag(12, "VP8L")) {
      const bits = b.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (tag(12, "VP8 ")) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) return jpegSize(b);
  return null;
}

function jpegSize(b: Buffer): { width: number; height: number } | null {
  let at = 2;
  while (at + 9 <= b.length) {
    if (b[at] !== 0xff) return null;
    const marker = b[at + 1]!;
    if (marker === 0xff) {
      at++;
      continue;
    }
    // A start-of-frame marker: C0 to CF, but for the tables and the reserved one.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
    }
    at += 2 + b.readUInt16BE(at + 2);
  }
  // Its frame comes after more metadata than was read: a photo, if a talkative one.
  return at > HEAD - 9 ? { width: MIN_SIDE, height: MIN_SIDE } : null;
}
