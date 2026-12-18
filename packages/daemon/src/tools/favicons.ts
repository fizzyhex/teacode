// Favicons of the sites agents open (owner, 2026-12-18): the PWA and the
// desktop show a chip with each site's icon beside web_search, web_fetch and
// browser cards, and Discord a stand-in circle coloured from it.
//
//  - The daemon fetches each icon from the site itself (its /favicon.ico, else
//    the <link rel="icon"> its home page names), never through a third-party
//    favicon service, which would learn every site the agents visit.
//  - Only for hosts a tool card already named (`allow`), or whose icon is
//    already cached: the route can't be used to make the daemon fetch anything.
//  - Each hop is vetted like a sandboxed fetch (no names that resolve to this
//    machine or a private network) and pinned to the vetted address.
//  - Kept in `~/.teacode/favicons/<host>.png`, 32×32 (a small icon scaled up
//    nearest-neighbour), with `<host>.json` holding its stand-in colour, for
//    30 days; an icon that couldn't be had is tried again after a day.
//  - A linked device's session's sites come from that device's daemon
//    (`/favicon/@<device>/<host>`, owner only, over the mesh link: `fromPeer`),
//    and a copy is kept here like any other.
//  - The PWA (CSP `img-src 'self' blob: data:`) and the desktop load them
//    from `GET /favicon/<host>`; a missing one is a letter tile there. An icon
//    that is mostly dark on a transparent background comes with
//    `X-Teacode-Icon-Backing: light`, and the chips put a light square behind it.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { parseHTML } from "linkedom";
import { decodePng, isPng, needsLightBacking, pickStandin, pngSize, STANDIN_COLOURS, type StandinColour } from "../discord/emoji/standins.ts";
import { rasterizeIcon } from "../discord/raster.ts";
import { systemResolver, vetHost, type HostResolver } from "../sandbox/limits.ts";
import { isTestRun } from "../vendor-guard.ts";

export const FAVICON_SIZE = 32;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const RETRY_MISSING_MS = 24 * 60 * 60 * 1000;
const MAX_ICON_BYTES = 512 * 1024;
const MAX_PAGE_BYTES = 1024 * 1024;
const TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 3;
const MAX_KNOWN = 4096;

export interface FaviconMeta {
  colour: StandinColour;
  fetchedAt: number;
  /** No icon could be had (the letter tile shows; the colour is grey). */
  missing?: boolean;
  /** Mostly dark on a transparent background: the chips put a light square behind it. */
  backing?: boolean;
}

/** A host's icon as the route serves it. */
export interface FaviconIcon {
  png: Uint8Array<ArrayBuffer>;
  /** Show it on a light square (needsLightBacking). */
  backing: boolean;
}

export const BACKING_HEADER = "X-Teacode-Icon-Backing";

/**
 * `@<device>/<host>` (a linked device's session's site) -> its parts; null for a
 * plain host; "bad" for a device form that doesn't parse.
 */
export function faviconPeerRequest(rest: string): { deviceId: string; host: string } | null | "bad" {
  if (!rest.startsWith("@")) return null;
  const m = /^@([A-Za-z0-9_-]{1,128})\/([^/]+)$/.exec(rest);
  if (!m) return "bad";
  const host = normaliseHost(m[2]!);
  return isFaviconHost(host) ? { deviceId: m[1]!, host } : "bad";
}

/** A host name a favicon may be kept under: letters, digits, dots and dashes. */
export function isFaviconHost(host: string): boolean {
  return host.length > 0 && host.length <= 253 && /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host);
}

export function normaliseHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/, "");
}

/** The host of an http(s) URL, or null. */
export function urlHost(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const h = normaliseHost(u.hostname);
    return h || null;
  } catch {
    return null;
  }
}

export interface FaviconServiceOptions {
  dir: string;
  resolve?: HostResolver;
  /** Test seam: the HTTP fetch (gets the pinned URL and init). */
  fetch?: (url: string, init: RequestInit & { tls?: { serverName: string } }) => Promise<Response>;
  now?: () => number;
  log?: (msg: string) => void;
}

export class FaviconService {
  private readonly known = new Set<string>();
  private readonly meta = new Map<string, FaviconMeta>();
  private readonly inflight = new Map<string, Promise<FaviconMeta>>();
  private readonly resolve: HostResolver;
  private readonly now: () => number;
  private readonly fetchImpl: NonNullable<FaviconServiceOptions["fetch"]>;
  private readonly listeners = new Set<(host: string, meta: FaviconMeta) => void>();

  constructor(private readonly opts: FaviconServiceOptions) {
    this.resolve = opts.resolve ?? systemResolver;
    this.now = opts.now ?? Date.now;
    // A test run never reaches real sites for icons (tests hand in their own fetch).
    this.fetchImpl =
      opts.fetch ??
      (isTestRun()
        ? async () => {
            throw new Error("no favicon fetches under tests");
          }
        : (url, init) => fetch(url, init));
  }

  /** Called when a host's icon is fetched (or found missing). */
  onChange(fn: (host: string, meta: FaviconMeta) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Hosts a tool card named: their icons may be fetched, and are, in the background. */
  allow(hosts: Iterable<string>): void {
    for (const raw of hosts) {
      const h = normaliseHost(raw);
      if (!isFaviconHost(h)) continue;
      if (this.known.size >= MAX_KNOWN && !this.known.has(h)) this.known.delete(this.known.values().next().value!);
      this.known.add(h);
      if (!this.fresh(h)) void this.ensure(h).catch(() => {});
    }
  }

  /** The stand-in colour for a host: from its icon when known, else grey (and the icon is fetched if allowed). */
  colour(raw: string): StandinColour {
    const h = normaliseHost(raw);
    const m = this.readMeta(h);
    if (!m || !this.fresh(h)) {
      if (this.known.has(h)) void this.ensure(h).catch(() => {});
    }
    return m?.colour ?? "grey";
  }

  /** The 32px PNG for a host, fetching it first when allowed; null when there is none. */
  async icon(raw: string): Promise<Uint8Array<ArrayBuffer> | null> {
    return (await this.iconInfo(raw))?.png ?? null;
  }

  /** The 32px PNG for a host and whether it needs a light backing; null when there is none. */
  async iconInfo(raw: string): Promise<FaviconIcon | null> {
    const h = normaliseHost(raw);
    if (!isFaviconHost(h)) return null;
    let m = this.readMeta(h);
    if (!m || !this.fresh(h)) {
      if (!this.known.has(h) && !m) return null;
      m = await this.ensure(h).catch(() => m ?? null);
      if (!m) return null;
    }
    return this.kept(h, m);
  }

  /** The icon kept on disk for a host, without fetching anything; null when there is none. */
  private kept(h: string, meta: FaviconMeta): FaviconIcon | null {
    let m = meta;
    if (m.missing) return null;
    let png: Uint8Array<ArrayBuffer>;
    try {
      png = new Uint8Array(readFileSync(this.pngPath(h)));
    } catch {
      return null;
    }
    if (m.backing === undefined) {
      // Kept before backings were decided: decided from the kept icon, once.
      let backing = false;
      try {
        backing = needsLightBacking(decodePng(png));
      } catch {
        // An unreadable PNG gets no backing.
      }
      m = { ...m, backing };
      this.meta.set(h, m);
      try {
        writeFileSync(this.metaPath(h), JSON.stringify(m));
      } catch {
        // Decided again next time.
      }
    }
    return { png, backing: m.backing === true };
  }

  /**
   * A linked device's session's site: the copy kept here while fresh, else the
   * icon from that device (`get`, over the mesh link), kept here too; else the
   * stale copy. Never fetched from the site by this daemon.
   */
  async fromPeer(raw: string, get: (host: string) => Promise<Uint8Array | null>): Promise<FaviconIcon | null> {
    const h = normaliseHost(raw);
    if (!isFaviconHost(h)) return null;
    const kept = this.readMeta(h);
    if (kept && this.fresh(h) && !kept.missing) return this.kept(h, kept);
    const got = await get(h).catch(() => null);
    if (got && isPng(got)) {
      try {
        const img = decodePng(got);
        if (img.width > 0 && img.width <= 256 && img.height > 0 && img.height <= 256) {
          const meta: FaviconMeta = { colour: pickStandin(img), fetchedAt: this.now(), backing: needsLightBacking(img) };
          mkdirSync(this.opts.dir, { recursive: true });
          writeFileSync(this.pngPath(h), got);
          writeFileSync(this.metaPath(h), JSON.stringify(meta));
          this.meta.set(h, meta);
          for (const fn of this.listeners) fn(h, meta);
          return { png: new Uint8Array(got), backing: meta.backing === true };
        }
      } catch (err) {
        this.opts.log?.(`favicon ${h} from a linked device: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return kept ? this.kept(h, kept) : null;
  }

  private pngPath(h: string): string {
    return join(this.opts.dir, `${h}.png`);
  }

  private metaPath(h: string): string {
    return join(this.opts.dir, `${h}.json`);
  }

  private readMeta(h: string): FaviconMeta | null {
    if (!isFaviconHost(h)) return null;
    const cached = this.meta.get(h);
    if (cached) return cached;
    try {
      const raw = JSON.parse(readFileSync(this.metaPath(h), "utf8")) as Partial<FaviconMeta>;
      if (typeof raw.fetchedAt !== "number" || !STANDIN_COLOURS.includes(raw.colour as StandinColour)) return null;
      const m: FaviconMeta = {
        colour: raw.colour as StandinColour,
        fetchedAt: raw.fetchedAt,
        ...(raw.missing ? { missing: true } : {}),
        ...(typeof raw.backing === "boolean" ? { backing: raw.backing } : {}),
      };
      if (!m.missing && !existsSync(this.pngPath(h))) return null;
      this.meta.set(h, m);
      return m;
    } catch {
      return null;
    }
  }

  private fresh(h: string): boolean {
    const m = this.readMeta(h);
    if (!m) return false;
    return this.now() - m.fetchedAt < (m.missing ? RETRY_MISSING_MS : KEEP_MS);
  }

  private ensure(h: string): Promise<FaviconMeta> {
    let p = this.inflight.get(h);
    if (p) return p;
    p = (async () => {
      let meta: FaviconMeta;
      try {
        const got = await this.fetchFavicon(h);
        meta = got ? { colour: got.colour, fetchedAt: this.now(), backing: got.backing } : { colour: "grey", fetchedAt: this.now(), missing: true };
        mkdirSync(this.opts.dir, { recursive: true });
        if (got) writeFileSync(this.pngPath(h), got.png);
        writeFileSync(this.metaPath(h), JSON.stringify(meta));
      } catch (err) {
        this.opts.log?.(`favicon ${h}: ${err instanceof Error ? err.message : String(err)}`);
        meta = { colour: "grey", fetchedAt: this.now(), missing: true };
      }
      this.meta.set(h, meta);
      for (const fn of this.listeners) fn(h, meta);
      return meta;
    })().finally(() => this.inflight.delete(h));
    this.inflight.set(h, p);
    return p;
  }

  /** GET `url`, each hop vetted and pinned; the body (at most `max` bytes) and its type. */
  private async get(url: string, max: number, accept: string): Promise<{ body: Uint8Array; type: string; url: string } | null> {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const u = new URL(current);
      if (u.protocol !== "https:" && u.protocol !== "http:") return null;
      if (u.username || u.password) return null;
      const name = u.hostname.replace(/^\[|\]$/g, "");
      const vet = await vetHost(name, this.resolve);
      if (!vet.ok) return null;
      const pinned = new URL(current);
      pinned.hostname = vet.family === 6 ? `[${vet.address}]` : vet.address;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      try {
        const res = await this.fetchImpl(pinned.toString(), {
          signal: controller.signal,
          redirect: "manual",
          headers: {
            host: u.host,
            accept,
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          },
          ...(u.protocol === "https:" ? { tls: { serverName: name } } : {}),
        });
        if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
          current = new URL(res.headers.get("location")!, current).toString();
          await res.body?.cancel().catch(() => {});
          continue;
        }
        if (!res.ok || !res.body) return null;
        const declared = Number(res.headers.get("content-length") ?? "0");
        if (declared > max) return null;
        const chunks: Uint8Array[] = [];
        let size = 0;
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > max) {
            await reader.cancel().catch(() => {});
            return null;
          }
          chunks.push(value);
        }
        return { body: Buffer.concat(chunks), type: res.headers.get("content-type") ?? "", url: current };
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

  /** The site's icon drawn at 32px, and its stand-in colour; null when it has none we can read. */
  private async fetchFavicon(host: string): Promise<{ png: Uint8Array; colour: StandinColour; backing: boolean } | null> {
    const tried = new Set<string>();
    const attempt = async (url: string) => {
      if (tried.has(url)) return null;
      tried.add(url);
      const got = await this.get(url, MAX_ICON_BYTES, "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5").catch(() => null);
      return got ? await drawIcon(got.body).catch(() => null) : null;
    };
    const direct = await attempt(`https://${host}/favicon.ico`);
    if (direct) return direct;
    const page = await this.get(`https://${host}/`, MAX_PAGE_BYTES, "text/html").catch(() => null);
    if (page && /html/i.test(page.type)) {
      for (const href of iconLinks(new TextDecoder().decode(page.body), page.url)) {
        const drawn = await attempt(href);
        if (drawn) return drawn;
      }
    }
    return null;
  }
}

/** The icons a page's <link>s name, best first (an absolute http(s) URL each). */
export function iconLinks(html: string, base: string): string[] {
  const { document } = parseHTML(html);
  const out: Array<{ href: string; score: number }> = [];
  for (const link of document.querySelectorAll("link[rel][href]")) {
    const rel = (link.getAttribute("rel") ?? "").toLowerCase().split(/\s+/);
    if (!rel.includes("icon") && !rel.includes("apple-touch-icon") && !rel.includes("apple-touch-icon-precomposed")) continue;
    let href: string;
    try {
      href = new URL(link.getAttribute("href")!, base).toString();
    } catch {
      continue;
    }
    if (!/^https?:/i.test(href)) continue;
    const sizes = (link.getAttribute("sizes") ?? "").toLowerCase();
    const n = Number(/(\d+)x\d+/.exec(sizes)?.[1] ?? "0");
    const type = (link.getAttribute("type") ?? "").toLowerCase();
    let score = rel.includes("icon") ? 100 : 50;
    if (n >= 32 && n <= 64) score += 20;
    else if (n > 64) score += 10;
    if (type.includes("svg") || /\.svg(\?|$)/i.test(href)) score += 15;
    if (type.includes("png") || /\.png(\?|$)/i.test(href)) score += 12;
    out.push({ href, score });
  }
  return out.sort((a, b) => b.score - a.score).map((x) => x.href);
}

/** Bytes of an icon -> a 32px PNG, its stand-in colour, and whether it needs a light backing. */
export async function drawIcon(bytes: Uint8Array): Promise<{ png: Uint8Array; colour: StandinColour; backing: boolean }> {
  const { data, mime, width } = iconImage(bytes);
  const drawn = await rasterizeIcon(data, mime, FAVICON_SIZE, { nearest: width > 0 && width < FAVICON_SIZE });
  const img = { width: FAVICON_SIZE, height: FAVICON_SIZE, data: drawn.pixels };
  return { png: drawn.png, colour: pickStandin(img), backing: needsLightBacking(img) };
}

/** Sniffs an icon file: what resvg can draw (an ICO's best entry, a BMP one re-encoded as PNG), and its width when known. */
export function iconImage(bytes: Uint8Array): { data: Uint8Array; mime: string; width: number } {
  if (isPng(bytes)) return { data: bytes, mime: "image/png", width: pngSize(bytes)?.width ?? 0 };
  if (bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0) return icoImage(bytes);
  const head = new TextDecoder().decode(bytes.subarray(0, 6));
  if (head === "GIF87a" || head === "GIF89a") return { data: bytes, mime: "image/gif", width: bytes[6]! | (bytes[7]! << 8) };
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { data: bytes, mime: "image/jpeg", width: 0 };
  if (new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" && new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP") {
    return { data: bytes, mime: "image/webp", width: 0 };
  }
  const text = new TextDecoder().decode(bytes.subarray(0, 2048));
  if (/<svg[\s>]/i.test(text)) return { data: bytes, mime: "image/svg+xml", width: 0 };
  throw new Error("not an image");
}

/** The ICO entry nearest 32px (the smallest at least 32, else the biggest). */
function icoImage(bytes: Uint8Array): { data: Uint8Array; mime: string; width: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = dv.getUint16(4, true);
  const entries: Array<{ w: number; size: number; offset: number }> = [];
  for (let i = 0; i < count && 6 + 16 * (i + 1) <= bytes.length; i++) {
    const at = 6 + 16 * i;
    const w = bytes[at]! || 256;
    const size = dv.getUint32(at + 8, true);
    const offset = dv.getUint32(at + 12, true);
    if (offset + size <= bytes.length && size > 0) entries.push({ w, size, offset });
  }
  if (entries.length === 0) throw new Error("an empty ICO");
  const big = entries.filter((e) => e.w >= FAVICON_SIZE).sort((a, b) => a.w - b.w);
  const pick = big[0] ?? entries.sort((a, b) => b.w - a.w)[0]!;
  const data = bytes.subarray(pick.offset, pick.offset + pick.size);
  if (isPng(data)) return { data, mime: "image/png", width: pngSize(data)?.width ?? pick.w };
  const rgba = decodeDib(data);
  return { data: encodePng(rgba.width, rgba.height, rgba.data), mime: "image/png", width: rgba.width };
}

/** An ICO's BMP entry (a DIB without file header, twice its height: colours, then the AND mask). */
export function decodeDib(d: Uint8Array): { width: number; height: number; data: Uint8Array } {
  const dv = new DataView(d.buffer, d.byteOffset, d.byteLength);
  const headerSize = dv.getUint32(0, true);
  const width = dv.getInt32(4, true);
  const height = Math.abs(dv.getInt32(8, true)) / 2;
  const bpp = dv.getUint16(14, true);
  const compression = dv.getUint32(16, true);
  if (width <= 0 || height <= 0 || width > 256 || height > 256) throw new Error("bad BMP size");
  if (compression !== 0 && compression !== 3) throw new Error("compressed BMP");
  const colours = bpp <= 8 ? dv.getUint32(32, true) || 1 << bpp : 0;
  const paletteAt = headerSize;
  const pixelsAt = paletteAt + colours * 4;
  const stride = Math.ceil((width * bpp) / 32) * 4;
  const maskStride = Math.ceil(width / 32) * 4;
  const maskAt = pixelsAt + stride * height;
  const out = new Uint8Array(width * height * 4);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const row = pixelsAt + (height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 255;
      if (bpp === 32) {
        b = d[row + x * 4]!;
        g = d[row + x * 4 + 1]!;
        r = d[row + x * 4 + 2]!;
        a = d[row + x * 4 + 3]!;
        if (a) anyAlpha = true;
      } else if (bpp === 24) {
        b = d[row + x * 3]!;
        g = d[row + x * 3 + 1]!;
        r = d[row + x * 3 + 2]!;
      } else if (bpp === 8 || bpp === 4 || bpp === 1) {
        const bit = x * bpp;
        const byte = d[row + (bit >> 3)]!;
        const idx = (byte >> (8 - bpp - (bit & 7))) & ((1 << bpp) - 1);
        b = d[paletteAt + idx * 4]!;
        g = d[paletteAt + idx * 4 + 1]!;
        r = d[paletteAt + idx * 4 + 2]!;
      } else throw new Error(`${bpp}-bit BMP`);
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = a;
    }
  }
  // Without an alpha channel of its own, the AND mask says what's transparent.
  if (bpp !== 32 || !anyAlpha) {
    for (let y = 0; y < height; y++) {
      const row = maskAt + (height - 1 - y) * maskStride;
      for (let x = 0; x < width; x++) {
        const masked = row + (x >> 3) < d.length ? (d[row + (x >> 3)]! >> (7 - (x & 7))) & 1 : 0;
        out[(y * width + x) * 4 + 3] = masked ? 0 : 255;
      }
    }
  }
  return { width, height, data: out };
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** RGBA pixels -> a PNG file (8-bit RGBA, no filtering). */
export function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array<ArrayBuffer> {
  const raw = new Uint8Array(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const chunk = (tag: string, body: Uint8Array) => {
    const out = new Uint8Array(12 + body.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, body.length);
    out.set([...tag].map((c) => c.charCodeAt(0)), 4);
    out.set(body, 8);
    dv.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const hv = new DataView(ihdr.buffer);
  hv.setUint32(0, width);
  hv.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr),
      chunk("IDAT", deflateSync(raw)),
      chunk("IEND", new Uint8Array(0)),
    ]),
  );
}
