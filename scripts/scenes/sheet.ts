#!/usr/bin/env bun
/** `bun scripts/scenes/sheet.ts <out.svg>`: one of everything in the kit, to see what a change to it does. */
import { birds, branch, crescent, cumulus, foreground, frond, grass, mist, paintFoliage, paintPines, paintRidge, palmate, ridge, rng, Scene, sprig, stem, streaks, sun, type Foliage } from "./kit/index.ts";

const s = new Scene("sheet");
s.rect("sky", 0, 0, 2400, 1350, { fill: s.vertical(0, 1350, [[0, "#0f2530"], [0.6, "#2b5a5e"], [1, "#163238"]]) });
const cream = { lit: "#f0b27a", shade: "#3f6668", line: "#8a5f45", from: -1 };
cumulus(s, "sky", "sheet/a", { at: [420, 330], w: 640, h: 240, peak: 0.6, climb: 90 }, cream);
cumulus(s, "sky", "sheet/b", { at: [1060, 300], w: 420, h: 150, peak: 0.35 }, { ...cream, from: 1 });
streaks(s, "sky", "sheet/c", [[1050, 420, 500, 22], [1200, 480, 300, 12]], "#4b6f70", "#f0b27a", 0.6);
sun(s, "celestial", { at: [1500, 200], r: 60, top: "#ffd98a", foot: "#f7b25c", glow: "#ffc66e" });
crescent(s, "celestial", [1780, 190], 60, 0.7, -25, "#f3b9a2", "#f3b9a2");
birds(s, "celestial", [{ at: [1660, 330], span: 60, bank: -8 }, { at: [1580, 360], span: 44, lift: 0.3 }], "#0a0f11");
const hill = ridge({ seed: "sheet/hill", rough: 14, pts: [[0, 700], [500, 640], [1100, 720], [2400, 660]] });
paintRidge(s, "far", hill, { trees: { h: 18 }, top: "#1d3f47", mist: "#5f8f88", depth: 170, bottom: 1000 });
mist(s, "far", [1200, 830], 700, 60, "#a9cdb9", 0.4);
foreground(s, "ground", ridge({ seed: "sheet/ground", rough: 10, pts: [[0, 1180], [1200, 1230], [2400, 1190]] }), { h: 40, spacing: 0.24 }, "#12201f", "#0a0f11", 1350);
paintPines(s, "ground", "sheet/pines", [{ x: 120, y: 1230, h: 430 }, { x: 270, y: 1230, h: 280, ragged: 0.6 }, { x: 370, y: 1230, h: 150 }], "#0a0f11");
const r = rng("sheet/leaves");
const gold = "#c9a552";
paintFoliage(s, "left", [frond(r, stem([420, 1130], -60, 560, 75), 120), frond(r, stem([400, 1160], -30, 420, 60), 80)], gold, gold, false);
paintFoliage(s, "left", [branch(r, [2400, 330], 172, 420, 16, 58), sprig(r, stem([1900, 620], -20, 220, 30), 4, 60)], "#0a0f11");
const hands: Foliage = { wood: [], leaves: [...palmate(r, [1250, 1040], -80, 130), ...palmate(r, [1450, 1080], -110, 100)] };
paintFoliage(s, "left", [hands, { wood: grass(r, [1650, 1200], 170, 26), leaves: [] }], gold);
await Bun.write(process.argv[2]!, s.toString());
