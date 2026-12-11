// What an automation reacts to: a gateway event (with channel and text filters)
// or a cron schedule, and the gateway intents each event needs.

import { GatewayIntentBits } from "discord-api-types/v10";

/** The events automations can react to, by their short name. */
export const EVENTS = {
  "member-join": { dispatch: "GUILD_MEMBER_ADD", intents: GatewayIntentBits.GuildMembers, human: "someone joins" },
  "member-leave": { dispatch: "GUILD_MEMBER_REMOVE", intents: GatewayIntentBits.GuildMembers, human: "someone leaves" },
  message: {
    dispatch: "MESSAGE_CREATE",
    intents: GatewayIntentBits.GuildMessages | GatewayIntentBits.MessageContent,
    human: "a message is posted",
  },
  "message-edit": {
    dispatch: "MESSAGE_UPDATE",
    intents: GatewayIntentBits.GuildMessages | GatewayIntentBits.MessageContent,
    human: "a message is edited",
  },
  "message-delete": { dispatch: "MESSAGE_DELETE", intents: GatewayIntentBits.GuildMessages, human: "a message is deleted" },
  "reaction-add": { dispatch: "MESSAGE_REACTION_ADD", intents: GatewayIntentBits.GuildMessageReactions, human: "someone reacts" },
  "reaction-remove": {
    dispatch: "MESSAGE_REACTION_REMOVE",
    intents: GatewayIntentBits.GuildMessageReactions,
    human: "someone removes a reaction",
  },
  "thread-create": { dispatch: "THREAD_CREATE", intents: GatewayIntentBits.Guilds, human: "a thread is started" },
} as const;

export type EventName = keyof typeof EVENTS;

export const EVENT_NAMES = Object.keys(EVENTS) as EventName[];

/** Intents Discord only grants when they're switched on in the Developer Portal. */
export const PRIVILEGED_INTENTS = GatewayIntentBits.GuildMembers | GatewayIntentBits.GuildPresences | GatewayIntentBits.MessageContent;

export const INTENT_NAMES: Partial<Record<number, string>> = {
  [GatewayIntentBits.GuildMembers]: "Server Members",
  [GatewayIntentBits.GuildPresences]: "Presence",
  [GatewayIntentBits.MessageContent]: "Message Content",
};

/** `member-join`, `GUILD_MEMBER_ADD` or `guild_member_add`: the short name, or null. */
export function eventName(raw: string): EventName | null {
  const s = raw.trim();
  if (s in EVENTS) return s as EventName;
  const upper = s.toUpperCase();
  return EVENT_NAMES.find((n) => EVENTS[n].dispatch === upper) ?? null;
}

export function eventOfDispatch(t: string): EventName | null {
  return EVENT_NAMES.find((n) => EVENTS[n].dispatch === t) ?? null;
}

export type Trigger =
  | { kind: "event"; event: EventName; channels: string[]; match?: string }
  | { kind: "cron"; cron: string };

/** The intents a trigger needs (cron: none). */
export function triggerIntents(t: Trigger): number {
  return t.kind === "event" ? EVENTS[t.event].intents : 0;
}

/** Names of the privileged intents in `bits`. */
export function intentNames(bits: number): string[] {
  return Object.entries(INTENT_NAMES)
    .filter(([bit]) => bits & Number(bit))
    .map(([, name]) => name!);
}

/**
 * Patterns are matched against what anyone types, on the daemon's thread: a
 * nested quantifier (`(a+)+`) could take forever on the right input, so those
 * are refused up front.
 */
export function compileMatch(pattern: string): RegExp {
  if (pattern.length > 200) throw new Error("--match is limited to 200 characters.");
  if (/\([^()]*[+*}][^()]*\)\s*[+*{]/.test(pattern) || /\\\d/.test(pattern)) {
    throw new Error("--match can't nest repeats (like (a+)+) or use backreferences: they can hang on the wrong text.");
  }
  try {
    return new RegExp(pattern, "i");
  } catch (err) {
    throw new Error(`--match is not a valid regular expression: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The longest text a --match is tested against. */
const MAX_MATCH_TEXT = 4_000;

type Json = Record<string, any>;

/** The facts of a dispatch an automation filters on. */
export interface EventFacts {
  guildId: string | null;
  channelId: string | null;
  /** Who did it (author, reactor, member). */
  userId: string | null;
  /** What --match tests: message text, or the reaction's emoji name. */
  text: string | null;
  /** A bot or webhook did it: never a trigger (no loops). */
  byBot: boolean;
  /**
   * A key for this occurrence, so the same dispatch delivered twice runs
   * nothing twice. It carries what varies per occurrence where Discord sends
   * it (an edit's timestamp, a join's time); keys expire after a minute.
   */
  key: string;
  /**
   * The key of the opposite event this one ends (a reaction's removal ends
   * its adding): forgotten, so reacting again fires again.
   */
  opposite?: string;
  /** The message it is about (edits, deletes, reactions): teacode's own changes are skipped. */
  messageId?: string;
}

export function eventFacts(event: EventName, d: Json, botUserId: string): EventFacts {
  const guildId: string | null = d.guild_id ?? null;
  switch (event) {
    case "member-join":
    case "member-leave":
      return {
        guildId,
        channelId: null,
        userId: d.user?.id ?? null,
        text: null,
        byBot: d.user?.id === botUserId,
        key: `${event}:${guildId}:${d.user?.id}:${event === "member-join" ? (d.joined_at ?? "") : ""}`,
        ...(event === "member-join" ? { opposite: `member-leave:${guildId}:${d.user?.id}:` } : {}),
      };
    case "message":
    case "message-edit":
      return {
        guildId,
        channelId: d.channel_id ?? null,
        userId: d.author?.id ?? null,
        text: typeof d.content === "string" ? d.content : null,
        // Ours, any other bot's, or a webhook's (ours mirror sessions): never a trigger.
        byBot: Boolean(d.webhook_id) || Boolean(d.author?.bot) || d.author?.id === botUserId,
        key: `${event}:${d.id}:${d.edited_timestamp ?? ""}`,
        ...(event === "message-edit" && d.id ? { messageId: String(d.id) } : {}),
      };
    case "message-delete":
      return {
        guildId,
        channelId: d.channel_id ?? null,
        userId: null,
        text: null,
        byBot: false,
        key: `${event}:${d.id}`,
        ...(d.id ? { messageId: String(d.id) } : {}),
      };
    case "reaction-add":
    case "reaction-remove": {
      // Discord sends nothing that varies per reaction: adding one again needs its removal in between, which forgets the add.
      const which = `${d.message_id}:${d.user_id}:${d.emoji?.id ?? d.emoji?.name}`;
      return {
        guildId,
        channelId: d.channel_id ?? null,
        userId: d.user_id ?? null,
        text: d.emoji?.name ?? null,
        byBot: d.user_id === botUserId || Boolean(d.member?.user?.bot),
        key: `${event}:${which}`,
        opposite: `${event === "reaction-add" ? "reaction-remove" : "reaction-add"}:${which}`,
        ...(d.message_id ? { messageId: String(d.message_id) } : {}),
      };
    }
    case "thread-create":
      return {
        guildId,
        channelId: d.parent_id ?? null,
        userId: d.owner_id ?? null,
        text: typeof d.name === "string" ? d.name : null,
        byBot: d.owner_id === botUserId,
        key: `${event}:${d.id}`,
      };
  }
}

/** Whether an event trigger fires for these facts (in its guild, channel and text). */
export function triggerMatches(t: Extract<Trigger, { kind: "event" }>, guildId: string, facts: EventFacts, regex?: RegExp | null): boolean {
  if (facts.byBot) return false;
  if (facts.guildId !== guildId) return false;
  if (t.channels.length > 0 && (!facts.channelId || !t.channels.includes(facts.channelId))) return false;
  if (t.match) {
    if (!regex || facts.text === null) return false;
    return regex.test(facts.text.slice(0, MAX_MATCH_TEXT));
  }
  return true;
}
