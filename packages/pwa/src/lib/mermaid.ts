// Mermaid diagrams in replies (```mermaid fences), drawn with Pele (pele.run),
// loaded as its own chunk the first time a diagram shows up. Themed to match the
// desktop's (crates/teacode-ui/src/mermaid.rs). The SVG it draws is shown as an
// image, so nothing in it can run or restyle the page.

import { PAPER, PIGMENT, VOID } from "./palette.ts";

/** Whether a fence's info string asks for a mermaid diagram. */
export function isMermaidFence(info: string): boolean {
  return info.trim().split(/[\s,{]/)[0]!.toLowerCase() === "mermaid";
}

// The inks that hold at every hour, as a diagram is drawn once and kept.
const ACCENTS = [PIGMENT.blue, PIGMENT.green, PIGMENT.purple, PIGMENT.amber, PIGMENT.red, PIGMENT.teal, PIGMENT.peach, PIGMENT.periwinkle];
const FONT = "Segoe UI, Inter, -apple-system, Helvetica, Arial, sans-serif";

/**
 * Pele's colours and fonts are CSS variables. An SVG shown as an image can't
 * see the page's, so they're written into the SVG itself, in teacode's palette
 * (the desktop's: mermaid.rs).
 */
export const PELE_THEME: Readonly<Record<string, string>> = {
  "--pele-bg": VOID,
  "--pele-fg": PAPER.text,
  "--pele-muted": PAPER.textSoft,
  "--pele-line": PAPER.line,
  "--pele-surface": PAPER.fill,
  "--pele-surface-alt": PAPER.fillHigh,
  "--pele-border": PAPER.edge,
  "--pele-accent": PIGMENT.blue,
  "--pele-fg-on-light": PAPER.ground,
  "--pele-fg-on-dark": PAPER.text,
  "--pele-critical": PIGMENT.red,
  "--pele-error": PIGMENT.red,
  "--pele-radius": "6px",
  "--pele-font": FONT,
  "--pele-font-mono": "ui-monospace, Cascadia Code, Consolas, monospace",
  ...Object.fromEntries(ACCENTS.map((c, i) => [`--pele-series-${i + 1}`, c])),
};

const THEME_DECLS = Object.entries(PELE_THEME)
  .map(([k, v]) => `${k}:${v}`)
  .join(";");

type Pele = typeof import("pele/lazy");
let loaded: Promise<Pele> | null = null;

/** Pele's lazy entry: each diagram kind is a chunk of its own, fetched when first drawn. */
function getPele(): Promise<Pele> {
  loaded ??= import("pele/lazy");
  return loaded;
}

export interface MermaidSvg {
  svg: string;
  /** Natural size. */
  width: number;
  height: number;
}

const cache = new Map<string, Promise<MermaidSvg>>();
/** What has finished drawing, so a block that re-mounts (as a streaming reply's do) can show it at once. */
const drawn = new Map<string, MermaidSvg>();

/** The drawing of `code` if it is already done. */
export function peekMermaid(code: string): MermaidSvg | undefined {
  return drawn.get(code);
}

/** Draws `code`; rejects (a PeleError) when Pele can't: bad syntax, an unsupported kind, or it failed to load. */
export function renderMermaid(code: string): Promise<MermaidSvg> {
  let p = cache.get(code);
  if (!p) {
    p = (async () => {
      const pele = await getPele();
      const { svg, width, height } = await pele.renderAsync(code, { fontFamily: FONT, fontSize: 14 });
      const out = themed(svg, width, height);
      drawn.set(code, out);
      return out;
    })();
    p.catch(() => cache.delete(code));
    if (cache.size > 100) {
      cache.clear();
      drawn.clear();
    }
    cache.set(code, p);
  }
  return p;
}

/** Writes teacode's palette into the SVG's root style and fixes its size, so it draws at its own size as an image. */
export function themed(svg: string, width: number, height: number): MermaidSvg {
  const w = Math.ceil(width);
  const h = Math.ceil(height);
  const out = svg.replace(/<svg\b([^>]*)>/, (_m, attrs: string) => {
    const rest = attrs.replace(/\s(?:width|height)="[^"]*"/g, "");
    const styled = /\sstyle="/.test(rest)
      ? rest.replace(/\sstyle="/, ` style="${THEME_DECLS};`)
      : `${rest} style="${THEME_DECLS}"`;
    return `<svg${styled} width="${w}" height="${h}">`;
  });
  return { svg: out, width: w, height: h };
}
