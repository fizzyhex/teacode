// Fine Tune's preference pairs in `<home>/finetune.db`: a better version of a
// teapilot answer, written by someone on Discord ("Apps → Fine Tune"), kept
// with exactly what the model was answering, for DPO training (export.ts).
//
// SQLite rather than JSONL: a pair changes after it is written (the owner's
// review keeps, edits or drops it; a second rewrite by the same person replaces
// the first), and the review list asks by status and model. Nothing here is
// ever deleted: a replaced or dropped pair stays, with who and when.

import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import type { FineTuneContext, FineTuneLevel, FineTuneMessage, FineTuneStatus, FineTuneTool } from "@teacode/protocol";

export interface FineTuneRecord {
  id: string;
  status: FineTuneStatus;
  sessionId: string;
  turnId: string;
  /** The section the model's final text was written to (absent from older logs). */
  sectionId: string | null;
  /** `provider/id` of the model that answered. */
  model: string;
  provider: string;
  modelId: string;
  /** How it ran (`pi-ai`, `claude-code`, …); null when the model is gone from the registry. */
  transport: string | null;
  /** The reasoning effort, as the session had it at submission (the log doesn't keep a turn's). */
  effort: string | null;
  /** The answer's Discord messages, in order; the rewrite shows under the last. */
  messageIds: string[];
  channelId: string;
  guildId: string | null;
  editor: { discordId: string; name: string; level: FineTuneLevel };
  /** `exact`: rebuilt as the engine built the request; `approximate`: see `contextNotes`. */
  context: FineTuneContext;
  contextNotes: string[];
  /** What the model was answering: the system prompt, then the conversation up to its final text (TRL conversational messages). */
  prompt: FineTuneMessage[];
  /** The tools the model was offered (TRL `tools`: JSON schema functions). */
  tools: FineTuneTool[];
  /** The model's own final text for the turn (DPO `rejected`). */
  rejected: string;
  /** The model's thinking before that text, if it showed any (kept out of exports by default). */
  thinking: string | null;
  /** The better version (DPO `chosen`): as submitted, or as the owner edited it in review. */
  chosen: string;
  /** What the editor submitted, before any review edit. */
  submitted: string;
  /** The record this one replaced (the same editor's earlier rewrite of the answer). */
  replaces: string | null;
  replacedBy: string | null;
  createdAt: string;
  updatedAt: string;
  reviewedAt: string | null;
  reviewedBy: string | null;
}

export type NewFineTuneRecord = Omit<
  FineTuneRecord,
  "id" | "status" | "replaces" | "replacedBy" | "createdAt" | "updatedAt" | "reviewedAt" | "reviewedBy" | "submitted"
>;

/** Each entry moves the schema one version on (PRAGMA user_version); never edit a shipped one. */
const MIGRATIONS: string[] = [
  `CREATE TABLE pairs (
     id            TEXT PRIMARY KEY,
     status        TEXT NOT NULL,
     session_id    TEXT NOT NULL,
     turn_id       TEXT NOT NULL,
     section_id    TEXT,
     model         TEXT NOT NULL,
     provider      TEXT NOT NULL,
     model_id      TEXT NOT NULL,
     transport     TEXT,
     effort        TEXT,
     message_ids   TEXT NOT NULL,
     channel_id    TEXT NOT NULL,
     guild_id      TEXT,
     editor_id     TEXT NOT NULL,
     editor_name   TEXT NOT NULL,
     editor_level  TEXT NOT NULL,
     context       TEXT NOT NULL,
     context_notes TEXT NOT NULL,
     prompt        TEXT NOT NULL,
     tools         TEXT NOT NULL,
     rejected      TEXT NOT NULL,
     thinking      TEXT,
     chosen        TEXT NOT NULL,
     submitted     TEXT NOT NULL,
     replaces      TEXT,
     replaced_by   TEXT,
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL,
     reviewed_at   TEXT,
     reviewed_by   TEXT
   );
   CREATE INDEX pairs_answer ON pairs(session_id, turn_id);
   CREATE INDEX pairs_status ON pairs(status, model);`,
];

interface PairDbRow {
  id: string;
  status: FineTuneStatus;
  session_id: string;
  turn_id: string;
  section_id: string | null;
  model: string;
  provider: string;
  model_id: string;
  transport: string | null;
  effort: string | null;
  message_ids: string;
  channel_id: string;
  guild_id: string | null;
  editor_id: string;
  editor_name: string;
  editor_level: FineTuneLevel;
  context: FineTuneContext;
  context_notes: string;
  prompt: string;
  tools: string;
  rejected: string;
  thinking: string | null;
  chosen: string;
  submitted: string;
  replaces: string | null;
  replaced_by: string | null;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
}

function parse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function fromRow(r: PairDbRow): FineTuneRecord {
  return {
    id: r.id,
    status: r.status,
    sessionId: r.session_id,
    turnId: r.turn_id,
    sectionId: r.section_id,
    model: r.model,
    provider: r.provider,
    modelId: r.model_id,
    transport: r.transport,
    effort: r.effort,
    messageIds: parse<string[]>(r.message_ids, []),
    channelId: r.channel_id,
    guildId: r.guild_id,
    editor: { discordId: r.editor_id, name: r.editor_name, level: r.editor_level },
    context: r.context,
    contextNotes: parse<string[]>(r.context_notes, []),
    prompt: parse<FineTuneMessage[]>(r.prompt, []),
    tools: parse<FineTuneTool[]>(r.tools, []),
    rejected: r.rejected,
    thinking: r.thinking,
    chosen: r.chosen,
    submitted: r.submitted,
    replaces: r.replaces,
    replacedBy: r.replaced_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    reviewedAt: r.reviewed_at,
    reviewedBy: r.reviewed_by,
  };
}

export interface FineTuneQuery {
  /** Default: every status. */
  status?: FineTuneStatus | FineTuneStatus[];
  model?: string;
  sessionId?: string;
  turnId?: string;
}

export class FineTuneStore {
  private readonly db: Database;

  constructor(
    path: string,
    private readonly now: () => number = Date.now,
  ) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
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

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  get(id: string): FineTuneRecord | null {
    const row = this.db.query("SELECT * FROM pairs WHERE id = ?").get(id) as PairDbRow | null;
    return row ? fromRow(row) : null;
  }

  /** Newest first. */
  list(q: FineTuneQuery = {}): FineTuneRecord[] {
    const where: string[] = [];
    const args: string[] = [];
    const statuses = q.status === undefined ? [] : Array.isArray(q.status) ? q.status : [q.status];
    if (statuses.length) {
      where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      args.push(...statuses);
    }
    if (q.model) {
      where.push("model = ?");
      args.push(q.model);
    }
    if (q.sessionId) {
      where.push("session_id = ?");
      args.push(q.sessionId);
    }
    if (q.turnId) {
      where.push("turn_id = ?");
      args.push(q.turnId);
    }
    const sql = `SELECT * FROM pairs${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC`;
    return (this.db.query(sql).all(...args) as PairDbRow[]).map(fromRow);
  }

  /** Records by status, and the models that have any (for the export's filter). */
  summary(): { counts: Record<FineTuneStatus, number>; models: { model: string; accepted: number }[] } {
    const counts: Record<FineTuneStatus, number> = { pending: 0, accepted: 0, dropped: 0, replaced: 0 };
    for (const r of this.db.query("SELECT status, COUNT(*) AS n FROM pairs GROUP BY status").all() as { status: FineTuneStatus; n: number }[]) {
      counts[r.status] = r.n;
    }
    const models = (
      this.db
        .query("SELECT model, SUM(CASE WHEN status = 'accepted' THEN 1 ELSE 0 END) AS accepted FROM pairs GROUP BY model ORDER BY model")
        .all() as { model: string; accepted: number }[]
    ).map((r) => ({ model: r.model, accepted: Number(r.accepted) }));
    return { counts, models };
  }

  /**
   * Save a rewrite: the owner's is accepted at once, a friend's waits for review.
   * The same editor's earlier pending or accepted rewrite of the answer is replaced (kept, marked `replaced`).
   */
  add(rec: NewFineTuneRecord): { record: FineTuneRecord; replaced: FineTuneRecord | null } {
    const id = randomUUID();
    const at = this.iso();
    const status: FineTuneStatus = rec.editor.level === "owner" ? "accepted" : "pending";
    let replaced: FineTuneRecord | null = null;
    this.db.transaction(() => {
      const prior = this.db
        .query(
          `SELECT * FROM pairs WHERE session_id = ? AND turn_id = ? AND editor_id = ? AND status IN ('pending', 'accepted')
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(rec.sessionId, rec.turnId, rec.editor.discordId) as PairDbRow | null;
      if (prior) {
        this.db.query("UPDATE pairs SET status = 'replaced', replaced_by = ?, updated_at = ? WHERE id = ?").run(id, at, prior.id);
        replaced = fromRow({ ...prior, status: "replaced", replaced_by: id, updated_at: at });
      }
      this.db
        .query(
          `INSERT INTO pairs (id, status, session_id, turn_id, section_id, model, provider, model_id, transport, effort,
             message_ids, channel_id, guild_id, editor_id, editor_name, editor_level, context, context_notes, prompt, tools,
             rejected, thinking, chosen, submitted, replaces, replaced_by, created_at, updated_at, reviewed_at, reviewed_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .run(
          id,
          status,
          rec.sessionId,
          rec.turnId,
          rec.sectionId,
          rec.model,
          rec.provider,
          rec.modelId,
          rec.transport,
          rec.effort,
          JSON.stringify(rec.messageIds),
          rec.channelId,
          rec.guildId,
          rec.editor.discordId,
          rec.editor.name,
          rec.editor.level,
          rec.context,
          JSON.stringify(rec.contextNotes),
          JSON.stringify(rec.prompt),
          JSON.stringify(rec.tools),
          rec.rejected,
          rec.thinking,
          rec.chosen,
          rec.chosen,
          prior?.id ?? null,
          at,
          at,
          status === "accepted" ? at : null,
          status === "accepted" ? `discord:${rec.editor.discordId}` : null,
        );
    })();
    return { record: this.get(id)!, replaced };
  }

  /** The owner's review: keep (with `chosen`, an edit) or drop. A replaced record can't be reviewed. */
  review(id: string, action: "keep" | "drop", opts: { chosen?: string; by: string }): FineTuneRecord {
    const rec = this.get(id);
    if (!rec) throw new Error("That rewrite is gone.");
    if (rec.status === "replaced") throw new Error("A newer rewrite replaced this one.");
    const at = this.iso();
    const chosen = action === "keep" && opts.chosen !== undefined ? opts.chosen : rec.chosen;
    this.db
      .query("UPDATE pairs SET status = ?, chosen = ?, updated_at = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ?")
      .run(action === "keep" ? "accepted" : "dropped", chosen, at, at, opts.by, id);
    return this.get(id)!;
  }
}
