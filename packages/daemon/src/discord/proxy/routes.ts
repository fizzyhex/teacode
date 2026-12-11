// The Discord routes the proxy knows: what each call is (a read here, a read
// elsewhere, an additive or a destructive change), the permissions it needs,
// and how a card names it. Templates follow discord-api-types' `Routes`
// (`:name` segments); paths are relative to /api/v10. A route not listed here
// still works, but fails safe: an unknown GET reads elsewhere and an unknown
// change counts as destructive, and both need Administrator in the server
// (outside one, the teacode owner's turn; see classify.ts).

import type { PermissionName } from "./permissions.ts";

export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type RuleKind = "read" | "additive" | "destructive";

/**
 * Where a read's content lives:
 *  - self: the bot's own data (always read-here);
 *  - structure: a guild's channels, roles, emoji (read-here: the shape of the server, not what people said);
 *  - channel: messages and members of one channel (read-here only in this conversation's channel);
 *  - elsewhere: members, profiles, audit logs, bans (always read-elsewhere).
 */
export type ReadScope = "self" | "structure" | "channel" | "elsewhere";

export interface DescribeContext {
  params: Record<string, string>;
  body: Record<string, unknown>;
  /** "Catppuccin", or "server 123". */
  guild: string;
  /** "#general", or "channel 123". */
  channel: string;
  role(id: string | undefined): string;
}

export interface RouteRule {
  method: Method;
  route: string;
  kind: RuleKind;
  scope?: ReadScope;
  /** What both the prompter and the bot need (in the channel when the route names one, else the guild). */
  perms?: PermissionName[];
  /** In this conversation's own channel, needs no card: posting, editing and reacting is what teacode does anyway. */
  hereFree?: boolean;
  /** Only in the teacode owner's turns (the bot's own profile, commands, leaving a server, its DMs). */
  ownerOnly?: boolean;
  /** Overrides whether the response is marked untrusted (default: every read but the bot's own data). */
  untrusted?: boolean;
  what(c: DescribeContext): string;
}

const q = (v: unknown, fallback: string): string => (typeof v === "string" && v.trim() ? `“${v.trim().slice(0, 60)}”` : fallback);
/** `“name” ` with its trailing space, or nothing. */
const nm = (v: unknown): string => (typeof v === "string" && v.trim() ? `${q(v, "")} ` : "");
const user = (id: string | undefined) => (id === "@me" ? "teacode" : `user ${id}`);

const r = (
  method: Method,
  route: string,
  kind: RuleKind,
  what: RouteRule["what"],
  extra: Partial<Pick<RouteRule, "scope" | "perms" | "hereFree" | "ownerOnly" | "untrusted">> = {},
): RouteRule => ({ method, route, kind, what, ...extra });

const read = (
  route: string,
  scope: ReadScope,
  what: RouteRule["what"],
  perms?: PermissionName[],
  extra: Partial<Pick<RouteRule, "ownerOnly" | "untrusted">> = {},
): RouteRule => r("GET", route, "read", what, { scope, ...(perms ? { perms } : {}), ...extra });

export const ROUTES: RouteRule[] = [
  // --- the bot's own data -----------------------------------------------------
  read("/users/@me", "self", () => "Read teacode's own profile"),
  // Server names are other people's words.
  read("/users/@me/guilds", "self", () => "List teacode's servers", undefined, { untrusted: true }),
  read("/users/@me/guilds/:guild/member", "self", (c) => `Read teacode's membership in ${c.guild}`),
  // The bot's DMs with everyone: not a guest's business.
  read("/users/@me/channels", "self", () => "List teacode's DMs", undefined, { ownerOnly: true, untrusted: true }),
  read("/oauth2/applications/@me", "self", () => "Read teacode's application"),
  read("/applications/@me", "self", () => "Read teacode's application"),
  read("/applications/:app/commands", "self", () => "List teacode's commands"),
  read("/applications/:app/guilds/:guild/commands", "self", (c) => `List teacode's commands in ${c.guild}`),
  read("/applications/:app/emojis", "self", () => "List teacode's emoji"),
  read("/gateway", "self", () => "Read the gateway URL"),
  read("/gateway/bot", "self", () => "Read the gateway URL"),
  read("/voice/regions", "self", () => "List voice regions"),
  read("/sticker-packs", "self", () => "List sticker packs"),
  read("/stickers/:sticker", "self", () => "Read a sticker"),

  // --- server structure ---------------------------------------------------------
  read("/guilds/:guild", "structure", (c) => `Read ${c.guild}`),
  read("/guilds/:guild/preview", "structure", (c) => `Preview ${c.guild}`),
  read("/guilds/:guild/channels", "structure", (c) => `List channels in ${c.guild}`),
  read("/guilds/:guild/roles", "structure", (c) => `List roles in ${c.guild}`),
  read("/guilds/:guild/roles/:role", "structure", (c) => `Read ${c.role(c.params.role)} in ${c.guild}`),
  read("/guilds/:guild/emojis", "structure", (c) => `List emoji in ${c.guild}`),
  read("/guilds/:guild/emojis/:emoji", "structure", (c) => `Read an emoji in ${c.guild}`),
  read("/guilds/:guild/stickers", "structure", (c) => `List stickers in ${c.guild}`),
  read("/guilds/:guild/threads/active", "structure", (c) => `List active threads in ${c.guild}`),
  read("/guilds/:guild/scheduled-events", "structure", (c) => `List events in ${c.guild}`),
  read("/guilds/:guild/invites", "structure", (c) => `List invites to ${c.guild}`, ["ManageGuild"]),
  read("/guilds/:guild/webhooks", "structure", (c) => `List webhooks in ${c.guild}`, ["ManageWebhooks"]),
  read("/channels/:channel", "structure", (c) => `Read ${c.channel}`, ["ViewChannel"]),
  read("/channels/:channel/invites", "structure", (c) => `List invites to ${c.channel}`, ["ManageChannels"]),
  read("/channels/:channel/webhooks", "structure", (c) => `List webhooks in ${c.channel}`, ["ManageWebhooks"]),
  read("/channels/:channel/threads/archived/public", "structure", (c) => `List archived threads in ${c.channel}`, ["ReadMessageHistory"]),
  read("/channels/:channel/threads/archived/private", "structure", (c) => `List private threads in ${c.channel}`, ["ReadMessageHistory", "ManageThreads"]),

  // --- what people said, in one channel ------------------------------------------
  read("/channels/:channel/messages", "channel", (c) => `Read messages in ${c.channel}`, ["ViewChannel", "ReadMessageHistory"]),
  read("/channels/:channel/messages/:message", "channel", (c) => `Read a message in ${c.channel}`, ["ViewChannel", "ReadMessageHistory"]),
  read("/channels/:channel/pins", "channel", (c) => `Read pins in ${c.channel}`, ["ViewChannel", "ReadMessageHistory"]),
  read("/channels/:channel/messages/pins", "channel", (c) => `Read pins in ${c.channel}`, ["ViewChannel", "ReadMessageHistory"]),
  read("/channels/:channel/messages/:message/reactions/:emoji", "channel", (c) => `List reactions on a message in ${c.channel}`, ["ViewChannel", "ReadMessageHistory"]),
  read("/channels/:channel/thread-members", "channel", (c) => `List members of ${c.channel}`, ["ViewChannel"]),
  read("/channels/:channel/thread-members/:user", "channel", (c) => `Read a member of ${c.channel}`, ["ViewChannel"]),
  read("/channels/:channel/polls/:message/answers/:answer", "channel", (c) => `Read poll voters in ${c.channel}`, ["ViewChannel", "ReadMessageHistory"]),

  // --- people and history, anywhere ------------------------------------------------
  read("/users/:user", "elsewhere", (c) => `Read the profile of ${user(c.params.user)}`),
  read("/guilds/:guild/members", "elsewhere", (c) => `List members of ${c.guild}`),
  read("/guilds/:guild/members/search", "elsewhere", (c) => `Search members of ${c.guild}`),
  read("/guilds/:guild/members/:user", "elsewhere", (c) => `Read ${user(c.params.user)} in ${c.guild}`),
  read("/guilds/:guild/audit-logs", "elsewhere", (c) => `Read the audit log of ${c.guild}`, ["ViewAuditLog"]),
  read("/guilds/:guild/bans", "elsewhere", (c) => `List bans in ${c.guild}`, ["BanMembers"]),
  read("/guilds/:guild/bans/:user", "elsewhere", (c) => `Read the ban of ${user(c.params.user)} in ${c.guild}`, ["BanMembers"]),
  read("/guilds/:guild/scheduled-events/:event/users", "elsewhere", (c) => `List who is going to an event in ${c.guild}`),
  read("/invites/:code", "elsewhere", (c) => `Read invite ${c.params.code}`),
  read("/webhooks/:webhook", "elsewhere", () => "Read a webhook", ["ManageWebhooks"]),

  // --- additive: create and change ---------------------------------------------------
  r("POST", "/channels/:channel/messages", "additive", (c) => `Send a message in ${c.channel}`, { perms: ["ViewChannel", "SendMessages"], hereFree: true }),
  r("PATCH", "/channels/:channel/messages/:message", "additive", (c) => `Edit teacode's message in ${c.channel}`, { perms: ["ViewChannel"], hereFree: true }),
  r("POST", "/channels/:channel/typing", "additive", (c) => `Type in ${c.channel}`, { perms: ["ViewChannel", "SendMessages"], hereFree: true }),
  r("PUT", "/channels/:channel/messages/:message/reactions/:emoji/@me", "additive", (c) => `React ${decodeURIComponent(c.params.emoji ?? "")} in ${c.channel}`, { perms: ["ViewChannel", "ReadMessageHistory", "AddReactions"], hereFree: true }),
  r("DELETE", "/channels/:channel/messages/:message/reactions/:emoji/@me", "additive", (c) => `Remove teacode's reaction in ${c.channel}`, { perms: ["ViewChannel"], hereFree: true }),
  r("POST", "/channels/:channel/messages/:message/crosspost", "additive", (c) => `Publish a message in ${c.channel}`, { perms: ["ViewChannel", "SendMessages"] }),
  r("POST", "/channels/:channel/threads", "additive", (c) => `Create thread ${nm(c.body.name)}in ${c.channel}`, { perms: ["ViewChannel", "CreatePublicThreads"] }),
  r("POST", "/channels/:channel/messages/:message/threads", "additive", (c) => `Create thread ${nm(c.body.name)}in ${c.channel}`, { perms: ["ViewChannel", "CreatePublicThreads"] }),
  r("PUT", "/channels/:channel/thread-members/@me", "additive", (c) => `Join ${c.channel}`, { perms: ["ViewChannel"] }),
  r("PUT", "/channels/:channel/thread-members/:user", "additive", (c) => `Add ${user(c.params.user)} to ${c.channel}`, { perms: ["ViewChannel", "SendMessagesInThreads"] }),
  r("POST", "/channels/:channel/invites", "additive", (c) => `Create an invite to ${c.channel}`, { perms: ["CreateInstantInvite"] }),
  r("PUT", "/channels/:channel/pins/:message", "additive", (c) => `Pin a message in ${c.channel}`, { perms: ["ViewChannel", "ManageMessages"] }),
  r("PUT", "/channels/:channel/messages/pins/:message", "additive", (c) => `Pin a message in ${c.channel}`, { perms: ["ViewChannel", "PinMessages"] }),
  r("POST", "/channels/:channel/webhooks", "additive", (c) => `Create webhook ${nm(c.body.name)}in ${c.channel}`, { perms: ["ManageWebhooks"] }),
  r("PATCH", "/channels/:channel", "additive", (c) => `Change ${c.channel}`, { perms: ["ViewChannel", "ManageChannels"] }),
  r("POST", "/guilds/:guild/channels", "additive", (c) => `Create channel ${nm(c.body.name)}in ${c.guild}`, { perms: ["ManageChannels"] }),
  r("PATCH", "/guilds/:guild/channels", "additive", (c) => `Reorder channels in ${c.guild}`, { perms: ["ManageChannels"] }),
  r("POST", "/guilds/:guild/roles", "additive", (c) => `Create role ${q(c.body.name, "“new role”")} in ${c.guild}`, { perms: ["ManageRoles"] }),
  r("PATCH", "/guilds/:guild/roles", "additive", (c) => `Reorder roles in ${c.guild}`, { perms: ["ManageRoles"] }),
  r("PATCH", "/guilds/:guild/roles/:role", "additive", (c) => `Change ${c.role(c.params.role)} in ${c.guild}`, { perms: ["ManageRoles"] }),
  r("PUT", "/guilds/:guild/members/:user/roles/:role", "additive", (c) => `Give ${user(c.params.user)} ${c.role(c.params.role)} in ${c.guild}`, { perms: ["ManageRoles"] }),
  r("PATCH", "/guilds/:guild/members/@me", "additive", (c) => `Change teacode's nickname in ${c.guild}`, { perms: ["ChangeNickname"] }),
  r("POST", "/guilds/:guild/emojis", "additive", (c) => `Add emoji ${nm(c.body.name)}to ${c.guild}`, { perms: ["CreateGuildExpressions"] }),
  r("PATCH", "/guilds/:guild/emojis/:emoji", "additive", (c) => `Change an emoji in ${c.guild}`, { perms: ["ManageGuildExpressions"] }),
  r("POST", "/guilds/:guild/scheduled-events", "additive", (c) => `Create event ${nm(c.body.name)}in ${c.guild}`, { perms: ["CreateEvents"] }),
  r("PATCH", "/guilds/:guild/scheduled-events/:event", "additive", (c) => `Change an event in ${c.guild}`, { perms: ["ManageEvents"] }),
  r("PATCH", "/guilds/:guild", "additive", (c) => `Change ${c.guild}'s settings`, { perms: ["ManageGuild"] }),
  r("POST", "/users/@me/channels", "additive", (c) => `Open a DM with ${user(String(c.body.recipient_id ?? "?"))}`),
  r("PATCH", "/webhooks/:webhook", "additive", () => "Change a webhook", { perms: ["ManageWebhooks"] }),
  // Resolved to its channel first: the owner's turns, or a prompter with Manage Webhooks there.
  r("POST", "/webhooks/:webhook/:token", "additive", () => "Post through a webhook", { perms: ["ManageWebhooks"] }),

  // --- destructive: delete, remove, moderate ------------------------------------------
  r("DELETE", "/channels/:channel/messages/:message", "destructive", (c) => `Delete a message in ${c.channel}`, { perms: ["ViewChannel", "ManageMessages"] }),
  r("POST", "/channels/:channel/messages/bulk-delete", "destructive", (c) => `Delete ${Array.isArray(c.body.messages) ? c.body.messages.length : "several"} messages in ${c.channel}`, { perms: ["ViewChannel", "ManageMessages"] }),
  r("DELETE", "/channels/:channel/messages/:message/reactions", "destructive", (c) => `Clear reactions on a message in ${c.channel}`, { perms: ["ViewChannel", "ManageMessages"] }),
  r("DELETE", "/channels/:channel/messages/:message/reactions/:emoji", "destructive", (c) => `Clear ${decodeURIComponent(c.params.emoji ?? "")} reactions in ${c.channel}`, { perms: ["ViewChannel", "ManageMessages"] }),
  r("DELETE", "/channels/:channel/messages/:message/reactions/:emoji/:user", "destructive", (c) => `Remove ${user(c.params.user)}'s reaction in ${c.channel}`, { perms: ["ViewChannel", "ManageMessages"] }),
  r("DELETE", "/channels/:channel/pins/:message", "destructive", (c) => `Unpin a message in ${c.channel}`, { perms: ["ViewChannel", "ManageMessages"] }),
  r("DELETE", "/channels/:channel/messages/pins/:message", "destructive", (c) => `Unpin a message in ${c.channel}`, { perms: ["ViewChannel", "PinMessages"] }),
  r("DELETE", "/channels/:channel", "destructive", (c) => `Delete ${c.channel}`, { perms: ["ManageChannels"] }),
  r("PUT", "/channels/:channel/permissions/:overwrite", "destructive", (c) => `Change permissions in ${c.channel}`, { perms: ["ManageRoles"] }),
  r("DELETE", "/channels/:channel/permissions/:overwrite", "destructive", (c) => `Remove a permission overwrite in ${c.channel}`, { perms: ["ManageRoles"] }),
  r("DELETE", "/channels/:channel/thread-members/:user", "destructive", (c) => `Remove ${user(c.params.user)} from ${c.channel}`, { perms: ["ManageThreads"] }),
  r("DELETE", "/guilds/:guild/roles/:role", "destructive", (c) => `Delete ${c.role(c.params.role)} in ${c.guild}`, { perms: ["ManageRoles"] }),
  r("DELETE", "/guilds/:guild/members/:user/roles/:role", "destructive", (c) => `Take ${c.role(c.params.role)} from ${user(c.params.user)} in ${c.guild}`, { perms: ["ManageRoles"] }),
  r("PATCH", "/guilds/:guild/members/:user", "destructive", (c) => `Change ${user(c.params.user)} in ${c.guild}`, { perms: [] }),
  r("DELETE", "/guilds/:guild/members/:user", "destructive", (c) => `Kick ${user(c.params.user)} from ${c.guild}`, { perms: ["KickMembers"] }),
  r("PUT", "/guilds/:guild/bans/:user", "destructive", (c) => `Ban ${user(c.params.user)} from ${c.guild}`, { perms: ["BanMembers"] }),
  r("DELETE", "/guilds/:guild/bans/:user", "destructive", (c) => `Unban ${user(c.params.user)} in ${c.guild}`, { perms: ["BanMembers"] }),
  r("POST", "/guilds/:guild/bulk-ban", "destructive", (c) => `Ban ${Array.isArray(c.body.user_ids) ? c.body.user_ids.length : "several"} people from ${c.guild}`, { perms: ["BanMembers", "ManageGuild"] }),
  r("DELETE", "/guilds/:guild/emojis/:emoji", "destructive", (c) => `Delete an emoji in ${c.guild}`, { perms: ["ManageGuildExpressions"] }),
  r("DELETE", "/guilds/:guild/scheduled-events/:event", "destructive", (c) => `Delete an event in ${c.guild}`, { perms: ["ManageEvents"] }),
  r("DELETE", "/webhooks/:webhook", "destructive", () => "Delete a webhook", { perms: ["ManageWebhooks"] }),
  r("DELETE", "/invites/:code", "destructive", (c) => `Delete invite ${c.params.code}`, { perms: ["ManageChannels"] }),

  // --- the bot itself: owner turns only ---------------------------------------------------
  r("PATCH", "/users/@me", "destructive", () => "Change teacode's Discord profile", { ownerOnly: true }),
  r("DELETE", "/users/@me/guilds/:guild", "destructive", (c) => `Make teacode leave ${c.guild}`, { ownerOnly: true }),
  r("PATCH", "/applications/@me", "destructive", () => "Change teacode's application", { ownerOnly: true }),
];

/** The member-edit permissions follow its body: nick, roles, timeout, voice. */
export function memberEditPermissions(body: Record<string, unknown>): PermissionName[] {
  const out: PermissionName[] = [];
  if ("nick" in body) out.push("ManageNicknames");
  if ("roles" in body) out.push("ManageRoles");
  if ("communication_disabled_until" in body) out.push("ModerateMembers");
  if ("mute" in body) out.push("MuteMembers");
  if ("deaf" in body) out.push("DeafenMembers");
  if ("channel_id" in body) out.push("MoveMembers");
  if ("flags" in body) out.push("ModerateMembers");
  return out.length > 0 ? out : ["ManageGuild"];
}
