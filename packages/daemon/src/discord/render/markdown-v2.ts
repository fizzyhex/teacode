// teacode markdown -> Discord Components V2 JSON. Pure and synchronous; the adapter
// owns flags, uploads, rasterizing and sending. Semantics follow packages/pwa/src/lib/markdown.ts.

import { ButtonStyle, ComponentType, type APIButtonComponent } from "discord-api-types/v10";
import MarkdownIt from "markdown-it";
import type { StateBlock, StateInline, Token } from "markdown-it";
import { fileBaseName } from "@teacode/protocol/file-links";
import { fenceLabel, isSvgFence } from "@teacode/protocol/svg-block";
import { actionButton, linkButton, parseEmoji, textDisplay, LIMITS, IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "./components.ts";
import type { RenderContext } from "./context.ts";
import { escapeLineStarts, escapeText, inlineToDiscord, inlineToPlain, type ChipMeta } from "./inline.ts";
import { Packer, appendNote, finish, type Assets, type Block } from "./layout.ts";
import { classifyLinkTarget, fileLinkPath, findTargetClose, httpUrl, isWebImage, resolveLink } from "./links.ts";
import { fence } from "./split.ts";
import type { RenderedMessage } from "./types.ts";

export { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS };
export type { RenderContext, RenderedMessage };

export interface RenderOptions {
  /** Messages a reply may span before the rest moves to an attached .md (default 3). */
  maxMessages?: number;
}

export interface RenderResult {
  messages: RenderedMessage[];
  /** Set when the reply needed more than `maxMessages`: the full markdown, for the adapter to attach. */
  overflow?: { markdown: string };
}

const CONTINUED_NOTE = "-# Continued in response.md";

// ---------------------------------------------------------------------------
// Parser: markdown-it with the PWA's two extra syntaxes (raw <svg> blocks, special link targets)
// ---------------------------------------------------------------------------

function svgBlock(state: StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  const lineText = (n: number) => state.src.slice(state.bMarks[n]! + state.tShift[n]!, state.eMarks[n]);
  if (state.sCount[startLine]! - state.blkIndent >= 4) return false;
  if (!/^<svg[\s>]/i.test(lineText(startLine))) return false;
  let last = startLine;
  while (last < endLine && !/<\/svg>/i.test(lineText(last))) last++;
  if (last >= endLine) return false;
  if (silent) return true;
  const token = state.push("tc_svg", "", 0);
  token.block = true;
  token.map = [startLine, last + 1];
  token.content = state.src.slice(state.bMarks[startLine]!, state.eMarks[last]);
  state.line = last + 1;
  return true;
}

function specialLink(state: StateInline, silent: boolean): boolean {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 0x5b) return false;
  const labelEnd = state.md.helpers.parseLinkLabel(state, start, true);
  if (labelEnd < 0 || state.src.charCodeAt(labelEnd + 1) !== 0x28) return false;
  const close = findTargetClose(state.src, labelEnd + 2);
  if (close < 0) return false;
  const special = classifyLinkTarget(state.src.slice(labelEnd + 2, close));
  if (!special) return false;
  if (!silent) {
    let label = state.src.slice(start + 1, labelEnd).trim();
    const bold = label.length > 4 && label.startsWith("**") && label.endsWith("**");
    if (bold) label = label.slice(2, -2);
    state.push("tc_chip", "", 0).meta = { special, label, bold } satisfies ChipMeta;
  }
  state.pos = close + 1;
  return true;
}

/** Safe `<sub>...</sub>` inline tag (credit lines) with html: false kept intact. */
function subTag(state: StateInline, silent: boolean): boolean {
  const start = state.pos;
  if (!state.src.startsWith("<sub>", start)) return false;
  const lineEnd = state.src.indexOf("\n", start);
  const limit = lineEnd < 0 ? state.posMax : Math.min(lineEnd, state.posMax);
  const close = state.src.indexOf("</sub>", start + 5);
  if (close < 0 || close >= limit) return false;
  if (!silent) {
    const innerSrc = state.src.slice(start + 5, close);
    state.push("tc_sub_open", "sub", 1);
    const innerTokens: Token[] = [];
    state.md.inline.parse(innerSrc, state.md, state.env, innerTokens);
    for (const tok of innerTokens) state.tokens.push(tok);
    state.push("tc_sub_close", "sub", -1);
  }
  state.pos = close + 6;
  return true;
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });
md.validateLink = (url) => resolveLink(url).kind !== "dead" || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url.trim());
md.block.ruler.before("paragraph", "tc_svg", svgBlock, { alt: ["paragraph"] });
md.inline.ruler.before("link", "tc_special_link", specialLink);
md.inline.ruler.before("text", "tc_sub", subTag);

// ---------------------------------------------------------------------------
// Tokens -> blocks
// ---------------------------------------------------------------------------

/** What a conversion needs; `top` is false inside lists and quotes, where only text is possible. */
interface Env {
  ctx: RenderContext;
  top: boolean;
  /** Linked audio and video, attached after the top-level block they're linked in (shared by nested envs). */
  media: Block[];
  /** Attachment names already placed (a file linked twice goes up once). */
  placed: Set<string>;
  /** Credited gallery items placed so far in this reply (Discord caps galleries at 10 items per message). */
  galleryItemsPlaced: number;
}

/** Audio and video a plain link may point at: the file goes up with the answer. */
const LINKED_MEDIA = /\.(?:mp3|wav|ogg|oga|opus|flac|m4a|aac|mp4|webm|mov|mkv)$/i;
export const isLinkedMedia = (path: string): boolean => LINKED_MEDIA.test(path);

/**
 * The local files `kids` link to that go up with the answer (the context says
 * which: audio and video, and in Discord any file in the session's folder),
 * queued after the block. A link to lines (`#L12`) is a reference, not a file to send.
 */
function collectMedia(kids: Token[], env: Env): void {
  for (const t of kids) {
    if (t.type !== "link_open") continue;
    const r = resolveLink(t.attrGet("href") ?? "");
    if (r.kind !== "file" || r.range) continue;
    const local = env.ctx.linkedFile?.(r.path!);
    if (!local || env.placed.has(local.name)) continue;
    env.placed.add(local.name);
    if (local.kind === "too-big") env.media.push({ t: "text", text: `-# ${escapeText(fileBaseName(r.path!))} is too big to attach.` });
    else env.media.push({ t: "file", name: local.name, attachments: [{ name: local.name, path: r.path! }] });
  }
}

function closeOf(tokens: Token[], open: number): number {
  const t = tokens[open]!;
  for (let i = open + 1; i < tokens.length; i++) {
    if (tokens[i]!.nesting === -1 && tokens[i]!.level === t.level) return i;
  }
  return tokens.length - 1;
}

const TASK_MARK = /^\[([ xX])\][ \t]+/;
const text = (t: string): Block[] => (t.trim() ? [{ t: "text", text: t.trimEnd() }] : []);

/** FNV-1a, for stable raster file names. */
function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

function blocksOf(tokens: Token[], env: Env): Block[] {
  const out: Block[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    switch (t.type) {
      case "paragraph_open": {
        out.push(...paragraph(tokens[i + 1]!, env));
        i = closeOf(tokens, i);
        break;
      }
      case "heading_open": {
        const level = Number(t.tag.slice(1));
        collectMedia(tokens[i + 1]!.children ?? [], env);
        const body = inlineToDiscord(tokens[i + 1]!.children ?? [], env.ctx);
        out.push(...text(level <= 3 ? `${"#".repeat(level)} ${body}` : `**${body}**`));
        i = closeOf(tokens, i);
        break;
      }
      case "bullet_list_open":
      case "ordered_list_open": {
        const close = closeOf(tokens, i);
        out.push(...text(list(tokens.slice(i, close + 1), env)));
        i = close;
        break;
      }
      case "blockquote_open": {
        const close = closeOf(tokens, i);
        const inner = blocksToText(blocksOf(tokens.slice(i + 1, close), { ...env, top: false }));
        out.push(...text(inner.replace(/^/gm, "> ")));
        i = close;
        break;
      }
      case "table_open": {
        const close = closeOf(tokens, i);
        out.push(...text(table(tokens.slice(i, close + 1))));
        i = close;
        break;
      }
      case "hr":
        out.push(env.top ? { t: "sep" } : { t: "text", text: "──────────" });
        break;
      case "fence":
        out.push(...fenceBlocks(t.info, t.content.replace(/\n$/, ""), env));
        break;
      case "code_block":
        out.push(...fenceBlocks("", t.content.replace(/\n$/, ""), env));
        break;
      case "tc_svg":
        out.push(...rasterBlocks("svg", t.content, fence("svg", t.content), env));
        break;
    }
    // A list or quote holds only text: what it linked goes up after it.
    if (env.top && env.media.length) out.push(...env.media.splice(0));
  }
  return out;
}

/** Nested blocks flattened to text (list items and quotes can only hold text). */
function blocksToText(blocks: Block[]): string {
  return blocks.map((b) => (b.t === "text" ? b.text : b.t === "sep" ? "──────────" : "")).filter(Boolean).join("\n");
}

// --- paragraphs: link rows, picture rows, prose ---

function paragraph(inline: Token, env: Env): Block[] {
  const kids = inline.children ?? [];
  collectMedia(kids, env);
  if (env.top) {
    const special =
      linkRow(kids, env.ctx) ?? creditedImageBlock(kids, env) ?? imageRow(kids, env.ctx) ?? subOnlyBlock(kids, env.ctx) ?? mixedImages(kids, env);
    if (special) return special;
  }
  return text(escapeLineStarts(inlineToDiscord(kids, env.ctx)));
}

/** A paragraph's tokens cut at its line breaks; each line after the first starts with its break. */
function paragraphLines(kids: Token[]): Token[][] {
  const lines: Token[][] = [[]];
  for (const t of kids) {
    if (t.type === "softbreak" || t.type === "hardbreak") lines.push([t]);
    else lines[lines.length - 1]!.push(t);
  }
  return lines;
}

const isBreak = (t: Token) => t.type === "softbreak" || t.type === "hardbreak";

/** What a line of a paragraph holds: pictures only, a `<sub>` credit only, or anything else. */
function lineKind(line: Token[]): "image" | "sub" | "text" | "gap" {
  const meaningful = line.filter((t) => !isGap(t));
  if (!meaningful.length) return "gap";
  if (meaningful.every((t) => t.type === "image")) return "image";
  if (meaningful[0]!.type === "tc_sub_open" && meaningful[meaningful.length - 1]!.type === "tc_sub_close") return "sub";
  return "text";
}

/**
 * A paragraph that mixes prose and pictures (no blank line between a label and its images):
 * lines of only pictures (with any `<sub>` credits after them) become a picture row where
 * they stand, the prose around them stays text, in reading order. A picture mid-sentence
 * keeps its alt text there and shows in a gallery straight after the text it's in.
 * Null when the paragraph has no pictures.
 */
function mixedImages(kids: Token[], env: Env): Block[] | null {
  if (!kids.some((t) => t.type === "image")) return null;
  const out: Block[] = [];
  let prose: Token[][] = [];
  const flushProse = () => {
    const lines = prose.filter((l) => lineKind(l) !== "gap");
    prose = [];
    if (!lines.length) return;
    const tokens = lines.flatMap((l, i) => (i === 0 && l[0] && isBreak(l[0]) ? l.slice(1) : l));
    out.push(...text(escapeLineStarts(inlineToDiscord(tokens, env.ctx))));
    // Pictures mid-sentence: the sentence keeps their alt text, the pictures follow it.
    const inline = tokens.filter((t) => t.type === "image");
    if (inline.length) out.push(...(imageRow(inline, env.ctx, true) ?? []));
  };
  const lines = paragraphLines(kids);
  for (let i = 0; i < lines.length; ) {
    if (lineKind(lines[i]!) !== "image") {
      prose.push(lines[i]!);
      i++;
      continue;
    }
    // A run of picture lines, and the credit lines among and after them (blank lines too).
    const run: Token[] = [];
    while (i < lines.length && ["image", "sub", "gap"].includes(lineKind(lines[i]!))) run.push(...lines[i++]!);
    flushProse();
    out.push(...(creditedImageBlock(run, env) ?? imageRow(run, env.ctx) ?? []));
  }
  flushProse();
  return out;
}

/** A standalone `<sub>...</sub>` paragraph becomes `-# ...` subtext. */
function subOnlyBlock(kids: Token[], ctx: RenderContext): Block[] | null {
  const meaningful = kids.filter((t) => !isGap(t));
  if (meaningful.length < 2 || meaningful[0]!.type !== "tc_sub_open" || meaningful[meaningful.length - 1]!.type !== "tc_sub_close") {
    return null;
  }
  // Ensure there is only a single top-level sub span in this paragraph.
  let depth = 0;
  for (let i = 0; i < meaningful.length; i++) {
    if (meaningful[i]!.type === "tc_sub_open") depth++;
    else if (meaningful[i]!.type === "tc_sub_close") {
      depth--;
      if (depth === 0 && i !== meaningful.length - 1) return null;
    }
  }
  const inner = meaningful.slice(1, -1);
  const body = inlineToDiscord(inner, ctx).trim();
  return body ? [{ t: "text", text: `-# ${body}` }] : [];
}

/** Extract the first HTTP(S) link href from a credit token slice, if any. */
function firstCreditUrl(tokens: Token[]): string | null {
  for (const t of tokens) {
    if (t.type === "link_open") {
      const href = t.attrGet("href") ?? "";
      const r = resolveLink(href);
      const url = r.kind === "web" ? httpUrl(r) : undefined;
      if (url) return url;
    }
  }
  return null;
}

/**
 * A paragraph made of image(s) paired with `<sub>...</sub>` credit lines (magic images):
 * renders as an attachment gallery plus `-#` credit subtext. Once a reply exceeds
 * Discord's 10-item gallery cap, extra images become links.
 */
function creditedImageBlock(kids: Token[], env: Env): Block[] | null {
  const entries: Array<{ kind: "image"; token: Token } | { kind: "sub"; tokens: Token[] }> = [];
  let hasImage = false;
  let hasSub = false;

  for (let i = 0; i < kids.length; i++) {
    const t = kids[i]!;
    if (isGap(t)) continue;
    if (t.type === "image") {
      hasImage = true;
      entries.push({ kind: "image", token: t });
    } else if (t.type === "tc_sub_open") {
      let close = i + 1;
      while (close < kids.length && kids[close]!.type !== "tc_sub_close") close++;
      if (close >= kids.length) return null;
      hasSub = true;
      entries.push({ kind: "sub", tokens: kids.slice(i + 1, close) });
      i = close;
    } else {
      return null;
    }
  }

  if (!hasImage || !hasSub) return null;

  const galleryItems: { url: string; description?: string; attachments?: { name: string; path: string }[] }[] = [];
  const creditLines: string[] = [];
  const overflowLinks: string[] = [];
  const more: Block[] = [];

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.kind === "sub") {
      const line = inlineToDiscord(e.tokens, env.ctx).trim();
      if (line) creditLines.push(`-# ${line}`);
      continue;
    }

    const t = e.token;
    const src = t.attrGet("src") ?? "";
    const alt = inlineToPlain(t.children ?? []);
    const path = fileLinkPath(src);
    const local = path ? env.ctx.localImage?.(path) : undefined;
    const nextEntry = entries[i + 1];
    const pairedCreditUrl = nextEntry?.kind === "sub" ? firstCreditUrl(nextEntry.tokens) : null;

    // Discord caps gallery items at 10 per message; any extra magic images become links.
    if (env.galleryItemsPlaced >= LIMITS.galleryItems) {
      const label = escapeText(alt || (path ? fileBaseName(path) : src));
      if (pairedCreditUrl) {
        overflowLinks.push(`[${label}](${pairedCreditUrl.replace(/[()\s]/g, (c) => encodeURIComponent(c))})`);
      } else if (isWebImage(src)) {
        overflowLinks.push(`[${label}](${src.trim().replace(/[()\s]/g, (c) => encodeURIComponent(c))})`);
      } else {
        overflowLinks.push(`\`${alt || (path ? fileBaseName(path) : src)}\``);
      }
      // Consume the paired credit line if we already linked to its source.
      if (nextEntry?.kind === "sub" && pairedCreditUrl) {
        i++;
      }
      continue;
    }

    if (local?.kind === "file" && path) {
      more.push({ t: "file", name: local.name, attachments: [{ name: local.name, path }] });
    } else if (local?.kind === "too-big" && path) {
      overflowLinks.push(`-# ${escapeText(fileBaseName(path))} is too big to attach.`);
    } else if (local?.kind === "svg" && path) {
      env.galleryItemsPlaced++;
      more.push({
        t: "gallery",
        items: [{ url: `attachment://${local.name}`, description: alt || "SVG image" }],
        rasterJobs: [{ name: local.name, kind: "svg", source: local.source, fallback: "", fallbackFile: { name: local.fallbackName, path } }],
      });
    } else if (local && path) {
      env.galleryItemsPlaced++;
      galleryItems.push({
        url: `attachment://${local.name}`,
        description: alt || undefined,
        attachments: [{ name: local.name, path }],
      });
    } else if (isWebImage(src)) {
      env.galleryItemsPlaced++;
      galleryItems.push({ url: src.trim(), description: alt || undefined });
    } else {
      overflowLinks.push(path ? `\`${alt || fileBaseName(path)}\`` : escapeText(alt));
    }
  }

  const out: Block[] = [];
  if (galleryItems.length > 0) {
    out.push({
      t: "gallery",
      items: galleryItems.map((m) => ({ url: m.url, description: m.description })),
      attachments: galleryItems.flatMap((m) => m.attachments ?? []),
    });
  }
  out.push(...more);
  if (creditLines.length > 0) {
    out.push({ t: "text", text: creditLines.join("\n") });
  }
  if (overflowLinks.length > 0) {
    out.push({ t: "text", text: overflowLinks.join("\n") });
  }
  return out;
}

const isGap = (t: Token) => t.type === "softbreak" || t.type === "hardbreak" || (t.type === "text" && !t.content.trim());

/** A paragraph of nothing but links and reply chips: rows of buttons (null when any piece can't be one). */
function linkRow(kids: Token[], ctx: RenderContext): Block[] | null {
  const buttons: ReturnType<typeof linkButton>[] = [];
  for (let i = 0; i < kids.length; i++) {
    const t = kids[i]!;
    if (isGap(t)) continue;
    if (t.type === "tc_chip") {
      const { special, label } = t.meta as ChipMeta;
      const id = special.kind === "reply" ? ctx.replyButton?.(label, special.text) : undefined;
      if (!id) return null;
      buttons.push(actionButton(label, id));
      continue;
    }
    if (t.type !== "link_open") return null;
    let close = i + 1;
    while (close < kids.length && kids[close]!.type !== "link_close") close++;
    const label = inlineToPlain(kids.slice(i + 1, close));
    const r = resolveLink(t.attrGet("href") ?? "");
    if (r.kind === "web" && httpUrl(r)) buttons.push(linkButton(label || r.url!, r.url!));
    else if (r.kind === "file") {
      const id = ctx.fileButton?.(r.path!, r.range);
      if (!id) return null;
      buttons.push(actionButton(label || fileBaseName(r.path!), id));
    } else return null;
    i = close;
  }
  if (!buttons.length) return null;
  const rows: Block[] = [];
  for (let k = 0; k < buttons.length; k += LIMITS.rowButtons) rows.push({ t: "row", buttons: buttons.slice(k, k + LIMITS.rowButtons) });
  return rows;
}

/**
 * A paragraph of nothing but pictures: one becomes a Section with a thumbnail, several a gallery.
 * `gallery`: always a gallery (pictures whose alt text is already in the prose before them).
 */
function imageRow(kids: Token[], ctx: RenderContext, gallery = false): Block[] | null {
  const imgs = kids.filter((t) => !isGap(t));
  if (!imgs.length || imgs.some((t) => t.type !== "image")) return null;

  const media: { url: string; description?: string; label: string; assets?: Assets }[] = [];
  const fallback: string[] = [];
  const more: Block[] = [];
  for (const t of imgs) {
    const src = t.attrGet("src") ?? "";
    const alt = inlineToPlain(t.children ?? []);
    const path = fileLinkPath(src);
    const local = path ? ctx.localImage?.(path) : undefined;
    if (local?.kind === "file" && path) {
      more.push({ t: "file", name: local.name, attachments: [{ name: local.name, path }] });
    } else if (local?.kind === "too-big" && path) {
      fallback.push(`-# ${escapeText(fileBaseName(path))} is too big to attach.`);
    } else if (local?.kind === "svg" && path) {
      more.push({
        t: "gallery",
        items: [{ url: `attachment://${local.name}`, description: alt || "SVG image" }],
        rasterJobs: [{ name: local.name, kind: "svg", source: local.source, fallback: "", fallbackFile: { name: local.fallbackName, path } }],
      });
    } else if (local && path) {
      media.push({ url: `attachment://${local.name}`, description: alt || undefined, label: alt || fileBaseName(path), assets: { attachments: [{ name: local.name, path }] } });
    } else if (isWebImage(src)) {
      media.push({ url: src.trim(), description: alt || undefined, label: alt || src.trim() });
    } else {
      fallback.push(path ? `\`${alt || fileBaseName(path)}\`` : escapeText(alt));
    }
  }

  const out: Block[] = [];
  if (media.length === 1 && !gallery) {
    const m = media[0]!;
    out.push({ t: "section", text: escapeText(m.label), url: m.url, description: m.description, ...m.assets });
  } else {
    for (let k = 0; k < media.length; k += LIMITS.galleryItems) {
      const chunk = media.slice(k, k + LIMITS.galleryItems);
      out.push({
        t: "gallery",
        items: chunk.map((m) => ({ url: m.url, description: m.description })),
        attachments: chunk.flatMap((m) => m.assets?.attachments ?? []),
      });
    }
  }
  out.push(...more);
  out.push(...text(fallback.filter(Boolean).join("\n")));
  return out;
}

// --- fences ---

function fenceBlocks(info: string, code: string, env: Env): Block[] {
  const lang = fenceLabel(info);
  if (/^(?:teacode-)?visual$/.test(lang)) {
    let kind = "";
    try {
      const spec = JSON.parse(code) as { kind?: unknown };
      if (typeof spec.kind === "string") kind = spec.kind;
    } catch {
      // Unfinished or not JSON: still just a visual.
    }
    const label = kind ? `${kind[0]!.toUpperCase()}${kind.slice(1)} visual` : "Visual";
    return text(`-# ${label}: open it on the desktop.`);
  }
  const shown = info.trim().split(/\s+/)[0] ?? "";
  const plain = fence(shown, code);
  if (isSvgFence(info, code)) return rasterBlocks("svg", code, plain, env);
  if (lang === "mermaid") return rasterBlocks("mermaid", code, plain, env);
  return text(plain);
}

function rasterBlocks(kind: "svg" | "mermaid", source: string, fallback: string, env: Env): Block[] {
  if (!env.top) return text(fallback);
  const name = `${kind}-${hash(source)}.webp`;
  return [
    {
      t: "gallery",
      items: [{ url: `attachment://${name}`, description: kind === "svg" ? "SVG image" : "Diagram" }],
      rasterJobs: [{ name, kind, source, fallback }],
    },
  ];
}

// --- lists and tables (text only) ---

function list(tokens: Token[], env: Env): string {
  const ordered = tokens[0]!.type === "ordered_list_open";
  let n = Number(tokens[0]!.attrGet("start") ?? 1);
  const lines: string[] = [];
  for (let i = 1; i < tokens.length - 1; i++) {
    if (tokens[i]!.type !== "list_item_open") continue;
    const close = closeOf(tokens, i);
    const inner = tokens.slice(i + 1, close);
    let marker = ordered ? `${n++}. ` : "- ";
    const first = inner[1];
    const m = inner[0]?.type === "paragraph_open" && first?.type === "inline" ? TASK_MARK.exec(first.content) : null;
    if (m && first?.children?.[0]?.type === "text" && TASK_MARK.test(first.children[0].content)) {
      first.children[0].content = first.children[0].content.replace(TASK_MARK, "");
      marker = `${taskBox(m[1] !== " ", env.ctx)} `;
    }
    const body = blocksToText(blocksOf(inner, { ...env, top: false }));
    const pad = " ".repeat(marker.length > 4 ? 2 : marker.length);
    lines.push(marker + body.replace(/\n/g, `\n${pad}`));
    i = close;
  }
  return lines.join("\n");
}

function taskBox(checked: boolean, ctx: RenderContext): string {
  return ctx.emoji?.(checked ? "check" : "box") ?? (checked ? "☑" : "☐");
}

function table(tokens: Token[]): string {
  const rows: string[][] = [];
  const align: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === "tr_open") rows.push([]);
    else if (t.type === "th_open" || t.type === "td_open") {
      if (rows.length === 1) align.push(/text-align:\s*(left|center|right)/.exec(t.attrGet("style") ?? "")?.[1] ?? "left");
      rows[rows.length - 1]!.push(inlineToPlain(tokens[i + 1]?.children ?? []).replace(/\|/g, "¦"));
    }
  }
  const cols = Math.max(0, ...rows.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, c) => Math.max(3, ...rows.map((r) => (r[c] ?? "").length)));
  const pad = (s: string, c: number) => {
    const gap = widths[c]! - s.length;
    if (align[c] === "right") return " ".repeat(gap) + s;
    if (align[c] === "center") return " ".repeat(gap >> 1) + s + " ".repeat(gap - (gap >> 1));
    return s + " ".repeat(gap);
  };
  const line = (r: string[]) => widths.map((_, c) => pad(r[c] ?? "", c)).join(" │ ").trimEnd();
  const rule = widths.map((w) => "─".repeat(w)).join("─┼─");
  const [head, ...body] = rows;
  return fence("", [line(head ?? []), rule, ...body.map(line)].join("\n"));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function renderMarkdown(md_: string, ctx: RenderContext = {}, opts: RenderOptions = {}): RenderResult {
  const maxMessages = Math.max(1, opts.maxMessages ?? 3);
  const blocks = blocksOf(md.parse(md_, {}), { ctx, top: true, media: [], placed: new Set(), galleryItemsPlaced: 0 });
  const packer = new Packer();
  for (const b of blocks) packer.add(b);

  if (packer.msgs.length <= maxMessages) return { messages: packer.msgs.map(finish) };
  const kept = packer.msgs.slice(0, maxMessages);
  appendNote(kept[kept.length - 1]!, CONTINUED_NOTE);
  return { messages: kept.map(finish), overflow: { markdown: md_ } };
}

/** `3 tool calls in 12s` (just `12s` with no tools): how the turn went, the first line of its Details. */
export function turnSummaryLine(durationMs: number, toolCalls: number): string {
  const time = formatDuration(durationMs);
  return toolCalls > 0 ? `${toolCalls} tool call${toolCalls === 1 ? "" : "s"} in ${time}` : time;
}

/** The Details button under an answer that used tools: the turn's summary and tool runs, shown to whoever taps it. */
export function detailsButton(customId: string, emoji?: (k: string) => string | undefined): APIButtonComponent {
  const icon = parseEmoji(emoji?.("details"));
  return { ...actionButton("Details", customId), ...(icon ? { emoji: icon } : {}) };
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 1) return `${Math.round(ms)}ms`;
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(Math.round(s % 60)).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** A subtext line (`-# …`), for status notes. */
export function renderNote(note: string) {
  const body = note
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => `-# ${l}`)
    .join("\n");
  return textDisplay(clipText(body || "-#"));
}

const clipText = (s: string) => (s.length <= LIMITS.text ? s : `${s.slice(0, LIMITS.text - 1)}…`);
