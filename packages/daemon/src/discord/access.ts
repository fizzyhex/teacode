// Who may talk to the bot. The Discord app's owner (or its team) is the teacode
// owner, and so is any user the owner marked `owner` (their other accounts).
// Everyone else needs a row in the access table (`/teacode access` fills it), for
// themselves or one of their roles, to be a friend: they talk to teacode as a
// guest, in the sandbox. `none` (or no row) is ignored.

import type { Author } from "@teacode/protocol";
import type { CommandLevel } from "@teacode/protocol/command-catalog";
import type { APIGuildMember, APIUser } from "discord-api-types/v10";
import type { DiscordStore } from "./store.ts";

export const DISCORD_AUTHOR_PREFIX = "discord:";

/** What a Discord user is to teacode: its owner, or a friend of the owner's. */
export type SpeakerLevel = "owner" | "friend";

export interface Speaker {
  author: Author;
  level: SpeakerLevel;
  /** Speaking on a coin pass (the owner's 🪙 on their picture): one prompt, spent when it's sent. */
  pass?: true;
}

/** How long a coin pass waits to be used. */
export const COIN_PASS_MS = 5 * 60_000;
/** How long a spent pass keeps its session open to its holder (the turn's cards, tc discord), at most. */
const SPENT_PASS_MS = 60 * 60_000;

interface CoinPass {
  guildId: string;
  /** Where the coin was given: their next message there is answered, mention or not. */
  channelId: string;
  expiresAt: number;
  /** The session its one prompt went to, and when. */
  spent?: { sessionId: string; at: number };
}

/** The command catalog's level a speaker meets: a friend may chat and drive. */
export function commandLevel(level: SpeakerLevel | null | undefined): CommandLevel | null {
  return level === "owner" ? "owner" : level === "friend" ? "drive" : null;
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
  /** Coin passes by Discord user id (in memory: a restart drops them). */
  private readonly passes = new Map<string, CoinPass>();

  constructor(
    private readonly store: DiscordStore,
    private readonly ownerIds: () => readonly string[],
    private readonly now: () => number = Date.now,
  ) {}

  /** The owner's 🪙: one prompt in this server, to be sent within COIN_PASS_MS. Replaces an unspent one. */
  grantPass(userId: string, guildId: string, channelId: string): void {
    const held = this.passes.get(userId);
    if (held?.spent && this.now() - held.spent.at < SPENT_PASS_MS) return;
    this.passes.set(userId, { guildId, channelId, expiresAt: this.now() + COIN_PASS_MS });
  }

  /** The channel an open pass was given in (their next message there needs no mention). */
  passChannel(userId: string): string | null {
    const pass = this.passes.get(userId);
    return pass && !pass.spent && pass.expiresAt > this.now() ? pass.channelId : null;
  }

  /** Whether the user holds an unspent, unexpired pass for this server. */
  private passOpen(userId: string, guildId: string | null): boolean {
    const pass = this.passes.get(userId);
    if (!pass || pass.spent) return false;
    if (pass.expiresAt <= this.now()) {
      this.passes.delete(userId);
      return false;
    }
    return pass.guildId === guildId;
  }

  /**
   * Spend the user's pass on a prompt to the session; false: none left (a second message raced
   * the first). `moving`: the spent prompt went on to another session (their sandboxed copy).
   */
  spendPass(userId: string, sessionId: string, moving = false): boolean {
    const pass = this.passes.get(userId);
    if (moving && pass?.spent) {
      pass.spent.sessionId = sessionId;
      return true;
    }
    if (!pass || pass.spent || pass.expiresAt <= this.now()) return false;
    pass.spent = { sessionId, at: this.now() };
    return true;
  }

  /** The session's turn finished: passes spent there are used up. */
  passTurnFinished(sessionId: string): void {
    for (const [userId, pass] of this.passes) if (pass.spent?.sessionId === sessionId) this.passes.delete(userId);
  }

  /** The prompt a pass bought is still running in this session. */
  private passIn(userId: string, sessionId: string): boolean {
    const spent = this.passes.get(userId)?.spent;
    return Boolean(spent && spent.sessionId === sessionId && this.now() - spent.at < SPENT_PASS_MS);
  }

  /** The Discord app's own owner (or team member): never changed from here. */
  ownsApp(userId: string): boolean {
    return this.ownerIds().includes(userId);
  }

  /** The app's owner, or a user the owner marked an owner. */
  isOwner(userId: string): boolean {
    return this.ownerIds().includes(userId) || this.store.isOwnerMarked(userId);
  }

  /**
   * The author a message from `user` is sent as, or null to ignore it. `pass`: a coin pass
   * counts (messages only; the caller spends it with spendPass when it sends the prompt).
   */
  speaker(user: UserLike, guildId: string | null, member?: MemberLike | null, opts?: { pass?: boolean }): Speaker | null {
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
    const author: Author = { id: `${DISCORD_AUTHOR_PREFIX}${user.id}`, kind: "guest", ...base };
    if (!level || level === "none") {
      return opts?.pass && this.passOpen(user.id, guildId) ? { author, level: "friend", pass: true } : null;
    }
    return { author, level: "friend" };
  }

  /** The user's level in a session: the best it has in any channel, thread or DM bound to it (or, for their own personal session, its channel). */
  levelIn(userId: string, sessionId: string, roles?: { guildId: string | null; roles: readonly string[] }): SpeakerLevel | null {
    if (this.isOwner(userId)) return "owner";
    // A coin pass's prompt: its holder counts as a friend there until the turn ends.
    let best: SpeakerLevel | null = this.passIn(userId, sessionId) ? "friend" : null;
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
      if (level === "friend") best = "friend";
    }
    return best;
  }

  /** `setAuthorAccessCheck` for `discord:<id>` authors. */
  canChat(authorId: string, sessionId: string): boolean {
    if (!authorId.startsWith(DISCORD_AUTHOR_PREFIX)) return false;
    return this.levelIn(authorId.slice(DISCORD_AUTHOR_PREFIX.length), sessionId) !== null;
  }
}
