import { expect, test } from "bun:test";
import { mermaidToSvg, mermaidToWebp, resolveVars } from "../discord/mermaid.ts";

const SRC = "flowchart LR\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]\n  B -->|no| D[Retry]";

test("resolveVars: nested vars and fallbacks", () => {
  const out = resolveVars(`<svg style="--_a:var(--pele-fg, #111);--_b:var(--nope, var(--_a))"><g fill="var(--_b)" stroke="var(--pele-line,#222)"/></svg>`, {
    "--pele-fg": "#eee",
    "--pele-line": "#777",
  });
  expect(out).not.toContain("var(");
  expect(out).toContain('fill="#eee"');
  expect(out).toContain('stroke="#777"');
});

test("mermaidToSvg: no CSS variables left, for both themes", async () => {
  for (const theme of ["dark", "light"] as const) {
    const { svg } = await mermaidToSvg(SRC, theme);
    expect(svg).not.toContain("var(");
  }
});

test("mermaidToWebp: a WebP at 2x the diagram's size", async () => {
  const { width, height } = await mermaidToSvg(SRC);
  const out = await mermaidToWebp(SRC);
  expect(String.fromCharCode(...out.slice(0, 4))).toBe("RIFF");
  expect(String.fromCharCode(...out.slice(8, 12))).toBe("WEBP");
  expect(out[20]).toBe(0x2f);
  const bits = new DataView(out.buffer, out.byteOffset).getUint32(21, true);
  expect((bits & 0x3fff) + 1).toBe(width * 2);
  expect(((bits >> 14) & 0x3fff) + 1).toBe(Math.round(height * 2));
});
