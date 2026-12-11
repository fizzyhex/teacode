// What a call's body adds to its permission check: the permissions a message's
// attachments, embeds and mentions need, the source channel of a forward, the
// permission bits a role or overwrite edit grants, and the roles and members
// a moderation call acts on (for Discord's role hierarchy). Pure: the proxy
// (index.ts) resolves the ids and compares.

import type { Classified } from "./classify.ts";
import type { PermissionName } from "./permissions.ts";

type Json = Record<string, unknown>;

const obj = (v: unknown): Json | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null);
const nonEmpty = (v: unknown): boolean => Array.isArray(v) && v.length > 0;
const bits = (v: unknown): bigint => {
  try {
    return typeof v === "string" || typeof v === "number" ? BigInt(v) : 0n;
  } catch {
    return 0n;
  }
};

const route = (c: Classified): string => (c.rule ? `${c.method} ${c.rule.route}` : "");

/** The message payloads inside a call's body (a send, an edit, a forum post's first message, a webhook post). */
export function messagePayloads(c: Classified, body: Json): Json[] {
  switch (route(c)) {
    case "POST /channels/:channel/messages":
    case "PATCH /channels/:channel/messages/:message":
    case "POST /webhooks/:webhook/:token":
      return [body];
    case "POST /channels/:channel/threads": {
      const m = obj(body.message);
      return m ? [m] : [];
    }
    default:
      return [];
  }
}

/** Channel permissions the body needs on top of the route's own. */
export function bodyPermissions(c: Classified, body: Json, hasFiles: boolean): PermissionName[] {
  const out = new Set<PermissionName>();
  const payloads = messagePayloads(c, body);
  for (const m of payloads) {
    if (nonEmpty(m.attachments)) out.add("AttachFiles");
    if (nonEmpty(m.embeds)) out.add("EmbedLinks");
  }
  if (hasFiles && payloads.length > 0) out.add("AttachFiles");
  // Writing overwrites is managing permissions, whatever route carries them.
  if (Array.isArray(body.permission_overwrites) && (route(c) === "POST /guilds/:guild/channels" || route(c) === "PATCH /channels/:channel")) {
    out.add("ManageRoles");
  }
  return [...out];
}

/**
 * A forward, or a reply that points into another channel: the channel its
 * content comes from (the prompter must be able to read it there).
 */
export function referencedChannel(c: Classified, body: Json): string | null {
  for (const m of messagePayloads(c, body)) {
    const ref = obj(m.message_reference);
    if (!ref) continue;
    const from = typeof ref.channel_id === "string" ? ref.channel_id : null;
    if (Number(ref.type) === 1) return from ?? c.channelId ?? null;
    if (from && from !== c.channelId) return from;
  }
  return null;
}

/**
 * The body with every message payload's `allowed_mentions` limited to users:
 * no @everyone, @here or role pings, whatever the text or the caller asked.
 */
export function withUserMentionsOnly(c: Classified, body: Json): Json {
  const payloads = new Set(messagePayloads(c, body));
  if (payloads.size === 0) return body;
  const limit = (m: Json): Json => {
    const given = obj(m.allowed_mentions) ?? {};
    const parse = Array.isArray(given.parse) ? given.parse.filter((p) => p === "users") : ["users"];
    const out: Json = { parse };
    // Explicit user lists can't be combined with parse "users".
    if (Array.isArray(given.users) && !parse.includes("users")) out.users = given.users;
    if (typeof given.replied_user === "boolean") out.replied_user = given.replied_user;
    return { ...m, allowed_mentions: out };
  };
  if (payloads.has(body)) return limit(body);
  const message = obj(body.message);
  return message ? { ...body, message: limit(message) } : body;
}

/**
 * The permission bits a call hands out: a role's permissions, or the allow
 * and deny of channel overwrites. The prompter must hold each of them (Discord's
 * rule), unless the guild owner or an administrator.
 */
export function grantedBits(c: Classified, body: Json): { bits: bigint; where: "guild" | "channel" } | null {
  switch (route(c)) {
    case "POST /guilds/:guild/roles":
    case "PATCH /guilds/:guild/roles/:role":
      return "permissions" in body ? { bits: bits(body.permissions), where: "guild" } : null;
    case "PUT /channels/:channel/permissions/:overwrite":
      return { bits: bits(body.allow) | bits(body.deny), where: "channel" };
    case "POST /guilds/:guild/channels":
    case "PATCH /channels/:channel": {
      if (!Array.isArray(body.permission_overwrites)) return null;
      let all = 0n;
      for (const o of body.permission_overwrites) all |= bits(obj(o)?.allow) | bits(obj(o)?.deny);
      return { bits: all, where: route(c) === "PATCH /channels/:channel" ? "channel" : "guild" };
    }
    default:
      return null;
  }
}

/** What a call does under Discord's role hierarchy: roles it touches, positions it sets, members it acts on. */
export interface HierarchyTargets {
  /** Roles it edits, deletes, gives or takes. */
  roles: string[];
  /** Positions it moves roles to. */
  positions: number[];
  /** Members it acts on (kick, ban, edit). */
  members: string[];
  /** A member edit's new role list: the change against their current roles is what's checked. */
  memberRoles?: { user: string; roles: string[] };
}

export function hierarchyTargets(c: Classified, body: Json, rawBody: unknown): HierarchyTargets | null {
  const p = c.params;
  const t: HierarchyTargets = { roles: [], positions: [], members: [] };
  switch (route(c)) {
    case "PATCH /guilds/:guild/roles/:role":
      t.roles.push(p.role!);
      if (typeof body.position === "number") t.positions.push(body.position);
      return t;
    case "DELETE /guilds/:guild/roles/:role":
    case "PUT /guilds/:guild/members/:user/roles/:role":
    case "DELETE /guilds/:guild/members/:user/roles/:role":
      t.roles.push(p.role!);
      return t;
    case "PATCH /guilds/:guild/roles":
      for (const o of Array.isArray(rawBody) ? rawBody : []) {
        const r = obj(o);
        if (typeof r?.id === "string") t.roles.push(r.id);
        if (typeof r?.position === "number") t.positions.push(r.position);
      }
      return t;
    case "PATCH /guilds/:guild/members/:user": {
      // Mute, deafen and move follow permissions alone; nick, roles and timeout follow rank.
      if (["nick", "roles", "communication_disabled_until", "flags"].some((k) => k in body)) t.members.push(p.user!);
      if (Array.isArray(body.roles)) t.memberRoles = { user: p.user!, roles: body.roles.map(String) };
      return t;
    }
    case "DELETE /guilds/:guild/members/:user":
    case "PUT /guilds/:guild/bans/:user":
      t.members.push(p.user!);
      return t;
    case "POST /guilds/:guild/bulk-ban":
      if (Array.isArray(body.user_ids)) t.members.push(...body.user_ids.map(String));
      return t;
    default:
      return null;
  }
}

/** Drop webhook tokens (and the URLs that embed them) from a response. */
export function withoutWebhookTokens(data: unknown): unknown {
  const scrub = (v: unknown): unknown => {
    const o = obj(v);
    if (!o) return v;
    const { token: _t, url, ...rest } = o;
    return typeof url === "string" && /\/webhooks\//.test(url) ? rest : { ...rest, ...(url !== undefined ? { url } : {}) };
  };
  return Array.isArray(data) ? data.map(scrub) : scrub(data);
}
