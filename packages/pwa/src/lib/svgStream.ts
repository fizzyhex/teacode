// An ```svg block drawn while it is still being written (components/RichCode.tsx SvgBlock): the
// markup so far, completed (lib/svgBlock.ts completePartialSvg), and each element fading in as it
// arrives. The desktop's counterpart is crates/teacode-ui/src/app/svg_stream.rs.
//
// Each drawing is still only an `<img>` of a blob, so nothing in the SVG can run, fetch or
// restyle the page. The fade is a `<style>` of our own put into that image: it animates only the
// elements new since the last drawing (marked `data-tc-fade`), so what was already there never
// flashes. A drawing is shown only once it has decoded, over the one before, so there is no blank
// frame between them.
//
// A streaming reply re-draws its whole body on every chunk, re-mounting the block; the images
// live here, by block, and are moved into each new mount.

import { completePartialSvg, svgSize, withNamespaces } from "./svgBlock.ts";

/** How long a new element takes to fade in. */
export const FADE_MS = 360;
/** At most one drawing this often: a chunk often adds nothing whole, or only part of a tag. */
const THROTTLE_MS = 140;
/** Fades are timed in steps of this, so the style holds few rules. */
const AGE_STEP_MS = 20;
const MAX_STREAMS = 16;

export interface SvgStream {
  /** Holds the drawings, newest last: sized by the frame, moved into each new mount. */
  host: HTMLDivElement;
  /** The size from the root's start tag, which holds as the SVG grows. */
  width: number;
  height: number;
  /** Something has been drawn. */
  drawn: boolean;
  /** The final markup could not be drawn by the browser. */
  broken: boolean;
}

interface Stream extends SvgStream {
  /** When each element (by its index in the document) first appeared in a drawing. */
  births: number[];
  /** The completed markup of the drawing shown (or on its way), without fade marks. */
  shownSvg: string;
  /** Whether the drawing shown still has elements fading in (and is drawn again, plain, once they're done). */
  fading: boolean;
  /** The markup to draw next. */
  wanted: string | null;
  /** The newest code is final: a decode failure is the block's to show. */
  final: boolean;
  busy: boolean;
  lastAt: number;
  timer: number;
  urls: Map<HTMLImageElement, string>;
  onChange: (() => void) | null;
}

const streams = new Map<string, Stream>();

/** The stream of block `slot`, if it has one. */
export function peekSvgStream(slot: string): SvgStream | null {
  return streams.get(slot) ?? null;
}

function newStream(slot: string): Stream {
  const host = document.createElement("div");
  host.className = "md-svg-layers";
  const s: Stream = {
    host,
    width: 0,
    height: 0,
    drawn: false,
    broken: false,
    births: [],
    shownSvg: "",
    fading: false,
    wanted: null,
    final: false,
    busy: false,
    lastAt: -Infinity,
    timer: 0,
    urls: new Map(),
    onChange: null,
  };
  streams.set(slot, s);
  while (streams.size > MAX_STREAMS) {
    const [oldest, old] = streams.entries().next().value!;
    streams.delete(oldest);
    window.clearTimeout(old.timer);
    for (const url of old.urls.values()) URL.revokeObjectURL(url);
  }
  return s;
}

/** The `<style>` that fades in what is marked, each mark already `age` steps into its fade. */
function fadeStyle(ages: Set<number>): string {
  let css = `@keyframes tc-fade{from{opacity:0}}[data-tc-fade]{animation:tc-fade ${FADE_MS}ms ease-out backwards}`;
  for (const a of ages) if (a > 0) css += `[data-tc-fade="${a}"]{animation-delay:-${a * AGE_STEP_MS}ms}`;
  css += "@media (prefers-reduced-motion:reduce){[data-tc-fade]{animation:none}}";
  return `<style>${css}</style>`;
}

/**
 * Feeds block `slot` the code it has now (`final` once its fence has closed, or its reply ended):
 * drawn soon, its new elements fading in. Returns the stream, created on first use.
 */
export function feedSvgStream(slot: string, code: string, final: boolean): SvgStream {
  const s = streams.get(slot) ?? newStream(slot);
  s.final = final;
  const plain = completePartialSvg(code.replace(/^﻿/, ""));
  if (!plain) return s;
  if (!s.drawn && s.width === 0) Object.assign(s, svgSize(withNamespaces(plain.svg)));
  if (plain.svg !== s.shownSvg || (final && s.fading)) {
    s.wanted = code;
    pump(s);
  }
  return s;
}

/** Lets the mounted block know when the stream changes (its first drawing, a failure). */
export function watchSvgStream(slot: string, onChange: (() => void) | null): void {
  const s = streams.get(slot);
  if (s) s.onChange = onChange;
}

function pump(s: Stream): void {
  if (s.busy || s.wanted === null) return;
  const wait = s.lastAt + THROTTLE_MS - performance.now();
  if (wait > 0) {
    if (!s.timer) {
      s.timer = window.setTimeout(() => {
        s.timer = 0;
        pump(s);
      }, wait);
    }
    return;
  }
  const code = s.wanted;
  s.wanted = null;
  draw(s, code);
}

function draw(s: Stream, code: string): void {
  const now = performance.now();
  const source = code.replace(/^﻿/, "");
  const plain = completePartialSvg(source);
  if (!plain) return;
  for (let k = s.births.length; k < plain.elements; k++) s.births.push(now);
  // Elements still fading carry on from where they were: marked with how far in they are.
  const ages = new Set<number>();
  const mark = (index: number) => {
    const age = now - (s.births[index] ?? now);
    if (age >= FADE_MS) return "";
    const step = Math.floor(age / AGE_STEP_MS);
    ages.add(step);
    return ` data-tc-fade="${step}"`;
  };
  const marked = completePartialSvg(source, { mark })!;
  const fading = ages.size > 0;
  const svg = fading ? completePartialSvg(source, { head: fadeStyle(ages), mark })!.svg : marked.svg;
  s.busy = true;
  s.lastAt = now;
  const url = URL.createObjectURL(new Blob([withNamespaces(svg)], { type: "image/svg+xml" }));
  const img = new Image();
  img.className = "md-svg-layer";
  img.alt = "";
  img.draggable = false;
  img.src = url;
  img.decode().then(
    () => {
      s.busy = false;
      // Over the one before; that one goes once this has been painted.
      const before = [...s.host.querySelectorAll<HTMLImageElement>("img")];
      s.host.append(img);
      s.urls.set(img, url);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          for (const old of before) {
            const u = s.urls.get(old);
            if (u) URL.revokeObjectURL(u);
            s.urls.delete(old);
            old.remove();
          }
        }),
      );
      const first = !s.drawn;
      s.drawn = true;
      s.broken = false;
      s.shownSvg = plain.svg;
      s.fading = fading;
      // Once its fades are done, the same drawing without them: a re-mount then shows it still.
      if (fading && s.wanted === null) {
        window.setTimeout(() => {
          if (s.shownSvg === plain.svg && s.fading && s.wanted === null) {
            s.wanted = code;
            pump(s);
          }
        }, FADE_MS + 20);
      }
      if (first) s.onChange?.();
      pump(s);
    },
    () => {
      s.busy = false;
      URL.revokeObjectURL(url);
      // Not drawable: the last good drawing stays, unless this was the final markup.
      if (s.final && s.wanted === null) {
        s.broken = true;
        s.onChange?.();
      }
      pump(s);
    },
  );
}
