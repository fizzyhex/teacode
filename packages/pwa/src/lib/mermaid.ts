// Mermaid diagrams in replies (```mermaid fences), drawn with the `mermaid`
// package, loaded as its own chunk the first time a diagram shows up. Themed to
// match the desktop's (crates/teacode-ui/src/mermaid.rs). The SVG it draws is
// shown as an image, so nothing in it can run or restyle the page.

/** Whether a fence's info string asks for a mermaid diagram. */
export function isMermaidFence(info: string): boolean {
  return info.trim().split(/[\s,{]/)[0]!.toLowerCase() === "mermaid";
}

const ACCENTS = ["#60a5fa", "#34d399", "#c084fc", "#fbbf24", "#f87171", "#38bdf8", "#a8ffbb", "#a78bfa"];

/** mermaid's settings: strict (no script, no click handlers), SVG text labels, teacode colours. */
export const MERMAID_CONFIG = {
  startOnLoad: false,
  securityLevel: "strict",
  htmlLabels: false,
  theme: "base",
  fontFamily: "Segoe UI, Inter, -apple-system, Helvetica, Arial, sans-serif",
  themeVariables: {
    darkMode: true,
    background: "transparent",
    fontFamily: "Segoe UI, Inter, -apple-system, Helvetica, Arial, sans-serif",
    fontSize: "14px",
    primaryColor: "#141416",
    primaryTextColor: "#e4e4e7",
    primaryBorderColor: "#52525b",
    secondaryColor: "#1c1c20",
    tertiaryColor: "#18181b",
    lineColor: "#71717a",
    textColor: "#e4e4e7",
    mainBkg: "#141416",
    nodeBorder: "#52525b",
    clusterBkg: "#0d0d10",
    clusterBorder: "#3f3f46",
    edgeLabelBackground: "#0a0a0a",
    titleColor: "#e4e4e7",
    actorBkg: "#141416",
    actorBorder: "#52525b",
    actorTextColor: "#e4e4e7",
    actorLineColor: "#3f3f46",
    signalColor: "#a1a1aa",
    signalTextColor: "#e4e4e7",
    labelBoxBkgColor: "#141416",
    labelBoxBorderColor: "#52525b",
    labelTextColor: "#e4e4e7",
    loopTextColor: "#a1a1aa",
    noteBkgColor: "#1f1a0d",
    noteBorderColor: "#5c4a1a",
    noteTextColor: "#e4e4e7",
    activationBkgColor: "#1c1c20",
    activationBorderColor: "#52525b",
    sequenceNumberColor: "#0a0a0a",
    gridColor: "#3f3f46",
    pie1: ACCENTS[0],
    pie2: ACCENTS[1],
    pie3: ACCENTS[2],
    pie4: ACCENTS[3],
    pie5: ACCENTS[4],
    pie6: ACCENTS[5],
    pie7: ACCENTS[6],
    pie8: ACCENTS[7],
    pieStrokeColor: "#0a0a0a",
    pieOuterStrokeColor: "#3f3f46",
    pieTitleTextColor: "#e4e4e7",
    pieSectionTextColor: "#0a0a0a",
    git0: ACCENTS[0],
    git1: ACCENTS[1],
    git2: ACCENTS[2],
    git3: ACCENTS[3],
    git4: ACCENTS[4],
    git5: ACCENTS[5],
    git6: ACCENTS[6],
    git7: ACCENTS[7],
  },
} as const;

type Mermaid = (typeof import("mermaid"))["default"];
let loaded: Promise<Mermaid> | null = null;
let seq = 0;

function getMermaid(): Promise<Mermaid> {
  loaded ??= import("mermaid").then((m) => {
    m.default.initialize(MERMAID_CONFIG as Parameters<Mermaid["initialize"]>[0]);
    return m.default;
  });
  return loaded;
}

export interface MermaidSvg {
  svg: string;
  /** Natural size, from the SVG's viewBox. */
  width: number;
  height: number;
}

const cache = new Map<string, Promise<MermaidSvg>>();

/** Draws `code`; rejects when mermaid can't (bad syntax, or it failed to load). */
export function renderMermaid(code: string): Promise<MermaidSvg> {
  let p = cache.get(code);
  if (!p) {
    p = (async () => {
      const mermaid = await getMermaid();
      const { svg } = await mermaid.render(`tc-mermaid-${++seq}`, code);
      return sized(svg);
    })();
    p.catch(() => cache.delete(code));
    if (cache.size > 100) cache.clear();
    cache.set(code, p);
  }
  return p;
}

/** Gives the SVG a fixed width/height (its viewBox's) so it draws at its own size as an image. */
export function sized(svg: string): MermaidSvg {
  const vb = /viewBox="\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*"/.exec(svg);
  const width = vb ? Math.ceil(Number(vb[1])) : 600;
  const height = vb ? Math.ceil(Number(vb[2])) : 400;
  const fixed = svg.replace(/<svg\b([^>]*)>/, (_m, attrs: string) => {
    const rest = attrs.replace(/\s(?:width|height)="[^"]*"/g, "").replace(/\sstyle="[^"]*"/, "");
    return `<svg${rest} width="${width}" height="${height}">`;
  });
  return { svg: fixed, width, height };
}
