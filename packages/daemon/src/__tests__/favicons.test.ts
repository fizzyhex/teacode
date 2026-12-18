import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePng, needsLightBacking } from "../discord/emoji/standins.ts";
import type { HostResolver } from "../sandbox/limits.ts";
import { decodeDib, drawIcon, encodePng, FaviconService, faviconPeerRequest, iconLinks, isFaviconHost } from "../tools/favicons.ts";

const root = mkdtempSync(join(tmpdir(), "teacode-favicons-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** An ICO holding one 16x16 32-bit BMP of `rgb`. */
function bmpIco(rgb: [number, number, number]): Uint8Array<ArrayBuffer> {
  const w = 16;
  const dibHeader = 40;
  const pixels = w * w * 4;
  const mask = Math.ceil(w / 32) * 4 * w;
  const dib = new Uint8Array(dibHeader + pixels + mask);
  const dv = new DataView(dib.buffer);
  dv.setUint32(0, dibHeader, true);
  dv.setInt32(4, w, true);
  dv.setInt32(8, w * 2, true);
  dv.setUint16(12, 1, true);
  dv.setUint16(14, 32, true);
  for (let i = 0; i < w * w; i++) dib.set([rgb[2], rgb[1], rgb[0], 255], dibHeader + i * 4);
  const ico = new Uint8Array(6 + 16 + dib.length);
  const iv = new DataView(ico.buffer);
  iv.setUint16(2, 1, true);
  iv.setUint16(4, 1, true);
  ico[6] = w;
  ico[7] = w;
  iv.setUint16(10, 1, true);
  iv.setUint16(12, 32, true);
  iv.setUint32(14, dib.length, true);
  iv.setUint32(18, 22, true);
  ico.set(dib, 22);
  return ico;
}

const publicResolver: HostResolver = async (h) => (h.startsWith("intranet") ? [{ address: "10.1.1.1", family: 4 }] : [{ address: "93.184.216.34", family: 4 }]);

function service(dir: string, routes: Record<string, () => Response>, seen: string[] = []) {
  return new FaviconService({
    dir,
    resolve: publicResolver,
    fetch: async (url, init) => {
      const host = (init.headers as Record<string, string>).host;
      const path = new URL(url).pathname;
      seen.push(`${host}${path}`);
      expect(new URL(url).hostname).toBe("93.184.216.34"); // pinned to the vetted address
      return routes[`${host}${path}`]?.() ?? new Response("nope", { status: 404 });
    },
  });
}

describe("favicon fetching", () => {
  test("a named site's /favicon.ico is fetched from the site itself, drawn at 32px, coloured, cached on disk", async () => {
    const dir = join(root, "a");
    const seen: string[] = [];
    const svc = service(dir, { "red.example/favicon.ico": () => new Response(bmpIco([200, 20, 30])) }, seen);
    svc.allow(["red.example"]);
    const png = await svc.icon("red.example");
    expect(png).not.toBeNull();
    const img = decodePng(png!);
    expect([img.width, img.height]).toEqual([32, 32]);
    expect(Array.from(img.data.subarray(0, 4))).toEqual([200, 20, 30, 255]);
    expect(svc.colour("red.example")).toBe("red");
    expect(seen).toEqual(["red.example/favicon.ico"]);
    expect(existsSync(join(dir, "red.example.png"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "red.example.json"), "utf8")).colour).toBe("red");
    // Another daemon start reads the cache, no fetch.
    const again: string[] = [];
    const svc2 = service(dir, {}, again);
    expect(await svc2.icon("red.example")).not.toBeNull();
    expect(svc2.colour("red.example")).toBe("red");
    expect(again).toEqual([]);
  });

  test("no /favicon.ico: the home page's <link rel=icon> is used", async () => {
    const svc = service(join(root, "b"), {
      "linked.example/": () => new Response('<html><head><link rel="icon" href="/static/i.png" sizes="32x32"></head></html>', { headers: { "content-type": "text/html" } }),
      "linked.example/static/i.png": () => new Response(encodePng(2, 2, new Uint8Array(16).fill(0).map((_, i) => (i % 4 === 2 || i % 4 === 3 ? 230 : 20)))),
    });
    svc.allow(["linked.example"]);
    expect(await svc.icon("linked.example")).not.toBeNull();
    expect(svc.colour("linked.example")).toBe("blue");
  });

  test("a host no card named is never fetched; a private one is refused; none: null and grey", async () => {
    const seen: string[] = [];
    const svc = service(join(root, "c"), { "other.example/favicon.ico": () => new Response(bmpIco([0, 200, 0])) }, seen);
    expect(await svc.icon("other.example")).toBeNull();
    expect(svc.colour("other.example")).toBe("grey");
    svc.allow(["intranet.example", "../../etc", "nothing.example"]);
    expect(await svc.icon("intranet.example")).toBeNull();
    expect(await svc.icon("nothing.example")).toBeNull();
    expect(await svc.icon("../../etc")).toBeNull();
    expect(seen.some((s) => s.startsWith("other.example") || s.startsWith("intranet"))).toBe(false);
    expect(svc.colour("nothing.example")).toBe("grey");
  });

  test("a small icon is scaled up nearest-neighbour", async () => {
    // 2x2: red, green / blue, white -> each a 16px block at 32px.
    const px = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
    const { png } = await drawIcon(encodePng(2, 2, px));
    const img = decodePng(png);
    const at = (x: number, y: number) => Array.from(img.data.subarray((y * 32 + x) * 4, (y * 32 + x) * 4 + 4));
    expect(at(0, 0)).toEqual([255, 0, 0, 255]);
    expect(at(15, 15)).toEqual([255, 0, 0, 255]);
    expect(at(16, 0)).toEqual([0, 255, 0, 255]);
    expect(at(0, 16)).toEqual([0, 0, 255, 255]);
    expect(at(31, 31)).toEqual([255, 255, 255, 255]);
  });

  test("helpers: host names, icon links, BMP decoding", () => {
    expect(isFaviconHost("www.bbc.co.uk")).toBe(true);
    expect(isFaviconHost("../x")).toBe(false);
    expect(isFaviconHost("a/b")).toBe(false);
    expect(iconLinks('<link rel="apple-touch-icon" href="/t.png"><link rel="shortcut icon" href="https://cdn.example/f.ico"><link rel="stylesheet" href="/s.css">', "https://x.example/")).toEqual([
      "https://cdn.example/f.ico",
      "https://x.example/t.png",
    ]);
    const dib = decodeDib(bmpIco([1, 2, 3]).subarray(22));
    expect([dib.width, dib.height, ...dib.data.subarray(0, 4)]).toEqual([16, 16, 1, 2, 3, 255]);
  });
});

/** A 16x16 icon: a `rgb` disc on a transparent background, or filling the square when `opaque`. */
function discPng(rgb: [number, number, number], opaque = false): Uint8Array<ArrayBuffer> {
  const w = 16;
  const data = new Uint8Array(w * w * 4);
  for (let y = 0; y < w; y++)
    for (let x = 0; x < w; x++) {
      const inside = opaque || (x - 7.5) ** 2 + (y - 7.5) ** 2 <= 36;
      data.set(inside ? [rgb[0], rgb[1], rgb[2], 255] : [0, 0, 0, 0], (y * w + x) * 4);
    }
  return encodePng(w, w, data);
}

describe("light backing", () => {
  test("a mostly dark icon on a transparent background gets one; light, coloured or opaque dark ones don't", () => {
    const rgba = (png: Uint8Array) => decodePng(png);
    expect(needsLightBacking(rgba(discPng([24, 23, 23])))).toBe(true);
    expect(needsLightBacking(rgba(discPng([240, 240, 240])))).toBe(false);
    expect(needsLightBacking(rgba(discPng([40, 90, 220])))).toBe(false);
    expect(needsLightBacking(rgba(discPng([24, 23, 23], true)))).toBe(false);
  });

  test("the service keeps the decision with the icon, and decides it for icons kept before", async () => {
    const dir = join(root, "backing");
    const svc = service(dir, {
      "dark.example/favicon.ico": () => new Response(discPng([24, 23, 23])),
      "light.example/favicon.ico": () => new Response(discPng([240, 240, 240])),
    });
    svc.allow(["dark.example", "light.example"]);
    expect((await svc.iconInfo("dark.example"))?.backing).toBe(true);
    expect((await svc.iconInfo("light.example"))?.backing).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "dark.example.json"), "utf8")).backing).toBe(true);
    // An icon kept before backings: decided from the kept PNG.
    const meta = JSON.parse(readFileSync(join(dir, "dark.example.json"), "utf8"));
    delete meta.backing;
    writeFileSync(join(dir, "dark.example.json"), JSON.stringify(meta));
    expect((await service(dir, {}).iconInfo("dark.example"))?.backing).toBe(true);
  });
});

describe("a linked device's sites", () => {
  test("from that device, kept here; never fetched from the site by this daemon", async () => {
    const dir = join(root, "peer");
    const seen: string[] = [];
    let now = 1_000;
    const svc = new FaviconService({
      dir,
      resolve: publicResolver,
      now: () => now,
      fetch: async (url) => {
        seen.push(url);
        return new Response("nope", { status: 404 });
      },
    });
    const asked: string[] = [];
    const peer = async (host: string) => (asked.push(host), discPng([24, 23, 23]));
    const got = await svc.fromPeer("dark.example", peer);
    expect(got?.backing).toBe(true);
    expect(asked).toEqual(["dark.example"]);
    // Fresh: the copy here, the device isn't asked again.
    expect(await svc.fromPeer("dark.example", peer)).not.toBeNull();
    expect(asked).toHaveLength(1);
    // Stale and the device unreachable: the old copy, and still no fetch from the site.
    now += 31 * 24 * 60 * 60 * 1000;
    expect(await svc.fromPeer("dark.example", async () => null)).not.toBeNull();
    // Not a PNG from the device: nothing kept.
    expect(await svc.fromPeer("other.example", async () => new TextEncoder().encode("<html>"))).toBeNull();
    expect(seen).toEqual([]);
  });

  test("the route's device form", () => {
    expect(faviconPeerRequest("github.com")).toBeNull();
    expect(faviconPeerRequest("@dev-coi-sim/GitHub.com")).toEqual({ deviceId: "dev-coi-sim", host: "github.com" });
    expect(faviconPeerRequest("@dev/a/b")).toBe("bad");
    expect(faviconPeerRequest("@/github.com")).toBe("bad");
    expect(faviconPeerRequest("@dev/..")).toBe("bad");
  });
});
