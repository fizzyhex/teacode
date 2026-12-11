// Discord bookkeeping in `<home>/discord.db`: which session a channel, thread or DM
// talks to, which Discord message belongs to which session (so replies route), and
// who besides the owner may talk to the bot.

import { Database } from "bun:sqlite";
import type { AccessLevel } from "@teacode/protocol";

export type ScopeKind = "channel" | "thread" | "dm";
export type MessageRole = "trigger" | "answer" | "status";

export interface ScopeRow {
  scopeId: string;
  kind: ScopeKind;
  guildId: string | null;
  sessionId: string;
}

export interface MessageRow {
  messageId: string;
  channelId: string;
  sessionId: string;
  role: MessageRole;
  turnId: string | null;
  userId: string | null;
}

/** A user grant with this guild id applies in every server and in DMs. */
export const ANY_GUILD = "*";

/** Each entry moves the schema one version on (PRAGMA user_version); never edit a shipped one. */
const MIGRATIONS: string[] = [
  `CREATE TABLE scopes (
     scope_id   TEXT PRIMARY KEY,
     kind       TEXT NOT NULL,
     guild_id   TEXT,
     session_id TEXT NOT NULL,
     created_at TEXT NOT NULL
   );
   CREATE INDEX scopes_session ON scopes(session_id);
   CREATE TABLE messages (
     message_id TEXT PRIMARY KEY,
     channel_id TEXT NOT NULL,
     session_id TEXT NOT NULL,
     role       TEXT NOT NULL,
     turn_id    TEXT,
     user_id    TEXT,
     created_at TEXT NOT NULL
   );
   CREATE INDEX messages_session ON messages(session_id);
   CREATE TABLE access (
     guild_id   TEXT NOT NULL,
     kind       TEXT NOT NULL,
     subject_id TEXT NOT NULL,
     level      TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (guild_id, kind, subject_id)
   );`,
];

const RANK: Record<AccessLevel, number> = { view: 0, chat: 1, drive: 2 };

export class DiscordStore {
  private readonly db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.migrate();
  }

  private migrate(): void {
    const { user_version: version } = this.db.query("PRAGMA user_version").get() as { user_version: number };
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.db.transaction(() => {
        this.db.exec(MIGRATIONS[v]!);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      })();
    }
  }

  close(): void {
    this.db.close();
  }

  // --- scopes ---------------------------------------------------------------

  scope(scopeId: string): ScopeRow | null {
    const row = this.db
      .query("SELECT scope_id, kind, guild_id, session_id FROM scopes WHERE scope_id = ?")
      .get(scopeId) as { scope_id: string; kind: ScopeKind; guild_id: string | null; session_id: string } | null;
    return row ? { scopeId: row.scope_id, kind: row.kind, guildId: row.guild_id, sessionId: row.session_id } : null;
  }

  /** Every channel, thread or DM bound to the session (normally one). */
  scopesOf(sessionId: string): ScopeRow[] {
    const rows = this.db
      .query("SELECT scope_id, kind, guild_id, session_id FROM scopes WHERE session_id = ? ORDER BY created_at")
      .all(sessionId) as { scope_id: string; kind: ScopeKind; guild_id: string | null; session_id: string }[];
    return rows.map((r) => ({ scopeId: r.scope_id, kind: r.kind, guildId: r.guild_id, sessionId: r.session_id }));
  }

  bindScope(row: ScopeRow): void {
    this.db
      .query(
        `INSERT INTO scopes (scope_id, kind, guild_id, session_id, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(scope_id) DO UPDATE SET kind = excluded.kind, guild_id = excluded.guild_id, session_id = excluded.session_id`,
      )
      .run(row.scopeId, row.kind, row.guildId, row.sessionId, new Date().toISOString());
  }

  dropSession(sessionId: string): void {
    this.db.query("DELETE FROM scopes WHERE session_id = ?").run(sessionId);
    this.db.query("DELETE FROM messages WHERE session_id = ?").run(sessionId);
  }

  // --- messages -------------------------------------------------------------

  recordMessage(row: MessageRow): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO messages (message_id, channel_id, session_id, role, turn_id, user_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.messageId, row.channelId, row.sessionId, row.role, row.turnId, row.userId, new Date().toISOString());
  }

  message(messageId: string): MessageRow | null {
    const row = this.db
      .query("SELECT message_id, channel_id, session_id, role, turn_id, user_id FROM messages WHERE message_id = ?")
      .get(messageId) as {
      message_id: string;
      channel_id: string;
      session_id: string;
      role: MessageRole;
      turn_id: string | null;
      user_id: string | null;
    } | null;
    return row
      ? {
          messageId: row.message_id,
          channelId: row.channel_id,
          sessionId: row.session_id,
          role: row.role,
          turnId: row.turn_id,
          userId: row.user_id,
        }
      : null;
  }

  // --- access ---------------------------------------------------------------

  /** Grant (or with `level` null, revoke) a user's or role's access in a guild. Filled by P3's commands. */
  setAccess(guildId: string, kind: "user" | "role", subjectId: string, level: AccessLevel | null): void {
    if (level === null) {
      this.db.query("DELETE FROM access WHERE guild_id = ? AND kind = ? AND subject_id = ?").run(guildId, kind, subjectId);
      return;
    }
    this.db
      .query(
        `INSERT INTO access (guild_id, kind, subject_id, level, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(guild_id, kind, subject_id) DO UPDATE SET level = excluded.level`,
      )
      .run(guildId, kind, subjectId, level, new Date().toISOString());
  }

  /**
   * The highest level a user has: their own rows (in this guild, or any guild) and,
   * in a guild, rows for any of their roles there. Null: no access at all.
   */
  accessLevel(guildId: string | null, userId: string, roleIds: readonly string[] = []): AccessLevel | null {
    const guilds = guildId ? [guildId, ANY_GUILD] : [ANY_GUILD];
    const rows = this.db
      .query(
        `SELECT level FROM access WHERE kind = 'user' AND subject_id = ? AND guild_id IN (${guilds.map(() => "?").join(",")})`,
      )
      .all(userId, ...guilds) as { level: AccessLevel }[];
    if (guildId && roleIds.length > 0) {
      rows.push(
        ...(this.db
          .query(
            `SELECT level FROM access WHERE kind = 'role' AND guild_id = ? AND subject_id IN (${roleIds.map(() => "?").join(",")})`,
          )
          .all(guildId, ...roleIds) as { level: AccessLevel }[]),
      );
    }
    let best: AccessLevel | null = null;
    for (const { level } of rows) if (RANK[level] !== undefined && (best === null || RANK[level] > RANK[best])) best = level;
    return best;
  }
}
