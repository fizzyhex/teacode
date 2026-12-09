// ```svg blocks: which fences are drawn as pictures, the fallback for SVG that can't be, what a
// streaming (unclosed) fence shows, and that a sent message draws them like a reply does.
import { describe, expect, test } from "bun:test";
import { renderMarkdown, renderUserMarkdown } from "../src/lib/markdown.ts";
import { fenceLabel, isSvgFence, prepareSvg, svgProblem, svgRootAt, svgSize, withNamespaces } from "../src/lib/svgBlock.ts";

const BALL = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><circle cx="50" cy="50" r="40" fill="#c8e04a"/></svg>';

describe("which fences are drawn as SVG", () => {
  test("an svg fence always is", () => {
    for (const info of ["svg", "SVG", "svg title=x", "{.svg}", ".svg"]) expect(isSvgFence(info, BALL)).toBe(true);
    expect(isSvgFence("svg", "anything")).toBe(true);
    expect(fenceLabel("{.SVG title=x}")).toBe("svg");
    expect(fenceLabel("Html title=x")).toBe("html");
  });

  test("xml and html fences are, only when they hold an svg", () => {
    for (const info of ["xml", "html", "XML", "Html title=x"]) {
      expect(isSvgFence(info, BALL)).toBe(true);
      expect(isSvgFence(info, `\n  ${BALL}\n`)).toBe(true);
      expect(isSvgFence(info, "<svg>\n</svg>")).toBe(true);
      expect(isSvgFence(info, "<svg/>")).toBe(true);
      expect(isSvgFence(info, '<SVG viewBox="0 0 1 1"></SVG>')).toBe(true);
    }
    expect(isSvgFence("xml", "<note><to>x</to></note>")).toBe(false);
    expect(isSvgFence("html", "<div><svg></svg></div>")).toBe(false);
    expect(isSvgFence("html", "<svgfoo></svgfoo>")).toBe(false);
    expect(isSvgFence("html", "<!-- nothing --> text")).toBe(false);
    expect(isSvgFence("xml", "")).toBe(false);
    expect(isSvgFence("rust", BALL)).toBe(false);
    expect(isSvgFence("", BALL)).toBe(false);
    expect(isSvgFence("svgz", BALL)).toBe(false);
  });

  test("a prolog, comments and a doctype may come first", () => {
    expect(isSvgFence("xml", `<?xml version="1.0" encoding="UTF-8"?>\n${BALL}`)).toBe(true);
    const doctype =
      '<?xml version="1.0"?>\n<!-- made by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg xmlns="http://www.w3.org/2000/svg"/>';
    expect(isSvgFence("xml", doctype)).toBe(true);
    expect(isSvgFence("xml", '<!DOCTYPE svg [ <!ENTITY a "b"> ]>\n<svg/>')).toBe(true);
    expect(isSvgFence("xml", '<?xml version="1.0"?>\n<feed></feed>')).toBe(false);
    expect(isSvgFence("xml", '<?xml version="1.0"')).toBe(false);
    expect(isSvgFence("xml", "<!-- never closed <svg>")).toBe(false);
    expect(svgRootAt(`<?xml version="1.0"?><svg/>`)).toBe(21);
  });
});

describe("invalid SVG falls back to source", () => {
  test("well-formed svg passes", () => {
    expect(svgProblem(BALL)).toBeNull();
    expect(svgProblem('<?xml version="1.0"?>\n<!-- c -->\n<svg xmlns="http://www.w3.org/2000/svg"><g><path d="M0 0"/></g></svg>\n<!-- end -->')).toBeNull();
    expect(svgProblem('<svg><style><![CDATA[ a > b { fill: red } ]]></style><text>1 &lt; 2</text></svg>')).toBeNull();
    expect(svgProblem('<svg><a href="x>y"><circle r="1"/></a></svg>')).toBeNull();
    expect(prepareSvg(BALL)).toEqual({ svg: BALL, width: 200, height: 100 });
  });

  test("broken svg is refused with a reason, and has no picture", () => {
    for (const bad of [
      "not svg at all",
      "",
      "<div>hello</div>",
      '<svg xmlns="http://www.w3.org/2000/svg"><circle></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg"><g></svg>',
      "<svg><circle r='1'",
      '<svg><circle r="1/></svg>',
      "<svg></svg><svg></svg>",
      "<svg></svg> trailing words",
      "<svg><!-- never closed </svg>",
      "<svg><circle r='1'></circle>",
    ]) {
      expect(svgProblem(bad)).not.toBeNull();
      expect(prepareSvg(bad)).toBeNull();
    }
  });
});

describe("sizing", () => {
  test("uses width and height, else the viewBox, scaling small ones up", () => {
    expect(svgSize(BALL)).toEqual({ width: 200, height: 100 });
    expect(svgSize('<svg width="300" height="150" viewBox="0 0 30 15"/>')).toEqual({ width: 300, height: 150 });
    expect(svgSize('<svg width="300px" viewBox="0 0 30 15"/>')).toEqual({ width: 300, height: 150 });
    expect(svgSize('<svg height="150" viewBox="0 0 30 15"/>')).toEqual({ width: 300, height: 150 });
    expect(svgSize('<svg width="100%" height="100%" viewBox="0 0 400 200"/>')).toEqual({ width: 400, height: 200 });
    expect(svgSize('<svg width="1in" height="1in"/>')).toEqual({ width: 96, height: 96 });
    const small = svgSize('<svg viewBox="0 0 24 12"/>');
    expect(small.width).toBeCloseTo(96);
    expect(small.height).toBeCloseTo(48);
    expect(svgSize("<svg/>")).toEqual({ width: 300, height: 150 });
  });

  test("a missing xmlns is added, so the browser will draw it", () => {
    expect(withNamespaces('<svg viewBox="0 0 10 10"><circle r="3"/></svg>')).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="3"/></svg>',
    );
    expect(withNamespaces(BALL)).toBe(BALL);
    expect(withNamespaces("<svg xmlns='http://www.w3.org/2000/svg'/>")).toBe("<svg xmlns='http://www.w3.org/2000/svg'/>");
    const x = withNamespaces('<svg xmlns:svg="x"><use xlink:href="#a"/></svg>');
    expect(x).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(x).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"');
    expect(withNamespaces("<div/>")).toBe("<div/>");
  });
});

describe("in markdown", () => {
  test("a closed svg fence leaves a placeholder carrying the source", () => {
    const html = renderMarkdown(`\`\`\`svg\n${BALL}\n\`\`\`\n`);
    expect(html).toContain('class="md-code md-svg-block"');
    expect(html).toContain('data-lang="svg"');
    expect(html).toContain("data-tc-svg-block=");
    expect(html).not.toContain("<pre>");
    // The source is an attribute value, escaped: no live markup comes out of it.
    expect(html).not.toContain("<circle");
    expect(html).not.toContain("<svg");
  });

  test("an xml fence holding an svg is drawn; one that is not stays code", () => {
    expect(renderMarkdown(`\`\`\`xml\n<?xml version="1.0"?>\n${BALL}\n\`\`\`\n`)).toContain('data-lang="xml"');
    expect(renderMarkdown("```xml\n<note/>\n```\n")).not.toContain("md-svg-block");
    expect(renderMarkdown("```html\n<div></div>\n```\n")).toContain("<pre>");
  });

  test("while it streams (no closing fence) it is a picture too, marked open, never raw code", () => {
    const open = `Here:\n\n\`\`\`svg\n<svg viewBox="0 0 10 10">\n  <circle r="3"/>`;
    const html = renderMarkdown(open);
    expect(html).toContain("md-svg-block");
    expect(html).toContain("data-open");
    expect(html).not.toContain("<pre>");
    // Closed, it is no longer open.
    const closed = renderMarkdown(`${open}\n</svg>\n\`\`\`\n`);
    expect(closed).toContain("md-svg-block");
    expect(closed).not.toContain("data-open");
    // A longer opening fence is not closed by a shorter line.
    expect(renderMarkdown("````svg\n<svg/>\n```\n")).toContain("data-open");
    expect(renderMarkdown("````svg\n<svg/>\n````\n")).not.toContain("data-open");
    // A fence with nothing in it yet: an svg one is already the (waiting) picture; an xml one is code until its <svg comes.
    expect(renderMarkdown("```svg\n")).toContain("data-open");
    expect(renderMarkdown("```xml\n<sv")).not.toContain("md-svg-block");
    expect(renderMarkdown("```\n")).not.toContain("md-svg-block");
  });

  test("a closing fence in a quote or list counts", () => {
    expect(renderMarkdown(`> \`\`\`svg\n> ${BALL}\n> \`\`\`\n`)).toContain("md-svg-block");
    expect(renderMarkdown(`- item\n\n  \`\`\`svg\n  ${BALL}\n  \`\`\`\n`)).toContain("md-svg-block");
  });

  test("a sent message draws it too, with its mentions left alone", () => {
    const html = renderUserMarkdown(`\`\`\`svg\n${BALL}\n\`\`\`\n`);
    expect(html).toContain("md-svg-block");
    expect(html).toContain("data-tc-svg-block=");
  });
});
