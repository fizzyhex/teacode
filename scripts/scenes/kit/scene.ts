/** The SVG document: shared defs, the app's seven groups in paint order, and gradient helpers. */
import { ramp } from "./colour.ts";
import type { Pt } from "./path.ts";

export const W = 2400;
export const H = 1350;
/** The app's window background (theme.rs BG_VOID). Every scene ends on it, so the page below has no seam. */
export const VOID = "#050505";

export const GROUPS = ["sky", "celestial", "far", "mid", "left", "right", "ground"] as const;
export type Group = (typeof GROUPS)[number];

/** Offset, colour, opacity (1 if left out). */
export type Stop = readonly [number, string, number?];

type Attrs = Record<string, string | number | undefined>;
const short = (v: string | number) => (typeof v === "number" ? String(Math.round(v * 1000) / 1000).replace(/^(-?)0\./, "$1.") : v);
const attrs = (a: Attrs) =>
  Object.entries(a)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => ` ${k}="${short(v!)}"`)
    .join("");

export class Scene {
  private defs: string[] = [];
  private ids = new Map<string, string>();
  private groups: Record<Group, string[]> = { sky: [], celestial: [], far: [], mid: [], left: [], right: [], ground: [] };

  constructor(readonly name: string) {}

  /** Adds a shared definition once, however often it's asked for, and gives back the id. */
  def(body: (id: string) => string): string {
    const key = body("");
    let id = this.ids.get(key);
    if (!id) {
      id = `d${this.ids.size.toString(36)}`;
      this.ids.set(key, id);
      this.defs.push(body(id));
    }
    return id;
  }

  private stops(stops: readonly Stop[]): string {
    return stops.map(([o, c, a]) => `<stop${attrs({ offset: o, "stop-color": c, "stop-opacity": a })}/>`).join("");
  }

  /** Linear gradient from one point to another, in scene units. */
  linear(from: Pt, to: Pt, stops: readonly Stop[]): string {
    const a = attrs({ x1: from[0], y1: from[1], x2: to[0], y2: to[1] });
    return `url(#${this.def((id) => `<linearGradient id="${id}" gradientUnits="userSpaceOnUse"${a}>${this.stops(stops)}</linearGradient>`)})`;
  }

  /** Top-to-bottom gradient through a palette, sampled finely enough to stay in OKLab. */
  vertical(y0: number, y1: number, colours: readonly (readonly [number, string])[], samples = 12): string {
    const at = ramp(colours);
    const stops = Array.from({ length: samples + 1 }, (_, i): Stop => [i / samples, at(i / samples)]);
    return this.linear([0, y0], [0, y1], stops);
  }

  /** Radial gradient; `ry` flattens it into an ellipse, `turn` rotates it (degrees). */
  radial(at: Pt, r: number, stops: readonly Stop[], ry = r, turn = 0): string {
    const t = ry === r && !turn ? undefined : `translate(${at[0]} ${at[1]})${turn ? `rotate(${turn})` : ""}scale(1 ${short(ry / r)})`;
    const a = attrs({ cx: t ? 0 : at[0], cy: t ? 0 : at[1], r, gradientTransform: t });
    return `url(#${this.def((id) => `<radialGradient id="${id}" gradientUnits="userSpaceOnUse"${a}>${this.stops(stops)}</radialGradient>`)})`;
  }

  add(group: Group, markup: string): this {
    this.groups[group].push(markup);
    return this;
  }
  path(group: Group, d: string, a: Attrs): this {
    return d ? this.add(group, `<path${attrs(a)} d="${d}"/>`) : this;
  }
  rect(group: Group, x: number, y: number, w: number, h: number, a: Attrs): this {
    return this.add(group, `<rect${attrs({ x, y, width: w, height: h, ...a })}/>`);
  }

  /** The preview, and the app, find groups by these line starts: keep them. */
  toString(): string {
    const body = GROUPS.filter((g) => this.groups[g].length).map((g) => `<g id="${g}">\n${this.groups[g].join("\n")}\n</g>`);
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}">\n<defs>\n${this.defs.join("\n")}\n</defs>\n${body.join("\n")}\n</svg>\n`;
  }
}

/** A gradient that eases to nothing the way light does: no visible rim where it ends. */
export function falloff(colour: string, strength: number, power = 2, steps = 10): Stop[] {
  return Array.from({ length: steps + 1 }, (_, i) => [i / steps, colour, strength * (1 - i / steps) ** power] as const);
}
