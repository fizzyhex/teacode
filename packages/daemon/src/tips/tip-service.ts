import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TIP_LIMITS, TIP_SNOOZE_MS, type TipInfo, type TipResult } from "@teacode/protocol";
import { writePrivateFileAtomic } from "../auth/tokens.ts";

/**
 * Tips: decisions left for the owner by teacode's own detectors, shown in the
 * transcript (see protocol tips.ts). The action runs only when the owner
 * accepts it. Agents can't leave tips.
 *
 * Kept in `<TEACODE_HOME>/tips.json`, so they are this device's and show in
 * every session on it. The file also remembers "Not now" (a key put off until
 * a time) and "Don't show again" (a key muted for good). Nothing here ever
 * reaches a model's context.
 */

/** How accepting runs: argv as is. `timeoutMs` cuts it short (default RUN_TIMEOUT_MS). */
export type TipRun = { argv: string[]; timeoutMs?: number };

/** What a detector proposes. `key` starts with the detector's id and a colon. */
export interface TipCandidate {
  key: string;
  title: string;
  why?: string;
  action?: { label: string; command: string };
  run?: TipRun;
}

/**
 * A built-in check. `detect` returns the tips whose condition holds now; a
 * tip of its own that it no longer returns is withdrawn. A detector that
 * throws keeps what it had.
 */
export interface TipDetector {
  id: string;
  detect(): Promise<TipCandidate[]>;
}

export type TipRunner = (run: TipRun) => Promise<{ exitCode: number | null; output: string }>;

interface StoredTip extends TipInfo {
  run?: TipRun;
}

interface TipsFile {
  tips: StoredTip[];
  /** Keys never to show again. */
  muted: string[];
  /** Keys put off ("Not now"), until an ISO time. */
  snoozed: Record<string, string>;
}

/** A successful run shows this long, then the tip is gone. */
export const TIP_DONE_LINGER_MS = 6_000;
/** Detectors re-check this often. */
const REFRESH_INTERVAL_MS = 10 * 60_000;
/** Tips the file keeps at most (closed ones go first). */
const MAX_STORED = 100;
/** Longest a tip's command may run. */
const RUN_TIMEOUT_MS = 120_000;

const ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

function newTipId(): string {
  const bytes = randomBytes(6);
  let id = "";
  for (const b of bytes) id += ID_ALPHABET[b % ID_ALPHABET.length];
  return id;
}

/** What clients see: how the action runs stays here. */
function publicTip(t: StoredTip): TipInfo {
  const { run: _run, ...info } = t;
  return info;
}

/**
 * A tip as tips.json holds it, or null for one to forget: those agents left
 * (`tc tip`, since removed), closed ones and any whose run isn't argv.
 */
function storedTip(raw: unknown): StoredTip | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  if (typeof t.id !== "string" || typeof t.key !== "string" || typeof t.title !== "string") return null;
  if (t.source === "agent" || t.sessionId !== undefined || t.hidden || t.state === "dismissed") return null;
  if (t.run !== undefined && !Array.isArray((t.run as { argv?: unknown }).argv)) return null;
  const {
    source: _source,
    sessionId: _sessionId,
    subagentId: _subagentId,
    agent: _agent,
    unless: _unless,
    hidden: _hidden,
    muted: _muted,
    ...tip
  } = t;
  return tip as unknown as StoredTip;
}

function tail(text: string, max: number): string {
  const trimmed = text.replace(/\r\n/g, "\n").trimEnd();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max + 1)}`;
}

/** Runs a tip's action (argv, from the home folder). Output is stdout then stderr. */
export const defaultTipRunner: TipRunner = async (run) => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    // Never the agents' callback credentials: the command is the user's, not an agent's.
    if (v !== undefined && !k.startsWith("TEACODE_DAEMON_")) env[k] = v;
  }
  const proc = Bun.spawn(run.argv, {
    cwd: homedir(),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const timer = setTimeout(() => proc.kill(), run.timeoutMs || RUN_TIMEOUT_MS);
  try {
    const [out, err, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, output: [out, err].filter((s) => s.trim()).join("\n") };
  } finally {
    clearTimeout(timer);
  }
};

export class TipService {
  private data: TipsFile;
  private readonly file: string;
  private readonly now: () => number;
  private readonly runner: TipRunner;
  private detectors: TipDetector[] = [];
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly lingerTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly opts: {
      home: string;
      /** Every tip `list()` returns, after any change. */
      emit: (tips: TipInfo[]) => void;
      now?: () => number;
      runner?: TipRunner;
    },
  ) {
    this.file = join(opts.home, "tips.json");
    this.now = opts.now ?? Date.now;
    this.runner = opts.runner ?? defaultTipRunner;
    this.data = this.read();
    // A run the daemon didn't live to finish.
    let changed = false;
    for (const t of this.data.tips) {
      if (t.state === "running") {
        t.state = "failed";
        t.result = { ok: false, exitCode: null, output: "teacode restarted before it finished.", finishedAt: this.iso() };
        changed = true;
      }
    }
    if (changed) this.save();
  }

  private iso(ms = this.now()): string {
    return new Date(ms).toISOString();
  }

  private read(): TipsFile {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as Partial<TipsFile>;
      return {
        tips: Array.isArray(raw.tips) ? raw.tips.map(storedTip).filter((t): t is StoredTip => t !== null) : [],
        muted: Array.isArray(raw.muted) ? raw.muted.filter((k) => typeof k === "string") : [],
        snoozed: raw.snoozed && typeof raw.snoozed === "object" ? (raw.snoozed as Record<string, string>) : {},
      };
    } catch {
      return { tips: [], muted: [], snoozed: {} };
    }
  }

  private save(): void {
    // Run ones go first when there are too many.
    if (this.data.tips.length > MAX_STORED) {
      const closed = this.data.tips.filter((t) => t.state === "done");
      const drop = new Set(closed.slice(0, this.data.tips.length - MAX_STORED).map((t) => t.id));
      this.data.tips = this.data.tips.filter((t) => !drop.has(t.id));
    }
    const nowMs = this.now();
    for (const [key, until] of Object.entries(this.data.snoozed)) {
      if (Date.parse(until) <= nowMs) delete this.data.snoozed[key];
    }
    try {
      writePrivateFileAtomic(this.file, `${JSON.stringify(this.data, null, 2)}\n`);
    } catch {
      // Tips are a convenience: a failed write must not break the daemon.
    }
  }

  private changed(): void {
    this.save();
    this.opts.emit(this.list());
  }

  /**
   * What `tips.list` returns: open tips, any being run, a failure until
   * closed and a success for a moment.
   */
  list(): TipInfo[] {
    const nowMs = this.now();
    return this.data.tips
      .filter((t) => t.state !== "done" || nowMs - Date.parse(t.result?.finishedAt ?? t.createdAt) < TIP_DONE_LINGER_MS)
      .map(publicTip);
  }

  /** Whether a key may show now: not muted, not put off. */
  private blocked(key: string): { reason: "muted" | "snoozed"; until?: string } | null {
    if (this.data.muted.includes(key)) return { reason: "muted" };
    const until = this.data.snoozed[key];
    if (until && Date.parse(until) > this.now()) return { reason: "snoozed", until };
    return null;
  }

  private live(key: string): StoredTip | undefined {
    return this.data.tips.find((t) => t.key === key && t.state !== "done");
  }

  /** Rewrite an open tip's text and command to `c`'s; true when anything differed. */
  private refreshContent(tip: StoredTip, c: TipCandidate): boolean {
    const same =
      tip.title === c.title &&
      tip.why === c.why &&
      JSON.stringify(tip.action ?? null) === JSON.stringify(c.action ?? null) &&
      JSON.stringify(tip.run ?? null) === JSON.stringify(c.run ?? null);
    if (same) return false;
    tip.title = c.title;
    if (c.why) tip.why = c.why;
    else delete tip.why;
    if (c.action) tip.action = c.action;
    else delete tip.action;
    if (c.run) tip.run = c.run;
    else delete tip.run;
    return true;
  }

  private freshId(): string {
    let id = newTipId();
    while (this.data.tips.some((t) => t.id === id)) id = newTipId();
    return id;
  }

  /** Run a tip's action. Resolves once it has started; the outcome follows as an update. */
  accept(id: string): TipInfo {
    const tip = this.data.tips.find((t) => t.id === id);
    if (!tip || tip.state === "done") throw new Error("That tip is gone.");
    if (tip.state === "running") return publicTip(tip);
    if (!tip.action || !tip.run) throw new Error("That tip has nothing to run.");
    tip.state = "running";
    delete tip.result;
    this.changed();
    void this.execute(tip);
    return publicTip(tip);
  }

  /** Waits for a tip's run (tests). */
  private readonly runs = new Map<string, Promise<void>>();
  settled(id: string): Promise<void> {
    return this.runs.get(id) ?? Promise.resolve();
  }

  private execute(tip: StoredTip): Promise<void> {
    const run = (async () => {
      let result: TipResult;
      try {
        const { exitCode, output } = await this.runner(tip.run!);
        result = { ok: exitCode === 0, exitCode, output: tail(output, TIP_LIMITS.output), finishedAt: this.iso() };
      } catch (err) {
        result = {
          ok: false,
          exitCode: null,
          output: tail(err instanceof Error ? err.message : String(err), TIP_LIMITS.output),
          finishedAt: this.iso(),
        };
      }
      // Closed meanwhile: nothing to show.
      if (!this.data.tips.includes(tip)) return;
      tip.state = result.ok ? "done" : "failed";
      tip.result = result;
      this.changed();
      if (result.ok) {
        // Gone from the list once it has shown; tell clients then.
        const timer = setTimeout(() => {
          this.lingerTimers.delete(timer);
          this.opts.emit(this.list());
        }, TIP_DONE_LINGER_MS + 50);
        this.lingerTimers.add(timer);
        // The condition the tip was raised for should be gone now.
        void this.refresh();
      }
    })().finally(() => this.runs.delete(tip.id));
    this.runs.set(tip.id, run);
    return run;
  }

  /** "Not now" (put off for a few days) or "Don't show again" (`forever`). Also closes a failed tip. */
  dismiss(id: string, forever = false): boolean {
    const tip = this.data.tips.find((t) => t.id === id);
    if (!tip) return false;
    if (tip.state === "running") throw new Error("That tip is still running.");
    if (tip.state !== "done") {
      if (forever) {
        if (!this.data.muted.includes(tip.key)) this.data.muted.push(tip.key);
      } else {
        this.data.snoozed[tip.key] = this.iso(this.now() + TIP_SNOOZE_MS);
      }
    }
    // The key is remembered above; the tip itself is gone.
    this.data.tips = this.data.tips.filter((t) => t !== tip);
    this.changed();
    return true;
  }

  // ---- Detectors -------------------------------------------------------------

  setDetectors(detectors: TipDetector[]): void {
    this.detectors = detectors;
  }

  /** Check every detector now and start re-checking on a timer. */
  start(): void {
    void this.refresh();
    if (!this.timer) {
      this.timer = setInterval(() => void this.refresh(), REFRESH_INTERVAL_MS);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.lingerTimers) clearTimeout(t);
    this.lingerTimers.clear();
  }

  private lastRefreshAt = 0;

  /** Re-check unless that happened within the last minute (a client opening asks for the list). */
  refreshIfStale(maxAgeMs = 60_000): void {
    if (this.now() - this.lastRefreshAt >= maxAgeMs) void this.refresh();
  }

  /** Re-run the detectors: new conditions become tips, gone ones take their tips away. */
  refresh(): Promise<void> {
    this.lastRefreshAt = this.now();
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.refreshAgain = false;
        await this.refreshOnce();
      } while (this.refreshAgain);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    let changed = false;
    for (const detector of this.detectors) {
      let found: TipCandidate[];
      try {
        found = (await detector.detect()).filter((c) => c.key.startsWith(`${detector.id}:`));
      } catch {
        continue;
      }
      const keys = new Set(found.map((c) => c.key));
      // Withdrawn: the condition no longer holds (a run in progress or just done is left to finish).
      const before = this.data.tips.length;
      this.data.tips = this.data.tips.filter(
        (t) =>
          !(t.key.startsWith(`${detector.id}:`) && !keys.has(t.key) && (t.state === "open" || t.state === "failed")),
      );
      if (this.data.tips.length !== before) changed = true;
      for (const c of found) {
        if (this.blocked(c.key)) continue;
        const live = this.live(c.key);
        if (live) {
          // Still open: the card follows what the detector says now (a renamed server, a moved task).
          if (live.state === "open" && this.refreshContent(live, c)) changed = true;
          continue;
        }
        // A run that just succeeded is still on the card.
        if (this.data.tips.some((t) => t.key === c.key && t.state === "done" && this.list().some((l) => l.id === t.id))) continue;
        this.data.tips.push({
          id: this.freshId(),
          key: c.key,
          title: c.title,
          ...(c.why ? { why: c.why } : {}),
          ...(c.action ? { action: c.action } : {}),
          state: "open",
          createdAt: this.iso(),
          ...(c.run ? { run: c.run } : {}),
        });
        changed = true;
      }
    }
    if (changed) this.changed();
  }
}
