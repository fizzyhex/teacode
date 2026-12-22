/** Points to the shortest path data that still looks right: relative, one decimal, no spare characters. */

export type Pt = readonly [number, number];

class Writer {
  private out = "";
  private x = 0;
  private y = 0;
  private last = "";
  /** The end of what's written, to know whether the next number needs a space. */
  private tail = "";
  /** `q` is how many steps a unit is split into: 10 for one decimal, 1 for whole units. */
  constructor(private readonly q: number) {}

  /** A minus sign separates numbers by itself, and so does a point if the number before had one. */
  private num(v: number, before: string): string {
    const s = String(v / this.q).replace(/^(-?)0\./, "$1.");
    if (s[0] === "-" || before === "") return s;
    return s[0] === "." && /\.\d+$/.test(before) ? s : ` ${s}`;
  }
  /** Rounds where the pen ends up, not each step, so long outlines don't drift. */
  rel(cmd: string, pts: readonly Pt[]): void {
    const same = cmd !== "m" && (this.last === cmd || (cmd === "l" && this.last === "m"));
    let s = same ? this.tail : "";
    const kept = s.length;
    let [ex, ey] = [this.x, this.y];
    for (const [px, py] of pts) {
      ex = Math.round(px * this.q);
      ey = Math.round(py * this.q);
      if (cmd === "l" && ex === this.x && ey === this.y) return;
      s += this.num(ex - this.x, s);
      s += this.num(ey - this.y, s);
    }
    this.out += (same ? "" : cmd) + s.slice(kept);
    this.tail = s.slice(-12);
    this.last = cmd;
    [this.x, this.y] = [ex, ey];
  }
  raw(cmd: string): void {
    this.out += cmd;
    this.last = cmd;
  }
  /** After `z` the pen is back at the subpath's start. */
  close(start: Pt): void {
    this.raw("z");
    this.x = Math.round(start[0] * this.q);
    this.y = Math.round(start[1] * this.q);
  }
  toString(): string {
    return this.out;
  }
}

/** Straight-edged closed shapes, all in one path. */
export function polygons(shapes: readonly (readonly Pt[])[], q = 10): string {
  const w = new Writer(q);
  for (const s of shapes) {
    if (s.length < 3) continue;
    w.rel("m", [s[0]!]);
    for (let i = 1; i < s.length; i++) w.rel("l", [s[i]!]);
    w.close(s[0]!);
  }
  return w.toString();
}

function curve(w: Writer, p: readonly Pt[], closed: boolean): void {
  const n = p.length;
  const at = (i: number) => (closed ? p[(i + n) % n]! : p[Math.min(n - 1, Math.max(0, i))]!);
  w.rel("m", [p[0]!]);
  for (let i = 0; i < (closed ? n : n - 1); i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)];
    w.rel("c", [
      [b[0] + (c[0] - a[0]) / 6, b[1] + (c[1] - a[1]) / 6],
      [c[0] - (d[0] - b[0]) / 6, c[1] - (d[1] - b[1]) / 6],
      c,
    ]);
  }
  if (closed) w.close(p[0]!);
}

/** Smooth closed shapes through their points. */
export function blobs(shapes: readonly (readonly Pt[])[], q = 10): string {
  const w = new Writer(q);
  for (const s of shapes) if (s.length > 2) curve(w, s, true);
  return w.toString();
}

/** Smooth open lines through their points, to be stroked. */
export function lines(shapes: readonly (readonly Pt[])[], q = 10): string {
  const w = new Writer(q);
  for (const s of shapes) if (s.length > 1) curve(w, s, false);
  return w.toString();
}

/** Open lines made of straight steps: for short marks where a curve isn't worth its bytes. */
export function openLines(shapes: readonly (readonly Pt[])[], q = 1): string {
  const w = new Writer(q);
  for (const s of shapes) {
    w.rel("m", [s[0]!]);
    for (let i = 1; i < s.length; i++) w.rel("l", [s[i]!]);
  }
  return w.toString();
}

/** Dots as zero-length strokes, about 7 bytes each. Needs stroke-linecap="round"; `dots()` in stipple.ts sets it. */
export function dotData(pts: readonly Pt[], q = 1): string {
  // Neighbours in the file are neighbours on the page, which keeps the numbers short.
  const row = 24;
  const sorted = [...pts].sort((a, b) => {
    const [ra, rb] = [Math.floor(a[1] / row), Math.floor(b[1] / row)];
    return ra - rb || (ra % 2 ? b[0] - a[0] : a[0] - b[0]);
  });
  const w = new Writer(q);
  for (const p of sorted) {
    w.rel("m", [p]);
    w.raw("h0");
  }
  return w.toString();
}

/** Specks as tiny filled boxes of a few shapes: more bytes than dots but far quicker to fill, so tiles use them. */
export function specks(pts: readonly Pt[]): string {
  const w = new Writer(1);
  const shapes = ["h1v1h-1z", "h2v1h-2z", "h1v1h-1z", "h1v2h-1z", "h1v1h-1z", "h2v2h-2z"];
  pts.forEach((p, i) => {
    w.rel("m", [p]);
    w.raw(shapes[(i * 7 + (i >> 3)) % shapes.length]!);
  });
  return w.toString();
}

/** A line that swells in the middle and tapers to its ends: the mark of a gouge or a brush. */
export function taper(p: readonly Pt[], width: number, startWidth = 0, endWidth = 0): Pt[] {
  const left: Pt[] = [];
  const right: Pt[] = [];
  for (let i = 0; i < p.length; i++) {
    const [a, b] = [p[Math.max(0, i - 1)]!, p[Math.min(p.length - 1, i + 1)]!];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const t = i / (p.length - 1);
    const edge = t < 0.5 ? startWidth : endWidth;
    const half = (edge + (width - edge) * Math.sin(Math.PI * t) ** 0.7) / 2;
    const [nx, ny] = [(-(b[1] - a[1]) / len) * half, ((b[0] - a[0]) / len) * half];
    left.push([p[i]![0] + nx, p[i]![1] + ny]);
    right.push([p[i]![0] - nx, p[i]![1] - ny]);
  }
  return [...left, ...right.reverse()];
}
