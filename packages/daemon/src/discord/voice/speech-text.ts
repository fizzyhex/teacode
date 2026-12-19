// From the agent's streamed reply to speech: cut it into chunks as it streams
// (so the first sentence is spoken while the rest is still being written), and
// route what's better read than heard (links, code, tables, addresses) to the
// call's text chat. The routing is done here, never left to the model; the
// voice guide (voice.md) tells the model it happens.

import type { VoiceKnobs } from "./knobs.ts";

export interface RoutedChunk {
  /** What to say ("" when it was all for the chat). */
  spoken: string;
  /** Markdown to post in the text chat, one item each. */
  chat: string[];
}

/**
 * Cuts streamed markdown at sentence ends, never inside a code block. The
 * first chunk is short (speaks sooner); later ones gather sentences up to
 * about `chunkTargetChars` (fewer, smoother synthesis calls).
 */
export class SpeechChunker {
  private buf = "";
  private emitted = 0;

  constructor(private readonly knobs: () => Pick<VoiceKnobs, "firstChunkMinChars" | "chunkTargetChars" | "chunkMaxChars">) {}

  /** Text so far, whole (a section's full content replaces the deltas when it settles). */
  set(full: string): string[] {
    if (full.startsWith(this.buf)) return this.push(full.slice(this.buf.length));
    // Rewritten from the start (rare): say only what's new past what was said.
    this.buf = full;
    return this.cut(false);
  }

  push(delta: string): string[] {
    this.buf += delta;
    return this.cut(false);
  }

  /** The rest, at the end of the reply. */
  end(): string[] {
    return this.cut(true);
  }

  private cut(final: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      const rest = this.buf.slice(this.emitted);
      if (!rest.trim()) {
        if (final) this.emitted = this.buf.length;
        return out;
      }
      const k = this.knobs();
      const first = this.emitted === 0 && out.length === 0;
      const min = first ? k.firstChunkMinChars : k.chunkTargetChars;
      const at = cutPoint(rest, min, k.chunkMaxChars, final, first);
      if (at <= 0) return out;
      out.push(rest.slice(0, at));
      this.emitted += at;
    }
  }
}

/** Where to cut `text` (0: not yet). Sentence ends past `min`; on the first chunk, a natural clause break past ~36 chars starts speech sooner; a comma or space past `max`; never inside a code fence. */
export function cutPoint(text: string, min: number, max: number, final: boolean, first = false): number {
  let inFence = false;
  let best = 0;
  let lastSoft = 0;
  const firstClauseMin = Math.max(min, 36);
  for (let i = 0; i < text.length; i++) {
    if (text.startsWith("```", i) && (i === 0 || text[i - 1] === "\n")) {
      inFence = !inFence;
      i += 2;
      if (!inFence) {
        // A finished block is a cut point of its own (it goes to the chat whole).
        const nl = text.indexOf("\n", i);
        const end = nl < 0 ? (final ? text.length : -1) : nl + 1;
        if (end < 0) return best;
        best = end;
        if (end >= min) return end;
        i = end - 1;
      }
      continue;
    }
    if (inFence) continue;
    const ch = text[i]!;
    const next = text[i + 1];
    const atEnd = next === undefined;
    if (ch === "\n" && next === "\n") {
      best = i + 2;
      if (best >= min) return best;
      continue;
    }
    if (ch === "\n" && /^\s*([-*+]|\d+[.)]|\|)\s?/.test(text.slice(i + 1, i + 6))) {
      // A list item or table row starts: a line of its own.
      best = i + 1;
      if (best >= min) return best;
      continue;
    }
    if (".!?…".includes(ch) && (atEnd ? final : /\s/.test(next!)) && !abbreviationBefore(text, i)) {
      const end = atEnd ? i + 1 : i + 2;
      best = end;
      if (end >= min) return end;
      continue;
    }
    if (first && ",;:—".includes(ch) && !atEnd && /\s/.test(next!) && i + 2 >= firstClauseMin) {
      return i + 2;
    }
    if ((ch === "," || ch === ";" || ch === ":" || ch === " ") && i >= max * 0.6) lastSoft = i + 1;
    if (i >= max && !inFence) return lastSoft || best || i + 1;
  }
  if (inFence) return best;
  return final ? text.length : best >= min ? best : 0;
}

const ABBREVIATIONS = /(?:^|\s)(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|st|no|approx|fig)\.$/i;
function abbreviationBefore(text: string, dot: number): boolean {
  return text[dot] === "." && ABBREVIATIONS.test(text.slice(Math.max(0, dot - 8), dot + 1));
}

// --- Routing -------------------------------------------------------------------

const URL_RE = /\bhttps?:\/\/[^\s<>()\]]+[^\s<>()\].,;:!?'"]/g;
const EMAIL_RE = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
/** Hashes, ids, keys: long runs mixing letters and digits. */
const TOKEN_RE = /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{12,}\b/g;

/** Where something went to the chat: `\u0000<n>\u0001` for a block, `\u0002<n>\u0001` inline. */
const BLOCK = "\u0000";
const INLINE = "\u0002";
const END = "\u0001";

/** A chunk of markdown as speech, with what goes to the chat (in the order it was written). */
export function routeForVoice(markdown: string): RoutedChunk {
  const items: string[] = [];
  const out = (item: string, kind = INLINE) => `${kind}${items.push(item) - 1}${END}`;
  let text = markdown;
  // Code blocks: to the chat whole.
  text = text.replace(/```[^\n]*\n[\s\S]*?(?:```|$)/g, (block) =>
    out(block.trimEnd().endsWith("```") ? block.trim() : `${block.trim()}\n\`\`\``, BLOCK),
  );
  // Tables: to the chat whole.
  text = text.replace(/(?:^|\n)((?:\s*\|.*\|\s*(?:\n|$)){2,})/g, (_m, table: string) => `\n${out(table.trim(), BLOCK)}\n`);
  // Pictures: to the chat.
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (m) => ` ${out(m)} `);
  // Links: the words are said, the link goes to the chat.
  // A link whose words are an address itself ("bun.sh/docs") is said as "the link".
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, words: string, url: string) =>
    `${/^\S*[./]\S*$/.test(words.trim()) ? "the link" : words}${out(`[${words}](<${url}>)`)}`,
  );
  text = text.replace(/<(https?:\/\/[^>]+)>/g, (_m, url: string) => ` ${out(`<${url}>`)} `);
  text = text.replace(URL_RE, (url) => ` ${out(`<${url}>`)} `);
  text = text.replace(EMAIL_RE, (email) => ` ${out(`\`${email}\``)} `);
  // Inline code goes to the chat; when it reads as words ("bun test") without CLI flags, or a simple function/method name ("reverse()", "my_list.reverse()"), say it cleanly too.
  text = text.replace(/`([^`\n]+)`/g, (m, code: string) => {
    if (/^[A-Za-z][A-Za-z0-9 '-]{0,29}$/.test(code) && !/\s-[A-Za-z-]/.test(code)) return `${code}${out(m)}`;
    const fn = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?\.?([A-Za-z][A-Za-z0-9_]{0,24})\(\)$/.exec(code);
    if (fn) return `${fn[1]}${out(m)}`;
    return ` ${out(m)} `;
  });
  text = text.replace(TOKEN_RE, (token) => ` ${out(`\`${token}\``)} `);
  const chat = [...text.matchAll(/[\u0000\u0002](\d+)\u0001/g)].map((m) => items[Number(m[1])]!);
  // "Run this:" before a block that went to the chat ends the sentence.
  text = text
    .replace(/:\s*\u0000\d+\u0001/g, ".")
    .replace(/[\u0000\u0002]\d+\u0001/g, " ");
  return { spoken: speakable(text), chat };
}

/** Markdown and symbols out, words as they're said. */
export function speakable(text: string): string {
  return (
    text
      .replace(/^\s{0,3}#{1,6}\s+/gm, "")
      .replace(/^\s*>\s?/gm, "")
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(\*|_)(\S(?:.*?\S)?)\1/g, "$2")
      .replace(/~~(.+?)~~/g, "$1")
      .replace(/<\/?[a-z][^>]*>/gi, "")
      .replace(/\be\.g\.,?/gi, "for example")
      .replace(/\bi\.e\.,?/gi, "that is")
      .replace(/\betc\./gi, "and so on")
      .replace(/\bvs\.?\s/gi, "versus ")
      .replace(/\s&\s/g, " and ")
      .replace(/(\d)\s?%/g, "$1 percent")
      .replace(/\p{Extended_Pictographic}(‍\p{Extended_Pictographic}|️)*/gu, "")
      .replace(/[\u2800-\u28FF]/g, "")
      .replace(/[*_`#|~]+/g, " ")
      // Left behind where something went to the chat: "Here it is: ." and stray brackets or leading dashes.
      .replace(/\(\s*\)|\[\s*\]/g, "")
      .replace(/\s+([,.;:!?])/g, "$1")
      .replace(/:\s*,/g, ",")
      .replace(/([,;:])(?:\s*\1)+/g, "$1")
      .replace(/([,;:])(?=\s*[.!?])/g, "")
      .replace(/:\s*$/g, "")
      .replace(/^[\s—–:;-]+/, "")
      .replace(/\s+/g, " ")
      .trim()
  );
}

/** A reply that means the agent stays quiet: nothing, or the quiet marker the voice guide names. */
export function isQuietReply(text: string): boolean {
  const t = text.trim().replace(/^[`"'\s*]+|[`"'\s*]+$/g, "");
  if (!t) return true;
  if (/^[\s.…-]*[([]?\s*(?:q\s+)?(quiet|silence|silent|stay(s|ing)? quiet|no reply|pass)\s*[)\]]?[\s.…-]*$/i.test(t)) return true;
  return /^[([]\s*(?:q\s+)?(quiet|silence|silent|stay(s|ing)? quiet|no reply|pass)\b[^)\]]*[)\]][\s.…-]*$/i.test(t);
}
