// What someone may do in a channel or guild, computed the way Discord does:
// base permissions from @everyone and their roles, then the channel's
// @everyone, role and member overwrites, with the guild owner and Administrator
// short-circuits. The proxy asks for the prompter's and the bot's and lets a
// call through only when both have what it needs.

import { ChannelType, OverwriteType, PermissionFlagsBits, type APIChannel, type APIGuild, type APIGuildMember, type APIRole } from "discord-api-types/v10";

export type PermissionName = keyof typeof PermissionFlagsBits;

export const ALL_PERMISSIONS: bigint = Object.values(PermissionFlagsBits).reduce((a, b) => a | b, 0n);

const P = PermissionFlagsBits;

export interface OverwriteLike {
  id: string;
  type: OverwriteType | number;
  allow: string;
  deny: string;
}

export interface RoleLike {
  id: string;
  permissions: string;
}

/** Guild-level permissions: @everyone plus the member's roles; the owner and Administrator get all. */
export function basePermissions(opts: {
  guildId: string;
  ownerId: string;
  userId: string;
  memberRoles: readonly string[];
  roles: readonly RoleLike[];
}): bigint {
  if (opts.userId === opts.ownerId) return ALL_PERMISSIONS;
  const byId = new Map(opts.roles.map((r) => [r.id, BigInt(r.permissions)]));
  let perms = byId.get(opts.guildId) ?? 0n; // @everyone's role id is the guild id
  for (const id of opts.memberRoles) perms |= byId.get(id) ?? 0n;
  return perms & P.Administrator ? ALL_PERMISSIONS : perms;
}

/** Channel overwrites on top of base permissions, in Discord's order: @everyone, roles (together), the member. */
export function applyOverwrites(
  base: bigint,
  opts: { guildId: string; userId: string; memberRoles: readonly string[]; overwrites: readonly OverwriteLike[] },
): bigint {
  if (base & P.Administrator) return ALL_PERMISSIONS;
  let perms = base;
  const everyone = opts.overwrites.find((o) => o.id === opts.guildId && o.type === OverwriteType.Role);
  if (everyone) perms = (perms & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
  let allow = 0n;
  let deny = 0n;
  const mine = new Set(opts.memberRoles);
  for (const o of opts.overwrites) {
    if (o.type !== OverwriteType.Role || o.id === opts.guildId || !mine.has(o.id)) continue;
    allow |= BigInt(o.allow);
    deny |= BigInt(o.deny);
  }
  perms = (perms & ~deny) | allow;
  const member = opts.overwrites.find((o) => o.id === opts.userId && o.type === OverwriteType.Member);
  if (member) perms = (perms & ~BigInt(member.deny)) | BigInt(member.allow);
  // Without View Channel nothing else in the channel works.
  if (!(perms & P.ViewChannel)) return 0n;
  return perms;
}

/** A timed-out member keeps only reading (Discord's own rule), unless an administrator. */
export function applyTimeout(perms: bigint, until: string | null | undefined, now = Date.now()): bigint {
  if (!until || perms & P.Administrator || Date.parse(until) <= now) return perms;
  return perms & (P.ViewChannel | P.ReadMessageHistory);
}

export function has(perms: bigint, needed: readonly PermissionName[]): boolean {
  return needed.every((n) => (perms & P[n]) === P[n]);
}

export function missing(perms: bigint, needed: readonly PermissionName[]): PermissionName[] {
  return needed.filter((n) => (perms & P[n]) !== P[n]);
}

/** "Manage Roles" from "ManageRoles". */
export function humanPermission(name: PermissionName): string {
  if (name === "ManageGuild") return "Manage Server";
  if (name === "ManageGuildExpressions") return "Manage Expressions";
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/T T S/, "TTS").replace(/V A D/, "VAD");
}

/** One line on what stands out: "administrator", or "can manage roles, channels, messages; kick, ban". */
export function notablePermissions(perms: bigint): string {
  if (perms & P.Administrator) return "administrator";
  const manage: string[] = [];
  if (perms & P.ManageGuild) manage.push("server");
  if (perms & P.ManageRoles) manage.push("roles");
  if (perms & P.ManageChannels) manage.push("channels");
  if (perms & P.ManageMessages) manage.push("messages");
  if (perms & P.ManageThreads) manage.push("threads");
  if (perms & P.ManageWebhooks) manage.push("webhooks");
  if (perms & P.ManageGuildExpressions) manage.push("emoji");
  const mod: string[] = [];
  if (perms & P.KickMembers) mod.push("kick");
  if (perms & P.BanMembers) mod.push("ban");
  if (perms & P.ModerateMembers) mod.push("timeout");
  const parts = [manage.length ? `can manage ${manage.join(", ")}` : "", mod.join(", ")].filter(Boolean);
  if (parts.length) return parts.join("; ");
  return perms & P.SendMessages ? "can chat (no moderation)" : "read only";
}

export const isThread = (type: number): boolean =>
  type === ChannelType.PublicThread || type === ChannelType.PrivateThread || type === ChannelType.AnnouncementThread;

export const isDm = (type: number): boolean => type === ChannelType.DM || type === ChannelType.GroupDM;

/** The few REST reads the resolver needs (DiscordRest's client, or a stub in tests). */
export interface RestReader {
  get(route: `/${string}`): Promise<unknown>;
}

export type ChannelInfo = APIChannel & {
  guild_id?: string;
  parent_id?: string | null;
  permission_overwrites?: OverwriteLike[];
  recipients?: { id: string }[];
  name?: string | null;
};

interface Cached<T> {
  at: number;
  value: Promise<T>;
}

/** Discord reads behind a short TTL, so one turn's calls don't refetch the same member and roles. */
export class PermissionResolver {
  private readonly cache = new Map<string, Cached<unknown>>();

  constructor(
    private readonly rest: RestReader,
    private readonly ttlMs = 30_000,
    private readonly now: () => number = Date.now,
  ) {}

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.value as Promise<T>;
    const value = load();
    this.cache.set(key, { at: this.now(), value });
    // A failed read isn't remembered.
    value.catch(() => this.cache.delete(key));
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  channel(id: string): Promise<ChannelInfo> {
    return this.cached(`c:${id}`, () => this.rest.get(`/channels/${id}`) as Promise<ChannelInfo>);
  }

  guild(id: string): Promise<APIGuild> {
    return this.cached(`g:${id}`, () => this.rest.get(`/guilds/${id}`) as Promise<APIGuild>);
  }

  roles(guildId: string): Promise<APIRole[]> {
    return this.cached(`r:${guildId}`, () => this.rest.get(`/guilds/${guildId}/roles`) as Promise<APIRole[]>);
  }

  /** Null when they aren't in the guild. */
  member(guildId: string, userId: string): Promise<APIGuildMember | null> {
    return this.cached(`m:${guildId}:${userId}`, async () => {
      try {
        return (await this.rest.get(`/guilds/${guildId}/members/${userId}`)) as APIGuildMember;
      } catch (err) {
        if ((err as { status?: number }).status === 404) return null;
        throw err;
      }
    });
  }

  /** The user's permissions in the guild, or in a channel of it (a thread takes its parent's overwrites). 0n: not a member. */
  async permissions(userId: string, where: { guildId: string; channelId?: string }): Promise<bigint> {
    const st = await this.standing(userId, where.guildId);
    if (!st) return 0n;
    if (!where.channelId) return st.timedOut(st.base);
    let channel = await this.channel(where.channelId);
    if (isThread(channel.type) && channel.parent_id) channel = await this.channel(channel.parent_id);
    return st.inChannel(channel);
  }

  /**
   * Where a user stands in a guild: their guild permissions, their highest
   * role's position (Infinity for the guild owner, who outranks everyone) and
   * how they see a given channel. Null: not a member.
   */
  async standing(userId: string, guildId: string): Promise<Standing | null> {
    const [guild, roles, member] = await Promise.all([this.guild(guildId), this.roles(guildId), this.member(guildId, userId)]);
    const owner = userId === guild.owner_id;
    if (!member && !owner) return null;
    const memberRoles = member?.roles ?? [];
    const base = basePermissions({ guildId, ownerId: guild.owner_id, userId, memberRoles, roles });
    const until = member?.communication_disabled_until;
    const timedOut = (perms: bigint) => applyTimeout(perms, until, this.now());
    return {
      owner,
      base,
      highest: owner ? Infinity : highestPosition(roles, memberRoles, guildId),
      memberRoles,
      roles,
      ownerId: guild.owner_id,
      timedOut,
      inChannel: (channel) =>
        timedOut(applyOverwrites(base, { guildId, userId, memberRoles, overwrites: channel.permission_overwrites ?? [] })),
    };
  }
}

export interface Standing {
  /** The guild owner. */
  owner: boolean;
  ownerId: string;
  /** Guild-level permissions (no timeout applied). */
  base: bigint;
  /** Their highest role's position: they can only act on roles and members strictly below it. */
  highest: number;
  memberRoles: readonly string[];
  roles: readonly APIRole[];
  timedOut(perms: bigint): bigint;
  /** Their permissions in a channel (for a thread, pass its parent). */
  inChannel(channel: { permission_overwrites?: OverwriteLike[] }): bigint;
}

/** The highest position among a member's roles (@everyone, the guild id, is position 0). */
export function highestPosition(roles: readonly Pick<APIRole, "id" | "position">[], memberRoles: readonly string[], guildId?: string): number {
  const mine = new Set(memberRoles);
  let best = 0;
  for (const r of roles) if ((mine.has(r.id) || r.id === guildId) && r.position > best) best = r.position;
  return best;
}

/** The names of the permission bits set in `bits`. */
export function permissionNames(bits: bigint): PermissionName[] {
  return (Object.keys(P) as PermissionName[]).filter((n) => (bits & P[n]) === P[n] && P[n] !== 0n);
}
