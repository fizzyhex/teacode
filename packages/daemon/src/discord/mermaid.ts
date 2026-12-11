// Mermaid source -> WebP for Discord, drawn with Pele and rasterized by resvg.
// Pele colours its SVG through CSS custom properties (`var(--pele-*, ...)` with
// nested `--_*` helpers) that resvg can't resolve, so they are substituted away
// before rasterizing.
import { renderAsync } from "pele/lazy";
import { svgToWebp } from "./raster.ts";

export type MermaidTheme = "dark" | "light";

const ACCENTS = ["#60a5fa", "#34d399", "#c084fc", "#fbbf24", "#f87171", "#38bdf8", "#a8ffbb", "#a78bfa"];
const FONT = "IBM Plex Sans, sans-serif";

const DARK: Record<string, string> = {
  "--pele-bg": "#050505",
  "--pele-fg": "#e4e4e7",
  "--pele-muted": "#a1a1aa",
  "--pele-line": "#71717a",
  "--pele-surface": "#141416",
  "--pele-surface-alt": "#1c1c20",
  "--pele-border": "#52525b",
  "--pele-accent": "#60a5fa",
  "--pele-fg-on-light": "#0a0a0a",
  "--pele-fg-on-dark": "#e4e4e7",
  "--pele-critical": "#f87171",
  "--pele-error": "#f87171",
  "--pele-radius": "6px",
  "--pele-font": FONT,
  "--pele-font-mono": FONT,
};

const LIGHT: Record<string, string> = {
  ...DARK,
  "--pele-bg": "#ffffff",
  "--pele-fg": "#18181b",
  "--pele-muted": "#52525b",
  "--pele-line": "#71717a",
  "--pele-surface": "#f4f4f5",
  "--pele-surface-alt": "#e4e4e7",
  "--pele-border": "#a1a1aa",
  "--pele-accent": "#2563eb",
};

export function peleTheme(theme: MermaidTheme): Record<string, string> {
  return { ...(theme === "light" ? LIGHT : DARK), ...Object.fromEntries(ACCENTS.map((c, i) => [`--pele-series-${i + 1}`, c])) };
}

/** Index of the `)` closing the call whose `(` is at `open`, or -1. */
function closeParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** Splits `name, fallback` at the first top-level comma. */
function splitVar(body: string): [string, string | undefined] {
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "(") depth++;
    else if (body[i] === ")") depth--;
    else if (body[i] === "," && depth === 0) return [body.slice(0, i).trim(), body.slice(i + 1).trim()];
  }
  return [body.trim(), undefined];
}

/**
 * Replaces every `var(--x, fallback)` with a value, looping until none is left.
 * Theme values win; then `--_x: value` declarations Pele writes into the SVG;
 * a fallback is used only once nothing known is left to learn.
 */
export function resolveVars(svg: string, vars: Record<string, string>): string {
  const own: Record<string, string> = {};
  let out = svg;
  // 0: known names only; 1: also var-free fallbacks; 2: anything left becomes currentColor.
  let stage = 0;
  for (let round = 0; round < 64 && out.includes("var("); round++) {
    for (const m of out.matchAll(/(--[\w-]+)\s*:\s*([^;"}]+)/g)) if (!m[2]!.includes("var(")) own[m[1]!] ??= m[2]!.trim();
    let changed = false;
    let from = 0;
    let next = "";
    for (;;) {
      const at = out.indexOf("var(", from);
      if (at < 0) break;
      const end = closeParen(out, at + 3);
      if (end < 0) break;
      const [name, fallback] = splitVar(out.slice(at + 4, end));
      let value = vars[name] ?? own[name];
      if (value === undefined && stage >= 1 && fallback !== undefined && !fallback.includes("var(")) value = fallback;
      if (value === undefined && stage >= 2) value = "currentColor";
      if (value === undefined) {
        // Unresolved for now: step inside, so a var() in its fallback can still resolve.
        next += out.slice(from, at + 4);
        from = at + 4;
        continue;
      }
      next += out.slice(from, at) + value;
      from = end + 1;
      changed = true;
    }
    out = next + out.slice(from);
    if (!changed) stage++;
  }
  return out.includes("var(") ? out.replace(/var\([^()]*\)/g, "currentColor") : out;
}

/** Pele's SVG with every CSS variable resolved against `theme`, sized explicitly. */
export async function mermaidToSvg(source: string, theme: MermaidTheme = "dark"): Promise<{ svg: string; width: number; height: number }> {
  const { svg, width, height } = await renderAsync(source, { fontFamily: FONT, fontSize: 14 });
  const vars = peleTheme(theme);
  const w = Math.ceil(width);
  const h = Math.ceil(height);
  const sized = svg.replace(/<svg\b([^>]*)>/, (_m, attrs: string) => `<svg${attrs.replace(/\s(?:width|height)="[^"]*"/g, "")} width="${w}" height="${h}">`);
  return { svg: resolveVars(sized, vars), width: w, height: h };
}

/** Renders a mermaid diagram to a lossless WebP (2x for sharpness). Rejects when Pele can't draw it. */
export async function mermaidToWebp(source: string, opts: { theme?: MermaidTheme } = {}): Promise<Uint8Array> {
  const { svg, width } = await mermaidToSvg(source, opts.theme ?? "dark");
  return svgToWebp(svg, { width: Math.min(2 * width, 2400) });
}
