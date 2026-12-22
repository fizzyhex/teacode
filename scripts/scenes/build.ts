#!/usr/bin/env bun
/**
 * `bun scripts/scenes/build.ts [name...]`: draws the new-session scenes into
 * crates/teacode-ui/assets/scenes/. No names means all of them. `--out <dir>` writes elsewhere.
 */
import { mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Scene } from "./kit/index.ts";

const HERE = import.meta.dir;
const args = process.argv.slice(2);
const flag = args.indexOf("--out");
const out = flag >= 0 ? path.resolve(args.splice(flag, 2)[1]!) : path.resolve(HERE, "../../crates/teacode-ui/assets/scenes");
const all = readdirSync(path.join(HERE, "scenes")).map((f) => path.basename(f, ".ts"));
const unknown = args.filter((a) => !all.includes(a));
if (unknown.length) throw new Error(`No scene called ${unknown.join(", ")}. There are: ${all.join(", ")}`);

/** The colours the app dithers a scene down to, darkest first, as it reads them from the SVG's root. */
function ditherPalette(name: string, colours: readonly string[]): string {
  const wrong = colours.filter((c, i) => !/^#[0-9a-f]{6}$/.test(c) || colours.indexOf(c) !== i);
  if (wrong.length || colours.length < 2 || colours.length > 24) throw new Error(`${name}: a palette is 2 to 24 different colours like #0a1019. It has ${colours.length}${wrong.length ? `, and these are wrong: ${wrong.join(", ")}` : ""}`);
  const light = (c: string) => [0.2126, 0.7152, 0.0722].reduce((sum, k, i) => sum + k * (parseInt(c.slice(1 + i * 2, 3 + i * 2), 16) / 255) ** 2.2, 0);
  return [...colours].sort((a, b) => light(a) - light(b)).join(" ");
}

mkdirSync(out, { recursive: true });
for (const name of args.length ? args : all) {
  const { draw, palette } = (await import(`./scenes/${name}.ts`)) as { draw: () => Scene; palette?: readonly string[] };
  const svg = draw().toString().replace("<svg", `<svg${palette ? ` data-palette="${ditherPalette(name, palette)}"` : ""}`);
  await Bun.write(path.join(out, `${name}.svg`), svg);
  console.log(`${name}.svg  ${Math.round(svg.length / 1024)} KB`);
}
