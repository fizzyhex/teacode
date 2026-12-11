// Automations as persisted: `<home>/discord/automations/automations.db`, next to
// each automation's own folder (`<id>/<script>`, the approved copy). A database
// of its own, so its schema moves independently of discord.db's migrations.

import { Database } from "bun:sqlite";
import type { Category } from "../proxy/classify.ts";
import type { Trigger } from "./triggers.ts";

export type AutomationState = "active" | "paused";

/** The person an automation acts for: whoever approved its script (re-checked live at every call). */
export interface Creator {
  /** Their Author id ("owner", or `discord:<userId>`). */
  authorId: string;
  name: string;
  discordId: string;
}

/** Where its Discord calls may go. */
export interface Scope {
  guildId: string;
  /** Empty: any channel of the guild. Otherwise channel calls must target one of these (or a thread in one). */
  channels: string[];
  /** It may DM people (the creator's own permissions still apply). */
  dms: boolean;
}

export interface Automation {
  id: string;
  name: string;
  /** The script's file name in its folder. */
  script: string;
  /** sha256 of the approved script: a different file on disk never runs. */
  sha256: string;
  lines: number;
  trigger: Trigger;
  scope: Scope;
  /** What it may do besides reading structure (approved on the card). */
  categories: Exclude<Category, "read-here">[];
  creator: Creator;
  /** The session it was made in. */
  sessionId: string;
  state: AutomationState;
  pausedReason: string | null;
  /** Failed runs in a row (5 pause it). */
  failures: number;
  runs: number;
  lastRunAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type RunOutcome = "ok" | "failed" | "timeout" | "refused";

export interface RunRecord {
  automationId: string;
  startedAt: number;
  durationMs: number;
  outcome: RunOutcome;
  exitCode: number | null;
  /** What set it off ("member-join 12345", "cron"). */
  cause: string;
  /** stdout and stderr, the tail of each (truncated). */
  output: string;
}

/** Runs kept per automation for `logs`. */
export const RUNS_KEPT = 20;

const MIGRATIONS: string[] = [
  `CREATE TABLE automations (
     id             TEXT PRIMARY KEY,
     name           TEXT NOT NULL,
     script         TEXT NOT NULL,
     sha256         TEXT NOT NULL,
     lines          INTEGER NOT NULL,
     trigger        TEXT NOT NULL,
     scope          TEXT NOT NULL,
     categories     TEXT NOT NULL,
     creator        TEXT NOT NULL,
     session_id     TEXT NOT NULL,
     state          TEXT NOT NULL,
     paused_reason  TEXT,
     failures       INTEGER NOT NULL DEFAULT 0,
     runs           INTEGER NOT NULL DEFAULT 0,
     last_run_at    INTEGER,
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL
   );
   CREATE TABLE runs (
     automation_id TEXT NOT NULL,
     started_at    INTEGER NOT NULL,
     duration_ms   INTEGER NOT NULL,
     outcome       TEXT NOT NULL,
     exit_code     INTEGER,
     cause         TEXT NOT NULL,
     output        TEXT NOT NULL
   );
   CREATE INDEX runs_automation ON runs(automation_id, started_at);
   CREATE TABLE kv (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );`,
];

interface Row {
  id: string;
  name: string;
  script: string;
  sha256: string;
  lines: number;
  trigger: string;
  scope: string;
  categories: string;
  creator: string;
  session_id: string;
  state: AutomationState;
  paused_reason: string | null;
  failures: number;
  runs: number;
  last_run_at: number | null;
  created_at: number;
  updated_at: number;
}

const fromRow = (r: Row): Automation => ({
  id: r.id,
  name: r.name,
  script: r.script,
  sha256: r.sha256,
  lines: r.lines,
  trigger: JSON.parse(r.trigger) as Trigger,
  scope: JSON.parse(r.scope) as Scope,
  categories: JSON.parse(r.categories) as Automation["categories"],
  creator: JSON.parse(r.creator) as Creator,
  sessionId: r.session_id,
  state: r.state,
  pausedReason: r.paused_reason,
  failures: r.failures,
  runs: r.runs,
  lastRunAt: r.last_run_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class AutomationStore {
  private readonly db: Database;

  constructor(
    path: string,
    private readonly now: () => number = Date.now,
  ) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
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

  list(): Automation[] {
    return (this.db.query("SELECT * FROM automations ORDER BY created_at").all() as Row[]).map(fromRow);
  }

  get(id: string): Automation | null {
    const row = this.db.query("SELECT * FROM automations WHERE id = ?").get(id) as Row | null;
    return row ? fromRow(row) : null;
  }

  insert(a: Automation): void {
    this.db
      .query(
        `INSERT INTO automations (id, name, script, sha256, lines, trigger, scope, categories, creator, session_id, state,
           paused_reason, failures, runs, last_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.id,
        a.name,
        a.script,
        a.sha256,
        a.lines,
        JSON.stringify(a.trigger),
        JSON.stringify(a.scope),
        JSON.stringify(a.categories),
        JSON.stringify(a.creator),
        a.sessionId,
        a.state,
        a.pausedReason,
        a.failures,
        a.runs,
        a.lastRunAt,
        a.createdAt,
        a.updatedAt,
      );
  }

  /** A new approved script (update): its hash, size and approver; failures start over. */
  replaceScript(id: string, s: { script: string; sha256: string; lines: number; creator: Creator }): void {
    this.db
      .query("UPDATE automations SET script = ?, sha256 = ?, lines = ?, creator = ?, failures = 0, updated_at = ? WHERE id = ?")
      .run(s.script, s.sha256, s.lines, JSON.stringify(s.creator), this.now(), id);
  }

  setState(id: string, state: AutomationState, reason: string | null = null): void {
    this.db
      .query("UPDATE automations SET state = ?, paused_reason = ?, failures = CASE WHEN ? = 'active' THEN 0 ELSE failures END, updated_at = ? WHERE id = ?")
      .run(state, state === "paused" ? reason : null, state, this.now(), id);
  }

  remove(id: string): void {
    this.db.query("DELETE FROM automations WHERE id = ?").run(id);
    this.db.query("DELETE FROM runs WHERE automation_id = ?").run(id);
  }

  /** A run's record; returns the failures in a row now (a refused run neither counts nor resets them). */
  recordRun(run: RunRecord): number {
    const failures = run.outcome === "ok" ? "0" : run.outcome === "refused" ? "failures" : "failures + 1";
    this.db.transaction(() => {
      this.db
        .query("INSERT INTO runs (automation_id, started_at, duration_ms, outcome, exit_code, cause, output) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(run.automationId, run.startedAt, run.durationMs, run.outcome, run.exitCode, run.cause, run.output);
      this.db
        .query(
          `DELETE FROM runs WHERE automation_id = ? AND rowid NOT IN (
             SELECT rowid FROM runs WHERE automation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ${RUNS_KEPT})`,
        )
        .run(run.automationId, run.automationId);
      this.db
        .query(`UPDATE automations SET runs = runs + 1, last_run_at = ?, failures = ${failures} WHERE id = ?`)
        .run(run.startedAt, run.automationId);
    })();
    return this.get(run.automationId)?.failures ?? 0;
  }

  /** Newest first. */
  runs(id: string, limit = RUNS_KEPT): RunRecord[] {
    const rows = this.db
      .query(
        "SELECT automation_id, started_at, duration_ms, outcome, exit_code, cause, output FROM runs WHERE automation_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?",
      )
      .all(id, limit) as {
      automation_id: string;
      started_at: number;
      duration_ms: number;
      outcome: RunOutcome;
      exit_code: number | null;
      cause: string;
      output: string;
    }[];
    return rows.map((r) => ({
      automationId: r.automation_id,
      startedAt: r.started_at,
      durationMs: r.duration_ms,
      outcome: r.outcome,
      exitCode: r.exit_code,
      cause: r.cause,
      output: r.output,
    }));
  }

  get rejectedIntents(): number {
    const row = this.db.query("SELECT value FROM kv WHERE key = 'rejectedIntents'").get() as { value: string } | null;
    return row ? Number(row.value) || 0 : 0;
  }

  set rejectedIntents(bits: number) {
    this.db.query("INSERT INTO kv (key, value) VALUES ('rejectedIntents', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(bits));
  }
}
