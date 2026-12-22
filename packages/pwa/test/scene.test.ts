import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SCENES } from "../src/lib/palette.ts";
import { ART_H, ART_W, compose, dither, harden, paletteOf, parseScene, place, shadeOver, skylineOf, wordsAt } from "../src/lib/scene.ts";

const art = (name: string) => parseScene(readFileSync(path.join(import.meta.dir, "../../../crates/teacode-ui/assets/scenes", `${name}.svg`), "utf8"));
const dots = (n: number, at: (i: number) => [number, number, number, number]) => Uint8ClampedArray.from(Array.from({ length: n }, (_, i) => at(i)).flat());

describe("scenes", () => {
  test("every scene comes apart into its groups, with nothing lost or cut short", () => {
    for (const name of SCENES) {
      const a = art(name);
      // The forest's canopy hides its sun: it has no celestial group.
      const groups = ["sky", "celestial", "far", "mid", "left", "right", "ground"].filter((g) => name !== "forest" || g !== "celestial");
      expect(Object.keys(a.groups), name).toEqual(groups);
      expect(a.palette.length, name).toBeGreaterThan(10);
      expect(a.palette.every((c) => /^#[0-9a-f]{6}$/.test(c)), name).toBe(true);
      expect(a.defs.startsWith("<defs>") && a.defs.endsWith("</defs>"), name).toBe(true);
      for (const g of Object.values(a.groups)) expect(g.split("<g").length, name).toBe(g.split("</g>").length);
      const svg = compose(a, 195, 422, name, ["left", "right", "ground"]);
      expect(svg.match(/<g transform/g), name).toHaveLength(3);
      expect(svg).not.toContain('id="sky"');
    }
  });

  test("the art covers any pane, stands on its bottom, and stays centred in a roomy one", () => {
    for (const name of SCENES) {
      for (const [w, h] of [[1100, 820], [2300, 900], [390, 844], [320, 568], [768, 1024], [844, 390]] as const) {
        const p = place(w, h, name);
        expect(ART_W * p.scale).toBeGreaterThanOrEqual(w - 0.01);
        expect(p.top + ART_H * p.scale).toBeCloseTo(h, 3);
        expect(p.middle).toBeLessThanOrEqual(0.01);
        expect(p.middle + ART_W * p.scale).toBeGreaterThanOrEqual(w - 0.01);
      }
      const wide = place(1600, 900, name);
      expect([wide.left, wide.right, wide.middle].map(Math.abs)).toEqual([0, 0, 0]);
      expect(wordsAt(name, 1600, 900)).toBe(0.5);
      expect(wordsAt(name, 390, 844)).toBeWithin(0.2, 0.8);
    }
  });

  test("the dither uses only the scene's colours, and ends in the page's", () => {
    const palette = paletteOf({ palette: ["#203040", "#80a0c0", "#ffeedd"], defs: "", groups: {} });
    const allowed = new Set(["5,5,5", "32,48,64", "128,160,192", "255,238,221"]);
    const px = dots(16 * 16, (i) => [i, i, 255 - i, i % 7 ? 255 : 0]);
    dither(px, 16, palette, (y) => (y - 7) / 6);
    for (let i = 0; i < 256; i++) {
      const c = [...px.slice(i * 4, i * 4 + 3)].join(",");
      if (i % 7 === 0) expect(c).toBe(`${i},${i},${255 - i}`);
      else expect(allowed.has(c), c).toBe(true);
      if (i % 7 && i >= 14 * 16) expect(c).toBe("5,5,5");
    }
  });

  test("land is there or it isn't, and the skyline is where it closes under the composer", () => {
    const soft = dots(64, (i) => [9, 9, 9, i * 4]);
    harden(soft, 8);
    expect(new Set(soft.filter((_, i) => i % 4 === 3))).toEqual(new Set([0, 255]));
    // Ten wide and ten high: closed from row 6 in the middle, open to the bottom at the sides.
    const land = dots(100, (i) => [0, 0, 0, i % 10 >= 2 && i % 10 < 8 && i >= 60 ? 255 : 0]);
    expect(skylineOf(land, 10, 6)).toBe(6);
    expect(skylineOf(land, 10, 10)).toBe(9);
  });

  test("the shade behind a draft grows with it, stops growing, and leaves some sky on a short pane", () => {
    const at = [82, 104, 148, 200, 400].map((h) => shadeOver(h, 600).above);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(at[0]).toBeGreaterThan(0);
    expect(at[1]).toBeGreaterThan(at[0]!);
    expect(at[4]).toBe(at[3]!);
    expect(shadeOver(260, 150).above).toBeLessThan(100);
    expect(shadeOver(260, -20).above).toBe(0);
  });
});
