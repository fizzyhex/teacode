// Agent replies, rendered with the desktop's flavour of markdown
// (crates/teacode-ui/src/markdown.rs + app.rs render_markdown_blocks):
// - web links open in a new tab; local files (`file://`, absolute or relative
//   paths) become file chips, and linked pictures are previewed under their block;
// - paths named in `inline code`, a one-path fence or bare prose (`C:\x\a.txt`,
//   `~/x`) become path chips (MessageBody relabels them once it knows the folders);
// - `[Label]("reply")` / `[Label](Prose reply.)`, prompt templates, local
//   scripts and tab ids become chips in the desktop's colours;
// - fenced code gets a language label, a copy button and highlighting;
// - `- [ ]` task items get checkboxes; colour literals get a swatch;
// - `<svg>` blocks and `![alt](path)` pictures are shown as images.
//
// Raw HTML stays off. Interactive bits are plain elements with `data-tc-*`
// attributes; MessageBody.tsx hydrates them (icons, images, swatch colours)
// and handles their taps. Nothing here ever emits an inline style or script.

import {
  codeSpanPath,
  displayPath,
  fencedPath,
  fileBaseName,
  fileLinkPath,
  textPaths,
  type NamedPath,
} from "@teacode/protocol/file-links";
import { parseLineRange } from "@teacode/protocol/file-viewer";
import MarkdownIt, { type StateBlock, type StateCore, type StateInline, type Token } from "markdown-it";
import {
  classifyLinkTarget,
  cssColor,
  findColors,
  findTabIds,
  findTargetClose,
  isTabId,
  parseColor,
  type SpecialLink,
} from "./chips.ts";
import { escapeHtml, highlightToHtml, isHighlighted } from "./highlight.ts";
import { isMermaidFence } from "./mermaid.ts";
import { fenceLabel, isSvgFence } from "./svgBlock.ts";

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** A link the browser may follow: web, mail or an in-page anchor. Local files are not this (see fileLinkPath). */
export function isSafeUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("#")) return true;
  try {
    const parsed = new URL(trimmed);
    return SAFE_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i;

export function isImagePath(path: string): boolean {
  return IMAGE_EXT.test(path);
}

type LinkKind = "web" | "file" | "dead";

/** `www.example.com`, `README.md` or `example.com/docs`: a web address missing its scheme. */
const SCHEMELESS_HOST = /^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?::\d+)?(?:[/?#]|$)/;

/**
 * Whether a link without a web scheme names a local file (the desktop's rule):
 * `file:`, a drive letter, a start of `/` `\` `./` `../` or `~`, or a path
 * separator and a name with an extension. Anything else (`www.example.com`,
 * `example.com/docs`, a bare `README.md`) is not a file.
 */
export function looksLikeFileTarget(raw: string): boolean {
  let t = raw.trim();
  if (t.startsWith("<") && t.endsWith(">")) t = t.slice(1, -1).trim();
  if (/^file:/i.test(t) || /^[A-Za-z]:[\\/]/.test(t) || /^(?:[\\/]|\.{1,2}[\\/]|~(?:[\\/]|$))/.test(t)) return true;
  const bare = t.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/[?#].*$/, "");
  const segments = bare.split(/[\\/]/);
  return segments.length > 1 && /\.[A-Za-z0-9]{1,8}$/.test(segments[segments.length - 1]!);
}

/** Where a web link goes: the link itself, or `https://` + a bare host; null when it isn't one. */
export function webLinkHref(raw: string): string | null {
  const t = raw.trim();
  if (isSafeUrl(t)) return t;
  if (SCHEMELESS_HOST.test(t) && !looksLikeFileTarget(t) && isSafeUrl(`https://${t}`)) return `https://${t}`;
  return null;
}

function linkKind(href: string): LinkKind {
  if (webLinkHref(href)) return "web";
  if (looksLikeFileTarget(href) && fileLinkPath(href)) return "file";
  return "dead";
}

const attr = (s: string) => escapeHtml(s);
const icon = (name: string) => `<span class="md-ico" data-ico="${name}"></span>`;

// ---------------------------------------------------------------------------
// Block: <svg> … </svg>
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

// ---------------------------------------------------------------------------
// Inline: the desktop's special link targets
// ---------------------------------------------------------------------------

function specialLink(state: StateInline, silent: boolean): boolean {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 0x5b /* [ */) return false;
  const labelEnd = state.md.helpers.parseLinkLabel(state, start, true);
  if (labelEnd < 0 || state.src.charCodeAt(labelEnd + 1) !== 0x28 /* ( */) return false;
  const close = findTargetClose(state.src, labelEnd + 2);
  if (close < 0) return false;
  const special = classifyLinkTarget(state.src.slice(labelEnd + 2, close));
  if (!special) return false;
  if (!silent) {
    let label = state.src.slice(start + 1, labelEnd).trim();
    const bold = label.length > 4 && label.startsWith("**") && label.endsWith("**");
    if (bold) label = label.slice(2, -2);
    const token = state.push("tc_chip", "", 0);
    token.meta = { special, label, bold };
  }
  state.pos = close + 1;
  return true;
}

// ---------------------------------------------------------------------------
// Core: links, swatches, tab ids, task items and picture previews
// ---------------------------------------------------------------------------

function splitText(state: StateCore, content: string, level: number): Token[] | null {
  const hits: Array<{ start: number; end: number; token: Token }> = [];
  for (const c of findColors(content)) {
    const t = new state.Token("tc_swatch", "", 0);
    t.meta = { color: cssColor(c.color) };
    hits.push({ start: c.start, end: c.start, token: t });
  }
  for (const r of findTabIds(content)) {
    if (hits.some((h) => h.start > r.start && h.start < r.end)) continue;
    const t = new state.Token("tc_chip", "", 0);
    const tabId = content.slice(r.start, r.end);
    t.meta = { special: { kind: "tab", tabId } satisfies SpecialLink, label: tabId, bold: false };
    hits.push({ start: r.start, end: r.end, token: t });
  }
  for (const p of textPaths(content)) {
    if (hits.some((h) => h.start < p.end && h.end > p.start)) continue;
    const t = new state.Token("tc_path", "", 0);
    t.meta = { named: { path: p.path, lines: p.lines } satisfies NamedPath };
    hits.push({ start: p.start, end: p.end, token: t });
  }
  if (hits.length === 0) return null;
  hits.sort((a, b) => a.start - b.start);
  const out: Token[] = [];
  let at = 0;
  for (const h of hits) {
    if (h.start > at) {
      const t = new state.Token("text", "", 0);
      t.content = content.slice(at, h.start);
      out.push(t);
    }
    h.token.level = level;
    out.push(h.token);
    at = Math.max(at, h.end);
  }
  if (at < content.length) {
    const t = new state.Token("text", "", 0);
    t.content = content.slice(at);
    out.push(t);
  }
  return out;
}

const TASK_MARK = /^\[([ xX])\][ \t]+/;

function teacodeCore(state: StateCore): void {
  const tokens = state.tokens;
  const embedded = new Set<string>();
  const pendingEmbeds: Array<{ after: number; paths: Array<{ path: string; alt: string }> }> = [];

  // Pictures the reply shows on purpose are never previewed twice.
  for (const block of tokens) {
    if (block.type !== "inline" || !block.children) continue;
    for (const t of block.children) {
      if (t.type !== "image") continue;
      const p = fileLinkPath(t.attrGet("src") ?? "");
      if (p) embedded.add(p);
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const block = tokens[i]!;

    // Table column alignment: markdown-it writes `style="text-align:…"`, which
    // the CSP (style-src 'self') drops; a class carries it instead.
    if (block.type === "th_open" || block.type === "td_open") {
      const align = /text-align:\s*(left|center|right)/.exec(block.attrGet("style") ?? "")?.[1];
      if (block.attrs) block.attrs = block.attrs.filter(([name]) => name !== "style");
      if (align) block.attrJoin("class", `md-align-${align}`);
      continue;
    }

    // `- [ ] item` / `- [x] item`
    if (block.type === "list_item_open") {
      const inline = tokens[i + 2];
      if (tokens[i + 1]?.type === "paragraph_open" && inline?.type === "inline" && inline.children) {
        const m = TASK_MARK.exec(inline.content);
        const first = inline.children[0];
        if (m && first?.type === "text" && TASK_MARK.test(first.content)) {
          first.content = first.content.replace(TASK_MARK, "");
          inline.content = inline.content.replace(TASK_MARK, "");
          const box = new state.Token("tc_task", "", 0);
          box.meta = { checked: m[1] !== " ", line: block.map?.[0] ?? -1 };
          inline.children.unshift(box);
          block.attrJoin("class", "md-task-item");
          for (let j = i - 1; j >= 0; j--) {
            const t = tokens[j]!;
            if ((t.type === "bullet_list_open" || t.type === "ordered_list_open") && t.level === block.level - 1) {
              if (!(t.attrGet("class") ?? "").includes("md-task-list")) t.attrJoin("class", "md-task-list");
              break;
            }
          }
        }
      }
    }

    if (block.type !== "inline" || !block.children) continue;
    const children: Token[] = [];
    const stack: LinkKind[] = [];
    const previews: Array<{ path: string; alt: string }> = [];
    for (const t of block.children) {
      if (t.type === "link_open") {
        const href = t.attrGet("href") ?? "";
        const kind = linkKind(href);
        t.meta = { ...(t.meta ?? {}), kind };
        if (kind === "web") t.attrSet("href", webLinkHref(href)!);
        stack.push(kind);
        if (kind === "file") {
          const path = fileLinkPath(href)!;
          if (isImagePath(path) && !embedded.has(path)) {
            embedded.add(path);
            previews.push({ path, alt: "" });
          }
        }
        children.push(t);
        continue;
      }
      if (t.type === "link_close") {
        t.meta = { ...(t.meta ?? {}), kind: stack.pop() ?? "web" };
        children.push(t);
        continue;
      }
      if (t.type === "text" && stack.length === 0) {
        const split = splitText(state, t.content, t.level);
        if (split) {
          children.push(...split);
          continue;
        }
      }
      if (t.type === "code_inline" && stack.length === 0) {
        if (isTabId(t.content)) {
          const chip = new state.Token("tc_chip", "", 0);
          chip.meta = { special: { kind: "tab", tabId: t.content } satisfies SpecialLink, label: t.content, bold: false };
          children.push(chip);
          continue;
        }
        const named = codeSpanPath(t.content);
        if (named) {
          const chip = new state.Token("tc_path", "", 0);
          chip.meta = { named };
          children.push(chip);
          continue;
        }
        const c = parseColor(t.content);
        if (c) {
          const sw = new state.Token("tc_swatch", "", 0);
          sw.meta = { color: cssColor(c) };
          children.push(sw);
        }
      }
      children.push(t);
    }
    block.children = children;

    if (previews.length > 0) {
      // Under the top-level block the link sits in (paragraph, list, table…).
      let after = i;
      while (after < tokens.length && !(tokens[after]!.nesting === -1 && tokens[after]!.level === 0)) after++;
      pendingEmbeds.push({ after: Math.min(after, tokens.length - 1), paths: previews });
    }
  }

  for (const e of pendingEmbeds.reverse()) {
    const t = new state.Token("tc_previews", "", 0);
    t.block = true;
    t.meta = { paths: e.paths };
    tokens.splice(e.after + 1, 0, t);
  }
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * A path named in code or prose: a file chip (`data-tc-file`, opened like a
 * linked file) marked `data-tc-path`, so MessageBody can relabel it relative
 * to the session's folders, show the full path on hover, and give a folder
 * its icon. A trailing `/` already says folder.
 */
function renderPathChip(named: NamedPath): string {
  const folder = named.path.endsWith("/");
  const ico = folder ? "folder" : isImagePath(named.path) ? "image" : "file";
  const [a, b] = named.lines ?? [0, 0];
  const suffix = named.lines ? `<span class="tc-chip-suffix">${a === b ? `:${a}` : `:${a}-${b}`}</span>` : "";
  const lines = named.lines ? ` data-tc-lines="${a}-${b}"` : "";
  return (
    `<button type="button" class="md-chip md-chip-file md-chip-path" data-tc-file="${attr(named.path)}" data-tc-path${lines}` +
    ` title="${attr(named.path)}">${icon(ico)}<span class="md-chip-label">${escapeHtml(displayPath(named.path))}</span>${suffix}</button>`
  );
}

function renderChip(special: SpecialLink, label: string, bold: boolean): string {
  const text = `<span class="md-chip-label">${escapeHtml(label)}</span>`;
  const cls = bold ? " md-chip-bold" : "";
  switch (special.kind) {
    case "reply":
      return `<button type="button" class="md-chip md-chip-reply${cls}" data-tc-reply="${attr(special.text)}" title="${attr(`Reply: ${special.text}`)}">${icon("arrow-bend-up-left")}${text}</button>`;
    case "prompt":
      return `<button type="button" class="md-chip md-chip-prompt${cls}" data-tc-prompt="${attr(special.template)}" title="${attr(special.template)}">${icon("sparkle")}${text}<span class="md-chip-caret" aria-hidden="true">▾</span></button>`;
    case "script": {
      const command = special.args ? `${special.path} ${special.args}` : special.path;
      const tone = special.template ? "md-chip-script-form" : "md-chip-script";
      return `<button type="button" class="md-chip ${tone}${cls}" data-tc-script="${attr(command)}" title="${attr(command)}">${icon("play-fill")}${text}${special.template ? '<span class="md-chip-caret" aria-hidden="true">▾</span>' : ""}</button>`;
    }
    case "tab": {
      const id = special.tabId;
      const [ico, tone] = id.includes(":browser:")
        ? ["globe", "md-chip-tab-browser"]
        : id.includes(":term:")
          ? ["terminal", "md-chip-tab-term"]
          : id.includes(":sub:")
            ? ["sparkle", "md-chip-tab"]
            : ["chat-circle", "md-chip-tab"];
      return `<button type="button" class="md-chip ${tone}${cls}" data-tc-tab="${attr(id)}" title="${attr(id)}">${icon(ico)}${text}</button>`;
    }
  }
}

/**
 * Marks each fence that has its closing line (`meta.closed`): markdown-it ends an open one at
 * the end of the text, which for a reply still streaming is not the end of the block.
 */
function markClosedFences(state: StateCore): void {
  const lines = state.src.split("\n");
  for (const t of state.tokens) {
    if (t.type !== "fence" || !t.map) continue;
    const last = t.map[1] - 1;
    const m = last > t.map[0] ? /^[\s>]*(`{3,}|~{3,})\s*$/.exec(lines[last] ?? "") : null;
    const closed = !!m && m[1]![0] === t.markup[0] && m[1]!.length >= t.markup.length;
    t.meta = { ...(t.meta as object | null), closed };
  }
}

/**
 * `agentLinks` off is for what people type (a sent message): the reply, prompt and
 * script chips are the agent's to offer, so those link targets stay plain links or text.
 */
function createMarkdownRenderer(agentLinks = true): MarkdownIt {
  const md = new MarkdownIt({
    html: false,
    linkify: true,
    breaks: true,
    typographer: false,
  });

  // Web links and local files parse as links; other schemes (javascript:, data:, …) stay text.
  // A scheme-less target that is neither (`[dir](src/lib)`) shows as its plain label.
  md.validateLink = (url: string) => linkKind(url) !== "dead" || !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(url.trim());

  md.block.ruler.before("paragraph", "tc_svg", svgBlock, { alt: ["paragraph"] });
  if (agentLinks) md.inline.ruler.before("link", "tc_special_link", specialLink);
  md.inline.ruler.before("text", "tc_sub", (state, silent) => {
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
  });
  md.core.ruler.push("tc_teacode", teacodeCore);
  md.core.ruler.push("tc_fence_closed", markClosedFences);

  const rules = md.renderer.rules;
  rules.tc_sub_open = () => '<sub class="md-sub">';
  rules.tc_sub_close = () => "</sub>";

  rules.link_open = (tokens, idx) => {
    const token = tokens[idx]!;
    const href = token.attrGet("href") ?? "";
    const kind = (token.meta?.kind as LinkKind | undefined) ?? linkKind(href);
    if (kind === "file") {
      const path = fileLinkPath(href)!;
      // `#L12-L40` on the link: where the viewer opens.
      const range = parseLineRange(/#(L\d+(?:-L?\d+)?)$/i.exec(href)?.[1] ?? "");
      const lines = range ? ` data-tc-lines="${range[0]}-${range[1]}"` : "";
      return `<button type="button" class="md-chip md-chip-file" data-tc-file="${attr(path)}"${lines} title="${attr(path)}">${icon(isImagePath(path) ? "image" : "file")}<span class="md-chip-label">`;
    }
    if (kind === "dead") return "<span>";
    const external = /^(?:https?:|mailto:)/i.test(href);
    return `<a href="${attr(href)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ""}>`;
  };
  rules.link_close = (tokens, idx) => {
    const kind = tokens[idx]!.meta?.kind as LinkKind | undefined;
    return kind === "file" ? "</span></button>" : kind === "dead" ? "</span>" : "</a>";
  };

  rules.image = (tokens, idx, options, env, self) => {
    const token = tokens[idx]!;
    const src = token.attrGet("src") ?? "";
    const alt = self.renderInlineAsText(token.children ?? [], options, env);
    const path = fileLinkPath(src);
    if (path) {
      return `<span class="md-embed" data-tc-img="${attr(path)}" data-alt="${attr(alt || fileBaseName(path))}"></span>`;
    }
    // The app only loads its own pictures; a web picture is a link to it (as on the desktop).
    if (isSafeUrl(src) && /^https?:/i.test(src)) {
      return `<a href="${attr(src)}" target="_blank" rel="noopener noreferrer">${escapeHtml(alt || src)}</a>`;
    }
    return escapeHtml(alt);
  };

  rules.tc_chip = (tokens, idx) => {
    const { special, label, bold } = tokens[idx]!.meta as { special: SpecialLink; label: string; bold: boolean };
    const html = renderChip(special, label, bold);
    return bold ? `<strong>${html}</strong>` : html;
  };

  rules.tc_path = (tokens, idx) => renderPathChip(tokens[idx]!.meta.named as NamedPath);

  rules.tc_swatch = (tokens, idx) =>
    `<span class="md-swatch" data-tc-color="${attr(tokens[idx]!.meta.color as string)}" aria-hidden="true"></span>`;

  rules.tc_task = (tokens, idx) => {
    const { checked, line } = tokens[idx]!.meta as { checked: boolean; line: number };
    return `<button type="button" class="md-task" role="checkbox" aria-checked="${checked}" aria-label="${checked ? "Done" : "Not done"}" data-tc-task="${line}"${checked ? " data-checked" : ""}>${icon("check")}</button>`;
  };

  rules.tc_previews = (tokens, idx) => {
    const paths = tokens[idx]!.meta.paths as Array<{ path: string; alt: string }>;
    return `<div class="md-previews">${paths
      .map((p) => `<span class="md-embed md-embed-quiet" data-tc-img="${attr(p.path)}" data-alt="${attr(fileBaseName(p.path))}"></span>`)
      .join("")}</div>\n`;
  };

  rules.tc_svg = (tokens, idx) =>
    `<div class="md-embed md-svg" data-tc-svg="${attr(tokens[idx]!.content)}"></div>\n`;

  rules.fence = (tokens, idx) => {
    const token = tokens[idx]!;
    const lang = token.info.trim().split(/\s+/)[0] ?? "";
    const code = token.content.replace(/\n$/, "");
    if (/^(?:teacode-)?visual$/i.test(lang)) {
      let kind = "";
      try {
        const spec = JSON.parse(code) as { kind?: unknown };
        if (typeof spec.kind === "string") kind = spec.kind;
      } catch {
        // Not finished, or not JSON: still just a visual.
      }
      return `<div class="md-visual">${icon("stack")}<span>${escapeHtml(kind ? `${kind[0]!.toUpperCase()}${kind.slice(1)} visual` : "Visual")}</span><span class="md-visual-hint">Shown on the desktop</span></div>\n`;
    }
    // An SVG is drawn by MessageBody (lib/svgBlock.ts), which falls back to the source. One whose
    // fence is still open is drawn as far as it has come (data-open; see RichCode.tsx SvgBlock).
    if (isSvgFence(token.info, code)) {
      const open = (token.meta as { closed?: boolean } | null)?.closed ? "" : " data-open";
      return `<div class="md-code md-svg-block" data-tc-svg-block="${attr(code)}" data-lang="${attr(fenceLabel(token.info))}"${open}></div>\n`;
    }
    // Drawn by MessageBody (lib/mermaid.ts), which falls back to the source.
    if (isMermaidFence(lang)) return `<div class="md-code md-mermaid" data-tc-mermaid="${attr(code)}"></div>\n`;
    // A fence holding just a path reads as its chip.
    const named = fencedPath(lang, code);
    if (named) return `<p>${renderPathChip(named)}</p>\n`;
    const hl = isHighlighted(lang);
    const body = hl ? highlightToHtml(lang, code) : escapeHtml(code);
    return (
      `<div class="md-code"><div class="md-code-head"><span class="md-code-lang">${escapeHtml(lang || "text")}</span>` +
      `<button type="button" class="md-code-copy" data-tc-copy aria-label="Copy code">${icon("copy")}</button></div>` +
      // data-hl: MessageBody upgrades the colours with Tree-sitter once its grammar loads.
      `<pre><code${hl ? ` data-hl="${attr(lang)}"` : ""}>${body}</code></pre></div>\n`
    );
  };
  rules.code_block = (tokens, idx) => {
    const code = tokens[idx]!.content.replace(/\n$/, "");
    return (
      `<div class="md-code"><div class="md-code-head"><span class="md-code-lang">text</span>` +
      `<button type="button" class="md-code-copy" data-tc-copy aria-label="Copy code">${icon("copy")}</button></div>` +
      `<pre><code>${escapeHtml(code)}</code></pre></div>\n`
    );
  };

  return md;
}

const renderer = createMarkdownRenderer();
const userRenderer = createMarkdownRenderer(false);

export function renderMarkdown(source: string): string {
  return renderer.render(source);
}

/** A sent message, rendered like a reply (same rules, same escaping) minus the agent-only link chips. */
export function renderUserMarkdown(source: string): string {
  return userRenderer.render(source);
}

/** Inline pieces that are still "just text" to the eye: words, line breaks, a colour swatch, a path chip. */
const PLAIN_INLINE = new Set(["text", "softbreak", "hardbreak", "tc_swatch", "tc_path"]);

/**
 * Whether a sent message reads as plain prose (paragraphs of words), with nothing for
 * markdown to draw: those keep their usual plain look (see UserText).
 */
export function isPlainUserMarkdown(source: string): boolean {
  for (const t of userRenderer.parse(source, {})) {
    if (t.type === "paragraph_open" || t.type === "paragraph_close") continue;
    if (t.type !== "inline") return false;
    if (!(t.children ?? []).every((c) => PLAIN_INLINE.has(c.type))) return false;
  }
  return true;
}
