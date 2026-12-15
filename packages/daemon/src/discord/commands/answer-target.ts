// Where a turn's answer goes for the Discord message that asked: a reply to it,
// or (a `/thread` prompt) into the new thread; with the `-#` line that says
// whose it is when that isn't plain from the reply alone.

import type { AnswerTarget } from "../answer.ts";
import type { Trigger } from "../presence.ts";
import type { DiscordStore } from "../store.ts";

export interface PlannedAnswer {
  target: AnswerTarget;
  /** The answer opens a personal session: mark it once it's posted. */
  announces: boolean;
}

export function planAnswer(store: DiscordStore, sessionId: string, trigger: Trigger): PlannedAnswer {
  const channelId = trigger.answerChannelId ?? trigger.channelId;
  const leads: string[] = [];
  const ping: string[] = [];
  // Only a personal session's first answer says so (user, 2026-12-11): later ones are replies to their trigger.
  const personal = store.personalOf(sessionId);
  const announces = Boolean(personal && !personal.announced && personal.scopeId === channelId);
  if (announces) leads.push(`<@${personal!.userId}>'s personal session`);
  // "Reply" on someone else's message: the reply doesn't ping its author; the line names (and pings) who asked.
  // (An interaction's response already shows who asked.)
  if (trigger.askedBy && !trigger.answerOnly) {
    if (!(announces && personal!.userId === trigger.askedBy)) leads.push(`asked by <@${trigger.askedBy}>`);
    ping.push(trigger.askedBy);
  }
  // Where the bot isn't, the answer is the interaction's response: nothing to reply to; it opens with the prompt's echo.
  const lead = [trigger.answerOnly?.lead, leads.length ? `-# ${leads.join(", ")}` : undefined].filter(Boolean).join("\n");
  return {
    target: {
      channelId,
      ...(trigger.answerChannelId || trigger.answerOnly ? {} : { replyTo: trigger.messageId }),
      ...(trigger.askedBy ? { noReplyPing: true } : {}),
      ...(lead ? { lead } : {}),
      ...(ping.length ? { pingUsers: ping } : {}),
    },
    announces,
  };
}
