// Inline markdown-it tokens -> Discord markdown (or plain text for buttons and table cells).

import type { Token } from "markdown-it";
import { fileBaseName } from "@teacode/protocol/file-links";
import type { RenderContext } from "./context.ts";
import { findColors, httpUrl, isWebImage, parseColor, resolveLink, fileLinkPath, type Rgba, type SpecialLink } from "./links.ts";

export interface ChipMeta {
  special: SpecialLink;
  label: string;
  bold: boolean;
}

/** Discord needs `\` before its markdown characters; `@everyone`/`@here` get a zero-width space. */
export function escapeText(s: string): string {
  return s.replace(/[\\*_`~|[\]<]/g, "\\$&").replace(/@(everyone|here)/g, "@\u200b$1");
}

/** Escapes a line start that would otherwise turn into a heading, quote or list. */
export function escapeLineStarts(s: string): string {
  return s.replace(/^([ \t]*)(#{1,6}|-#|>|[-+]|\d+[.)])(?=\s|>|$)/gm, "$1\\$2");
}

/** The closest of Discord's coloured squares for a colour. */
export function swatch(c: Rgba): string {
  const r = c.r / 255, g = c.g / 255, b = c.b / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d < 0.12 || l < 0.12 || l > 0.9) return l < 0.5 ? "⬛" : "⬜";
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h >= 15 && h < 45 && l < 0.4) return "🟫";
  if (h < 15 || h >= 345) return "🟥";
  if (h < 45) return "🟧";
  if (h < 70) return "🟨";
  if (h < 170) return "🟩";
  if (h < 260) return "🟦";
  return "🟪";
}

function codeSpan(s: string): string {
  if (!s.includes("`")) return `\`${s}\``;
  const ticks = "`".repeat(Math.max(...(s.match(/`+/g) ?? []).map((r) => r.length)) + 1);
  return `${ticks} ${s} ${ticks}`;
}

function matchingClose(tokens: Token[], open: number): number {
  const type = tokens[open]!.type.replace("_open", "_close");
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i]!.type === tokens[open]!.type) depth++;
    else if (tokens[i]!.type === type && --depth === 0) return i;
  }
  return tokens.length - 1;
}

/** Plain text of inline tokens: what a button label or a table cell shows. */
export function inlineToPlain(tokens: Token[]): string {
  let out = "";
  for (const t of tokens) {
    if (t.type === "text" || t.type === "code_inline") out += t.content;
    else if (t.type === "softbreak" || t.type === "hardbreak") out += " ";
    else if (t.type === "image") out += inlineToPlain(t.children ?? []) || t.attrGet("alt") || "";
    else if (t.type === "tc_chip") out += (t.meta as ChipMeta).label;
  }
  return out.replace(/\s+/g, " ").trim();
}

export function inlineToDiscord(tokens: Token[], ctx: RenderContext, inLink = false): string {
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    switch (t.type) {
      case "text":
        out += inLink ? escapeText(t.content) : textWithColors(t.content);
        break;
      case "softbreak":
      case "hardbreak":
        out += "\n";
        break;
      case "code_inline": {
        const c = inLink ? null : parseColor(t.content);
        out += codeSpan(t.content) + (c ? ` ${swatch(c)}` : "");
        break;
      }
      case "em_open":
      case "em_close":
        out += "*";
        break;
      case "strong_open":
      case "strong_close":
        out += "**";
        break;
      case "s_open":
      case "s_close":
        out += "~~";
        break;
      case "link_open": {
        const close = matchingClose(tokens, i);
        const inner = tokens.slice(i + 1, close);
        out += link(t, inner, ctx);
        i = close;
        break;
      }
      case "image":
        out += imageText(t, ctx);
        break;
      case "tc_chip": {
        const { label } = t.meta as ChipMeta;
        out += `**${escapeText(label)}**`;
        break;
      }
    }
  }
  return out;
}

function textWithColors(text: string): string {
  let out = "";
  let at = 0;
  for (const c of findColors(text)) {
    out += escapeText(text.slice(at, c.start));
    out += `${codeSpan(text.slice(c.start, c.end))} ${swatch(c.color)}`;
    at = c.end;
  }
  return out + escapeText(text.slice(at));
}

function link(open: Token, inner: Token[], ctx: RenderContext): string {
  const href = open.attrGet("href") ?? "";
  const r = resolveLink(href);
  const label = inlineToPlain(inner);
  if (r.kind === "file") {
    // A linked file that goes up with the message: just its words.
    if (!r.range && ctx.linkedFile?.(r.path!)) return inlineToDiscord(inner, ctx, true) || escapeText(fileBaseName(r.path!));
    return codeSpan(label || fileBaseName(r.path!));
  }
  const url = r.kind === "web" ? httpUrl(r) : undefined;
  if (!url) return inlineToDiscord(inner, ctx, true) || escapeText(r.url ?? href);
  // A bare autolink is just the URL; Discord links it itself.
  if (open.markup === "linkify" || label === url) return url;
  const target = url.replace(/[()\s]/g, (c) => encodeURIComponent(c));
  return `[${inlineToDiscord(inner, ctx, true) || escapeText(url)}](${target})`;
}

/** An image inside running text: a link for a web one, the path in code for a local one. */
function imageText(t: Token, ctx: RenderContext): string {
  const src = t.attrGet("src") ?? "";
  const alt = inlineToPlain(t.children ?? []);
  if (isWebImage(src)) return `[${escapeText(alt || src)}](${src.trim().replace(/[()\s]/g, (c) => encodeURIComponent(c))})`;
  const path = fileLinkPath(src);
  return path ? codeSpan(alt || fileBaseName(path)) : escapeText(alt);
}
