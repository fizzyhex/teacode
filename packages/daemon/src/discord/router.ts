// Which session a Discord message goes to. First match wins:
//  (a) a reply to a message we know: that message's session; with the reply ping
//      off (the bot not in `mentions`) it is sent without follow-up;
//  (b) any message in a bound thread or DM;
//  (c) a server-channel message that mentions the bot: the author's sticky
//      personal session there (`/personal`, `/fork`), else the channel's shared
//      session (made on first use); a first DM likewise makes the DM's session;
//  (d) anything else is ignored (a reply to a `/paste` copy too).
// `/thread` moves a channel's shared session to the new thread, so the channel's
// next mention starts a fresh one. Slash commands and the "Reply" menu pick the
// same session through `routedSession` (commands/session-target.ts).

import type { GatewayMessageCreateDispatchData } from "discord-api-types/v10";
import type { DiscordStore, ScopeKind } from "./store.ts";

export type MessageRoute =
  | { kind: "session"; sessionId: string; noFollowUp: boolean }
  | { kind: "create"; scopeId: string; scopeKind: ScopeKind; guildId: string | null };

export function mentionsUser(msg: Pick<GatewayMessageCreateDispatchData, "mentions">, userId: string): boolean {
  return (msg.mentions ?? []).some((u) => u.id === userId);
}

export function routeMessage(
  msg: GatewayMessageCreateDispatchData,
  ctx: { botUserId: string; store: DiscordStore; /** Answer it as if it mentioned the bot (a coin pass's channel). */ addressed?: boolean },
): MessageRoute | null {
  const guildId = msg.guild_id ?? null;
  const ref = msg.message_reference;
  // A forward (type 1) is not a reply.
  if (ref?.message_id && (ref.type === undefined || ref.type === 0)) {
    const known = ctx.store.message(ref.message_id);
    // A `/paste` is a copy: replying to it starts nothing.
    if (known?.role === "paste") return null;
    if (known) return { kind: "session", sessionId: known.sessionId, noFollowUp: !mentionsUser(msg, ctx.botUserId) };
  }
  const scope = ctx.store.scope(msg.channel_id);
  if (scope && (scope.kind === "thread" || scope.kind === "dm")) {
    // A friend's sandboxed copy of a session that runs outside the sandbox stands in for it.
    const own = ctx.store.personal(msg.channel_id, msg.author.id);
    return { kind: "session", sessionId: own?.sticky ? own.sessionId : scope.sessionId, noFollowUp: false };
  }
  if (!guildId) return { kind: "create", scopeId: msg.channel_id, scopeKind: "dm", guildId: null };
  if (!ctx.addressed && !mentionsUser(msg, ctx.botUserId)) return null;
  const personal = ctx.store.personal(msg.channel_id, msg.author.id);
  if (personal?.sticky) return { kind: "session", sessionId: personal.sessionId, noFollowUp: false };
  if (scope) return { kind: "session", sessionId: scope.sessionId, noFollowUp: false };
  return { kind: "create", scopeId: msg.channel_id, scopeKind: "channel", guildId };
}

export interface MentionNames {
  role(id: string): string | undefined;
  channel(id: string): string | undefined;
}

/**
 * The text the agent reads: the leading bot mention dropped, and user, role and
 * channel mentions written as `@name` / `#name` where the names are known.
 */
export function cleanContent(
  msg: Pick<GatewayMessageCreateDispatchData, "content" | "mentions">,
  botUserId: string,
  names: MentionNames,
): string {
  const lead = new RegExp(`^\\s*<@!?${botUserId}>[\\s,:]*`);
  let text = msg.content.replace(lead, "");
  const users = new Map(
    (msg.mentions ?? []).map((u) => {
      const member = (u as { member?: { nick?: string | null } }).member;
      return [u.id, member?.nick || u.global_name || u.username] as const;
    }),
  );
  text = text.replace(/<@!?(\d+)>/g, (m, id: string) => (users.has(id) ? `@${users.get(id)}` : m));
  text = text.replace(/<@&(\d+)>/g, (m, id: string) => {
    const name = names.role(id);
    return name ? `@${name}` : m;
  });
  text = text.replace(/<#(\d+)>/g, (m, id: string) => {
    const name = names.channel(id);
    return name ? `#${name}` : m;
  });
  return text.trim();
}
