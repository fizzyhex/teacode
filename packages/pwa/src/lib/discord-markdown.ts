// Discord's markdown, for the prose lab's preview of a Discord message: what a
// TextDisplay (or a plain message) shows. Close to Discord's own rules, not
// exact: `-# ` lines are subtext, newlines break lines, raw HTML stays text,
// and links open only for web and mail addresses.
import MarkdownIt, { type StateBlock } from "markdown-it";
import { isSafeUrl } from "./markdown.ts";

/** `-# text`: Discord's small grey subtext line. */
function subtext(state: StateBlock, startLine: number, _endLine: number, silent: boolean): boolean {
  if (state.sCount[startLine]! - state.blkIndent >= 4) return false;
  const start = state.bMarks[startLine]! + state.tShift[startLine]!;
  const line = state.src.slice(start, state.eMarks[startLine]!);
  if (!/^-# \S/.test(line)) return false;
  if (silent) return true;
  const open = state.push("dc_subtext_open", "div", 1);
  open.attrSet("class", "dc-subtext");
  open.map = [startLine, startLine + 1];
  const inline = state.push("inline", "", 0);
  inline.content = line.slice(3).trim();
  inline.map = [startLine, startLine + 1];
  inline.children = [];
  state.push("dc_subtext_close", "div", -1);
  state.line = startLine + 1;
  return true;
}

function createRenderer(): MarkdownIt {
  const md = new MarkdownIt({ html: false, linkify: true, breaks: true, typographer: false });
  md.validateLink = isSafeUrl;
  // Before lists, or `-# x` would read as a list item holding a heading.
  md.block.ruler.before("list", "dc_subtext", subtext, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.renderer.rules.link_open = (tokens, idx) => {
    const href = tokens[idx]!.attrGet("href") ?? "";
    const safe = href.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    return `<a href="${safe}" target="_blank" rel="noopener noreferrer">`;
  };
  return md;
}

const renderer = createRenderer();

/** HTML for Discord-flavoured `markdown` (custom emoji show as their `:name:`). */
export function renderDiscordMarkdown(markdown: string): string {
  return renderer.render(markdown.replace(/<a?(:\w+:)\d+>/g, "$1"));
}
