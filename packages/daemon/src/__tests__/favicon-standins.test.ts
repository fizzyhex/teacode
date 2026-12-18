import { expect, test } from "bun:test";
import path from "node:path";
import { buildEmoji } from "../discord/emoji/build.ts";
import { EMOJI_CATALOG } from "../discord/emoji/catalog.ts";
import {
  decodePng,
  pickStandin,
  recolourFrame,
  roundHalfEven,
  scaleNearest,
  STANDIN_COLOURS,
  STANDIN_FILL,
  standinShade,
  type Rgba,
} from "../discord/emoji/standins.ts";

const ROOT = path.resolve(import.meta.dir, "../../../..");

test("the catalog has an animated tc_site_<colour> emoji for each of the ten stand-ins", async () => {
  const sites = EMOJI_CATALOG.filter((e) => e.key.startsWith("ui:site_"));
  expect(sites.map((e) => e.name).sort()).toEqual(STANDIN_COLOURS.map((c) => `tc_site_${c}`).sort());
  for (const e of sites) {
    expect(e.animated).toBe(true);
    expect(e.src).toMatch(/^assets\/discord\/standins\/standin-[a-z]+-128\.webp$/);
    const built = await buildEmoji(e);
    expect(built.mime).toBe("image/webp");
    // Animated (VP8X's animation flag), 128x128.
    expect(built.image[20]! & 0x02).toBe(0x02);
    expect(1 + (built.image[24]! | (built.image[25]! << 8))).toBe(128);
  }
});

test("round-half-even matches Python's round()", () => {
  expect(roundHalfEven(224.5)).toBe(224);
  expect(roundHalfEven(159.5)).toBe(160);
  expect(roundHalfEven(2.4)).toBe(2);
  expect(roundHalfEven(2.6)).toBe(3);
});

test("outline shades: coloured ones darker and shifted towards blue-violet, grey and dark light", () => {
  expect(standinShade("orange")).toEqual([143, 0, 3]);
  expect(standinShade("yellow")).toEqual([148, 45, 11]);
  expect(standinShade("red")).toEqual([133, 21, 61]);
  expect(standinShade("grey").map(roundHalfEven)).toEqual([224, 224, 224]);
  expect(standinShade("dark").map(roundHalfEven)).toEqual([156, 156, 160]);
});

test("recolour: the fill becomes the colour, the white outline the shade, alpha kept; x2 is nearest-neighbour", async () => {
  const src = decodePng(new Uint8Array(await Bun.file(path.join(ROOT, "assets/discord/standins/source/favicon-stand-in-1.png")).arrayBuffer()));
  expect([src.width, src.height]).toEqual([64, 64]);
  const blue = recolourFrame(src, "blue");
  const at = (img: Rgba, i: number) => Array.from(img.data.subarray(i * 4, i * 4 + 4));
  let fill = -1;
  let white = -1;
  for (let i = 0; i < 64 * 64; i++) {
    const p = at(src, i);
    if (fill < 0 && p.join() === "194,194,194,255") fill = i;
    if (white < 0 && p.join() === "255,255,255,255") white = i;
  }
  expect(at(blue, fill)).toEqual([...STANDIN_FILL.blue, 255]);
  expect(at(blue, white)).toEqual([16, 34, 128, 255]);
  const big = scaleNearest(blue, 2);
  expect(big.width).toBe(128);
  const x = fill % 64;
  const y = Math.floor(fill / 64);
  for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
    expect(at(big, (y * 2 + dy) * 128 + x * 2 + dx)).toEqual(at(blue, fill));
  }
});

/** A 16x16 icon: `share` of its pixels in `fg`, the rest in `bg` (null: transparent). */
function icon(fg: [number, number, number], bg: [number, number, number] | null, share = 0.5): Rgba {
  const data = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 256; i++) {
    const c = i < 256 * share ? fg : bg;
    if (!c) continue;
    data.set([...c, 255], i * 4);
  }
  return { width: 16, height: 16, data };
}

test("favicon colour: the variant nearest the dominant saturated hue", () => {
  expect(pickStandin(icon([187, 25, 25], [255, 255, 255]))).toBe("red"); // BBC News-ish
  expect(pickStandin(icon([255, 102, 0], null))).toBe("orange"); // Hacker News
  expect(pickStandin(icon([255, 204, 0], null))).toBe("yellow");
  expect(pickStandin(icon([52, 168, 83], [255, 255, 255]))).toBe("green");
  expect(pickStandin(icon([0, 150, 136], null))).toBe("teal");
  expect(pickStandin(icon([29, 78, 216], [255, 255, 255]))).toBe("blue");
  expect(pickStandin(icon([124, 58, 237], null))).toBe("purple");
  expect(pickStandin(icon([236, 72, 153], null))).toBe("pink");
});

test("favicon colour: few saturated pixels -> grey for a light icon, dark for a dark one; nothing -> grey", () => {
  expect(pickStandin(icon([255, 0, 0], [240, 240, 240], 0.05))).toBe("grey");
  expect(pickStandin(icon([24, 23, 23], null))).toBe("dark"); // GitHub's black mark
  expect(pickStandin(icon([30, 30, 30], [20, 20, 20]))).toBe("dark");
  expect(pickStandin(icon([200, 200, 200], [230, 230, 230]))).toBe("grey");
  expect(pickStandin({ width: 1, height: 1, data: new Uint8Array(4) })).toBe("grey");
});
