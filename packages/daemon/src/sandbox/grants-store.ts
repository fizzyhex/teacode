// `<home>/sandbox.db`: what sandboxed sessions were allowed to reach, and the
// folders srt keeps write grants on for them.
//
// - grants: "allow for this folder" answers, keyed (cwd, host, port). A grant
//   unused for 7 days is gone: checked when it would be used, and swept at
//   start. Each connection it allows refreshes it (written at most once a
//   minute per grant).
// - roots: the write roots teacode handed srt per session. srt keeps a write
//   grant on each after the session (it is costly to make), so teacode removes
//   it (`srt-win acl forget`) once no session needs the root any more.
//
// "Just this turn" answers are never stored: they live in memory for the turn.

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export const GRANT_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
/** How often one grant's last use is written at most. */
export const GRANT_TOUCH_MS = 60 * 1000;

export interface NetworkGrant {
  cwd: string;
  host: string;
  /** null: any port. */
  port: number | null;
  createdAt: number;
  lastUsedAt: number;
  by: string | null;
}

/** A folder as grants are keyed: absolute, and on Windows case-folded with backslashes. */
export function grantFolderKey(cwd: string): string {
  const abs = resolve(cwd).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? abs.replace(/\//g, "\\").toLowerCase() : abs;
}

function hostKey(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, "");
}

export class SandboxGrantsStore {
  private readonly db: Database;
  /** grant key -> when its last use was last written. */
  private readonly lastWritten = new Map<string, number>();

  constructor(
    path: string,
    private readonly now: () => number = Date.now,
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 2000;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS grants (
      cwd TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL,
      by TEXT NULL,
      PRIMARY KEY (cwd, host, port)
    )`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS roots (
      root TEXT NOT NULL,
      session_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (root, session_id)
    )`);
  }

  close(): void {
    this.db.close();
  }

  /**
   * The folder grant that allows (cwd, host, port), refreshed as used; null
   * when there is none, or it went 7 days unused (then it is removed).
   */
  use(cwd: string, host: string, port: number): NetworkGrant | null {
    const c = grantFolderKey(cwd);
    const h = hostKey(host);
    const row = this.db
      .query<{ cwd: string; host: string; port: number | null; created_at: number; last_used_at: number; by: string | null }, [string, string, number]>(
        "SELECT * FROM grants WHERE cwd = ? AND host = ? AND (port IS NULL OR port = ?) ORDER BY port IS NULL LIMIT 1",
      )
      .get(c, h, port);
    if (!row) return null;
    const now = this.now();
    if (now - row.last_used_at >= GRANT_IDLE_MS) {
      this.remove(row.cwd, row.host, row.port);
      return null;
    }
    const key = `${row.cwd}\u0000${row.host}\u0000${row.port ?? ""}`;
    const written = Math.max(this.lastWritten.get(key) ?? 0, row.last_used_at);
    let lastUsedAt = row.last_used_at;
    if (now - written >= GRANT_TOUCH_MS) {
      this.db
        .query("UPDATE grants SET last_used_at = ? WHERE cwd = ? AND host = ? AND port IS ?")
        .run(now, row.cwd, row.host, row.port);
      this.lastWritten.set(key, now);
      lastUsedAt = now;
    }
    return { cwd: row.cwd, host: row.host, port: row.port, createdAt: row.created_at, lastUsedAt, by: row.by };
  }

  /** Remember "allow for this folder" for (cwd, host, port); port null: any port. */
  add(cwd: string, host: string, port: number | null, by?: string): void {
    const c = grantFolderKey(cwd);
    const h = hostKey(host);
    const now = this.now();
    this.db.transaction(() => {
      this.db.query("DELETE FROM grants WHERE cwd = ? AND host = ? AND port IS ?").run(c, h, port);
      this.db
        .query("INSERT INTO grants (cwd, host, port, created_at, last_used_at, by) VALUES (?, ?, ?, ?, ?, ?)")
        .run(c, h, port, now, now, by ?? null);
    })();
  }

  remove(cwd: string, host: string, port: number | null): void {
    this.db.query("DELETE FROM grants WHERE cwd = ? AND host = ? AND port IS ?").run(grantFolderKey(cwd), hostKey(host), port);
  }

  /** A folder's grants (newest first). */
  list(cwd: string): NetworkGrant[] {
    return this.db
      .query<{ cwd: string; host: string; port: number | null; created_at: number; last_used_at: number; by: string | null }, [string, number]>(
        "SELECT * FROM grants WHERE cwd = ? AND last_used_at > ? ORDER BY created_at DESC",
      )
      .all(grantFolderKey(cwd), this.now() - GRANT_IDLE_MS)
      .map((r) => ({ cwd: r.cwd, host: r.host, port: r.port, createdAt: r.created_at, lastUsedAt: r.last_used_at, by: r.by }));
  }

  /** Every live grant (not idle for 7 days), newest first. */
  all(): NetworkGrant[] {
    return this.db
      .query<{ cwd: string; host: string; port: number | null; created_at: number; last_used_at: number; by: string | null }, [number]>(
        "SELECT * FROM grants WHERE last_used_at > ? ORDER BY created_at DESC",
      )
      .all(this.now() - GRANT_IDLE_MS)
      .map((r) => ({ cwd: r.cwd, host: r.host, port: r.port, createdAt: r.created_at, lastUsedAt: r.last_used_at, by: r.by }));
  }

  /** Removes every grant unused for 7 days. Returns how many went. */
  sweep(): number {
    return this.db.query("DELETE FROM grants WHERE last_used_at <= ?").run(this.now() - GRANT_IDLE_MS).changes;
  }

  // --- write roots ---------------------------------------------------------

  addRoot(root: string, sessionId: string): void {
    this.db
      .query("INSERT OR IGNORE INTO roots (root, session_id, created_at) VALUES (?, ?, ?)")
      .run(grantFolderKey(root), sessionId, this.now());
  }

  /** Drops a session's claims; returns the roots no session claims any more (to forget). */
  releaseSession(sessionId: string, keep: (root: string) => boolean = () => false): string[] {
    const mine = this.db
      .query<{ root: string }, [string]>("SELECT root FROM roots WHERE session_id = ?")
      .all(sessionId)
      .map((r) => r.root);
    this.db.query("DELETE FROM roots WHERE session_id = ?").run(sessionId);
    return mine.filter((root) => !keep(root) && !this.rootClaimed(root));
  }

  /** Drops one claim (a session moved off a root); returns it when no session claims it any more. */
  releaseRoot(root: string, sessionId: string): string | null {
    const r = grantFolderKey(root);
    this.db.query("DELETE FROM roots WHERE root = ? AND session_id = ?").run(r, sessionId);
    return this.rootClaimed(r) ? null : r;
  }

  rootClaimed(root: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM roots WHERE root = ? LIMIT 1").get(grantFolderKey(root)));
  }

  /** Every (root, session) claim. */
  roots(): { root: string; sessionId: string }[] {
    return this.db
      .query<{ root: string; session_id: string }, []>("SELECT root, session_id FROM roots")
      .all()
      .map((r) => ({ root: r.root, sessionId: r.session_id }));
  }
}
