// Short replies, sent the way people type them: one line per message (user,
// 2026-12-11). A short reply is plain prose (no code, tables, images, lists,
// headings, quotes, chips or buttons), at most ~600 characters on at most 4
// lines. The first line replies to the trigger and is the only one that
// notifies; before each later line the channel shows typing for a beat that
// grows with the line. A casual reply with no tool calls has no footer; one
// that ran tools ends with a Section carrying the footer and its Details button.

import { ComponentType, type APIMessageTopLevelComponent, type RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import { detailsCustomId, type AnswerTarget, type TurnSummary } from "./answer.ts";
import { textDisplay } from "./render/components.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS, renderMarkdown, renderTurnFooter } from "./render/markdown-v2.ts";
import type { DiscordRest } from "./rest.ts";

export const SHORT_MAX_CHARS = 600;
export const SHORT_MAX_LINES = 4;

/** The beat before a later line: ~400 ms plus ~30 ms a character, at most 2.5 s. */
export function chunkDelayMs(chars: number): number {
  return Math.min(2_500, 400 + 30 * chars);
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

/** Post a short reply line by line. Returns the ids of the messages sent (fewer when aborted). */
export async function postChunks(opts: {
  rest: DiscordRest;
  target: AnswerTarget;
  lines: string[];
  turn: TurnSummary;
  emoji?: (key: string) => string | undefined;
  /** The wait before a later line (default chunkDelayMs). */
  delayMs?: (chars: number) => number;
  /** True once the rest should not go out (a new turn started in the session). */
  aborted: () => boolean;
  log?: (msg: string) => void;
}): Promise<string[]> {
  const { rest, target, lines, turn } = opts;
  const delay = opts.delayMs ?? chunkDelayMs;
  const ids: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const first = i === 0;
    const last = i === lines.length - 1;
    if (!first) {
      if (opts.aborted()) break;
      rest.typing(target.channelId).catch((err: unknown) => opts.log?.(`discord: typing failed: ${String(err)}`));
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, delay(line.length))));
      if (opts.aborted()) break;
    }
    const reply = first && target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {};
    const allowed = first
      ? { parse: [], replied_user: !target.noReplyPing, ...(target.pingUsers?.length ? { users: target.pingUsers } : {}) }
      : { parse: [] };
    const lead = first && target.lead ? target.lead : undefined;
    let body: RESTPostAPIChannelMessageJSONBody;
    if (last && turn.toolCalls > 0) {
      body = {
        flags: first ? IS_COMPONENTS_V2 : IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS,
        components: withFooter(line, lead, turn, opts.emoji),
        allowed_mentions: allowed,
        ...reply,
      };
    } else {
      body = {
        content: lead ? `${lead}\n${line}` : line,
        ...(first ? {} : { flags: SUPPRESS_NOTIFICATIONS }),
        allowed_mentions: allowed,
        ...reply,
      };
    }
    const sent = await rest.send(target.channelId, body);
    ids.push(sent.id);
  }
  return ids;
}

/** The last line with the turn's footer beside its Details button. */
function withFooter(
  line: string,
  lead: string | undefined,
  turn: TurnSummary,
  emoji: ((key: string) => string | undefined) | undefined,
): APIMessageTopLevelComponent[] {
  const footer = renderTurnFooter({
    durationMs: turn.durationMs,
    toolCalls: turn.toolCalls,
    detailsCustomId: detailsCustomId(turn.sessionId, turn.turnId),
    emoji,
  });
  const texts = [...(lead ? [textDisplay(lead)] : []), textDisplay(line)];
  if (footer.type === ComponentType.Section) {
    return [{ ...footer, components: [...texts, ...footer.components] }];
  }
  return [...texts, footer];
}
