import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { TIP_LIMITS, TIP_SNOOZE_MS, type TipInfo, type TipResult } from "@teacode/protocol";
import { writePrivateFileAtomic } from "../auth/tokens.ts";
import { gitBashPathDirs, resolveBashExecutable } from "../tools/shell.ts";

/**
 * Tips: decisions left for the owner, shown in the transcript (see protocol
 * tips.ts). Built-in detectors raise some, agents leave others
 * with `tc tip`; either way the action runs only when the owner accepts it.
 *
 * Kept in `<TEACODE_HOME>/tips.json`, so they are this device's: a tip with a
 * `sessionId` shows in that session, one without in every session. The file
 * also remembers "Not now" (a key put off until a time) and "Don't show
 * again" (a key muted for good). Nothing here ever reaches a model's context.
 */

/**
 * How accepting runs: argv as is (built-in tips), or a command through the
 * agents' shell (`tc tip`). `timeoutMs` cuts a command short (a tip's
 * `--unless` check).
 */
export type TipRun = { argv: string[]; timeoutMs?: number } | { shell: string; cwd?: string; timeoutMs?: number };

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
  /** `tc tip --unless`: a check that, once it exits 0, says the tip no longer applies. */
  unless?: { shell: string; cwd?: string };
  /** A run's tip the user closed (the outcome stays for `tc tip --status`). */
  hidden?: boolean;
}

interface TipsFile {
  tips: StoredTip[];
  /** Keys never to show again. */
  muted: string[];
  /** Keys put off ("Not now"), until an ISO time. */
  snoozed: Record<string, string>;
}

export type AddTipResult =
  | { ok: true; tip: TipInfo }
  | { ok: false; reason: "muted" | "snoozed" | "limit"; until?: string };

/** A successful run of teacode's own tip shows this long, then the tip is gone (an agent's stays as a note). */
export const TIP_DONE_LINGER_MS = 6_000;
/** Detectors re-check this often. */
const REFRESH_INTERVAL_MS = 10 * 60_000;
/** Tips the file keeps at most (closed ones go first). */
const MAX_STORED = 100;
/** Longest a tip's command may run. */
const RUN_TIMEOUT_MS = 120_000;
/** Longest a tip's `--unless` check may run (cut short, it counts as "still applies"). */
export const UNLESS_TIMEOUT_MS = 15_000;

const ID_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

function newTipId(): string {
  const bytes = randomBytes(6);
  let id = "";
  for (const b of bytes) id += ID_ALPHABET[b % ID_ALPHABET.length];
  return id;
}

export function normalizeTipId(raw: string): string {
  return raw.trim().replace(/^tip-/i, "").toLowerCase();
}

/** What clients see: how the action runs stays here. */
function publicTip(t: StoredTip): TipInfo {
  const { run: _run, unless: _unless, hidden: _hidden, ...info } = t;
  return info;
}

function tail(text: string, max: number): string {
  const trimmed = text.replace(/\r\n/g, "\n").trimEnd();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max + 1)}`;
}

/** Runs a tip's action: argv directly, or the command through the agents' bash. Output is stdout then stderr. */
export const defaultTipRunner: TipRunner = async (run) => {
  let argv: string[];
  let cwd: string | undefined;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    // Never the agents' callback credentials: the command is the user's, not an agent's.
    if (v !== undefined && !k.startsWith("TEACODE_DAEMON_")) env[k] = v;
  }
  if ("argv" in run) {
    argv = run.argv;
  } else {
    const shell = resolveBashExecutable();
    argv = [shell.binary, ...shell.argsPrefix, run.shell];
    cwd = run.cwd;
    const front = gitBashPathDirs(shell);
    if (front.length > 0) {
      const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
      env[pathKey] = [...front, env[pathKey] ?? ""].filter(Boolean).join(delimiter);
    }
  }
  const proc = Bun.spawn(argv, {
    cwd: cwd ?? homedir(),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  });
  const timer = setTimeout(() => proc.kill(), ("timeoutMs" in run && run.timeoutMs) || RUN_TIMEOUT_MS);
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
        tips: Array.isArray(raw.tips) ? raw.tips.filter((t) => t && typeof t.id === "string" && typeof t.key === "string") : [],
        muted: Array.isArray(raw.muted) ? raw.muted.filter((k) => typeof k === "string") : [],
        snoozed: raw.snoozed && typeof raw.snoozed === "object" ? (raw.snoozed as Record<string, string>) : {},
      };
    } catch {
      return { tips: [], muted: [], snoozed: {} };
    }
  }

  private save(): void {
    // Closed tips go first when there are too many.
    if (this.data.tips.length > MAX_STORED) {
      const closed = this.data.tips.filter((t) => t.state === "dismissed" || t.state === "done");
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
   * What `tips.list` returns: open tips, any being run and a failure until
   * closed. A success of an agent's tip stays (its transcript keeps a
   * one-line note where the agent left it); one of teacode's own, a moment.
   */
  list(): TipInfo[] {
    const nowMs = this.now();
    return this.data.tips
      .filter((t) => {
        if (t.state === "dismissed" || t.hidden) return false;
        if (t.state === "done" && t.source !== "agent") {
          return nowMs - Date.parse(t.result?.finishedAt ?? t.createdAt) < TIP_DONE_LINGER_MS;
        }
        return true;
      })
      .map(publicTip);
  }

  /** Any tip, closed ones too (`tc tip --status`). */
  get(id: string): TipInfo | null {
    const tip = this.data.tips.find((t) => t.id === normalizeTipId(id));
    return tip ? publicTip(tip) : null;
  }

  /** Whether a key may show now: not muted, not put off. */
  private blocked(key: string): { reason: "muted" | "snoozed"; until?: string } | null {
    if (this.data.muted.includes(key)) return { reason: "muted" };
    const until = this.data.snoozed[key];
    if (until && Date.parse(until) > this.now()) return { reason: "snoozed", until };
    return null;
  }

  private live(key: string): StoredTip | undefined {
    return this.data.tips.find((t) => t.key === key && !t.hidden && t.state !== "dismissed" && t.state !== "done");
  }

  /** An agent's tip (`tc tip`). The same key again updates the open tip instead of adding one. */
  addFromAgent(opts: {
    sessionId: string;
    subagentId?: string;
    agent?: string;
    title: string;
    why?: string;
    action?: { label: string; command: string };
    key?: string;
    cwd?: string;
    /** A check that, once it exits 0, takes the tip away (`--unless`). */
    unless?: string;
  }): AddTipResult {
    // Without a key of its own, the same title and command are the same tip.
    const own = opts.key?.trim().slice(0, TIP_LIMITS.key);
    const key = `agent:${own || createHash("sha256").update(`${opts.title}\n${opts.action?.command ?? ""}`).digest("hex").slice(0, 16)}`;
    const blocked = this.blocked(key);
    if (blocked) return { ok: false, ...blocked };
    const existing = this.live(key);
    if (existing && existing.state === "running") return { ok: true, tip: publicTip(existing) };
    if (!existing) {
      const open = this.data.tips.filter((t) => t.sessionId === opts.sessionId && t.state === "open").length;
      if (open >= TIP_LIMITS.perSession) return { ok: false, reason: "limit" };
    }
    const tip: StoredTip = {
      id: existing?.id ?? this.freshId(),
      key,
      source: "agent",
      title: opts.title,
      ...(opts.why ? { why: opts.why } : {}),
      ...(opts.action ? { action: opts.action } : {}),
      sessionId: opts.sessionId,
      ...(opts.agent ? { agent: opts.agent } : {}),
      state: "open",
      createdAt: this.iso(),
      ...(opts.action ? { run: { shell: opts.action.command, ...(opts.cwd ? { cwd: opts.cwd } : {}) } } : {}),
      ...(opts.subagentId ? { subagentId: opts.subagentId } : {}),
      ...(opts.unless ? { unless: { shell: opts.unless, ...(opts.cwd ? { cwd: opts.cwd } : {}) } } : {}),
    };
    if (existing) this.data.tips = this.data.tips.filter((t) => t.id !== existing.id);
    this.data.tips.push(tip);
    this.changed();
    return { ok: true, tip: publicTip(tip) };
  }

  /** An agent takes its tip back (`tc tip --remove`). Only its session's, and only while it's open. */
  withdraw(sessionId: string, id: string): TipInfo | null {
    const tip = this.data.tips.find((t) => t.id === normalizeTipId(id) && t.sessionId === sessionId);
    if (!tip || tip.state !== "open") return null;
    this.data.tips = this.data.tips.filter((t) => t !== tip);
    this.changed();
    return publicTip(tip);
  }

  private freshId(): string {
    let id = newTipId();
    while (this.data.tips.some((t) => t.id === id)) id = newTipId();
    return id;
  }

  /** Run a tip's action. Resolves once it has started; the outcome follows as an update. */
  accept(id: string): TipInfo {
    const tip = this.data.tips.find((t) => t.id === normalizeTipId(id));
    if (!tip || tip.hidden || tip.state === "dismissed" || tip.state === "done") throw new Error("That tip is gone.");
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
    return this.runs.get(normalizeTipId(id)) ?? Promise.resolve();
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
      // Closed or withdrawn meanwhile: nothing to show.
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
        // The condition a built-in tip was raised for should be gone now.
        if (tip.source === "teacode") void this.refresh();
      }
    })().finally(() => this.runs.delete(tip.id));
    this.runs.set(tip.id, run);
    return run;
  }

  /** "Not now" (put off for a few days) or "Don't show again" (`forever`). Also closes a failed tip. */
  dismiss(id: string, forever = false): boolean {
    const tip = this.data.tips.find((t) => t.id === normalizeTipId(id));
    if (!tip || tip.state === "dismissed" || tip.hidden) return false;
    if (tip.state === "running") throw new Error("That tip is still running.");
    if (tip.state !== "done") {
      if (forever) {
        if (!this.data.muted.includes(tip.key)) this.data.muted.push(tip.key);
        tip.muted = true;
      } else {
        this.data.snoozed[tip.key] = this.iso(this.now() + TIP_SNOOZE_MS);
      }
    }
    // A run's outcome is kept for `tc tip --status`; the card just closes.
    if (tip.state === "open") tip.state = "dismissed";
    else tip.hidden = true;
    this.changed();
    return true;
  }

  /** Forget a deleted session's tips. */
  dropSession(sessionId: string): void {
    const before = this.data.tips.length;
    this.data.tips = this.data.tips.filter((t) => t.sessionId !== sessionId);
    if (this.data.tips.length !== before) this.changed();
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

  /**
   * Whether an agent tip's `--unless` check passes now: run like its action
   * (bash in the session's folder, without the agent's credentials), cut
   * short after a few seconds. Exit 0: the tip no longer applies.
   */
  async unlessHolds(shell: string, cwd?: string): Promise<boolean> {
    try {
      const { exitCode } = await this.runner({ shell, ...(cwd ? { cwd } : {}), timeoutMs: UNLESS_TIMEOUT_MS });
      return exitCode === 0;
    } catch {
      return false;
    }
  }

  /** Runs every waiting agent tip's `--unless` check; a tip whose check passes is taken away. */
  private async checkUnless(): Promise<boolean> {
    const waiting = (t: StoredTip) => !t.hidden && (t.state === "open" || t.state === "failed");
    const checked = this.data.tips.filter((t) => t.unless && waiting(t));
    const holds = await Promise.all(checked.map((t) => this.unlessHolds(t.unless!.shell, t.unless!.cwd)));
    // Accepted or closed meanwhile: left as it is.
    const gone = new Set(checked.filter((t, i) => holds[i] && waiting(t)).map((t) => t.id));
    if (gone.size === 0) return false;
    this.data.tips = this.data.tips.filter((t) => !gone.has(t.id));
    return true;
  }

  /**
   * Re-run the detectors (new conditions become tips, gone ones take their
   * tips away) and agent tips' `--unless` checks.
   */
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
        if (await this.checkUnless()) this.changed();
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
          !(t.source === "teacode" && t.key.startsWith(`${detector.id}:`) && !keys.has(t.key) && (t.state === "open" || t.state === "failed")),
      );
      if (this.data.tips.length !== before) changed = true;
      for (const c of found) {
        if (this.blocked(c.key) || this.live(c.key)) continue;
        // A run that just succeeded is still on the card.
        if (this.data.tips.some((t) => t.key === c.key && t.state === "done" && this.list().some((l) => l.id === t.id))) continue;
        this.data.tips.push({
          id: this.freshId(),
          key: c.key,
          source: "teacode",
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
