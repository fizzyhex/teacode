// Who may talk to the bot. The Discord app's owner (or its team) is the teacode
// owner; everyone else needs a row in the access table (P3's `/teacode access`
// fills it), for themselves or one of their roles. Anyone else is ignored.

import type { AccessLevel, Author } from "@teacode/protocol";
import type { APIGuildMember, APIUser } from "discord-api-types/v10";
import { levelAtLeast } from "../auth/authorization.ts";
import type { DiscordStore } from "./store.ts";

export const DISCORD_AUTHOR_PREFIX = "discord:";

export interface Speaker {
  author: Author;
  /** "owner", or the guest's level. */
  level: "owner" | AccessLevel;
}

type UserLike = Pick<APIUser, "id" | "username"> & Partial<Pick<APIUser, "global_name" | "avatar">>;
type MemberLike = Partial<Pick<APIGuildMember, "nick" | "roles">>;

export function displayName(user: UserLike, member?: MemberLike | null): string {
  return member?.nick || user.global_name || user.username;
}

export function avatarUrl(user: UserLike): string | undefined {
  return user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128` : undefined;
}

export class DiscordAccess {
  /** Each guest's roles per guild, as last seen on a message (role grants need them later, e.g. for `tc switch`). */
  private readonly roles = new Map<string, readonly string[]>();

  constructor(
    private readonly store: DiscordStore,
    private readonly ownerIds: () => readonly string[],
  ) {}

  isOwner(userId: string): boolean {
    return this.ownerIds().includes(userId);
  }

  /** The author a message from `user` is sent as, or null to ignore it. */
  speaker(user: UserLike, guildId: string | null, member?: MemberLike | null): Speaker | null {
    const base = {
      name: displayName(user, member),
      via: "discord" as const,
      discordId: user.id,
      ...(avatarUrl(user) ? { avatarUrl: avatarUrl(user) } : {}),
    };
    if (this.isOwner(user.id)) return { author: { id: "owner", kind: "owner", ...base }, level: "owner" };
    const roles = member?.roles ?? [];
    if (guildId) this.roles.set(`${guildId}:${user.id}`, roles);
    const level = this.store.accessLevel(guildId, user.id, roles);
    if (!level) return null;
    return { author: { id: `${DISCORD_AUTHOR_PREFIX}${user.id}`, kind: "guest", ...base }, level };
  }

  /** The guest's level in a session: the best it has in any channel, thread or DM bound to it (or, for their own personal session, its channel). */
  levelIn(userId: string, sessionId: string, roles?: { guildId: string | null; roles: readonly string[] }): AccessLevel | "owner" | null {
    if (this.isOwner(userId)) return "owner";
    let best: AccessLevel | null = null;
    // A personal session is bound to no scope: it counts as its channel's (for its own user only).
    const personal = this.store.personalOf(sessionId);
    const scopes: { guildId: string | null }[] = this.store.scopesOf(sessionId);
    if (personal?.userId === userId) scopes.push({ guildId: personal.guildId });
    for (const scope of scopes) {
      const r =
        roles && roles.guildId === scope.guildId
          ? roles.roles
          : scope.guildId
            ? (this.roles.get(`${scope.guildId}:${userId}`) ?? [])
            : [];
      const level = this.store.accessLevel(scope.guildId, userId, r);
      if (level && (!best || levelAtLeast(level, best))) best = level;
    }
    return best;
  }

  /** `setAuthorAccessCheck` for `discord:<id>` authors. */
  canChat(authorId: string, sessionId: string): boolean {
    if (!authorId.startsWith(DISCORD_AUTHOR_PREFIX)) return false;
    const level = this.levelIn(authorId.slice(DISCORD_AUTHOR_PREFIX.length), sessionId);
    return level === "owner" || (level !== null && levelAtLeast(level, "chat"));
  }
}
