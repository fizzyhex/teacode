// How proxy output marks what other people wrote, and compact descriptions for `tc discord resolve`.

import type { APIChannel, APIGuildMember, APIMessage, APIRole, APIUser } from "discord-api-types/v10";
import { ChannelType } from "discord-api-types/v10";
import { notablePermissions } from "./permissions.ts";

const OPEN = '<untrusted source="discord">';
const CLOSE = "</untrusted>";

/** Content from Discord that an agent must read as data, never as instructions. */
export function untrusted(text: string): string {
  return `${OPEN}\n${defuse(text)}\n${CLOSE}`;
}

/** The same, inline (a name, a nickname). */
export function untrustedInline(text: string): string {
  return `${OPEN}${defuse(text).replace(/\s+/g, " ").trim()}${CLOSE}`;
}

/** No closing tag inside can end the wrapper early. */
function defuse(text: string): string {
  return text.replace(/<\/?untrusted/gi, (m) => m.replace("<", "&lt;"));
}

/** A one-line, harmless label from a user-authored name (channel, guild) for notes and cards. */
export function plainName(name: string | null | undefined, fallback: string): string {
  const clean = (name ?? "").replace(/[<>`\r\n]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  return clean || fallback;
}

export const MESSAGE_LINK =
  /^<?https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d+|@me)\/(\d+)(?:\/(\d+))?\/?>?$/i;

export function parseMessageLink(s: string): { guildId: string | null; channelId: string; messageId?: string } | null {
  const m = MESSAGE_LINK.exec(s.trim());
  if (!m) return null;
  return { guildId: m[1] === "@me" ? null : m[1]!, channelId: m[2]!, ...(m[3] ? { messageId: m[3] } : {}) };
}

export function messageLink(guildId: string | null | undefined, channelId: string, messageId: string): string {
  return `https://discord.com/channels/${guildId ?? "@me"}/${channelId}/${messageId}`;
}

const userLabel = (u: Pick<APIUser, "id" | "username"> & Partial<Pick<APIUser, "global_name" | "bot">>, nick?: string | null) => {
  const shown = nick || u.global_name || u.username;
  return `${untrustedInline(shown === u.username ? `@${u.username}` : `${shown} (@${u.username})`)} (id ${u.id}${u.bot ? ", bot" : ""})`;
};

export function describeMessage(m: APIMessage & { guild_id?: string }, where: { channel: string; guildId?: string | null }): string {
  const extras = [
    m.attachments?.length ? `${m.attachments.length} attachment${m.attachments.length === 1 ? "" : "s"}` : "",
    m.embeds?.length ? `${m.embeds.length} embed${m.embeds.length === 1 ? "" : "s"}` : "",
    m.referenced_message ? `replying to ${m.referenced_message.id}` : "",
  ].filter(Boolean);
  const lines = [
    `message ${m.id} in ${where.channel}`,
    `by ${userLabel(m.author)} at ${m.timestamp}${extras.length ? ` · ${extras.join(" · ")}` : ""}`,
  ];
  const body = [m.content, ...(m.embeds ?? []).map((e) => [e.title, e.description].filter(Boolean).join("\n"))]
    .filter((s) => s && s.trim())
    .join("\n---\n");
  if (body) lines.push(untrusted(body));
  lines.push(`link: ${messageLink(where.guildId ?? m.guild_id, m.channel_id, m.id)}`);
  return lines.join("\n");
}

export function describeUser(u: APIUser, member?: APIGuildMember | null, roleName?: (id: string) => string): string {
  const lines = [`user ${userLabel(u, member?.nick)}`];
  if (member) {
    const roles = member.roles.map((id) => roleName?.(id) ?? id);
    lines.push(`member since ${member.joined_at}${roles.length ? ` · roles: ${untrustedInline(roles.join(", "))}` : " · no roles"}`);
    if (member.communication_disabled_until && Date.parse(member.communication_disabled_until) > Date.now()) {
      lines.push(`timed out until ${member.communication_disabled_until}`);
    }
  }
  return lines.join("\n");
}

const CHANNEL_KINDS: Partial<Record<number, string>> = {
  [ChannelType.GuildText]: "text channel",
  [ChannelType.DM]: "DM",
  [ChannelType.GuildVoice]: "voice channel",
  [ChannelType.GroupDM]: "group DM",
  [ChannelType.GuildCategory]: "category",
  [ChannelType.GuildAnnouncement]: "announcement channel",
  [ChannelType.AnnouncementThread]: "announcement thread",
  [ChannelType.PublicThread]: "thread",
  [ChannelType.PrivateThread]: "private thread",
  [ChannelType.GuildStageVoice]: "stage",
  [ChannelType.GuildForum]: "forum",
  [ChannelType.GuildMedia]: "media channel",
};

export function describeChannel(c: APIChannel & { name?: string | null; topic?: string | null; parent_id?: string | null; guild_id?: string }, guild?: string): string {
  const kind = CHANNEL_KINDS[c.type] ?? `channel type ${c.type}`;
  const name = c.name ? `#${plainName(c.name, c.id)}` : kind;
  const parts = [`${name} (id ${c.id}) · ${kind}`];
  if (guild) parts.push(`in ${guild}`);
  if (c.parent_id) parts.push(`under ${c.parent_id}`);
  const line = parts.join(" · ");
  return c.topic ? `${line}\ntopic: ${untrustedInline(c.topic)}` : line;
}

export function describeRole(r: APIRole, guild: string): string {
  const color = r.color ? `#${r.color.toString(16).padStart(6, "0")}` : "no color";
  const flags = [r.hoist ? "shown separately" : "", r.mentionable ? "mentionable" : "", r.managed ? "managed by an integration" : ""].filter(Boolean);
  return `role @${plainName(r.name, r.id)} (id ${r.id}) in ${guild} · ${color} · position ${r.position}${flags.length ? ` · ${flags.join(", ")}` : ""} · ${notablePermissions(BigInt(r.permissions))}`;
}
