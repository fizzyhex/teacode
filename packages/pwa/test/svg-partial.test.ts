// An SVG still being written is drawn as far as it has come (lib/svgBlock.ts completePartialSvg):
// the unfinished tail left off, the open elements closed. The desktop's twin is
// svg_block::complete_partial_svg, tested with the same cases.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { DaemonEvent } from "../src/lib/protocol.ts";
import { completeCss, completePartialSvg, preparePartialSvg, svgProblem, svgSize } from "../src/lib/svgBlock.ts";
import { trackStreamingSections } from "../src/state/reducer.ts";

const OPEN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50">';
/** A real reply's SVG (session d646fba0), replayed as it streamed. */
const DINNER = readFileSync(new URL("./fixtures/streamed-dinner.svg", import.meta.url), "utf8");

const svgOf = (code: string) => completePartialSvg(code)?.svg ?? null;

describe("completing an SVG cut off mid-stream", () => {
  test("nothing to draw until the root's start tag is whole", () => {
    expect(completePartialSvg("")).toBeNull();
    expect(completePartialSvg("<sv")).toBeNull();
    expect(completePartialSvg('<svg viewBox="0 0 1')).toBeNull();
    expect(completePartialSvg('<?xml version="1.0"')).toBeNull();
    expect(svgOf(OPEN)).toBe(`${OPEN}</svg>`);
  });

  test("a tag cut off mid-way is left off", () => {
    expect(svgOf(`${OPEN}<rect x="1"/><circ`)).toBe(`${OPEN}<rect x="1"/></svg>`);
    expect(svgOf(`${OPEN}<rect x="1"/><`)).toBe(`${OPEN}<rect x="1"/></svg>`);
    expect(svgOf(`${OPEN}<g><rect/></g`)).toBe(`${OPEN}<g><rect/></g></svg>`);
    expect(svgOf(`${OPEN}<rect/`)).toBe(`${OPEN}</svg>`);
  });

  test("an attribute cut off mid-way leaves its whole tag off, even with a > in its value", () => {
    expect(svgOf(`${OPEN}<path d="M0 0 L10`)).toBe(`${OPEN}</svg>`);
    expect(svgOf(`${OPEN}<path d="M0 0" fill=`)).toBe(`${OPEN}</svg>`);
    expect(svgOf(`${OPEN}<text title="a > b`)).toBe(`${OPEN}</svg>`);
    expect(svgOf(`${OPEN}<text title='a > b' x="1">hi</text>`)).toBe(`${OPEN}<text title='a > b' x="1">hi</text></svg>`);
  });

  test("text cut off mid-way is kept as far as it has come, without a half character reference", () => {
    expect(svgOf(`${OPEN}<text x="1">Hello wor`)).toBe(`${OPEN}<text x="1">Hello wor</text></svg>`);
    expect(svgOf(`${OPEN}<text>fish &amp; chi`)).toBe(`${OPEN}<text>fish &amp; chi</text></svg>`);
    expect(svgOf(`${OPEN}<text>fish &am`)).toBe(`${OPEN}<text>fish </text></svg>`);
    expect(svgOf(`${OPEN}<text>&#12`)).toBe(`${OPEN}<text></text></svg>`);
  });

  test("nested groups are closed innermost first", () => {
    const code = `${OPEN}<g id="a"><g id="b"><rect/><circle r="1"/>`;
    expect(svgOf(code)).toBe(`${code}</g></g></svg>`);
    const deep = `${OPEN}<g><g><g><path d="M1 1"/></g><g><text>x`;
    expect(svgOf(deep)).toBe(`${OPEN}<g><g><g><path d="M1 1"/></g><g><text>x</text></g></g></g></svg>`);
  });

  test("comments, CDATA and processing instructions", () => {
    // A whole comment stays; an unfinished one (or too little to tell) is left off.
    expect(svgOf(`${OPEN}<!-- a --><rect/>`)).toBe(`${OPEN}<!-- a --><rect/></svg>`);
    expect(svgOf(`${OPEN}<rect/><!-- unfinished <circle/>`)).toBe(`${OPEN}<rect/></svg>`);
    expect(svgOf(`${OPEN}<rect/><!-`)).toBe(`${OPEN}<rect/></svg>`);
    expect(svgOf(`${OPEN}<rect/><![CDA`)).toBe(`${OPEN}<rect/></svg>`);
    // An unfinished CDATA section is ended (without a half `]]>`).
    expect(svgOf(`${OPEN}<text><![CDATA[a < b`)).toBe(`${OPEN}<text><![CDATA[a < b]]></text></svg>`);
    expect(svgOf(`${OPEN}<text><![CDATA[a]]`)).toBe(`${OPEN}<text><![CDATA[a]]></text></svg>`);
    expect(svgOf(`${OPEN}<text><![CDATA[a]]></text>`)).toBe(`${OPEN}<text><![CDATA[a]]></text></svg>`);
    expect(svgOf(`${OPEN}<?pi x?><rect/><?pi`)).toBe(`${OPEN}<?pi x?><rect/></svg>`);
    // A prolog, comment and doctype before the root are kept.
    const prolog = `<?xml version="1.0"?>\n<!-- art -->\n<!DOCTYPE svg>\n${OPEN}<rect/>`;
    expect(svgOf(prolog)).toBe(`${prolog}</svg>`);
  });

  test("a <style> cut off mid-way keeps its whole rules only", () => {
    expect(svgOf(`${OPEN}<style>.a{fill:red}.b{fill:bl`)).toBe(`${OPEN}<style>.a{fill:red}</style></svg>`);
    expect(svgOf(`${OPEN}<style>@media (x){.a{fill:red}.b{`)).toBe(`${OPEN}<style></style></svg>`);
    expect(svgOf(`${OPEN}<style>.a{content:"}"}/* half`)).toBe(`${OPEN}<style>.a{content:"}"}</style></svg>`);
    expect(svgOf(`${OPEN}<style><![CDATA[.a{fill:red} .b{fill`)).toBe(`${OPEN}<style><![CDATA[.a{fill:red}]]></style></svg>`);
    expect(completeCss("@import url(x.css); .a{")).toBe("@import url(x.css);");
    expect(completeCss(".a{b:c}")).toBe(".a{b:c}");
  });

  test("whole markup comes back as it is; a stray end tag is not well-formed", () => {
    const whole = `${OPEN}<g><rect/></g></svg>`;
    expect(completePartialSvg(whole)).toEqual({ svg: whole, elements: 3, complete: true });
    expect(completePartialSvg(`${whole}\n trailing`)?.svg).toBe(whole);
    expect(completePartialSvg(`${OPEN}<g></rect>`)).toBeNull();
    expect(completePartialSvg(`${OPEN}<g><rect/>`)).toMatchObject({ elements: 3, complete: false });
  });

  test("marks go on the elements that draw, never the root or what is in <defs>", () => {
    const code = `${OPEN}<defs><linearGradient id="g"><stop/></linearGradient></defs><g><rect/></g><circle`;
    const seen: number[] = [];
    const out = completePartialSvg(code, {
      head: "<style>x</style>",
      mark: (i) => {
        seen.push(i);
        return ` data-n="${i}"`;
      },
    });
    expect(seen).toEqual([4, 5]);
    expect(out?.svg).toBe(`${OPEN}<style>x</style><defs><linearGradient id="g"><stop/></linearGradient></defs><g data-n="4"><rect data-n="5"/></g></svg>`);
  });
});

describe("which replies are still being written", () => {
  test("from a reply's first delta until it lands, is dropped, or its turn ends", () => {
    const ev = (e: Record<string, unknown>) => e as unknown as DaemonEvent;
    let w: ReadonlySet<string> = new Set();
    w = trackStreamingSections(w, ev({ type: "section.delta", sessionId: "s", sectionId: "r1", displayPath: "", delta: "x" }));
    w = trackStreamingSections(w, ev({ type: "section.delta", sessionId: "s", sectionId: "r2", displayPath: "", delta: "x" }));
    expect([...w]).toEqual(["s/r1", "s/r2"]);
    const same = trackStreamingSections(w, ev({ type: "section.delta", sessionId: "s", sectionId: "r1", displayPath: "", delta: "y" }));
    expect(same).toBe(w);
    w = trackStreamingSections(w, ev({ type: "section.updated", sessionId: "s", section: { id: "r1" } }));
    expect([...w]).toEqual(["s/r2"]);
    // A subagent's turn ending leaves the session's own reply be.
    expect(trackStreamingSections(w, ev({ type: "turn.finished", sessionId: "s", turnId: "t", subagentId: "a" }))).toBe(w);
    expect(trackStreamingSections(w, ev({ type: "turn.finished", sessionId: "s", turnId: "t" })).size).toBe(0);
  });
});

describe("a real SVG replayed as it streamed", () => {
  test("every cut is well-formed, keeps the root's size, and only ever grows", () => {
    const size = svgSize(DINNER);
    expect(size).toEqual({ width: 900, height: 520 });
    let elements = 0;
    let drawn = 0;
    // Chunks of a few characters, the way a model's tokens arrive, and every cut near the tags.
    for (let n = 1; n <= DINNER.length; n += 1 + (n % 7)) {
      const part = preparePartialSvg(DINNER.slice(0, n));
      if (!part) {
        expect(n).toBeLessThan(DINNER.indexOf(">") + 1);
        continue;
      }
      expect(svgProblem(part.svg)).toBeNull();
      expect({ width: part.width, height: part.height }).toEqual(size);
      const count = completePartialSvg(DINNER.slice(0, n))!.elements;
      expect(count).toBeGreaterThanOrEqual(elements);
      elements = count;
      drawn++;
    }
    expect(drawn).toBeGreaterThan(1000);
    expect(completePartialSvg(DINNER)).toMatchObject({ svg: DINNER.trimEnd(), complete: true });
  });
});
