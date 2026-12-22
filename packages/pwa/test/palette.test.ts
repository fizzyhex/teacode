import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import HIGHLIGHT from "../../../assets/highlight/palette.json";
import { LOOK_VARS, PAPER, PIGMENT, SCENES, VOID, lookOf, sceneAt, type Look } from "../src/lib/palette.ts";
import { greetingText, HELLOS, pickGreeting } from "../src/lib/greeting.ts";
import { readScheme } from "../src/state/theme.ts";

const read = (p: string) => readFileSync(path.join(import.meta.dir, p), "utf8").replaceAll("\r\n", "\n");
const RUST = read("../../../crates/teacode-ui/src/palette.rs");
const CSS = read("../src/styles.css");

const hexes = (source: string) => Object.fromEntries([...source.matchAll(/(\w+): 0x([0-9a-f]{6})/g)].map((m) => [m[1]!, `#${m[2]}`]));
const block = (start: string, end: string) => {
  const from = RUST.indexOf(start);
  expect(from, start).toBeGreaterThan(-1);
  return RUST.slice(from, RUST.indexOf(end, from));
};
const consts = (source: string) => Object.fromEntries([...source.matchAll(/const (\w+): u32 = 0x([0-9a-f]{6})/g)].map((m) => [m[1]!, `#${m[2]}`]));

describe("the phone's colours are the desktop's", () => {
  test("both schemes, at every hour", () => {
    const lamplight = hexes(block("const LAMPLIGHT: Neutrals", "};"));
    const adaptive = block("const fn adaptive(", "\n}\n");
    const light = Object.fromEntries([...block("const fn light(", "\n}\n").matchAll(/Scene::(\w+) => 0x([0-9a-f]{6})/g)].map((m) => [m[1]!.toLowerCase(), `#${m[2]}`]));
    expect(Object.keys(lamplight)).toHaveLength(9);
    for (const scene of SCENES) {
      const name = scene[0]!.toUpperCase() + scene.slice(1);
      const from = adaptive.indexOf(`Scene::${name} =>`);
      expect(lookOf("lamplight", scene)).toEqual({ ...lamplight, light: light[scene]! } as unknown as Look);
      expect(lookOf("adaptive", scene)).toEqual({ ...hexes(adaptive.slice(from, adaptive.indexOf("},", from))), light: light[scene]! } as unknown as Look);
    }
  });

  test("status, paper and code colours", () => {
    const pigment = consts(block("pub mod pigment", "\n}\n"));
    for (const [name, value] of Object.entries<string>(PIGMENT)) {
      expect(value, name).toBe(pigment[name.toUpperCase()]!);
      expect(CSS, name).toContain(`--accent-${name}: ${value};`);
    }
    const paper = consts(block("pub mod paper", "\n}\n"));
    for (const [name, value] of Object.entries<string>(PAPER)) expect(value, name).toBe(paper[name.replace(/[A-Z]/g, "_$&").toUpperCase()]!);
    expect(VOID).toBe(consts(RUST).VOID!);

    const code = block("pub fn of(kind", "_ => return None");
    for (const [kind, value] of Object.entries(HIGHLIGHT.kinds)) {
      const m = new RegExp(`"${kind}"[^\\n]*=> (?:0x([0-9a-f]{6})|pigment::(\\w+))`).exec(code);
      expect(value, kind).toBe(m?.[1] ? `#${m[1]}` : pigment[m![2]!]!);
    }
  });

  test("the page starts in Lamplight, before any script has run", () => {
    const look = lookOf("lamplight", "forest");
    for (const [ink, name] of Object.entries(LOOK_VARS)) {
      expect(CSS, name).toMatch(new RegExp(`@property ${name} \\{[^}]*initial-value: ${look[ink as keyof Look]};`));
    }
  });
});

describe("the hour", () => {
  test("has its scene, as on the desktop", () => {
    const hours = Array.from({ length: 24 }, (_, h) => sceneAt(h));
    expect(hours.join(" ")).toBe(
      [...Array(5).fill("night"), ...Array(3).fill("dawn"), ...Array(4).fill("forest"), ...Array(5).fill("coast"), ...Array(3).fill("evening"), ...Array(3).fill("dusk"), "night"].join(" "),
    );
  });

  test("an unknown scheme is the default", () => {
    expect(readScheme("adaptive")).toBe("adaptive");
    for (const odd of ["lamplight", "neon", "", null]) expect(readScheme(odd)).toBe("lamplight");
  });

  test("has its greeting, and the same hello never comes twice running", () => {
    expect(greetingText({ ofTheHour: true, hello: 0 }, "night")).toBe("What’s up, night owl?");
    expect(greetingText({ ofTheHour: true, hello: 1 }, "coast")).toBe(HELLOS[1]);
    expect(greetingText({ ofTheHour: false, hello: 2 }, "dawn")).toBe(HELLOS[2]);
    let last = pickGreeting(null);
    for (let i = 0; i < 50; i++) {
      const next = pickGreeting(last);
      expect(next.hello).not.toBe(last.hello);
      expect(HELLOS[next.hello]).toBeDefined();
      last = next;
    }
  });
});
