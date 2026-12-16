import { mentionedDevices, type Author, type Mention, type UserMessage } from "@teacode/protocol";
import type { SessionLogEntry } from "./session-store.ts";

type UserEntry = Extract<SessionLogEntry, { type: "user" }>;

/** A user message with every later `message_state` change applied. */
export interface ResolvedUserMessage {
  entry: UserEntry;
  /** Where it sits in the log (send order). */
  index: number;
  text: string;
  mentions: Mention[];
  /** Absent for messages that were read when sent. */
  delivery?: "unread" | "queued" | "read";
  readAt?: string;
  retracted: boolean;
  /** Sent without follow-up: never starts or steers a turn. */
  noFollowUp: boolean;
  /** May only join a running turn: never starts one (outside a turn it's read as a note). */
  steerOnly: boolean;
}

/** Every user message in `entries`, keyed by id, in send order. */
export function resolveUserMessages(entries: SessionLogEntry[]): Map<string, ResolvedUserMessage> {
  const out = new Map<string, ResolvedUserMessage>();
  entries.forEach((e, index) => {
    if (e.type === "user") {
      out.set(e.id, {
        entry: e,
        index,
        text: e.text,
        mentions: e.mentions,
        delivery: e.delivery,
        retracted: false,
        noFollowUp: e.noFollowUp === true,
        steerOnly: e.steerOnly === true,
      });
      return;
    }
    if (e.type !== "message_state") return;
    const msg = out.get(e.messageId);
    if (!msg) return;
    if (e.change === "read") {
      msg.delivery = "read";
      msg.readAt = e.timestamp;
    } else if (e.change === "edit") {
      msg.text = e.text;
      msg.mentions = e.mentions;
    } else if (e.change === "steerOnly") {
      msg.steerOnly = true;
    } else if (e.change === "queued") {
      msg.delivery = "queued";
    } else if (e.change === "unqueued") {
      if (msg.delivery === "queued") msg.delivery = "unread";
    } else {
      msg.retracted = true;
    }
  });
  return out;
}

/**
 * A Discord friend (a guest of the bot, `discord:<id>`): outside the sandbox
 * they may only steer a running turn, never start one or route the session.
 */
export function isFriendAuthor(author: Author | undefined): boolean {
  return author?.kind === "guest" && author.id.startsWith("discord:");
}

/**
 * Which unread messages: all, only plain ones (steers, which may start or join
 * a turn), or only ones sent without follow-up (which never do). Outside a
 * turn (`inTurn` false) a steer-only message counts as one sent without
 * follow-up: it never starts a turn, and a turn's end hands it over as a note.
 */
export type UnreadScope = "all" | "followUp" | "noFollowUp";

/**
 * Messages waiting for the agent, oldest first. `friendsSteerOnly` (the session
 * isn't sandboxed now): every friend's message counts as steer-only, marked or not.
 */
export function unreadMessages(
  entries: SessionLogEntry[],
  scope: UnreadScope = "all",
  opts: { inTurn?: boolean; friendsSteerOnly?: boolean } = {},
): ResolvedUserMessage[] {
  const out: ResolvedUserMessage[] = [];
  for (const resolved of resolveUserMessages(entries).values()) {
    if (resolved.delivery !== "unread" || resolved.retracted) continue;
    const m =
      opts.friendsSteerOnly && !resolved.steerOnly && isFriendAuthor(resolved.entry.author)
        ? { ...resolved, steerOnly: true }
        : resolved;
    if (scope === "all" || (scope === "noFollowUp") === (m.noFollowUp || (m.steerOnly && !opts.inTurn))) out.push(m);
  }
  return out;
}

export function toUserMessage(m: ResolvedUserMessage): UserMessage {
  const e = m.entry;
  const devices = mentionedDevices(m.text);
  return {
    id: e.id,
    text: m.text,
    mentions: m.mentions,
    attachments: e.attachments,
    files: e.files,
    timestamp: e.timestamp,
    sender: e.sender,
    author: e.author,
    delivery: m.delivery,
    readAt: m.readAt,
    steered: e.steered,
    noFollowUp: m.noFollowUp || undefined,
    ...(devices.length > 0 ? { devices } : {}),
  };
}

/** The transcript: user messages in send order, retracted ones left out. */
export function transcriptMessages(entries: SessionLogEntry[]): UserMessage[] {
  return [...resolveUserMessages(entries).values()].filter((m) => !m.retracted).map(toUserMessage);
}

const REPLY_TOOLS = new Set(["user_send"]);

/**
 * What the agent did after a message was written: tools it ran (by name) and
 * how many times it replied. Read from the log entries after the message.
 */
export function activitySince(entries: SessionLogEntry[], fromIndex: number): { tools: string[]; replies: number } {
  const seenTools = new Set<string>();
  const tools: string[] = [];
  let replies = 0;
  for (let i = fromIndex + 1; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.type === "assistant") {
      if (e.text.trim()) replies += Math.max(1, e.sectionIds?.length ?? 0);
      replies += e.toolCalls?.filter((c) => c.name === "write").length ?? 0;
    } else if (e.type === "tool_state") {
      if (seenTools.has(e.tool.id)) continue;
      seenTools.add(e.tool.id);
      if (REPLY_TOOLS.has(e.tool.tool)) replies++;
      else tools.push(e.tool.tool);
    }
  }
  return { tools, replies };
}

/**
 * `Sent while you were working. Since then you ran 3 tools (bash ×2, edit) and replied once; ...`
 * Null when nothing happened in between.
 */
export function sinceThenNote(activity: { tools: string[]; replies: number }): string | null {
  const parts: string[] = [];
  if (activity.tools.length > 0) {
    const counts = new Map<string, number>();
    for (const t of activity.tools) counts.set(t, (counts.get(t) ?? 0) + 1);
    const names = [...counts].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(", ");
    const n = activity.tools.length;
    parts.push(`ran ${n} ${n === 1 ? "tool" : "tools"} (${names})`);
  }
  if (activity.replies > 0) {
    const r = activity.replies;
    parts.push(`replied ${r === 1 ? "once" : r === 2 ? "twice" : `${r} times`}`);
  }
  if (parts.length === 0) return null;
  return `Sent while you were working. Since then you ${parts.join(" and ")}; the user may not have seen those yet.`;
}
