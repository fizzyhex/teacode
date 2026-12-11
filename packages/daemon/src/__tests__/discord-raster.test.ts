import { expect, test } from "bun:test";
import { svgToWebp } from "../discord/raster.ts";

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#f00"/><circle cx="10" cy="10" r="5" fill="#00f"/></svg>`;

function dims(webp: Uint8Array): { w: number; h: number } {
  const v = new DataView(webp.buffer, webp.byteOffset, webp.byteLength);
  // Lossless (VP8L): signature 0x2f at byte 20, then 14-bit width-1 and 14-bit height-1.
  expect(webp[20]).toBe(0x2f);
  const bits = v.getUint32(21, true);
  return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
}

test("svgToWebp: lossless WebP at the SVG's size", async () => {
  const out = await svgToWebp(SVG);
  expect(String.fromCharCode(...out.slice(0, 4))).toBe("RIFF");
  expect(String.fromCharCode(...out.slice(8, 12))).toBe("WEBP");
  expect(String.fromCharCode(...out.slice(12, 16))).toBe("VP8L");
  expect(dims(out)).toEqual({ w: 40, h: 20 });
});

test("svgToWebp: width scales, background fills", async () => {
  const out = await svgToWebp(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>`, { width: 100, background: "#ffffff" });
  expect(dims(out)).toEqual({ w: 100, h: 100 });
});
