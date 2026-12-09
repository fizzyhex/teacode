// ```svg fences (and ```xml / ```html ones that hold an `<svg>`) drawn as pictures, like
// ```mermaid ones are drawn as diagrams (components/RichCode.tsx). The desktop's
// counterpart is crates/teacode-ui/src/svg_block.rs: keep the two in step.
//
// The SVG is only ever shown as an `<img>` of a blob (image/svg+xml), so nothing in it can
// run, fetch or restyle the page; it is never put into the DOM. Everything here works on the
// text (no DOM needed), so it can be tested without a browser.

/** The longest side an image is shown at least, in CSS pixels: a 24px icon is drawn up to this (it is a vector). */
export const MIN_SHOWN_PX = 96;

/** The fence's language word, lower case (`{.SVG title=x}` is `svg`). */
export function fenceLabel(info: string): string {
  const first = info.trim().replace(/^\{/, "").split(/[\s,}]/)[0] ?? "";
  return first.replace(/^\./, "").toLowerCase();
}

/**
 * Whether a fence is drawn as an image: its language is `svg`, or it is `xml` or `html` and
 * the code is an SVG document (an `<svg>` root after any `<?xml ?>` prolog, comments and doctype).
 */
export function isSvgFence(info: string, code: string): boolean {
  const lang = fenceLabel(info);
  return lang === "svg" || ((lang === "xml" || lang === "html") && svgRootAt(code) >= 0);
}

/** Where `s` has its end, past a `<!DOCTYPE ...>` that may hold an `[ ... ]` subset; -1 when it never ends. */
function doctypeEnd(s: string, from: number): number {
  const close = s.indexOf(">", from);
  if (close < 0) return -1;
  const open = s.indexOf("[", from);
  if (open >= 0 && open < close) {
    const end = s.indexOf("]>", open);
    return end < 0 ? -1 : end + 2;
  }
  return close + 1;
}

/** The offset of the `<svg` that opens the document, past a prolog, comments and doctype; -1 when it doesn't. */
export function svgRootAt(code: string): number {
  let i = 0;
  for (;;) {
    while (i < code.length && /[\s﻿]/.test(code[i]!)) i++;
    if (code.startsWith("<?", i)) {
      const end = code.indexOf("?>", i + 2);
      if (end < 0) return -1;
      i = end + 2;
    } else if (code.startsWith("<!--", i)) {
      const end = code.indexOf("-->", i + 4);
      if (end < 0) return -1;
      i = end + 3;
    } else if (code.slice(i, i + 9).toLowerCase() === "<!doctype") {
      const end = doctypeEnd(code, i);
      if (end < 0) return -1;
      i = end;
    } else {
      break;
    }
  }
  return /^<svg[\s/>]/i.test(code.slice(i, i + 5)) ? i : -1;
}

const NAME = /^[A-Za-z_][\w.:-]*$/;

/**
 * Why `code` can't be an SVG document, or `null` when it can: one `<svg>` root, its tags
 * balanced, its quotes and comments closed. The browser is the final judge (an `<img>` that
 * won't load falls back too); this catches the plain mistakes without one.
 */
export function svgProblem(code: string): string | null {
  const root = svgRootAt(code);
  if (root < 0) return "not an SVG";
  const stack: string[] = [];
  let seenRoot = false;
  let i = root;
  while (i < code.length) {
    const lt = code.indexOf("<", i);
    const text = code.slice(i, lt < 0 ? code.length : lt);
    if (text.trim() && stack.length === 0) return "text outside the root element";
    if (lt < 0) break;
    if (code.startsWith("<!--", lt)) {
      const end = code.indexOf("-->", lt + 4);
      if (end < 0) return "unclosed comment";
      i = end + 3;
    } else if (code.startsWith("<![CDATA[", lt)) {
      const end = code.indexOf("]]>", lt);
      if (end < 0 || stack.length === 0) return "bad CDATA";
      i = end + 3;
    } else if (code.startsWith("<?", lt)) {
      const end = code.indexOf("?>", lt + 2);
      if (end < 0) return "unclosed processing instruction";
      i = end + 2;
    } else if (code.startsWith("</", lt)) {
      const end = code.indexOf(">", lt);
      if (end < 0) return "unclosed tag";
      const name = code.slice(lt + 2, end).trim();
      if (stack.pop() !== name) return `unexpected </${name}>`;
      i = end + 1;
    } else {
      const m = /^<([^\s/>]+)/.exec(code.slice(lt, lt + 200));
      if (!m || !NAME.test(m[1]!)) return "bad tag";
      // The end of the tag: a `>` outside quotes.
      let j = lt + m[0].length;
      let quote = "";
      for (; j < code.length; j++) {
        const c = code[j]!;
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      if (j >= code.length) return quote ? "unclosed quote" : "unclosed tag";
      if (stack.length === 0) {
        if (seenRoot) return "more than one root element";
        seenRoot = true;
      }
      if (code[j - 1] !== "/") stack.push(m[1]!);
      i = j + 1;
    }
  }
  if (stack.length > 0) return `<${stack[stack.length - 1]}> is never closed`;
  return seenRoot ? null : "no root element";
}

/** The end of the root `<svg ...>` tag (the `>`), or -1. */
function rootTagEnd(code: string, root: number): number {
  let quote = "";
  for (let j = root + 4; j < code.length; j++) {
    const c = code[j]!;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ">") return j;
  }
  return -1;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

/**
 * `code` with the namespaces an SVG file needs but one pasted into a chat often leaves off:
 * `xmlns` on the root (an image won't draw without it), and `xmlns:xlink` when `xlink:` is used.
 */
export function withNamespaces(code: string): string {
  const root = svgRootAt(code);
  const end = root < 0 ? -1 : rootTagEnd(code, root);
  if (end < 0) return code;
  const tag = code.slice(root, end);
  let add = "";
  if (!/\sxmlns\s*=/.test(tag)) add += ` xmlns="${SVG_NS}"`;
  if (/\bxlink:[A-Za-z]/.test(code) && !/\sxmlns:xlink\s*=/.test(tag)) add += ` xmlns:xlink="${XLINK_NS}"`;
  return add ? `${code.slice(0, root + 4)}${add}${code.slice(root + 4)}` : code;
}

const UNIT_PX: Record<string, number> = { "": 1, px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96 };

function lengthPx(v: string | undefined): number | null {
  const m = /^\s*([+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*(px|pt|pc|mm|cm|in)?\s*$/i.exec(v ?? "");
  if (!m) return null;
  const n = Number(m[1]) * UNIT_PX[(m[2] ?? "").toLowerCase()]!;
  return n > 0 && Number.isFinite(n) ? n : null;
}

function rootAttr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? (m[1] ?? m[2]) : undefined;
}

/** Used when an SVG says nothing of its size (a browser draws such an image at this size). */
const DEFAULT_SIZE = { width: 300, height: 150 };

/**
 * The size to show the SVG at before fitting it to the frame: its width and height, else its
 * viewBox's (one of the two, with the viewBox's aspect for the other). Small ones are scaled up
 * to MIN_SHOWN_PX, the aspect kept.
 */
export function svgSize(code: string): { width: number; height: number } {
  const root = svgRootAt(code);
  const end = root < 0 ? -1 : rootTagEnd(code, root);
  const tag = end < 0 ? "" : code.slice(root, end);
  const vb = (rootAttr(tag, "viewBox") ?? "")
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  const box = vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0 ? { width: vb[2]!, height: vb[3]! } : null;
  const w = lengthPx(rootAttr(tag, "width"));
  const h = lengthPx(rootAttr(tag, "height"));
  let size: { width: number; height: number };
  if (w && h) size = { width: w, height: h };
  else if (box && w) size = { width: w, height: (w * box.height) / box.width };
  else if (box && h) size = { width: (h * box.width) / box.height, height: h };
  else size = box ?? DEFAULT_SIZE;
  const longest = Math.max(size.width, size.height);
  const k = longest < MIN_SHOWN_PX ? MIN_SHOWN_PX / longest : 1;
  return { width: size.width * k, height: size.height * k };
}

export interface SvgImage {
  /** The SVG to hand to the browser as an image. */
  svg: string;
  width: number;
  height: number;
}

/** What to show for `code`, or `null` when it can't be an SVG (it stays source). */
export function prepareSvg(code: string): SvgImage | null {
  if (svgProblem(code)) return null;
  const svg = withNamespaces(code.replace(/^﻿/, ""));
  return { svg, ...svgSize(svg) };
}

// ---------------------------------------------------------------------------
// An SVG still being written: drawn as far as it has come
// ---------------------------------------------------------------------------

/** What `completePartialSvg` made of the markup so far. */
export interface PartialSvg {
  /** Well-formed SVG: the complete part of the markup, its open elements closed. */
  svg: string;
  /** How many elements it has (start tags, the root's included), in document order. */
  elements: number;
  /** The root had closed: nothing was cut off or added. */
  complete: boolean;
}

export interface CompleteOptions {
  /** Put straight after the root's start tag (a `<style>` of our own). */
  head?: string;
  /**
   * Extra attribute text for the drawn element at `index` (as counted in `elements`), such as
   * ` data-tc-fade="2"`, or "" for none. Asked only of elements that draw: not the root, and nothing
   * in `<defs>`, gradients, filters, `<style>` and the like.
   */
  mark?(index: number): string;
}

/** Elements that draw nothing where they stand (and whose children don't either). */
const UNDRAWN = new Set([
  "defs",
  "clippath",
  "mask",
  "pattern",
  "marker",
  "symbol",
  "lineargradient",
  "radialgradient",
  "filter",
  "style",
  "script",
  "title",
  "desc",
  "metadata",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "mpath",
]);

/** The longest prefix of the CSS `css` that ends between rules (after a `}` or a top-level `;`). */
export function completeCss(css: string): string {
  let depth = 0;
  let quote = "";
  let safe = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) break;
      i = end + 1;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth = Math.max(0, depth - 1);
      if (depth === 0) safe = i + 1;
    } else if (c === ";" && depth === 0) safe = i + 1;
  }
  return css.slice(0, safe);
}

/** Text cut off at the end of the markup, up to its last whole character reference. */
function completeText(text: string): string {
  return text.replace(/&[^;\s<&]*$/, "");
}

/**
 * The SVG an unfinished one would be so far: the trailing tag, attribute, comment or reference
 * that is still being written left off, the text of an unfinished `<style>` cut back to its last
 * whole rule, an unfinished CDATA section ended, and the elements still open closed. `null` until
 * the root's start tag is whole, or when what has come is not well-formed (a stray end tag).
 * Markup that is already complete comes back as it is. The desktop's twin is
 * svg_block::complete_partial_svg.
 */
export function completePartialSvg(code: string, opts: CompleteOptions = {}): PartialSvg | null {
  const root = svgRootAt(code);
  if (root < 0) return null;
  let out = code.slice(0, root);
  // Each open element, and whether it (or one it is in) draws nothing.
  const stack: Array<{ name: string; undrawn: boolean }> = [];
  const inStyle = () => stack[stack.length - 1]?.name.toLowerCase() === "style";
  let elements = 0;
  let i = root;
  while (i < code.length && !(elements > 0 && stack.length === 0)) {
    const lt = code.indexOf("<", i);
    if (lt !== i) {
      // Text: whole up to the next tag; the last of it, as far as it has come.
      const text = code.slice(i, lt < 0 ? code.length : lt);
      if (lt >= 0) out += text;
      else if (stack.length > 0) out += completeText(inStyle() ? completeCss(text) : text);
      if (lt < 0) break;
      i = lt;
      continue;
    }
    const ahead = code.slice(lt, lt + 9);
    // Too little of it to tell a comment or CDATA from a tag: wait for more.
    if (ahead.length < 9 && ("<!--".startsWith(ahead) || "<![CDATA[".startsWith(ahead))) break;
    if (ahead.startsWith("<!--")) {
      const end = code.indexOf("-->", lt + 4);
      if (end < 0) break;
      out += code.slice(lt, end + 3);
      i = end + 3;
    } else if (ahead === "<![CDATA[") {
      const end = code.indexOf("]]>", lt + 9);
      if (end >= 0) {
        out += code.slice(lt, end + 3);
        i = end + 3;
        continue;
      }
      const body = code.slice(lt + 9);
      out += `<![CDATA[${inStyle() ? completeCss(body) : body.replace(/\]\]?$/, "")}]]>`;
      break;
    } else if (ahead.startsWith("<?") || ahead.startsWith("<!")) {
      const close = ahead.startsWith("<?") ? "?>" : ">";
      const end = code.indexOf(close, lt + 2);
      if (end < 0) break;
      out += code.slice(lt, end + close.length);
      i = end + close.length;
    } else if (ahead.startsWith("</")) {
      const end = code.indexOf(">", lt);
      if (end < 0) break;
      const name = code.slice(lt + 2, end).trim();
      if (stack.pop()?.name !== name) return null;
      out += code.slice(lt, end + 1);
      i = end + 1;
    } else {
      // A start tag: whole once its `>` (outside quotes) has come.
      let j = lt + 1;
      let quote = "";
      for (; j < code.length; j++) {
        const c = code[j]!;
        if (quote) {
          if (c === quote) quote = "";
        } else if (c === '"' || c === "'") quote = c;
        else if (c === ">") break;
      }
      if (j >= code.length) break;
      const name = /^<([^\s/>]+)/.exec(code.slice(lt, j + 1))?.[1];
      if (!name || !NAME.test(name)) return null;
      const index = elements++;
      const undrawn = (stack[stack.length - 1]?.undrawn ?? false) || UNDRAWN.has(name.toLowerCase());
      const extra = index > 0 && !undrawn && opts.mark ? opts.mark(index) : "";
      const selfClosing = code[j - 1] === "/";
      out += `<${name}${extra}${code.slice(lt + 1 + name.length, j + 1)}`;
      if (index === 0 && opts.head && !selfClosing) out += opts.head;
      if (!selfClosing) stack.push({ name, undrawn });
      i = j + 1;
    }
  }
  if (elements === 0) return null;
  const complete = stack.length === 0;
  for (let k = stack.length - 1; k >= 0; k--) out += `</${stack[k]!.name}>`;
  return { svg: out, elements, complete };
}

/**
 * What to show for an SVG still being written (or one whose reply ended before its fence closed):
 * the part that has come, completed (see completePartialSvg), at the size its root's start tag
 * gives, which holds as it grows. `null` until the root's start tag is whole.
 */
export function preparePartialSvg(code: string): SvgImage | null {
  const partial = completePartialSvg(code.replace(/^﻿/, ""));
  if (!partial) return null;
  const svg = withNamespaces(partial.svg);
  return { svg, ...svgSize(svg) };
}
