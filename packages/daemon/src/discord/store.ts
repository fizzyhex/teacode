// Discord bookkeeping in `<home>/discord.db`: which session a channel, thread or DM
// talks to, which Discord message belongs to which session (so replies route), and
// who besides the owner may talk to the bot, each user's personal sessions, and
// a session's default model.

import { Database } from "bun:sqlite";
import type { Mention } from "@teacode/protocol";
import type { EmojiStore } from "./emoji/sync.ts";

export type ScopeKind = "channel" | "thread" | "dm";
/**
 * `paste`: a `/paste` copy, never routed to the session it came from.
 * `mirror`: a message sent from another client, posted here through our webhook (replies route like a trigger's).
 */
export type MessageRole = "trigger" | "answer" | "status" | "paste" | "mirror";

export interface ScopeRow {
  scopeId: string;
  kind: ScopeKind;
  guildId: string | null;
  sessionId: string;
}

/** A user's own session in a server channel; `sticky`: their mentions there go to it. */
export interface PersonalRow {
  scopeId: string;
  userId: string;
  guildId: string | null;
  sessionId: string;
  sticky: boolean;
  /** Its first answer carried the `-# @user's personal session` line. */
  announced: boolean;
}

/**
 * What a grant says. `owner`: full access (a user's own other accounts; global). `friend`:
 * may talk to teacode, in the sandbox. `none`: ignored, even where a role would make them a
 * friend (a user row beats their roles'). A role's `none` is just a revoke (no row).
 */
export type DiscordLevel = "owner" | "friend" | "none";

export interface AccessRow {
  guildId: string;
  kind: "user" | "role";
  subjectId: string;
  level: DiscordLevel;
}

export interface MessageRow {
  messageId: string;
  channelId: string;
  sessionId: string;
  role: MessageRole;
  turnId: string | null;
  userId: string | null;
  /** A status card's subject (`perm:<requestId>`, `ask:<askId>`, `bg`): cleaned up when it's gone. */
  ref?: string | null;
}

/** A Shared answer waiting for `/paste` (one per user, latest wins). */
export interface ClipboardRow {
  userId: string;
  messageId: string;
  sessionId: string;
  turnId: string | null;
  sectionIds: string[];
  /** Inline markdown (used by `/btw` copies, which have no session sections). */
  markdown?: string | null;
  createdAt: number;
}

/** A file a turn's agent posted to Discord itself (`tc discord send` / `upload`), so a paste of its answer carries it. */
export interface TurnFileRow {
  sessionId: string;
  turnId: string;
  channelId: string;
  guildId: string | null;
  messageId: string;
  attachmentId: string;
  filename: string;
  /** The CDN url when it was posted (signed: it expires; the message gives a fresh one). */
  url: string;
  size: number;
  contentType: string | null;
}

/** A `/paste` (or `/btw` "Share as Button") whose full response opens from its View Response button. */
export interface PasteRow {
  pasteId: string;
  sessionId: string;
  sectionIds: string[];
  userId: string;
  /** Inline markdown (used by `/btw`, which has no session sections). */
  markdown?: string | null;
}

/** A `/btw` side-question exchange, kept in discord.db so Follow Up, Details and Share survive daemon restarts. */
export interface BtwRow {
  btwId: string;
  sessionId: string | null;
  subagentId?: string | null;
  turnId?: string | null;
  toolCalls?: number;
  viewed?: boolean;
  answerVersion?: number;
  notedVersion?: number;
  channelId: string;
  guildId: string | null;
  userId: string;
  userName: string;
  question: string;
  answer: string;
  ephemeral: boolean;
  interactionToken: string | null;
  messageId: string | null;
  shared: boolean;
  createdAt: number;
}

/** The application-owned webhook mirroring uses in a channel (threads post through their parent's). */
export interface WebhookRow {
  channelId: string;
  webhookId: string;
  token: string;
}

/** A thread waiting on its start buttons (thread-choice.ts). */
export interface ThreadChoiceRow {
  threadId: string;
  /** The channel the thread came off (the thread itself when that isn't known). */
  channelId: string;
  sourceSessionId: string;
  creatorId: string;
  controlMessageId: string | null;
  /** What to do once picked (JSON; thread-choice.ts owns its shape). */
  pendingJson: string | null;
  createdAt: number;
}

/**
 * An answer's last Discord message as it was posted (`original`: its own body,
 * so a rewrite shown under it can be swapped or taken off), and which Fine Tune
 * record it shows (null: none now).
 */
export interface FineTuneShownRow {
  sessionId: string;
  turnId: string;
  channelId: string;
  messageId: string;
  original: FineTuneOriginal;
  recordId: string | null;
}

/** A posted message's body: `content` (a standard message) or Components V2, and its uploads to keep. */
export type FineTuneOriginal =
  | { v2: false; content: string }
  | { v2: true; components: unknown[]; attachmentIds: string[] };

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
  // P3: personal sessions in a channel, a session's default model, and small values (the command hash).
  `CREATE TABLE personal (
     scope_id   TEXT NOT NULL,
     user_id    TEXT NOT NULL,
     guild_id   TEXT,
     session_id TEXT NOT NULL,
     sticky     INTEGER NOT NULL DEFAULT 1,
     announced  INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL,
     PRIMARY KEY (scope_id, user_id)
   );
   CREATE INDEX personal_session ON personal(session_id);
   CREATE TABLE session_prefs (
     session_id TEXT PRIMARY KEY,
     mention    TEXT
   );
   CREATE TABLE kv (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );`,
  // P3b: application emoji, status cards' subjects, each answer's sections, Share's clipboard and pastes.
  `CREATE TABLE emojis (
     name TEXT PRIMARY KEY,
     id   TEXT NOT NULL,
     hash TEXT NOT NULL
   );
   ALTER TABLE messages ADD COLUMN ref TEXT;
   CREATE TABLE answer_sections (
     session_id  TEXT NOT NULL,
     turn_id     TEXT NOT NULL,
     section_ids TEXT NOT NULL,
     PRIMARY KEY (session_id, turn_id)
   );
   CREATE TABLE clipboard (
     user_id     TEXT PRIMARY KEY,
     message_id  TEXT NOT NULL,
     session_id  TEXT NOT NULL,
     turn_id     TEXT,
     section_ids TEXT NOT NULL,
     created_at  INTEGER NOT NULL
   );
   CREATE TABLE pastes (
     paste_id    TEXT PRIMARY KEY,
     session_id  TEXT NOT NULL,
     section_ids TEXT NOT NULL,
     user_id     TEXT NOT NULL,
     created_at  INTEGER NOT NULL
   );`,
  // P6b: the webhook each channel's mirrored messages go out through.
  `CREATE TABLE webhooks (
     channel_id TEXT PRIMARY KEY,
     webhook_id TEXT NOT NULL,
     token      TEXT NOT NULL,
     created_at TEXT NOT NULL
   );`,
  // S4: access is owner / friend / none. chat and drive grants become friend; view (read-only)
  // becomes none, never more: a user's own none row still beats a role's friend.
  `UPDATE access SET level = CASE level WHEN 'view' THEN 'none' ELSE 'friend' END WHERE level IN ('view', 'chat', 'drive');`,
  // Thread start buttons: a new thread off an earlier session waits on Continue / Fork / New session.
  `CREATE TABLE IF NOT EXISTS thread_choice (
     thread_id          TEXT PRIMARY KEY,
     channel_id         TEXT NOT NULL,
     source_session_id  TEXT NOT NULL,
     creator_id         TEXT NOT NULL,
     control_message_id TEXT,
     pending_json       TEXT,
     created_at         INTEGER NOT NULL
   );`,
  // Fine Tune: the rewrite an answer shows under its last message, and that message as it was posted.
  `CREATE TABLE IF NOT EXISTS finetune_shown (
     session_id    TEXT NOT NULL,
     turn_id       TEXT NOT NULL,
     channel_id    TEXT NOT NULL,
     message_id    TEXT NOT NULL,
     original_json TEXT NOT NULL,
     record_id     TEXT,
     PRIMARY KEY (session_id, turn_id)
   );`,
  // Share → /paste carries the files a turn's agent posted with \`tc discord\` beside its answer.
  `CREATE TABLE IF NOT EXISTS turn_files (
     session_id    TEXT NOT NULL,
     turn_id       TEXT NOT NULL,
     channel_id    TEXT NOT NULL,
     guild_id      TEXT,
     message_id    TEXT NOT NULL,
     attachment_id TEXT NOT NULL,
     filename      TEXT NOT NULL,
     url           TEXT NOT NULL,
     size          INTEGER NOT NULL,
     content_type  TEXT,
     created_at    INTEGER NOT NULL,
     PRIMARY KEY (message_id, attachment_id)
   );
   CREATE INDEX IF NOT EXISTS turn_files_turn ON turn_files (session_id, turn_id);`,
  // /btw side questions, plus inline markdown on clipboard & pastes so /btw can reuse Share → /paste.
  `CREATE TABLE IF NOT EXISTS btw (
     btw_id            TEXT PRIMARY KEY,
     session_id        TEXT,
     channel_id        TEXT NOT NULL,
     guild_id          TEXT,
     user_id           TEXT NOT NULL,
     user_name         TEXT NOT NULL,
     question          TEXT NOT NULL,
     answer            TEXT NOT NULL,
     ephemeral         INTEGER NOT NULL DEFAULT 1,
     interaction_token TEXT,
     message_id        TEXT,
     shared            INTEGER NOT NULL DEFAULT 0,
     created_at        INTEGER NOT NULL
   );
   ALTER TABLE clipboard ADD COLUMN markdown TEXT;
   ALTER TABLE pastes ADD COLUMN markdown TEXT;`,
  // /btw round 2: side-agent state (subagent_id, turn_id, tool counts, answer/noted versions) in an idempotent table.
  `CREATE TABLE IF NOT EXISTS btw_state (
     btw_id         TEXT PRIMARY KEY,
     subagent_id    TEXT,
     turn_id        TEXT,
     tool_calls     INTEGER NOT NULL DEFAULT 0,
     viewed         INTEGER NOT NULL DEFAULT 0,
     answer_version INTEGER NOT NULL DEFAULT 1,
     noted_version  INTEGER NOT NULL DEFAULT 0
   );`,
  // Which change of the default model a session's own model was picked under.
  `ALTER TABLE session_prefs ADD COLUMN since TEXT;`,
];

const parseIds = (raw: string): string[] => {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

interface PersonalDbRow {
  scope_id: string;
  user_id: string;
  guild_id: string | null;
  session_id: string;
  sticky: number;
  announced: number;
}

interface MessageDbRow {
  message_id: string;
  channel_id: string;
  session_id: string;
  role: MessageRole;
  turn_id: string | null;
  user_id: string | null;
  ref: string | null;
}

function messageRow(row: MessageDbRow): MessageRow {
  return {
    messageId: row.message_id,
    channelId: row.channel_id,
    sessionId: row.session_id,
    role: row.role,
    turnId: row.turn_id,
    userId: row.user_id,
    ref: row.ref,
  };
}

interface ThreadChoiceDbRow {
  thread_id: string;
  channel_id: string;
  source_session_id: string;
  creator_id: string;
  control_message_id: string | null;
  pending_json: string | null;
  created_at: number;
}

function threadChoiceRow(r: ThreadChoiceDbRow): ThreadChoiceRow {
  return {
    threadId: r.thread_id,
    channelId: r.channel_id,
    sourceSessionId: r.source_session_id,
    creatorId: r.creator_id,
    controlMessageId: r.control_message_id,
    pendingJson: r.pending_json,
    createdAt: r.created_at,
  };
}

function personalRow(r: PersonalDbRow): PersonalRow {
  return {
    scopeId: r.scope_id,
    userId: r.user_id,
    guildId: r.guild_id,
    sessionId: r.session_id,
    sticky: r.sticky === 1,
    announced: r.announced === 1,
  };
}

export class DiscordStore {
  private readonly db: Database;

  /** `picksSince`: when the default model last changed; models picked before that no longer count (SessionStore.picksSince). */
  constructor(
    path: string,
    private readonly picksSince: () => string | undefined = () => undefined,
  ) {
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
    this.db.query("DELETE FROM personal WHERE session_id = ?").run(sessionId);
    this.db.query("DELETE FROM session_prefs WHERE session_id = ?").run(sessionId);
    this.db.query("DELETE FROM answer_sections WHERE session_id = ?").run(sessionId);
    this.db.query("DELETE FROM finetune_shown WHERE session_id = ?").run(sessionId);
    this.db.query("DELETE FROM turn_files WHERE session_id = ?").run(sessionId);
    this.db.query("UPDATE btw SET session_id = NULL WHERE session_id = ?").run(sessionId);
  }

  /** The scope talks to no session (its next message makes a new one). */
  unbindScope(scopeId: string): void {
    this.db.query("DELETE FROM scopes WHERE scope_id = ?").run(scopeId);
  }

  /** `/thread`: the channel's session moves to the thread; the channel starts afresh at its next mention. */
  moveScope(fromId: string, to: { scopeId: string; kind: ScopeKind }): ScopeRow | null {
    const from = this.scope(fromId);
    if (!from) return null;
    this.db.transaction(() => {
      this.db.query("DELETE FROM scopes WHERE scope_id = ?").run(fromId);
      this.bindScope({ ...from, scopeId: to.scopeId, kind: to.kind });
    })();
    return { ...from, scopeId: to.scopeId, kind: to.kind };
  }

  // --- thread start buttons ---------------------------------------------------

  threadChoice(threadId: string): ThreadChoiceRow | null {
    const row = this.db
      .query(
        "SELECT thread_id, channel_id, source_session_id, creator_id, control_message_id, pending_json, created_at FROM thread_choice WHERE thread_id = ?",
      )
      .get(threadId) as ThreadChoiceDbRow | null;
    return row ? threadChoiceRow(row) : null;
  }

  threadChoices(): ThreadChoiceRow[] {
    const rows = this.db
      .query(
        "SELECT thread_id, channel_id, source_session_id, creator_id, control_message_id, pending_json, created_at FROM thread_choice ORDER BY created_at",
      )
      .all() as ThreadChoiceDbRow[];
    return rows.map(threadChoiceRow);
  }

  setThreadChoice(row: ThreadChoiceRow): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO thread_choice (thread_id, channel_id, source_session_id, creator_id, control_message_id, pending_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.threadId, row.channelId, row.sourceSessionId, row.creatorId, row.controlMessageId, row.pendingJson, row.createdAt);
  }

  /** The control message went up (only while the choice is still waiting). */
  setThreadChoiceMessage(threadId: string, messageId: string): void {
    this.db.query("UPDATE thread_choice SET control_message_id = ? WHERE thread_id = ?").run(messageId, threadId);
  }

  dropThreadChoice(threadId: string): void {
    this.db.query("DELETE FROM thread_choice WHERE thread_id = ?").run(threadId);
  }

  // --- personal sessions ------------------------------------------------------

  personal(scopeId: string, userId: string): PersonalRow | null {
    const row = this.db
      .query("SELECT scope_id, user_id, guild_id, session_id, sticky, announced FROM personal WHERE scope_id = ? AND user_id = ?")
      .get(scopeId, userId) as PersonalDbRow | null;
    return row ? personalRow(row) : null;
  }

  /** The personal row a session is, if it is one. */
  personalOf(sessionId: string): PersonalRow | null {
    const row = this.db
      .query("SELECT scope_id, user_id, guild_id, session_id, sticky, announced FROM personal WHERE session_id = ? LIMIT 1")
      .get(sessionId) as PersonalDbRow | null;
    return row ? personalRow(row) : null;
  }

  /** Every personal row a session is (normally one: a user's own session in one channel). */
  personalsOf(sessionId: string): PersonalRow[] {
    const rows = this.db
      .query("SELECT scope_id, user_id, guild_id, session_id, sticky, announced FROM personal WHERE session_id = ? ORDER BY created_at")
      .all(sessionId) as PersonalDbRow[];
    return rows.map(personalRow);
  }

  setPersonal(row: Omit<PersonalRow, "announced">): void {
    this.db
      .query(
        `INSERT INTO personal (scope_id, user_id, guild_id, session_id, sticky, announced, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)
         ON CONFLICT(scope_id, user_id) DO UPDATE SET guild_id = excluded.guild_id, sticky = excluded.sticky,
           announced = CASE WHEN personal.session_id = excluded.session_id THEN personal.announced ELSE 0 END,
           session_id = excluded.session_id`,
      )
      .run(row.scopeId, row.userId, row.guildId, row.sessionId, row.sticky ? 1 : 0, new Date().toISOString());
  }

  markAnnounced(sessionId: string): void {
    this.db.query("UPDATE personal SET announced = 1 WHERE session_id = ?").run(sessionId);
  }

  // --- per-session defaults -------------------------------------------------------

  /** The model `/session model` picked: sent with routed messages that don't name their own. */
  defaultMention(sessionId: string): Mention | null {
    const row = this.db.query("SELECT mention, since FROM session_prefs WHERE session_id = ?").get(sessionId) as {
      mention: string | null;
      since: string | null;
    } | null;
    if (!row?.mention) return null;
    const since = this.picksSince();
    if (since && row.since !== since) return null;
    try {
      return JSON.parse(row.mention) as Mention;
    } catch {
      return null;
    }
  }

  setDefaultMention(sessionId: string, mention: Mention | null): void {
    this.db
      .query(
        `INSERT INTO session_prefs (session_id, mention, since) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET mention = excluded.mention, since = excluded.since`,
      )
      .run(sessionId, mention ? JSON.stringify(mention) : null, this.picksSince() ?? null);
  }

  // --- small values -------------------------------------------------------------

  get(key: string): string | null {
    const row = this.db.query("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | null;
    return row?.value ?? null;
  }

  set(key: string, value: string): void {
    this.db.query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // --- where the bot isn't ------------------------------------------------------

  /**
   * Whether the bot is missing from a server (by its id) or a group DM (by the
   * channel's): only the user installed teacode there, as its interactions last said.
   */
  botAbsent(placeId: string): boolean {
    return this.get(`absent:${placeId}`) === "1";
  }

  setBotAbsent(placeId: string, absent: boolean): void {
    if (this.botAbsent(placeId) === absent) return;
    if (absent) this.set(`absent:${placeId}`, "1");
    else this.db.query("DELETE FROM kv WHERE key = ?").run(`absent:${placeId}`);
  }

  /** The bot isn't where this scope (or personal session) is. */
  scopeBotAbsent(scope: { scopeId: string; guildId: string | null }): boolean {
    return this.botAbsent(scope.guildId ?? scope.scopeId);
  }

  // --- messages -------------------------------------------------------------

  recordMessage(row: MessageRow): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO messages (message_id, channel_id, session_id, role, turn_id, user_id, ref, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.messageId, row.channelId, row.sessionId, row.role, row.turnId, row.userId, row.ref ?? null, new Date().toISOString());
  }

  /** The channel the session's latest Discord message came from, if any was recorded. */
  lastTriggerChannel(sessionId: string): string | null {
    const row = this.db
      .query("SELECT channel_id FROM messages WHERE session_id = ? AND role = 'trigger' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(sessionId) as { channel_id: string } | null;
    return row?.channel_id ?? null;
  }

  /**
   * Where a turn no Discord message started (a wake-up, a schedule, an automation,
   * a message typed in another app) posts for a session: the place it's bound to,
   * else the channel of its personal (or forked) session, the one most recently
   * prompted when several point at it, with that user's latest message there to
   * reply to (null: none recorded). Null: the session has no place in Discord.
   */
  homeOf(sessionId: string): { scopeId: string; guildId: string | null; kind: ScopeKind; replyTo: string | null } | null {
    const scope = this.scopesOf(sessionId)[0];
    if (scope) return { scopeId: scope.scopeId, guildId: scope.guildId, kind: scope.kind, replyTo: null };
    let best: { row: PersonalRow; trigger: { message_id: string; created_at: string } | null } | null = null;
    for (const row of this.personalsOf(sessionId)) {
      const trigger = this.db
        .query(
          `SELECT message_id, created_at FROM messages
           WHERE session_id = ? AND role = 'trigger' AND channel_id = ? AND user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(sessionId, row.scopeId, row.userId) as { message_id: string; created_at: string } | null;
      // The latest prompted wins; with none prompted, the latest made (rows come oldest first).
      if (!best || (trigger ? !best.trigger || trigger.created_at >= best.trigger.created_at : !best.trigger)) best = { row, trigger };
    }
    if (!best) return null;
    return { scopeId: best.row.scopeId, guildId: best.row.guildId, kind: "channel", replyTo: best.trigger?.message_id ?? null };
  }

  forgetMessage(messageId: string): void {
    this.db.query("DELETE FROM messages WHERE message_id = ?").run(messageId);
  }

  /** Status cards with a subject (approvals, asks, the background widget), oldest first. */
  statusCards(): MessageRow[] {
    const rows = this.db
      .query(
        "SELECT message_id, channel_id, session_id, role, turn_id, user_id, ref FROM messages WHERE role = 'status' AND ref IS NOT NULL ORDER BY created_at",
      )
      .all() as MessageDbRow[];
    return rows.map(messageRow);
  }

  message(messageId: string): MessageRow | null {
    const row = this.db
      .query("SELECT message_id, channel_id, session_id, role, turn_id, user_id, ref FROM messages WHERE message_id = ?")
      .get(messageId) as MessageDbRow | null;
    return row ? messageRow(row) : null;
  }

  // --- answers, Share and /paste ---------------------------------------------------

  /** The sections a turn's answer was rendered from (Share re-renders them). */
  setAnswerSections(sessionId: string, turnId: string, sectionIds: string[]): void {
    this.db
      .query(
        `INSERT INTO answer_sections (session_id, turn_id, section_ids) VALUES (?, ?, ?)
         ON CONFLICT(session_id, turn_id) DO UPDATE SET section_ids = excluded.section_ids`,
      )
      .run(sessionId, turnId, JSON.stringify(sectionIds));
  }

  answerSections(sessionId: string, turnId: string): string[] | null {
    const row = this.db
      .query("SELECT section_ids FROM answer_sections WHERE session_id = ? AND turn_id = ?")
      .get(sessionId, turnId) as { section_ids: string } | null;
    return row ? parseIds(row.section_ids) : null;
  }

  /** A turn's answer messages, in the order they were posted. */
  answerMessages(sessionId: string, turnId: string): MessageRow[] {
    const rows = this.db
      .query(
        `SELECT message_id, channel_id, session_id, role, turn_id, user_id, ref FROM messages
         WHERE session_id = ? AND turn_id = ? AND role = 'answer' ORDER BY rowid`,
      )
      .all(sessionId, turnId) as MessageDbRow[];
    return rows.map(messageRow);
  }

  fineTuneShown(sessionId: string, turnId: string): FineTuneShownRow | null {
    const r = this.db
      .query("SELECT session_id, turn_id, channel_id, message_id, original_json, record_id FROM finetune_shown WHERE session_id = ? AND turn_id = ?")
      .get(sessionId, turnId) as
      | { session_id: string; turn_id: string; channel_id: string; message_id: string; original_json: string; record_id: string | null }
      | null;
    if (!r) return null;
    let original: FineTuneOriginal;
    try {
      original = JSON.parse(r.original_json) as FineTuneOriginal;
    } catch {
      return null;
    }
    return { sessionId: r.session_id, turnId: r.turn_id, channelId: r.channel_id, messageId: r.message_id, original, recordId: r.record_id };
  }

  setFineTuneShown(row: FineTuneShownRow): void {
    this.db
      .query(
        `INSERT INTO finetune_shown (session_id, turn_id, channel_id, message_id, original_json, record_id) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id, turn_id) DO UPDATE SET channel_id = excluded.channel_id, message_id = excluded.message_id,
           original_json = excluded.original_json, record_id = excluded.record_id`,
      )
      .run(row.sessionId, row.turnId, row.channelId, row.messageId, JSON.stringify(row.original), row.recordId);
  }

  setClipboard(row: ClipboardRow): void {
    this.db
      .query(
        `INSERT INTO clipboard (user_id, message_id, session_id, turn_id, section_ids, markdown, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET message_id = excluded.message_id, session_id = excluded.session_id,
           turn_id = excluded.turn_id, section_ids = excluded.section_ids, markdown = excluded.markdown, created_at = excluded.created_at`,
      )
      .run(row.userId, row.messageId, row.sessionId, row.turnId, JSON.stringify(row.sectionIds), row.markdown ?? null, row.createdAt);
  }

  clipboard(userId: string): ClipboardRow | null {
    const row = this.db
      .query("SELECT user_id, message_id, session_id, turn_id, section_ids, markdown, created_at FROM clipboard WHERE user_id = ?")
      .get(userId) as {
      user_id: string;
      message_id: string;
      session_id: string;
      turn_id: string | null;
      section_ids: string;
      markdown: string | null;
      created_at: number;
    } | null;
    return row
      ? {
          userId: row.user_id,
          messageId: row.message_id,
          sessionId: row.session_id,
          turnId: row.turn_id,
          sectionIds: parseIds(row.section_ids),
          ...(row.markdown != null ? { markdown: row.markdown } : {}),
          createdAt: row.created_at,
        }
      : null;
  }

  clearClipboard(userId: string): void {
    this.db.query("DELETE FROM clipboard WHERE user_id = ?").run(userId);
  }

  // --- files a turn posted itself ------------------------------------------------------

  addTurnFile(row: TurnFileRow): void {
    this.db
      .query(
        `INSERT OR REPLACE INTO turn_files (session_id, turn_id, channel_id, guild_id, message_id, attachment_id, filename, url, size, content_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.sessionId, row.turnId, row.channelId, row.guildId, row.messageId, row.attachmentId, row.filename, row.url, row.size, row.contentType, Date.now());
  }

  /** The turn that posted `messageId` (a message of files it sent itself), or null. */
  turnFileMessage(messageId: string): { sessionId: string; turnId: string; channelId: string } | null {
    const row = this.db
      .query("SELECT session_id, turn_id, channel_id FROM turn_files WHERE message_id = ? LIMIT 1")
      .get(messageId) as { session_id: string; turn_id: string; channel_id: string } | null;
    return row ? { sessionId: row.session_id, turnId: row.turn_id, channelId: row.channel_id } : null;
  }

  /** The files a turn posted in a channel, in the order it posted them. */
  turnFiles(sessionId: string, turnId: string, channelId: string): TurnFileRow[] {
    const rows = this.db
      .query(
        `SELECT session_id, turn_id, channel_id, guild_id, message_id, attachment_id, filename, url, size, content_type FROM turn_files
         WHERE session_id = ? AND turn_id = ? AND channel_id = ? ORDER BY rowid`,
      )
      .all(sessionId, turnId, channelId) as {
      session_id: string;
      turn_id: string;
      channel_id: string;
      guild_id: string | null;
      message_id: string;
      attachment_id: string;
      filename: string;
      url: string;
      size: number;
      content_type: string | null;
    }[];
    return rows.map((r) => ({
      sessionId: r.session_id,
      turnId: r.turn_id,
      channelId: r.channel_id,
      guildId: r.guild_id,
      messageId: r.message_id,
      attachmentId: r.attachment_id,
      filename: r.filename,
      url: r.url,
      size: r.size,
      contentType: r.content_type,
    }));
  }

  /** A message the agent deleted takes its files with it. */
  dropTurnFiles(messageId: string): void {
    this.db.query("DELETE FROM turn_files WHERE message_id = ?").run(messageId);
  }

  addPaste(row: PasteRow): void {
    this.db
      .query("INSERT OR REPLACE INTO pastes (paste_id, session_id, section_ids, user_id, markdown, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(row.pasteId, row.sessionId, JSON.stringify(row.sectionIds), row.userId, row.markdown ?? null, Date.now());
  }

  paste(pasteId: string): PasteRow | null {
    const row = this.db
      .query("SELECT paste_id, session_id, section_ids, user_id, markdown FROM pastes WHERE paste_id = ?")
      .get(pasteId) as { paste_id: string; session_id: string; section_ids: string; user_id: string; markdown: string | null } | null;
    return row
      ? {
          pasteId: row.paste_id,
          sessionId: row.session_id,
          sectionIds: parseIds(row.section_ids),
          userId: row.user_id,
          ...(row.markdown != null ? { markdown: row.markdown } : {}),
        }
      : null;
  }

  // --- /btw side questions ----------------------------------------------------------

  addBtw(row: BtwRow): void {
    this.db.transaction(() => {
      this.db
        .query(
          `INSERT OR REPLACE INTO btw (
             btw_id, session_id, channel_id, guild_id, user_id, user_name,
             question, answer, ephemeral, interaction_token, message_id, shared, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.btwId,
          row.sessionId,
          row.channelId,
          row.guildId,
          row.userId,
          row.userName,
          row.question,
          row.answer,
          row.ephemeral ? 1 : 0,
          row.interactionToken,
          row.messageId,
          row.shared ? 1 : 0,
          row.createdAt,
        );
      this.db
        .query(
          `INSERT OR REPLACE INTO btw_state (
             btw_id, subagent_id, turn_id, tool_calls, viewed, answer_version, noted_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.btwId,
          row.subagentId ?? null,
          row.turnId ?? null,
          row.toolCalls ?? 0,
          row.viewed ? 1 : 0,
          row.answerVersion ?? 1,
          row.notedVersion ?? 0,
        );
    })();
  }

  btw(btwId: string): BtwRow | null {
    const r = this.db
      .query(
        `SELECT b.btw_id, b.session_id, b.channel_id, b.guild_id, b.user_id, b.user_name,
                b.question, b.answer, b.ephemeral, b.interaction_token, b.message_id, b.shared, b.created_at,
                s.subagent_id, s.turn_id, s.tool_calls, s.viewed, s.answer_version, s.noted_version
         FROM btw b LEFT JOIN btw_state s ON s.btw_id = b.btw_id
         WHERE b.btw_id = ?`,
      )
      .get(btwId) as {
      btw_id: string;
      session_id: string | null;
      channel_id: string;
      guild_id: string | null;
      user_id: string;
      user_name: string;
      question: string;
      answer: string;
      ephemeral: number;
      interaction_token: string | null;
      message_id: string | null;
      shared: number;
      created_at: number;
      subagent_id: string | null;
      turn_id: string | null;
      tool_calls: number | null;
      viewed: number | null;
      answer_version: number | null;
      noted_version: number | null;
    } | null;
    if (!r) return null;
    return {
      btwId: r.btw_id,
      sessionId: r.session_id,
      subagentId: r.subagent_id,
      turnId: r.turn_id,
      toolCalls: r.tool_calls ?? 0,
      viewed: r.viewed === 1,
      answerVersion: r.answer_version ?? 1,
      notedVersion: r.noted_version ?? 0,
      channelId: r.channel_id,
      guildId: r.guild_id,
      userId: r.user_id,
      userName: r.user_name,
      question: r.question,
      answer: r.answer,
      ephemeral: r.ephemeral === 1,
      interactionToken: r.interaction_token,
      messageId: r.message_id,
      shared: r.shared === 1,
      createdAt: r.created_at,
    };
  }

  updateBtwAnswer(
    btwId: string,
    answer: string,
    run?: { subagentId?: string | null; turnId?: string | null; toolCalls?: number; viewed?: boolean },
  ): void {
    this.db.transaction(() => {
      this.db.query("UPDATE btw SET answer = ? WHERE btw_id = ?").run(answer, btwId);
      const existing = this.db
        .query("SELECT subagent_id, turn_id, tool_calls, viewed, answer_version, noted_version FROM btw_state WHERE btw_id = ?")
        .get(btwId) as {
        subagent_id: string | null;
        turn_id: string | null;
        tool_calls: number;
        viewed: number;
        answer_version: number;
        noted_version: number;
      } | null;
      const nextVersion = (existing?.answer_version ?? 1) + 1;
      this.db
        .query(
          `INSERT INTO btw_state (btw_id, subagent_id, turn_id, tool_calls, viewed, answer_version, noted_version)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(btw_id) DO UPDATE SET
             subagent_id = excluded.subagent_id,
             turn_id = excluded.turn_id,
             tool_calls = excluded.tool_calls,
             viewed = excluded.viewed,
             answer_version = excluded.answer_version`,
        )
        .run(
          btwId,
          run?.subagentId ?? existing?.subagent_id ?? null,
          run?.turnId ?? existing?.turn_id ?? null,
          run?.toolCalls ?? existing?.tool_calls ?? 0,
          run?.viewed !== undefined ? (run.viewed ? 1 : 0) : (existing?.viewed ?? 0),
          nextVersion,
          existing?.noted_version ?? 0,
        );
    })();
  }

  markBtwShared(btwId: string, notedVersion?: number): void {
    this.db.transaction(() => {
      this.db.query("UPDATE btw SET shared = 1 WHERE btw_id = ?").run(btwId);
      if (notedVersion !== undefined) {
        this.db
          .query(
            `INSERT INTO btw_state (btw_id, noted_version) VALUES (?, ?)
             ON CONFLICT(btw_id) DO UPDATE SET noted_version = MAX(btw_state.noted_version, excluded.noted_version)`,
          )
          .run(btwId, notedVersion);
      }
    })();
  }

  setBtwMessage(btwId: string, messageId: string): void {
    this.db.query("UPDATE btw SET message_id = ? WHERE btw_id = ?").run(messageId, btwId);
  }

  // --- mirroring webhooks ------------------------------------------------------------

  webhook(channelId: string): WebhookRow | null {
    const row = this.db.query("SELECT channel_id, webhook_id, token FROM webhooks WHERE channel_id = ?").get(channelId) as {
      channel_id: string;
      webhook_id: string;
      token: string;
    } | null;
    return row ? { channelId: row.channel_id, webhookId: row.webhook_id, token: row.token } : null;
  }

  setWebhook(row: WebhookRow): void {
    this.db
      .query(
        `INSERT INTO webhooks (channel_id, webhook_id, token, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET webhook_id = excluded.webhook_id, token = excluded.token`,
      )
      .run(row.channelId, row.webhookId, row.token, new Date().toISOString());
  }

  dropWebhook(channelId: string): void {
    this.db.query("DELETE FROM webhooks WHERE channel_id = ?").run(channelId);
  }

  // --- application emoji ------------------------------------------------------------

  /** What syncEmojis keeps between runs, in this database. */
  emojiStore(): EmojiStore {
    return {
      get: (name) => {
        const row = this.db.query("SELECT id, hash FROM emojis WHERE name = ?").get(name) as { id: string; hash: string } | null;
        return row ? { id: row.id, hash: row.hash } : undefined;
      },
      set: (name, value) => {
        this.db
          .query("INSERT INTO emojis (name, id, hash) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET id = excluded.id, hash = excluded.hash")
          .run(name, value.id, value.hash);
      },
      delete: (name) => {
        this.db.query("DELETE FROM emojis WHERE name = ?").run(name);
      },
    };
  }

  // --- access ---------------------------------------------------------------

  /**
   * Grant (or with `level` null, revoke) a user's or role's access in a guild (`/teacode access`).
   * `owner` is for users only and applies everywhere (`ANY_GUILD`).
   */
  setAccess(guildId: string, kind: "user" | "role", subjectId: string, level: DiscordLevel | null): void {
    if (level === "owner" && (kind !== "user" || guildId !== ANY_GUILD)) throw new Error("Owner is for a user, in every server.");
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

  /** A DM, or a server the bot isn't in: friends from any server are friends here (see accessLevel). */
  private openPlace(guildId: string | null): boolean {
    return guildId === null || this.botAbsent(guildId);
  }

  /** The grants that apply in a guild (with the everywhere ones), or in DMs; friends from other servers too where they count. */
  listAccess(guildId: string | null): AccessRow[] {
    const guilds = guildId ? [guildId, ANY_GUILD] : [ANY_GUILD];
    const rows = this.db
      .query(
        `SELECT guild_id, kind, subject_id, level FROM access WHERE guild_id IN (${guilds.map(() => "?").join(",")}) ORDER BY created_at`,
      )
      .all(...guilds) as { guild_id: string; kind: "user" | "role"; subject_id: string; level: DiscordLevel }[];
    const out = rows.map((r): AccessRow => ({ guildId: r.guild_id, kind: r.kind, subjectId: r.subject_id, level: r.level }));
    if (!this.openPlace(guildId)) return out;
    const others = this.db
      .query("SELECT subject_id, MIN(guild_id) AS guild_id FROM access WHERE kind = 'user' AND level = 'friend' GROUP BY subject_id ORDER BY MIN(created_at)")
      .all() as { subject_id: string; guild_id: string }[];
    for (const o of others) {
      if (out.some((r) => r.kind === "user" && r.subjectId === o.subject_id) || this.accessLevel(guildId, o.subject_id) !== "friend") continue;
      out.push({ guildId: o.guild_id, kind: "user", subjectId: o.subject_id, level: "friend" });
    }
    return out;
  }

  /** Whether the user is marked an owner (their own other accounts; the app's owners are not in the table). */
  isOwnerMarked(userId: string): boolean {
    return Boolean(
      this.db.query("SELECT 1 FROM access WHERE guild_id = ? AND kind = 'user' AND subject_id = ? AND level = 'owner'").get(ANY_GUILD, userId),
    );
  }

  /**
   * A user's level here. Their own row decides (this server's, else the everywhere one;
   * `none` blocks), and only without one do their roles' rows (the best of them) count.
   * Null: no access at all.
   *
   * Where the bot isn't a member (DMs, and servers where people only added the app for
   * themselves) there is no list of its own to keep, so a user who is a friend in some server is
   * one here too, unless any server blocks them. A server the bot is in has only its own list.
   */
  accessLevel(guildId: string | null, userId: string, roleIds: readonly string[] = []): DiscordLevel | null {
    const rowAt = (guild: string): DiscordLevel | null =>
      (
        this.db.query("SELECT level FROM access WHERE kind = 'user' AND subject_id = ? AND guild_id = ?").get(userId, guild) as {
          level: DiscordLevel;
        } | null
      )?.level ?? null;
    const own = (guildId ? rowAt(guildId) : null) ?? rowAt(ANY_GUILD);
    if (own) return own;
    if (this.openPlace(guildId)) {
      const elsewhere = this.db.query("SELECT level FROM access WHERE kind = 'user' AND subject_id = ?").all(userId) as { level: DiscordLevel }[];
      if (elsewhere.some((r) => r.level === "none")) return "none";
      if (elsewhere.some((r) => r.level === "friend")) return "friend";
    }
    if (!guildId || roleIds.length === 0) return null;
    const roles = this.db
      .query(`SELECT level FROM access WHERE kind = 'role' AND guild_id = ? AND subject_id IN (${roleIds.map(() => "?").join(",")})`)
      .all(guildId, ...roleIds) as { level: DiscordLevel }[];
    return roles.some((r) => r.level === "friend") ? "friend" : null;
  }
}
