// Short replies, sent the way people type them: one line per message (user,
// 2026-12-11). A short reply is plain prose (no code, tables, images, lists,
// headings, quotes, chips or buttons), at most ~600 characters on at most 4
// lines. The first line replies to the trigger; the later lines are not
// @silent (silent ones read as a separate block in the chat; user,
// 2026-12-11). Before each later line the channel shows typing for a beat that
// grows with the line. A reply from a turn that ran tools ends with its Details
// button under the last line (the turn's time and tool count are in there):
// every line is a standard message, the button an action row.
// A turn's earlier replies (answer.ts `prepareEarlier`) go in a Collapsible at the
// top of the first line's message (a V2 message then), or, when they don't fit
// there, in one @silent message of their own just before it.

import { ComponentType, type RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import { detailsCustomId, joinEarlier, type AnswerTarget, type PreparedMessage, type TurnSummary } from "./answer.ts";
import { actionRow, textDisplay } from "./render/components.ts";
import { detailsButton, renderMarkdown, SUPPRESS_NOTIFICATIONS } from "./render/markdown-v2.ts";
import { messageBody } from "./render/plain.ts";
import { channelOutlet, type Outlet } from "./outlet.ts";
import type { DiscordRest } from "./rest.ts";

export const SHORT_MAX_CHARS = 600;
export const SHORT_MAX_LINES = 4;

/** The beat before a later line: ~800 ms plus ~60 ms a character, at most 5 s. */
export function chunkDelayMs(chars: number): number {
  return Math.min(5_000, 800 + 60 * chars);
}

/** Block syntax that makes a reply more than prose. */
const STRUCTURE = [
  /```|~~~/, // code
  /^\s{0,3}#{1,6}\s/m, // headings
  /^\s*(?:[-*+]|\d+[.)])\s/m, // lists
  /^\s*>/m, // quotes
  /^\s*\|.*\|/m, // tables
  /!\[/, // images
  /^\s*<[a-z!/]/im, // raw html, svg
];

/** A lookup that turns every chip, file link and local picture into a component, so they show up as "not prose". */
const PROBE = {
  replyButton: () => "x",
  fileButton: () => "x",
  localImage: () => ({ name: "x" }),
  // Any file link may go up (answer.ts decides), so a reply with one isn't plain prose.
  linkedFile: () => ({ name: "x", kind: "file" as const }),
};

/**
 * The lines of a short reply, rendered for Discord; null when the reply
 * isn't one (it keeps the single Components V2 rendering).
 */
export function shortReplyLines(markdown: string, emoji?: (key: string) => string | undefined): string[] | null {
  const md = markdown.trim();
  if (!md || md.length > SHORT_MAX_CHARS) return null;
  if (STRUCTURE.some((re) => re.test(md))) return null;
  const lines = md
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > SHORT_MAX_LINES) return null;
  const out: string[] = [];
  for (const line of lines) {
    const r = renderMarkdown(line, { ...PROBE, ...(emoji ? { emoji } : {}) });
    const m = r.messages[0];
    if (r.overflow || r.messages.length !== 1 || !m || m.attachments.length > 0 || m.rasterJobs.length > 0) return null;
    if (m.components.some((c) => c.type !== ComponentType.TextDisplay)) return null;
    const text = m.components
      .map((c) => (c.type === ComponentType.TextDisplay ? c.content : ""))
      .join("\n")
      .trim();
    if (!text) return null;
    out.push(text);
  }
  return out;
}

/**
 * Post a short reply line by line (as one message where an answer has only a few:
 * an interaction's response). Returns the ids of the messages sent (fewer when aborted).
 */
export async function postChunks(opts: {
  rest: DiscordRest;
  target: AnswerTarget;
  /** Where it goes instead of `target.channelId`. */
  out?: Outlet;
  lines: string[];
  /** The turn's earlier replies, in their Collapsible (answer.ts `prepareEarlier`). */
  before?: PreparedMessage | null;
  turn: TurnSummary;
  emoji?: (key: string) => string | undefined;
  /** The wait before a later line (default chunkDelayMs). */
  delayMs?: (chars: number) => number;
  /** True once the rest should not go out (a new turn started in the session). */
  aborted: () => boolean;
  log?: (msg: string) => void;
}): Promise<string[]> {
  const { rest, target, turn } = opts;
  const out = opts.out ?? channelOutlet(rest, target.channelId);
  const lines = out.oneMessage ? [opts.lines.join("\n")] : opts.lines;
  const delay = opts.delayMs ?? chunkDelayMs;
  const ids: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const first = i === 0;
    const last = i === lines.length - 1;
    if (!first) {
      if (opts.aborted()) break;
      out.typing().catch((err: unknown) => opts.log?.(`discord: typing failed: ${String(err)}`));
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, delay(line.length))));
      if (opts.aborted()) break;
    }
    const reply = first && target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {};
    const allowed = first
      ? { parse: [], replied_user: !target.noReplyPing, ...(target.pingUsers?.length ? { users: target.pingUsers } : {}) }
      : { parse: [] };
    const lead = first && target.lead ? target.lead : undefined;
    const detailsId = last && (turn.toolCalls > 0 || turn.viewed) ? detailsCustomId(turn.sessionId, turn.turnId) : undefined;
    const content = lead ? `${lead}\n${line}` : line;
    const row = detailsId ? [actionRow([detailsButton(detailsId, opts.emoji)])] : [];
    if (first && opts.before) {
      const m: PreparedMessage = { components: [textDisplay(content), ...row], files: [] };
      if (joinEarlier(m, opts.before)) {
        ids.push(await out.send({ ...messageBody(m.components), allowed_mentions: allowed, ...reply }, m.files));
        continue;
      }
      ids.push(await out.send({ ...messageBody(opts.before.components, SUPPRESS_NOTIFICATIONS), allowed_mentions: { parse: [] } }, opts.before.files));
    }
    const body: RESTPostAPIChannelMessageJSONBody = {
      content,
      ...(row.length ? { components: row } : {}),
      allowed_mentions: allowed,
      ...reply,
    };
    ids.push(await out.send(body));
  }
  return ids;
}
