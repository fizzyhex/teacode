import { spawn, type Subprocess } from "bun";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { AgentRole, ToolReview, ToolRunInfo } from "@teacode/protocol";
import { getSessionChatDir, getSessionTmpDir, resolveCwd, toDisplayPath } from "../storage/paths.ts";
import type { SessionStore } from "../storage/session-store.ts";
import {
  backgroundCapNote,
  longToolResultNote,
  movedToBackgroundByUserNote,
  movedToBackgroundNote,
  shellAlreadyRunningNote,
  shellSleepStoppedNote,
  shellYieldNote,
  shellLeftRunningNote,
  shellYieldRanOutNote,
  stopShellHintNote,
  silentCurlHintNote,
  type RunningShellLine,
} from "../context/system-prompt.ts";
import { ensureTeacodeBinShims } from "./bin-shims.ts";
import type { SandboxPrepared } from "../sandbox/service.ts";
import { keptOutput } from "./kept-output.ts";
import { DEFAULT_OUTPUT_LIMITS, trimOutput, type OutputLimits } from "../context/tool-output.ts";
import {
  DEFAULT_BACKGROUND_SOFT_CAP,
  DEFAULT_YIELD_FLOOR_SECONDS,
  DEFAULT_YIELD_MAX_SECONDS,
  DEFAULT_YIELD_SECONDS,
} from "./bash-tool-schema.ts";

export { DEFAULT_BACKGROUND_SOFT_CAP, DEFAULT_YIELD_FLOOR_SECONDS, DEFAULT_YIELD_MAX_SECONDS, DEFAULT_YIELD_SECONDS };

/**
 * The most of a command's output a tool result shows inline when no context
 * window is known (chars; lines: `DEFAULT_OUTPUT_LIMITS`). The engine passes
 * limits scaled to the model's window (`toolOutputLimits`, context/tool-output.ts).
 */
export const MAX_INLINE_TOOL_OUTPUT = DEFAULT_OUTPUT_LIMITS.maxChars;
/** The finished note of a background shell nobody waited on is unasked-for context: kept smaller. */
export const MAX_FINISHED_NOTE_OUTPUT = 4_000;

/** What a shell keeps of its output in memory (chars): the start and a rolling tail. The log file keeps it all. */
export const OUTPUT_HEAD_CHARS = 64 * 1024;
export const OUTPUT_TAIL_CHARS = 1024 * 1024;

/**
 * A shell's output in memory: the first `headCap` chars and the last
 * `tailCap`, so a chatty server running for days doesn't grow the daemon's
 * heap. Anything between is only in the log file.
 */
export class OutputBuffer {
  private head = "";
  private tail = "";
  private dropped = 0;

  constructor(
    private readonly headCap = OUTPUT_HEAD_CHARS,
    private readonly tailCap = OUTPUT_TAIL_CHARS,
    initial = "",
  ) {
    if (initial) this.append(initial);
  }

  append(chunk: string): void {
    if (!chunk) return;
    if (this.head.length < this.headCap && this.tail.length === 0) {
      const room = this.headCap - this.head.length;
      this.head += chunk.slice(0, room);
      chunk = chunk.slice(room);
      if (!chunk) return;
    }
    this.tail += chunk;
    // Trim in steps, not on every chunk, so appending stays cheap.
    if (this.tail.length > this.tailCap + (this.tailCap >> 2)) {
      const cut = this.tail.length - this.tailCap;
      this.dropped += cut;
      this.tail = this.tail.slice(cut);
    }
  }

  /** Chars cut from the middle (only in the log). */
  get droppedChars(): number {
    return this.dropped;
  }

  toString(): string {
    if (this.dropped === 0) return this.head + this.tail;
    return `${this.head}\n...[${this.dropped} chars not kept in memory; the log has them]...\n${this.tail}`;
  }
}

export interface ResolvedShell {
  binary: string;
  argsPrefix: string[];
  /** How a script file is run (see scriptArgv). */
  kind: "bash" | "wsl" | "cmd" | "powershell";
}

export function gitForWindowsRoots(env: Record<string, string | undefined> = process.env): string[] {
  const roots = [
    "C:\\Program Files\\Git",
    "C:\\Program Files (x86)\\Git",
  ];
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    roots.push(join(localAppData, "Programs", "Git"));
  }
  return roots;
}

/** Locate `git` on PATH or in standard Windows Git install folders (including per-user `%LOCALAPPDATA%\Programs\Git`). */
export function findGitExecutable(
  opts: {
    platform?: string;
    env?: Record<string, string | undefined>;
    exists?: (p: string) => boolean;
    which?: (cmd: string) => string | null;
  } = {},
): string | null {
  const platform = opts.platform ?? process.platform;
  const which = opts.which ?? ((c: string) => Bun.which(c));
  const exists = opts.exists ?? existsSync;
  const found = which("git");
  if (found) return found;
  if (platform === "win32") {
    for (const root of gitForWindowsRoots(opts.env)) {
      for (const rel of ["cmd\\git.exe", "bin\\git.exe"]) {
        const candidate = join(root, rel);
        if (exists(candidate)) return candidate;
      }
    }
  }
  return null;
}

export function resolveBashExecutable(
  opts: {
    platform?: string;
    env?: Record<string, string | undefined>;
    exists?: (p: string) => boolean;
    which?: (cmd: string) => string | null;
  } = {},
): ResolvedShell {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const which = opts.which ?? ((c: string) => Bun.which(c));

  if (env.TEACODE_BASH && exists(env.TEACODE_BASH)) {
    return { binary: env.TEACODE_BASH, argsPrefix: ["-c"], kind: "bash" };
  }

  if (platform === "win32") {
    const candidates: string[] = [];
    for (const root of gitForWindowsRoots(env)) {
      candidates.push(join(root, "usr", "bin", "bash.exe"));
      candidates.push(join(root, "bin", "bash.exe"));
    }
    for (const c of candidates) {
      if (exists(c)) {
        return { binary: c, argsPrefix: ["-c"], kind: "bash" };
      }
    }
    const foundBash = which("bash");
    if (foundBash) {
      return { binary: foundBash, argsPrefix: ["-c"], kind: "bash" };
    }
    const foundWsl = which("wsl");
    if (foundWsl) {
      return { binary: foundWsl, argsPrefix: ["bash", "-c"], kind: "wsl" };
    }
    return { binary: "cmd.exe", argsPrefix: ["/c"], kind: "cmd" };
  }

  if (exists("/bin/bash")) return { binary: "/bin/bash", argsPrefix: ["-c"], kind: "bash" };
  const whichBash = which("bash");
  if (whichBash) return { binary: whichBash, argsPrefix: ["-c"], kind: "bash" };
  return { binary: "/bin/sh", argsPrefix: ["-c"], kind: "bash" };
}

/** For Git Bash on Windows, its `usr/bin` and `bin` folders (where bash, sh and the unix tools live). */
export function gitBashPathDirs(shell: ResolvedShell): string[] {
  if (process.platform !== "win32" || shell.kind !== "bash") return [];
  const m = /^(.*\\Git)\\(?:usr\\)?bin\\bash\.exe$/i.exec(shell.binary);
  if (!m) return [];
  return [`${m[1]}\\usr\\bin`, `${m[1]}\\bin`].filter((d) => existsSync(d));
}

export function resolvePowerShellExecutable(): ResolvedShell {
  if (process.env.TEACODE_POWERSHELL && existsSync(process.env.TEACODE_POWERSHELL)) {
    return { binary: process.env.TEACODE_POWERSHELL, argsPrefix: ["-NoProfile", "-Command"], kind: "powershell" };
  }

  const foundPwsh = Bun.which("pwsh");
  if (foundPwsh) {
    return { binary: foundPwsh, argsPrefix: ["-NoProfile", "-Command"], kind: "powershell" };
  }

  if (process.platform === "win32") {
    const foundPs = Bun.which("powershell");
    if (foundPs) {
      return { binary: foundPs, argsPrefix: ["-NoProfile", "-Command"], kind: "powershell" };
    }
    const winPs = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    if (existsSync(winPs)) {
      return { binary: winPs, argsPrefix: ["-NoProfile", "-Command"], kind: "powershell" };
    }
  }

  return resolveBashExecutable();
}

/**
 * Writes `code` to a script file and returns the argv that runs it.
 *
 * Scripts are never passed as a `-c`/`-Command` argument: on Windows the MSYS
 * runtime behind Git Bash corrupts long multi-line arguments (a heredoc is cut
 * at ~8 KB and bash still exits 0), and any argument past ~32 KB makes the
 * spawn fail with ENAMETOOLONG. A file has neither limit on any platform.
 */
export function writeScriptFile(
  dir: string,
  name: string,
  code: string,
  shell: ResolvedShell,
  opts: { startMarker?: boolean } = {},
): { argv: string[]; path: string; marked: boolean } {
  mkdirSync(dir, { recursive: true });
  const ext = shell.kind === "powershell" ? "ps1" : shell.kind === "cmd" ? "cmd" : "sh";
  const path = join(dir, `${name}.${ext}`);
  let marked = false;
  if (shell.kind === "powershell") {
    // Windows PowerShell 5.1 reads BOM-less .ps1 files as ANSI.
    writeFileSync(path, `\uFEFF${code}`, "utf8");
  } else if (shell.kind === "cmd") {
    writeFileSync(path, `@echo off\r\n${code.replace(/\r?\n/g, "\r\n")}\r\n`, "utf8");
  } else {
    // On the first line, so the script's own line numbers (in bash errors) stay the same.
    marked = Boolean(opts.startMarker);
    const body = marked ? `${START_MARKER_CMD}${code}` : code;
    writeFileSync(path, body.endsWith("\n") ? body : `${body}\n`, "utf8");
  }
  return { argv: scriptArgv(shell, path), path, marked };
}

/**
 * What a bash script writes to stderr before anything else, so the yield
 * clock starts once the command really runs rather than when bash was asked to
 * start (a cold or busy Git Bash can take seconds): \x1e, bash's own pid
 * (`$$`), \x1f. Under Git Bash that pid is also the process group of all it
 * forks, which is how what it leaves running is found once it has exited (see
 * killProcessTree). Stripped from the output, as are bash's own start-up
 * warnings before it ("bash: warning: could not find /tmp"), which only the log
 * keeps. Anything else before it is shown: bash reads the script's whole first
 * command, heredocs and all, before running the marker, and may complain of it.
 */
const START_MARKER_CMD = "printf '\\036%s\\037' \"$$\" >&2; ";

const START_MARKER_RE = /\x1e(\d+)\x1f/;
const BASH_STARTUP_WARNING_RE = /^(?:.*[\\/])?bash(?:\.exe)?: warning: .*\r?\n/gm;
/** Without a marker in this much, there won't be one. */
const START_MARKER_WITHIN = 16 * 1024;

/** Takes the start marker, and bash's start-up warnings before it, off a script's stderr. */
export class StartMarkerFilter {
  private held = "";
  private waiting = true;

  /** `text` is the command's own; `started` comes once, with the marker. */
  push(chunk: string): { text: string; started?: { pid: number; warnings: string } } {
    if (!this.waiting) return { text: chunk };
    this.held += chunk;
    const m = START_MARKER_RE.exec(this.held);
    if (!m && this.held.length <= START_MARKER_WITHIN) return { text: "" };
    this.waiting = false;
    const held = this.release();
    if (!m) return { text: held };
    const before = held.slice(0, m.index);
    return {
      text: before.replace(BASH_STARTUP_WARNING_RE, "") + held.slice(m.index + m[0].length),
      started: { pid: Number(m[1]), warnings: (before.match(BASH_STARTUP_WARNING_RE) ?? []).join("") },
    };
  }

  /** What is held back: shown when the marker is late, or never came (bash didn't get to the script). */
  release(): string {
    const text = this.held;
    this.held = "";
    return text;
  }
}

/**
 * Once bash itself has exited, how long its output may take to drain (ms).
 * Past that, whatever still holds the pipes (a `cmd &` it started) is left
 * running in the background and the command's result is returned.
 */
export const LEFTOVER_GRACE_MS = 200;

function scriptArgv(shell: ResolvedShell, path: string): string[] {
  const fwd = path.replace(/\\/g, "/");
  switch (shell.kind) {
    case "powershell":
      return [shell.binary, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path];
    case "cmd":
      return [shell.binary, "/d", "/c", path];
    case "wsl": {
      const m = /^([a-zA-Z]):\/(.*)$/.exec(fwd);
      return [shell.binary, "bash", m ? `/mnt/${m[1]!.toLowerCase()}/${m[2]}` : fwd];
    }
    default:
      return [shell.binary, fwd];
  }
}

/** Bash's sign that a script ended before its own end: the heredoc or quote was never closed. */
const TRUNCATED_SCRIPT_RE =
  /here-document at line \d+ delimited by end-of-file|unexpected EOF while looking for matching|syntax error: unexpected end of file/;

export function truncatedScriptNote(output: string): string | null {
  if (!TRUNCATED_SCRIPT_RE.test(output)) return null;
  return (
    "[teacode] The shell reached the end of the script before a heredoc or quote was closed, " +
    "so part of the command did not run as written (any file it wrote may be incomplete). " +
    "Marked as failed. Check the files this command wrote and redo the step."
  );
}

/**
 * Processes forked by MSYS/Git Bash are not Windows children of bash.exe, so
 * `taskkill /T` misses them (e.g. the dev server in `cd app && npm run dev`)
 * and they keep the output pipes open. Kill them through MSYS: map the Windows
 * PID to its MSYS process group and kill the whole group. A no-op for PIDs that
 * are not MSYS processes.
 */
const MSYS_GROUP_KILL =
  'pg=$(ps | awk -v w="$1" \'$4==w{print $3; exit}\'); [ -n "$pg" ] && kill -9 -- "-$pg"';
/** The Windows PIDs of an MSYS process group's members. */
const MSYS_GROUP_WINPIDS = 'ps | awk -v g="$1" \'$3==g{print $4}\'';

type ShellProc = Subprocess<"ignore" | "pipe", "pipe", "pipe">;

const quietSync = { windowsHide: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;

function taskkillTree(winPid: number): void {
  try {
    Bun.spawnSync(["taskkill", "/PID", String(winPid), "/T", "/F"], quietSync);
  } catch {
    // Gone already
  }
}

/**
 * Kill an MSYS process group: each member's Windows process tree first (a
 * native program such as node.exe has native children MSYS doesn't know of),
 * then the group through MSYS.
 */
function killMsysGroup(msysBash: string, pgid: number): void {
  try {
    const listed = Bun.spawnSync([msysBash, "-c", MSYS_GROUP_WINPIDS, "_", String(pgid)], {
      ...quietSync,
      stdout: "pipe",
    });
    for (const w of listed.stdout.toString().split(/\s+/)) {
      const winPid = Number(w);
      if (Number.isInteger(winPid) && winPid > 0) taskkillTree(winPid);
    }
    Bun.spawnSync([msysBash, "-c", 'kill -9 -- "-$1" 2>/dev/null', "_", String(pgid)], quietSync);
  } catch {
    // Nothing left of it
  }
}

/**
 * Kill a shell and everything it started, whether bash itself has exited or not.
 * - Windows (Git Bash): its MSYS process group (bash's pid, from the start
 *   marker) or, without one, the group looked up from bash's Windows PID; then
 *   bash's Windows tree. A Windows PID is only used while bash runs, since a
 *   dead one may already belong to another process.
 * - POSIX: agent shells start in their own process group (`detached`), so the
 *   group is signalled, which reaches what bash left running too.
 */
function killProcessTree(proc: ShellProc, opts: { msysBash?: string; msysPgid?: number; group?: boolean } = {}): void {
  const alive = proc.exitCode === null && proc.signalCode === null;
  const pid = typeof proc.pid === "number" && proc.pid > 0 ? proc.pid : 0;
  if (process.platform === "win32" && pid) {
    if (opts.msysBash && opts.msysPgid) killMsysGroup(opts.msysBash, opts.msysPgid);
    else if (opts.msysBash && alive) {
      try {
        Bun.spawnSync([opts.msysBash, "-c", MSYS_GROUP_KILL, "_", String(pid)], quietSync);
      } catch {
        // Fall through to taskkill
      }
    }
    if (alive) taskkillTree(pid);
  } else if (opts.group && pid) {
    try {
      process.kill(-pid, "SIGTERM");
      // Whatever ignores SIGTERM goes a moment later.
      setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // All gone
        }
      }, 2_000).unref?.();
    } catch {
      // No such group
    }
  }
  if (!alive) return;
  try {
    proc.kill();
  } catch {
    // Already exited
  }
}

export interface ShellRunResult {
  tool: ToolRunInfo;
  backgrounded: boolean;
  outputForAgent: string;
  logDisplayPath: string;
}

interface ActiveProcess {
  id: string;
  runId?: string;
  sessionId: string;
  proc: ShellProc;
  info: ToolRunInfo;
  logPath: string;
  logDisplayPath: string;
  output: OutputBuffer;
  /** The MCP call that started it, so the client's `notifications/cancelled` can stop it. */
  callId?: string;
  /** commandKey: refuses a second copy while it runs. */
  key?: string;
  listeners: Set<(chunk: string) => void>;
  isInteractive?: boolean;
  subagentId?: string;
  /** Killed on request (tool.stop, terminal.stop, a stopped subagent): it never ends "completed". */
  killed?: boolean;
  /** Stopped by its own agent (`tc stop`, a cancelled MCP call) or with its subagent: no "finished" note. */
  quiet?: boolean;
  /** Set while an agent waits for this shell: ends the wait early, leaving it running in the background. */
  stopWaiting?: () => void;
  /** The user moved it to the background rather than the yield running out: to send a message (message.sendNow), or from its card (tool.background). */
  movedByUser?: "message" | "card";
  /** Blocking `tc` commands in it (an unanswered `tc ask`, `tc wait`, `tc delegate`): never auto-backgrounded meanwhile. */
  holds: number;
  /** Set when the wait ran out during a hold: what to do once the last hold ends. */
  onHoldsReleased?: () => void;
  /** `tc wait` calls blocked on it; when one gets its result, no "finished" note is needed. */
  waiters: number;
  /** When it last printed something (its start, until then): a `tc wait` on a silent shell ends itself. */
  lastOutputAt?: number;
  /** Settles once it has ended and its result is recorded. */
  ended?: Promise<{ exitCode: number | null; text: string }>;
  /** Bash's MSYS pid, its process group (from the start marker; see killProcessTree). */
  msysPgid?: number;
  /** Started in its own process group (POSIX agent shells). */
  group?: boolean;
  /** Bash exited but what it started (`cmd &`) still holds the output: it runs on in the background. */
  leftover?: boolean;
  /** Who stopped it when that wasn't its own agent (see killProcess). */
  stoppedBy?: ShellStopper;
  /** Runs in the session's sandbox (its worker kills it, and everything it started, as one). */
  sandboxed?: boolean;
}

/**
 * Which sessions run sandboxed (sandbox/service.ts): null for a session that
 * doesn't (its commands run exactly as before), a runner for one that does,
 * or a refusal when it does and can't run anything now (never unsandboxed).
 */
export interface ShellSandbox {
  prepare(sessionId: string, opts: { cwd?: string }): Promise<SandboxPrepared | null>;
}

/** `'…'` for bash, with the path in forward slashes (Git Bash takes `C:/…`). */
function bashQuotedPath(path: string): string {
  return `'${path.replace(/\\/g, "/").replace(/'/g, `'\\''`)}'`;
}

/** Who stopped a shell from outside its agent: told to the agent in the finished note. */
export type ShellStopper = "user";

/** A command about to run, for the gate (the protected-process guard, then the approval mode). */
export interface ShellGateRequest {
  sessionId: string;
  subagentId?: string;
  command: string;
  cwd: string;
  /** The shell id it will run as. */
  toolId: string;
  title: string;
}

/** Run it (with how it was reviewed, if it was), or refuse it with the reason the agent gets. */
export type ShellGateVerdict = { allow: true; review?: ToolReview } | { allow: false; message: string; review: ToolReview };

/** A verdict at once (Unrestricted, so a command starts without a tick's delay) or after a review. */
export type ShellGate = (req: ShellGateRequest) => ShellGateVerdict | Promise<ShellGateVerdict>;

/** How a background shell ended, for its finished note. */
export interface ShellEnding {
  shellId: string;
  /** It was what a `cmd &` left running after bash exited. */
  leftover?: boolean;
  /** Stopped in teacode by someone other than its agent. */
  stoppedBy?: ShellStopper;
  /** Killed by this signal from outside teacode (POSIX). */
  signal?: string;
}

/** How much of a running shell's last output a `tc wait` that ends early shows. */
const WAIT_TAIL_LINES = 15;
const WAIT_TAIL_CHARS = 1_500;

/** How a `tc wait` on a shell came out. */
export type ShellWaitResult =
  | { state: "done"; exitCode: number | null; text: string }
  /** `message`: the wait ended early because one arrived for the waiting agent. `quietMs`: how long it has printed nothing. */
  | { state: "running"; logDisplayPath: string; quietMs: number; tail: string; message?: boolean }
  | { state: "unknown" };

function numberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** How long agent shells wait, and how many may pile up in the background. */
export interface ShellLimits {
  /** The least a yield is raised to (s). Env TEACODE_SHELL_YIELD_FLOOR. */
  yieldFloorSeconds: number;
  /** The wait when no yield is given (s). Env TEACODE_SHELL_YIELD_DEFAULT. */
  defaultYieldSeconds: number;
  /** The most any wait lasts, `yield: 0` included (s). Env TEACODE_SHELL_YIELD_MAX. */
  maxYieldSeconds: number;
  /**
   * Background shells per session at which a command stops moving to the
   * background when its yield runs out: it waits up to the max instead.
   * Env TEACODE_SHELL_BACKGROUND_CAP.
   */
  backgroundSoftCap: number;
  /** How long `background: true` watches a new shell for early output or a quick exit (ms). */
  backgroundPeekMs: number;
  /** In-memory output kept per shell (see OutputBuffer). */
  outputHeadChars: number;
  outputTailChars: number;
}

export function shellLimitsFromEnv(): ShellLimits {
  return {
    yieldFloorSeconds: numberFromEnv("TEACODE_SHELL_YIELD_FLOOR", DEFAULT_YIELD_FLOOR_SECONDS),
    defaultYieldSeconds: numberFromEnv("TEACODE_SHELL_YIELD_DEFAULT", DEFAULT_YIELD_SECONDS),
    maxYieldSeconds: numberFromEnv("TEACODE_SHELL_YIELD_MAX", DEFAULT_YIELD_MAX_SECONDS),
    backgroundSoftCap: Math.floor(numberFromEnv("TEACODE_SHELL_BACKGROUND_CAP", DEFAULT_BACKGROUND_SOFT_CAP)),
    backgroundPeekMs: 3_000,
    outputHeadChars: OUTPUT_HEAD_CHARS,
    outputTailChars: OUTPUT_TAIL_CHARS,
  };
}

/**
 * How long runShell waits (ms) once the command runs before moving it to the
 * background. A missing yield gets the default; 0 (or less) gets the max; any
 * other yield is raised to the floor, so a command merely slower than the
 * model guessed still finishes in the foreground. Nothing waits past the max:
 * a model passing milliseconds (`yield: 120000`) waits 30 min, not 33 h.
 */
export function effectiveYieldMs(
  yieldSeconds: number | undefined,
  limits: Pick<ShellLimits, "yieldFloorSeconds" | "defaultYieldSeconds" | "maxYieldSeconds">,
): number {
  const { yieldFloorSeconds: floor, defaultYieldSeconds: dflt, maxYieldSeconds: max } = limits;
  let seconds: number;
  if (yieldSeconds === undefined || !Number.isFinite(yieldSeconds)) seconds = Math.max(dflt, floor);
  else if (yieldSeconds <= 0) seconds = max;
  else seconds = Math.max(yieldSeconds, floor);
  return Math.max(50, Math.min(seconds, max) * 1000);
}

/**
 * Claude Code's rule: a command that starts with `sleep` is stopped, not
 * moved to the background, when its wait runs out. `sleep 300; cat log` in
 * the background only adds to the pile.
 */
export function startsWithSleep(command: string): boolean {
  return /^\s*sleep(\s|$)/.test(command);
}

/** The same command in the same folder: whitespace at the ends and line endings don't count. */
function commandKey(command: string, cwd: string): string {
  return `${cwd}\u0000${command.replace(/\r\n/g, "\n").trim()}`;
}

/** One running shell, as `tc ps` and the background notes list it. */
export interface RunningShell extends RunningShellLine {
  command?: string;
  status: ToolRunInfo["status"];
  logDisplayPath: string;
  subagentId?: string;
  /** The shell's own OS process id (bash's, on Windows its Windows pid). */
  pid?: number;
}

/** A shell the user moved to the background so the agent could read a message. */
export interface BackgroundedShell {
  id: string;
  title: string;
  logDisplayPath: string;
}

export interface ShellManagerCallbacks {
  onStarted?: (sessionId: string, tool: ToolRunInfo, subagentId?: string) => void;
  onOutput?: (sessionId: string, toolId: string, chunk: string, subagentId?: string) => void;
  onBackgrounded?: (sessionId: string, toolId: string, logDisplayPath: string, subagentId?: string) => void;
  onFinished?: (
    sessionId: string,
    tool: ToolRunInfo,
    preview: string,
    logDisplayPath: string,
    wasBackgrounded: boolean,
    subagentId?: string,
    ending?: ShellEnding,
  ) => void;
}

export class ShellManager {
  private readonly active = new Map<string, ActiveProcess>();
  private readonly shell = resolveBashExecutable();
  private readonly powershell = resolvePowerShellExecutable();
  private readonly binDir: string;
  private daemonHttpUrl?: string;
  private daemonToken?: string;
  private sessionTokens: ((sessionId: string, opts: { sandboxed: boolean }) => string) | null = null;
  /** Per-turn variables an agent's shell gets on top (the Discord proxy's TEACODE_DISCORD_CAP). */
  private agentEnv: ((sessionId: string, subagentId?: string) => Record<string, string | undefined>) | null = null;
  /** Waits and caps (see ShellLimits); the defaults, or the env's. */
  readonly limits: ShellLimits;
  /** Open `tc wait` requests (see endWaits). */
  private readonly waits = new Set<{ sessionId: string; subagentId?: string; end: () => void }>();
  /** Ended shells' results for `tc wait`, newest last. */
  private readonly ended = new Map<string, { sessionId: string; exitCode: number | null; text: string }>();
  /** MCP calls cancelled before their shell started (see cancelCall). */
  private readonly cancelledCalls = new Set<string>();
  /** Checks each agent command before it runs (see setGate). */
  private gate: ShellGate | null = null;
  /** Routes sandboxed sessions' commands through their sandbox (see setSandbox). */
  private sandbox: ShellSandbox | null = null;

  constructor(
    private readonly store: SessionStore,
    private readonly callbacks: ShellManagerCallbacks = {},
    opts: Partial<ShellLimits> = {},
  ) {
    this.binDir = ensureTeacodeBinShims(join(this.store.paths.tmpRoot, "bin"));
    const fromEnv = shellLimitsFromEnv();
    const given = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) as Partial<ShellLimits>;
    this.limits = { ...fromEnv, ...given };
  }

  /**
   * The check every agent command passes before it runs: the protected-process
   * guard in every mode, then the session's approval mode. A refused command
   * never starts; its reason is the tool result.
   */
  setGate(gate: ShellGate | null): void {
    this.gate = gate;
  }

  /**
   * Sandboxed sessions: every command runShell starts for them (agents' bash,
   * the MCP bash tool, background shells, script buttons, and so every `tc`
   * run inside them) runs in the session's sandbox, or not at all.
   */
  setSandbox(sandbox: ShellSandbox | null): void {
    this.sandbox = sandbox;
  }

  /** Seconds a yield is raised to (see effectiveYieldMs). */
  get yieldFloorSeconds(): number {
    return this.limits.yieldFloorSeconds;
  }

  /**
   * The agent shells still running in a session (or one subagent of it, or
   * the main agent alone with `subagentId` undefined and `anyAgent` false),
   * oldest first.
   */
  listShells(sessionId: string, opts: { subagentId?: string; anyAgent?: boolean; exclude?: string } = {}): RunningShell[] {
    const out: RunningShell[] = [];
    for (const p of this.active.values()) {
      if (p.sessionId !== sessionId || p.isInteractive || p.id === opts.exclude) continue;
      if (!opts.anyAgent && p.subagentId !== opts.subagentId) continue;
      out.push({
        id: p.id,
        title: p.info.title,
        command: p.info.command,
        status: p.info.status,
        startedAt: p.info.startedAt,
        logDisplayPath: p.logDisplayPath,
        subagentId: p.subagentId,
        pid: typeof p.proc.pid === "number" && p.proc.pid > 0 ? p.proc.pid : undefined,
      });
    }
    return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /**
   * The OS process ids of a running shell: its root first, then what it started
   * (bash's MSYS process group on Windows, its process group elsewhere), so an
   * agent can tell its own processes from anyone else's. Best effort: the root
   * alone when the tree can't be read.
   */
  async shellPids(shellId: string): Promise<number[]> {
    const p = this.active.get(shellId);
    const root = p && typeof p.proc.pid === "number" && p.proc.pid > 0 ? p.proc.pid : 0;
    if (!p || !root) return [];
    const pids = [root];
    // A sandboxed shell's processes belong to the sandbox user: its broker's pid is all there is to give.
    if (p.sandboxed) return pids;
    try {
      let cmd: string[] | null = null;
      if (process.platform === "win32") {
        const bash = this.msysBash();
        if (bash && p.msysPgid) cmd = [bash, "-c", MSYS_GROUP_WINPIDS, "_", String(p.msysPgid)];
      } else if (p.group) cmd = ["pgrep", "-g", String(root)];
      if (cmd) {
        const proc = Bun.spawn(cmd, { windowsHide: true, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
        const timer = setTimeout(() => proc.kill(), 2_000);
        const text = await new Response(proc.stdout).text();
        clearTimeout(timer);
        for (const w of text.split(/\s+/)) {
          const n = Number(w);
          if (Number.isInteger(n) && n > 0 && !pids.includes(n)) pids.push(n);
        }
      }
    } catch {
      // The root alone
    }
    return pids;
  }

  /** A running agent shell's session and agent, or null. */
  shellOwner(shellId: string): { sessionId: string; subagentId?: string } | null {
    const p = this.active.get(shellId);
    if (!p || p.isInteractive) return null;
    return { sessionId: p.sessionId, subagentId: p.subagentId };
  }

  /** The session's shells in the background now (every agent's). */
  backgroundCount(sessionId: string): number {
    let n = 0;
    for (const p of this.active.values()) {
      if (p.sessionId === sessionId && !p.isInteractive && p.info.status === "backgrounded") n++;
    }
    return n;
  }

  /**
   * An MCP client cancelled the call that runs (or is about to run) a shell:
   * returns that shell's id so the caller stops it, or null when it hasn't
   * started yet, in which case it never will.
   */
  cancelCall(sessionId: string, callId: string): string | null {
    for (const p of this.active.values()) {
      if (p.sessionId === sessionId && p.callId === callId) return p.id;
    }
    this.cancelledCalls.add(`${sessionId}:${callId}`);
    while (this.cancelledCalls.size > 200) {
      const oldest = this.cancelledCalls.values().next().value;
      if (oldest === undefined) break;
      this.cancelledCalls.delete(oldest);
    }
    return null;
  }

  /** The MSYS bash used to kill forked children on Windows (see killProcessTree). */
  private msysBash(): string | undefined {
    return process.platform === "win32" && this.shell.kind === "bash" ? this.shell.binary : undefined;
  }

  setDaemonHttpUrl(url: string, token?: string): void {
    this.daemonHttpUrl = url;
    this.daemonToken = token;
  }

  /**
   * Where each shell's TEACODE_DAEMON_TOKEN comes from: a token bound to its
   * session (see auth/agent-tokens.ts), flagged for sandboxed shells. Unset
   * (tests): unsandboxed shells get the daemon's agent token, sandboxed ones none.
   */
  setSessionTokens(mint: ((sessionId: string, opts: { sandboxed: boolean }) => string) | null): void {
    this.sessionTokens = mint;
  }

  private tokenFor(sessionId: string, sandboxed: boolean): string | undefined {
    if (this.sessionTokens) return this.sessionTokens(sessionId, { sandboxed });
    return sandboxed ? undefined : this.daemonToken;
  }

  /**
   * Variables for each agent shell, read when it starts (never the user's own
   * terminals). Each command is a new process, so a value that changes per
   * turn reaches the next command; one still running keeps what it started with.
   */
  setAgentEnvProvider(provider: ((sessionId: string, subagentId?: string) => Record<string, string | undefined>) | null): void {
    this.agentEnv = provider;
  }

  /**
   * A sandboxed command's variables: the sandbox's own (PATH, HOME, TMP…) and
   * teacode's, nothing else of the daemon's environment (srt passes nothing
   * else into the sandbox either).
   */
  private buildSandboxEnv(sessionId: string, base: Record<string, string>, extra: Record<string, string | undefined>): Record<string, string> {
    const env: Record<string, string> = { ...base, TERM: "xterm-256color" };
    if (this.daemonHttpUrl) env.TEACODE_DAEMON_HTTP = this.daemonHttpUrl;
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined && k !== "TEACODE_DAEMON_TOKEN") env[k] = v;
    }
    // The session's own token, flagged sandboxed: never the daemon's agent token.
    const token = this.tokenFor(sessionId, true);
    if (token) env.TEACODE_DAEMON_TOKEN = token;
    else delete env.TEACODE_DAEMON_TOKEN;
    return env;
  }

  private buildChildEnv(sessionId: string, extra: Record<string, string | undefined> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    let existingPath = "";
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (k.toUpperCase() === "PATH") {
        existingPath = existingPath ? `${existingPath}${delimiter}${v}` : v;
      } else {
        env[k] = v;
      }
    }
    // Git Bash's own folders go ahead of the Windows PATH: run as `bash -c`
    // (not a login shell) it doesn't add them, so a plain `bash` or `env bash`
    // would find System32's bash.exe, the WSL launcher, first.
    const front = [this.binDir, ...gitBashPathDirs(this.shell)];
    env.PATH = [...front, ...(existingPath ? [existingPath] : [])].join(delimiter);
    env.TERM = "xterm-256color";
    if (this.daemonHttpUrl) {
      env.TEACODE_DAEMON_HTTP = this.daemonHttpUrl;
    }
    const token = this.tokenFor(sessionId, false);
    if (token) env.TEACODE_DAEMON_TOKEN = token;
    else delete env.TEACODE_DAEMON_TOKEN;
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) env[k] = v;
    }
    return env;
  }

  getRunningCount(sessionId: string): number {
    let count = 0;
    for (const p of this.active.values()) {
      if (p.sessionId === sessionId && !p.isInteractive) count++;
    }
    return count;
  }

  getInteractiveTerminals(sessionId: string): Array<{ id: string; title: string }> {
    const out: Array<{ id: string; title: string }> = [];
    for (const p of this.active.values()) {
      if (p.sessionId === sessionId && p.isInteractive) {
        out.push({ id: p.id, title: p.info.title || "Terminal" });
      }
    }
    return out;
  }

  isRunning(shellId: string): boolean {
    return this.active.has(shellId);
  }

  private async snapshotResponseFiles(
    sessionId: string,
    subagentId?: string,
  ): Promise<Map<string, string> | null> {
    if (await this.store.hasResponseEditTipBeenSent(sessionId, subagentId)) {
      return null;
    }
    const snapshot = new Map<string, string>();
    const collectDir = async (dir: string, recurseSubdirs: boolean) => {
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        const fullPath = join(dir, ent.name);
        if (recurseSubdirs && ent.isDirectory() && ent.name.startsWith("sub-")) {
          await collectDir(fullPath, false);
        } else if (ent.isFile() && /^response-\d+\.md$/i.test(ent.name)) {
          const content = await readFile(fullPath, "utf8").catch(() => null);
          if (content !== null) {
            snapshot.set(fullPath, content);
          }
        }
      }
    };
    const rootDir = getSessionChatDir(this.store.paths, sessionId, subagentId);
    await collectDir(rootDir, !subagentId);
    return snapshot.size > 0 ? snapshot : null;
  }

  private async detectResponseEditTip(
    sessionId: string,
    snapshot: Map<string, string>,
    subagentId?: string,
  ): Promise<string | null> {
    if (await this.store.hasResponseEditTipBeenSent(sessionId, subagentId)) {
      return null;
    }
    for (const [filePath, beforeContent] of snapshot) {
      const afterContent = await readFile(filePath, "utf8").catch(() => null);
      if (afterContent === null || afterContent === beforeContent) continue;
      if (this.store.isLastCheckboxWrite(filePath, afterContent)) continue;
      return this.store.claimResponseEditTip(sessionId, filePath, subagentId);
    }
    return null;
  }

  async runShell(opts: {
    sessionId: string;
    command: string;
    /**
     * Seconds to wait, once it runs, before it moves to the background: the
     * default when missing, raised to the floor, at most the max (which 0 means).
     */
    yieldSeconds?: number;
    /** Start it in the background straight away. */
    background?: boolean;
    title: string;
    cwd?: string;
    subagentId?: string;
    agentRole?: AgentRole;
    /** The MCP call running it (see cancelCall). */
    callId?: string;
    /** Started by the user (a script button), not an agent: the gate doesn't apply. */
    ungated?: boolean;
    /** How much of its output the agent gets inline (default `DEFAULT_OUTPUT_LIMITS`): scaled to the model's window. */
    outputLimits?: OutputLimits;
  }): Promise<ShellRunResult> {
    const id = `sh-${randomUUID().slice(0, 8)}`;
    const limits = opts.outputLimits ?? DEFAULT_OUTPUT_LIMITS;
    const tmpDir = getSessionTmpDir(this.store.paths, opts.sessionId, opts.subagentId);
    await mkdir(tmpDir, { recursive: true });
    const logPath = join(tmpDir, `${id}.log`);
    const logDisplayPath = toDisplayPath(this.store.paths, logPath);
    const cwd = resolveCwd(opts.cwd);
    const key = commandKey(opts.command, cwd);

    const startedAt = new Date().toISOString();
    const info: ToolRunInfo = {
      id,
      sessionId: opts.sessionId,
      tool: "bash",
      title: opts.title,
      status: "running",
      command: opts.command,
      logPath: logDisplayPath,
      startedAt,
      // An agent waits on it: the user may move it to the background (see moveShellToBackground).
      ...(opts.background || opts.ungated ? {} : { canBackground: true }),
    };

    // Never started: the MCP client gave up on the call already, or the same
    // command is still running for this agent (a second copy is how a pile-up starts).
    const cancelled = opts.callId ? this.cancelledCalls.delete(`${opts.sessionId}:${opts.callId}`) : false;
    const twin = cancelled
      ? undefined
      : [...this.active.values()].find(
          (p) => p.key === key && p.sessionId === opts.sessionId && p.subagentId === opts.subagentId && !p.isInteractive,
        );
    if (cancelled || twin) {
      const message = twin
        ? shellAlreadyRunningNote(
            { id: twin.id, title: twin.info.title, startedAt: twin.info.startedAt },
            twin.logDisplayPath,
          )
        : "[teacode] Not started: the call was cancelled.";
      return this.notStarted(opts, info, logPath, logDisplayPath, message);
    }

    if (this.gate && !opts.ungated) {
      const failed = (err: unknown): ShellGateVerdict => ({
        allow: false,
        message: `[teacode] Not run: the approval check failed (${err instanceof Error ? err.message : String(err)}).`,
        review: { by: "teacode", decision: "deny", reason: "The approval check failed." },
      });
      let verdict: ShellGateVerdict;
      try {
        const pending = this.gate({
          sessionId: opts.sessionId,
          subagentId: opts.subagentId,
          command: opts.command,
          cwd,
          toolId: id,
          title: opts.title,
        });
        verdict = pending instanceof Promise ? await pending.catch(failed) : pending;
      } catch (err) {
        verdict = failed(err);
      }
      if (!verdict.allow) {
        return this.notStarted(opts, { ...info, review: verdict.review }, logPath, logDisplayPath, verdict.message);
      }
      if (verdict.review) info.review = verdict.review;
    }

    // A sandboxed session runs it in its sandbox, or not at all.
    let sandboxed: Extract<SandboxPrepared, { ok: true }> | null = null;
    if (this.sandbox) {
      let prepared: SandboxPrepared | null;
      try {
        prepared = await this.sandbox.prepare(opts.sessionId, { cwd: opts.cwd });
      } catch (err) {
        prepared = { ok: false, reason: `Not run: the sandbox check failed (${err instanceof Error ? err.message : String(err)}).` };
      }
      if (prepared && !prepared.ok) {
        return this.notStarted(opts, info, logPath, logDisplayPath, `[teacode] ${prepared.reason}`);
      }
      if (prepared?.ok && this.shell.kind !== "bash") {
        return this.notStarted(opts, info, logPath, logDisplayPath, "[teacode] Not run: sandboxed sessions need bash (Git for Windows on Windows).");
      }
      sandboxed = prepared;
    }

    const responseSnapshot = await this.snapshotResponseFiles(opts.sessionId, opts.subagentId);

    await this.store.appendLog(opts.sessionId, { type: "tool_state", tool: info }, opts.subagentId);
    // Nothing is awaited between here and the wait below: whoever hears it started can stop it or
    // move it to the background at once.
    this.callbacks.onStarted?.(opts.sessionId, info, opts.subagentId);

    let proc: ShellProc;
    let scriptPath: string | undefined;
    let marked = false;
    const shellEnv = {
      ...this.agentEnv?.(opts.sessionId, opts.subagentId),
      TEACODE_SESSION_ID: opts.sessionId,
      TEACODE_SUBAGENT_ID: opts.subagentId,
      TEACODE_PARENT_TOOL_ID: id,
      TEACODE_AGENT_ROLE: opts.agentRole === "researcher" ? "researcher" : undefined,
    };
    try {
      if (sandboxed) {
        // The script goes where the sandbox can read it; bash sources it there.
        const runner = sandboxed.runner;
        const script = writeScriptFile(runner.scriptDir, id, opts.command, this.shell, { startMarker: true });
        scriptPath = script.path;
        marked = script.marked;
        proc = runner.run({
          command: `. ${bashQuotedPath(script.path)}`,
          cwd: runner.cwd,
          env: this.buildSandboxEnv(opts.sessionId, runner.env, shellEnv),
        }) as unknown as ShellProc;
      } else {
        const script = writeScriptFile(tmpDir, id, opts.command, this.shell, { startMarker: true });
        scriptPath = script.path;
        marked = script.marked;
        proc = spawn(script.argv, {
          cwd,
          // Nobody types into an agent's shell: a command that reads stdin (`rg`
          // with no path, `tc notify` with no message, a prompt) sees its end at
          // once instead of waiting forever. The user's own terminals keep a pipe.
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          windowsHide: true,
          // Its own process group, so stopping it reaches all it started (see killProcessTree).
          detached: process.platform !== "win32",
          env: this.buildChildEnv(opts.sessionId, shellEnv),
        });
      }
    } catch (err) {
      // Never leave the call "running": record the failure and hand the error to the agent.
      if (scriptPath) void rm(scriptPath, { force: true }).catch(() => {});
      const message = `[teacode] Could not start the shell: ${err instanceof Error ? err.message : String(err)}`;
      await appendFile(logPath, `${message}\n`, "utf8").catch(() => {});
      const failed: ToolRunInfo = {
        ...info,
        status: "failed",
        exitCode: -1,
        output: keptOutput(message),
        finishedAt: new Date().toISOString(),
      };
      await this.store.appendLog(opts.sessionId, { type: "tool_state", tool: failed }, opts.subagentId);
      this.callbacks.onFinished?.(opts.sessionId, failed, message, logDisplayPath, false, opts.subagentId);
      return { tool: failed, backgrounded: false, outputForAgent: `[exit -1]\n${message}`, logDisplayPath };
    }

    const entry: ActiveProcess = {
      id,
      sessionId: opts.sessionId,
      proc,
      info,
      logPath,
      logDisplayPath,
      output: new OutputBuffer(this.limits.outputHeadChars, this.limits.outputTailChars),
      callId: opts.callId,
      key,
      listeners: new Set(),
      subagentId: opts.subagentId,
      holds: 0,
      waiters: 0,
      group: process.platform !== "win32" && !sandboxed,
      sandboxed: Boolean(sandboxed),
    };
    this.active.set(id, entry);

    let wasBackgrounded = false;

    // The yield clock starts once the command runs: at the script's start
    // marker or its first output, or 10s after the spawn at the latest.
    let runningAt: number | null = null;
    let onRunning: (() => void) | undefined;
    const markRunning = () => {
      if (runningAt !== null) return;
      runningAt = Date.now();
      clearTimeout(startFallback);
      onRunning?.();
    };
    // Background shells don't wait on the clock: no need to hold it for the marker.
    const startFallback = setTimeout(() => {
      if (!opts.background) emit(startMarker?.release() ?? "");
      markRunning();
    }, marked && !opts.background ? 10_000 : 0);

    // Log writes queue up in order, so reading never waits on the disk: the
    // pipes are read to their end as soon as bash's output is all written,
    // which is what tells a finished command from one that left `cmd &` behind.
    let logWrites: Promise<void> = Promise.resolve();
    const toLog = (text: string) => {
      if (text) logWrites = logWrites.then(() => appendFile(logPath, text, "utf8").catch(() => {}));
    };
    const emit = (text: string) => {
      if (!text) return;
      entry.output.append(text);
      entry.lastOutputAt = Date.now();
      toLog(text);
      this.callbacks.onOutput?.(opts.sessionId, id, text, opts.subagentId);
      for (const listener of entry.listeners) listener(text);
    };
    const startMarker = marked ? new StartMarkerFilter() : null;
    const pump = async (stream: ReadableStream<Uint8Array>, isStderr: boolean) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          if (!isStderr || !startMarker) {
            markRunning();
            emit(chunk);
            continue;
          }
          const { text, started } = startMarker.push(chunk);
          if (started) {
            if (started.pid > 0) entry.msysPgid = started.pid;
            toLog(started.warnings);
          }
          if (started || text) markRunning();
          emit(text);
        }
      } catch {
        // Stream closed
      }
      if (isStderr && startMarker) emit(startMarker.release());
    };

    const pumpsDone = Promise.all([pump(proc.stdout, false), pump(proc.stderr, true)]);

    // Bash's exit, not the pipes closing, ends the command: a `cmd &` it
    // started keeps them open. After a moment to drain, whatever still holds
    // them runs on in the background as this shell (see onLeftover).
    let onLeftover: (() => void) | undefined;
    const exitPromise = proc.exited.then(async (exitCode) => {
      if (!entry.killed) {
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const drained = await Promise.race([
          pumpsDone.then(() => true),
          new Promise<boolean>((r) => {
            graceTimer = setTimeout(() => r(false), LEFTOVER_GRACE_MS);
          }),
        ]);
        clearTimeout(graceTimer);
        if (!drained && !entry.killed) {
          entry.leftover = true;
          onLeftover?.();
        }
      }
      await pumpsDone;
      await logWrites;
      clearTimeout(startFallback);
      this.active.delete(id);
      if (scriptPath) await rm(scriptPath, { force: true }).catch(() => {});
      const truncatedNote = truncatedScriptNote(entry.output.toString());
      if (truncatedNote) {
        entry.output.append(`\n${truncatedNote}\n`);
        await appendFile(logPath, `\n${truncatedNote}\n`, "utf8").catch(() => {});
      }
      const outputText = entry.output.toString();
      const finished: ToolRunInfo = {
        ...entry.info,
        status: exitCode === 0 && !truncatedNote && !entry.killed ? "completed" : "failed",
        exitCode,
        output: keptOutput(outputText),
        finishedAt: new Date().toISOString(),
      };
      entry.info = finished;
      await this.store.appendLog(
        opts.sessionId,
        { type: "tool_state", tool: finished },
        opts.subagentId,
      );

      const editTip = responseSnapshot
        ? await this.detectResponseEditTip(opts.sessionId, responseSnapshot, opts.subagentId)
        : null;

      let preview = formatOutputForAgent(outputText, logDisplayPath, undefined, finishedNoteLimits(limits));
      if (editTip) {
        preview = preview ? `${preview}\n\n${editTip}` : editTip;
      }
      const forWaiter = formatOutputForAgent(outputText, logDisplayPath, exitCode, limits);
      this.rememberEnded(id, opts.sessionId, exitCode, editTip ? `${forWaiter}\n\n${editTip}` : forWaiter);
      this.callbacks.onFinished?.(
        opts.sessionId,
        finished,
        preview,
        logDisplayPath,
        // A `tc wait` blocked on it hands the agent its result: no note needed.
        wasBackgrounded && entry.waiters === 0 && !entry.quiet,
        opts.subagentId,
        {
          shellId: id,
          leftover: entry.leftover,
          stoppedBy: entry.stoppedBy,
          signal: !entry.killed && proc.signalCode ? String(proc.signalCode) : undefined,
        },
      );
      return { tool: finished, editTip };
    });
    entry.ended = exitPromise.then(
      () => this.ended.get(id) ?? { exitCode: null, text: "" },
      () => ({ exitCode: null, text: "" }),
    );

    const doneResult = (res: { tool: ToolRunInfo; editTip: string | null }): ShellRunResult => {
      const output = entry.output.toString();
      let outputForAgent = formatOutputForAgent(output, logDisplayPath, res.tool.exitCode, limits);
      if (res.editTip) outputForAgent = outputForAgent ? `${outputForAgent}\n\n${res.editTip}` : res.editTip;
      outputForAgent = this.withStopHint(outputForAgent, output, opts, id);
      if (curlFailedSilently(opts.command, res.tool.exitCode ?? null, output)) outputForAgent = `${outputForAgent}\n\n${silentCurlHintNote()}`.trim();
      return { tool: res.tool, backgrounded: false, outputForAgent, logDisplayPath };
    };

    const toBackground = async () => {
      wasBackgrounded = true;
      entry.info = { ...entry.info, status: "backgrounded" };
      await this.store.appendLog(opts.sessionId, { type: "tool_state", tool: entry.info }, opts.subagentId);
      this.callbacks.onBackgrounded?.(opts.sessionId, id, logDisplayPath, opts.subagentId);
    };

    const others = () =>
      this.listShells(opts.sessionId, { subagentId: opts.subagentId, exclude: id }).map(({ id, title, startedAt }) => ({
        id,
        title,
        startedAt,
      }));

    if (opts.background) {
      // Watch it briefly, so a server that dies at once (port in use, missing
      // script) is seen now: until it exits, its first output, or the peek ends.
      let peekTimer: ReturnType<typeof setTimeout> | undefined;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;
      let onFirst: ((chunk: string) => void) | undefined;
      const peek = await Promise.race([
        exitPromise.then((res) => ({ done: true as const, ...res })),
        new Promise<{ done: false }>((resolve) => {
          peekTimer = setTimeout(() => resolve({ done: false }), this.limits.backgroundPeekMs);
          onFirst = () => {
            if (settleTimer) return;
            // A moment more for the rest of the first burst.
            settleTimer = setTimeout(() => resolve({ done: false }), 200);
          };
          entry.listeners.add(onFirst);
        }),
      ]);
      clearTimeout(peekTimer);
      clearTimeout(settleTimer);
      if (onFirst) entry.listeners.delete(onFirst);
      // Done already: that's its result, as if it had run in the foreground.
      if (peek.done) return doneResult(peek);

      await toBackground();
      const soFar = formatOutputForAgent(entry.output.toString(), logDisplayPath, undefined, limits);
      const count = this.backgroundCount(opts.sessionId);
      const lines = [`Started background shell \`${id}\` (${opts.title}).`];
      if (soFar) lines.push(`Output so far:\n${soFar}`);
      lines.push(shellYieldNote(id, others()));
      if (count > this.limits.backgroundSoftCap) lines.push(backgroundCapNote(count, this.limits.backgroundSoftCap, this.limits.maxYieldSeconds));
      return { tool: entry.info, backgrounded: true, outputForAgent: lines.join("\n"), logDisplayPath };
    }

    // Wait for it to end, until the yield runs out (counted from when it runs)
    // or the user moves it to the background. A hold (a blocking `tc` command
    // inside, such as an unanswered `tc ask`) keeps it here past the yield.
    // At or over the soft cap of background shells, it waits up to the max.
    const yieldMs = effectiveYieldMs(opts.yieldSeconds, this.limits);
    const maxMs = Math.max(yieldMs, this.limits.maxYieldSeconds * 1000);
    let yieldTimer: ReturnType<typeof setTimeout> | undefined;
    const raceResult = await Promise.race([
      exitPromise.then((res) => ({ done: true as const, ...res })),
      new Promise<{ done: false; leftover: true }>((resolve) => {
        onLeftover = () => resolve({ done: false, leftover: true });
        if (entry.leftover) onLeftover();
      }),
      new Promise<{ done: false; leftover?: undefined }>((resolve) => {
        entry.stopWaiting = () => resolve({ done: false });
        const arm = (ms: number) => {
          clearTimeout(yieldTimer);
          yieldTimer = setTimeout(() => {
            if (entry.holds > 0) {
              // Give it a fresh window once whatever it is blocked on is done.
              entry.onHoldsReleased = () => arm(yieldMs);
              return;
            }
            const waited = Date.now() - (runningAt ?? Date.now());
            if (
              !startsWithSleep(opts.command) &&
              waited < maxMs - 50 &&
              this.backgroundCount(opts.sessionId) >= this.limits.backgroundSoftCap
            ) {
              // Backpressure: too much is in the background already.
              arm(maxMs - waited);
              return;
            }
            resolve({ done: false });
          }, ms);
        };
        if (runningAt !== null) arm(yieldMs);
        else onRunning = () => arm(yieldMs);
      }),
    ]);
    clearTimeout(yieldTimer);
    onRunning = undefined;
    onLeftover = undefined;
    entry.stopWaiting = undefined;
    entry.onHoldsReleased = undefined;

    if (raceResult.done) return doneResult(raceResult);

    if (raceResult.leftover) {
      // Bash is done; what it started with `&` runs on as this shell.
      await toBackground();
      const output = entry.output.toString();
      const result = formatOutputForAgent(output, logDisplayPath, proc.exitCode, limits);
      return {
        tool: entry.info,
        backgrounded: true,
        outputForAgent: this.withStopHint(`${result}\n\n${shellLeftRunningNote(id)}`.trim(), output, opts, id),
        logDisplayPath,
      };
    }

    const waitedSeconds = Math.round((Date.now() - (runningAt ?? Date.now())) / 1000);
    if (!entry.movedByUser && startsWithSleep(opts.command)) {
      // Stopped, not backgrounded (see startsWithSleep).
      this.killProcess(id);
      const res = await exitPromise.catch(() => null);
      const output = formatOutputForAgent(entry.output.toString(), logDisplayPath, res?.tool.exitCode ?? null, limits);
      return {
        tool: res?.tool ?? entry.info,
        backgrounded: false,
        outputForAgent: `${output}\n\n${shellSleepStoppedNote(waitedSeconds, this.limits.maxYieldSeconds)}`.trim(),
        logDisplayPath,
      };
    }

    // Still running after its yield: it carries on in the background.
    await toBackground();
    const partial = formatOutputForAgent(entry.output.toString(), logDisplayPath, undefined, limits);
    const note = entry.movedByUser === "card"
      ? movedToBackgroundByUserNote()
      : entry.movedByUser
        ? movedToBackgroundNote()
        : shellYieldRanOutNote(id, waitedSeconds, logDisplayPath, others());
    return {
      tool: entry.info,
      backgrounded: true,
      outputForAgent: `${partial}\n\n${note}`.trim(),
      logDisplayPath,
    };
  }

  /** The result, with a note on `tc stop` when the command reached for `pkill`, `killall` or `kill %1`. */
  private withStopHint(result: string, output: string, opts: { sessionId: string; subagentId?: string }, id: string): string {
    if (!triedToKillByName(output)) return result;
    const running = this.listShells(opts.sessionId, { subagentId: opts.subagentId, exclude: id });
    return `${result}\n\n${stopShellHintNote(running)}`;
  }

  /** A run that never started (see runShell): logged as failed, its reason the tool result. */
  private async notStarted(
    opts: { sessionId: string; subagentId?: string },
    info: ToolRunInfo,
    logPath: string,
    logDisplayPath: string,
    message: string,
  ): Promise<ShellRunResult> {
    await appendFile(logPath, `${message}\n`, "utf8").catch(() => {});
    await this.store.appendLog(opts.sessionId, { type: "tool_state", tool: info }, opts.subagentId);
    this.callbacks.onStarted?.(opts.sessionId, info, opts.subagentId);
    const failed: ToolRunInfo = {
      ...info,
      status: "failed",
      exitCode: -1,
      output: keptOutput(message),
      finishedAt: new Date().toISOString(),
    };
    await this.store.appendLog(opts.sessionId, { type: "tool_state", tool: failed }, opts.subagentId);
    this.callbacks.onFinished?.(opts.sessionId, failed, message, logDisplayPath, false, opts.subagentId);
    return { tool: failed, backgrounded: false, outputForAgent: message, logDisplayPath };
  }

  /**
   * Opens a standalone interactive terminal tab, attaches to an active running shell,
   * or replays a completed tool run's captured output log.
   */
  async openTerminal(opts: {
    sessionId: string;
    shellId?: string;
    cwd?: string;
    onData: (data: string) => void;
    onExit: (exitCode: number | null) => void;
  }): Promise<{ terminalId: string; bufferedOutput: string; title?: string; exited?: number | null }> {
    if (opts.shellId && this.active.has(opts.shellId)) {
      const existing = this.active.get(opts.shellId)!;
      existing.listeners.add(opts.onData);
      // Its end, not bash's: a shell left running by `&` outlives bash.
      void (existing.ended ?? existing.proc.exited.then((exitCode) => ({ exitCode }))).then((r) => opts.onExit(r.exitCode));
      return {
        terminalId: existing.id,
        bufferedOutput: existing.output.toString(),
        title: existing.info.title,
      };
    }

    if (opts.shellId) {
      // Completed/historical tool run (either local shell or ACP tool call): replay its saved log.
      const detail = await this.store.getSessionDetail(opts.sessionId, 0, 0, false);
      const tool = detail?.tools.find((t) => t.id === opts.shellId);
      const tmpDir = getSessionTmpDir(this.store.paths, opts.sessionId);
      const safeId = opts.shellId.replace(/[^a-zA-Z0-9._-]/g, "_");
      const candidateLog = join(tmpDir, `${safeId}.log`);
      let logText = "";
      if (existsSync(candidateLog)) {
        logText = await readFile(candidateLog, "utf8").catch(() => "");
      }
      const headerLines: string[] = [];
      if (tool?.command) headerLines.push(`$ ${tool.command}`);
      else if (tool?.title) headerLines.push(`# ${tool.tool}: ${tool.title}`);
      const bufferedOutput =
        headerLines.length > 0
          ? `${headerLines.join("\n")}\n\n${logText || "(no output captured)"}`
          : logText || "(no output captured)";
      const exited =
        tool?.status === "running" || tool?.status === "backgrounded"
          ? null
          : (tool?.exitCode ?? (tool?.status === "failed" ? 1 : 0));
      return {
        terminalId: opts.shellId,
        bufferedOutput,
        title: tool?.title ?? opts.shellId,
        exited,
      };
    }

    const terminalId = `term-${randomUUID().slice(0, 8)}`;
    const proc = spawn([this.shell.binary], {
      cwd: resolveCwd(opts.cwd),
      windowsHide: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: this.buildChildEnv(opts.sessionId, {
        TEACODE_SESSION_ID: opts.sessionId,
      }),
    });

    const entry: ActiveProcess = {
      id: terminalId,
      sessionId: opts.sessionId,
      proc,
      info: {
        id: terminalId,
        sessionId: opts.sessionId,
        tool: "bash",
        title: "Interactive terminal",
        status: "running",
        startedAt: new Date().toISOString(),
      },
      logPath: "",
      logDisplayPath: "",
      output: new OutputBuffer(this.limits.outputHeadChars, this.limits.outputTailChars),
      listeners: new Set([opts.onData]),
      isInteractive: true,
      holds: 0,
      waiters: 0,
    };
    this.active.set(terminalId, entry);

    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          entry.output.append(chunk);
          for (const listener of entry.listeners) listener(chunk);
        }
      } catch {
        // closed
      }
    };

    void Promise.all([pump(proc.stdout), pump(proc.stderr)]);
    proc.exited.then((code) => {
      this.active.delete(terminalId);
      opts.onExit(code);
    });

    return { terminalId, bufferedOutput: "" };
  }

  /**
   * Runs a shell or PowerShell codeblock in an existing idle terminal (if provided
   * and not currently busy) or spawns a new terminal if none is provided or the
   * requested terminal is busy.
   */
  runCodeBlockInTerminal(opts: {
    sessionId: string;
    code: string;
    shell: "bash" | "powershell";
    terminalId?: string;
    cwd?: string;
    title?: string;
    onData: (terminalId: string, data: string) => void;
    onExit: (terminalId: string, exitCode: number | null, runId: string) => void;
  }): { terminalId: string; runId: string; reused: boolean; title: string; bufferedOutput: string } {
    const canReuse = Boolean(opts.terminalId && !this.active.has(opts.terminalId));
    const terminalId = canReuse ? opts.terminalId! : `term-${randomUUID().slice(0, 8)}`;
    const runId = `run-${randomUUID().slice(0, 8)}`;

    const resolved = opts.shell === "powershell" ? this.powershell : this.shell;
    const firstLine =
      opts.code
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0) ?? opts.shell;
    const title =
      opts.title?.trim() ||
      (firstLine.length > 36 ? `${firstLine.slice(0, 35)}…` : firstLine);

    const promptPrefix = opts.shell === "powershell" ? "PS>" : "$";
    const header = `${canReuse ? "\n" : ""}${promptPrefix} ${opts.code.trimEnd()}\n`;

    let proc: ShellProc;
    let scriptPath: string | undefined;
    try {
      const script = writeScriptFile(getSessionTmpDir(this.store.paths, opts.sessionId), runId, opts.code, resolved);
      scriptPath = script.path;
      proc = spawn(script.argv, {
        cwd: resolveCwd(opts.cwd),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
        env: this.buildChildEnv(opts.sessionId, {
          TEACODE_SESSION_ID: opts.sessionId,
        }),
      });
    } catch (err) {
      if (scriptPath) void rm(scriptPath, { force: true }).catch(() => {});
      const message = `[teacode] Could not start the shell: ${err instanceof Error ? err.message : String(err)}\n`;
      queueMicrotask(() => {
        opts.onData(terminalId, message);
        opts.onExit(terminalId, -1, runId);
      });
      return { terminalId, runId, reused: canReuse, title, bufferedOutput: header + message };
    }

    const entry: ActiveProcess = {
      id: terminalId,
      runId,
      sessionId: opts.sessionId,
      proc,
      info: {
        id: terminalId,
        sessionId: opts.sessionId,
        tool: opts.shell,
        title,
        status: "running",
        command: opts.code,
        startedAt: new Date().toISOString(),
      },
      logPath: "",
      logDisplayPath: "",
      output: new OutputBuffer(this.limits.outputHeadChars, this.limits.outputTailChars, header),
      listeners: new Set([(chunk) => opts.onData(terminalId, chunk)]),
      isInteractive: true,
      holds: 0,
      waiters: 0,
    };
    this.active.set(terminalId, entry);

    const pump = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          const chunk = decoder.decode(value, { stream: true });
          if (!chunk) continue;
          entry.output.append(chunk);
          for (const listener of entry.listeners) listener(chunk);
        }
      } catch {
        // closed
      }
    };

    const pumpsDone = Promise.all([pump(proc.stdout), pump(proc.stderr)]);
    proc.exited.then(async (code) => {
      await pumpsDone.catch(() => {});
      if (scriptPath) void rm(scriptPath, { force: true }).catch(() => {});
      if (this.active.get(terminalId)?.runId === runId) {
        this.active.delete(terminalId);
      }
      opts.onExit(terminalId, code, runId);
    });

    return { terminalId, runId, reused: canReuse, title, bufferedOutput: header };
  }

  writeTerminalInput(terminalId: string, data: string): boolean {
    const entry = this.active.get(terminalId);
    // An agent's shell has no stdin (see runShell): only the user's terminals take input.
    const stdin = entry?.proc.stdin;
    if (!stdin || typeof stdin === "number") return false;
    stdin.write(data);
    return true;
  }

  /**
   * End every wait an agent has on a running shell of this session (or
   * subagent): each keeps running in the background and the agent's tool call
   * returns at once. Returns the shells moved.
   */
  moveToBackground(sessionId: string, subagentId?: string): BackgroundedShell[] {
    const moved: BackgroundedShell[] = [];
    for (const entry of this.active.values()) {
      if (entry.sessionId !== sessionId || entry.subagentId !== subagentId || !entry.stopWaiting) continue;
      entry.movedByUser = "message";
      entry.stopWaiting();
      moved.push({ id: entry.id, title: entry.info.title, logDisplayPath: entry.logDisplayPath });
    }
    return moved;
  }

  /**
   * `tool.background`: end the wait an agent has on this one shell of the
   * session (or of one of its subagents). It runs on in the background, its
   * agent's call returns at once, and the agent is told when it ends. False
   * when nothing waits on it (not running, already in the background, or an
   * interactive terminal).
   */
  moveShellToBackground(sessionId: string, shellId: string): boolean {
    const entry = this.active.get(shellId);
    if (!entry || entry.sessionId !== sessionId || entry.isInteractive || !entry.stopWaiting) return false;
    entry.movedByUser = "card";
    entry.stopWaiting();
    return true;
  }

  /**
   * Keep a running shell in the foreground while something inside it blocks
   * on purpose (an unanswered `tc ask`, `tc wait`, `tc delegate`): its yield
   * can't move it to the background until every hold is released. The user can
   * still move it. Returns the release (idempotent), or null for no such shell.
   */
  holdForeground(shellId: string): (() => void) | null {
    const entry = this.active.get(shellId);
    if (!entry || entry.isInteractive) return null;
    entry.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.holds = Math.max(0, entry.holds - 1);
      if (entry.holds === 0 && entry.onHoldsReleased) {
        const rearm = entry.onHoldsReleased;
        entry.onHoldsReleased = undefined;
        rearm();
      }
    };
  }

  /**
   * `tc wait`: block until a shell of this session ends, for at most
   * `timeoutMs`. Its result, once ended, is what a foreground run would have
   * returned (and the agent gets no separate "finished" note for it).
   * `endWaits` for the waiting agent (`subagentId`) ends it early.
   */
  async waitForShell(sessionId: string, shellId: string, timeoutMs: number, subagentId?: string): Promise<ShellWaitResult> {
    const entry = this.active.get(shellId);
    if (entry && entry.sessionId === sessionId && !entry.isInteractive && entry.ended) {
      entry.waiters++;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = { sessionId, subagentId, end: () => {} };
      this.waits.add(wait);
      try {
        const res = await Promise.race([
          entry.ended,
          new Promise<"message">((r) => {
            wait.end = () => r("message");
          }),
          new Promise<null>((r) => {
            timer = setTimeout(() => r(null), Math.max(0, timeoutMs));
          }),
        ]);
        if (res && res !== "message") return { state: "done", exitCode: res.exitCode, text: res.text };
        return {
          state: "running",
          logDisplayPath: entry.logDisplayPath,
          quietMs: Date.now() - (entry.lastOutputAt ?? (Date.parse(entry.info.startedAt) || Date.now())),
          tail: entry.output.toString().trimEnd().split("\n").slice(-WAIT_TAIL_LINES).join("\n").slice(-WAIT_TAIL_CHARS),
          ...(res === "message" ? { message: true } : {}),
        };
      } finally {
        clearTimeout(timer);
        this.waits.delete(wait);
        entry.waiters--;
      }
    }
    const ended = this.ended.get(shellId);
    if (ended && ended.sessionId === sessionId) return { state: "done", exitCode: ended.exitCode, text: ended.text };
    return { state: "unknown" };
  }

  /**
   * A message arrived for this agent mid-turn, which it reads at its next step:
   * end its `tc wait`s, so it doesn't sit behind a shell that may never end.
   * The shells themselves run on.
   */
  endWaits(sessionId: string, subagentId?: string): void {
    for (const w of this.waits) if (w.sessionId === sessionId && w.subagentId === subagentId) w.end();
  }

  private rememberEnded(id: string, sessionId: string, exitCode: number | null, text: string): void {
    this.ended.set(id, { sessionId, exitCode, text });
    while (this.ended.size > 200) {
      const oldest = this.ended.keys().next().value;
      if (oldest === undefined) break;
      this.ended.delete(oldest);
    }
  }

  /**
   * `quiet`: its agent needs no "finished" note (it stopped the shell itself,
   * or it is stopping too). Otherwise the stop came from outside the agent,
   * which its finished note says: `by`, the user unless told otherwise.
   */
  killProcess(id: string, opts: { quiet?: boolean; by?: ShellStopper } = {}): boolean {
    const entry = this.active.get(id);
    if (!entry) return false;
    entry.killed = true;
    if (opts.quiet) entry.quiet = true;
    else entry.stoppedBy = opts.by ?? "user";
    this.killTree(entry);
    this.active.delete(id);
    return true;
  }

  private killTree(entry: ActiveProcess): void {
    if (entry.sandboxed) {
      // The worker stops srt-win's broker, which ends the job holding everything the command started.
      entry.proc.kill();
      return;
    }
    killProcessTree(entry.proc, { msysBash: this.msysBash(), msysPgid: entry.msysPgid, group: entry.group });
  }

  /** Kill an active shell only if it belongs to `sessionId`. */
  killShell(sessionId: string, toolId: string, opts: { quiet?: boolean; by?: ShellStopper } = {}): boolean {
    const entry = this.active.get(toolId);
    if (!entry || entry.sessionId !== sessionId) return false;
    return this.killProcess(toolId, opts);
  }

  /** Kill all active shells belonging to a session (or one of its subagents). */
  killSessionShells(sessionId: string, subagentId?: string): number {
    const ids: string[] = [];
    for (const [id, entry] of this.active) {
      if (entry.sessionId === sessionId && entry.subagentId === subagentId) {
        ids.push(id);
      }
    }
    let killed = 0;
    for (const id of ids) {
      if (this.killProcess(id, { quiet: true })) killed++;
    }
    return killed;
  }

  killAll(): void {
    for (const entry of this.active.values()) {
      this.killTree(entry);
    }
    this.active.clear();
  }
}

/**
 * A shell's output as the agent reads it: all of it within `limits` (chars and
 * lines), else shortened by `trimOutput` (repeated lines folded, then the head
 * and the tail around a marker) with the full log's path.
 */
export function formatOutputForAgent(
  output: string,
  logDisplayPath: string,
  exitCode?: number | null,
  limits: OutputLimits = DEFAULT_OUTPUT_LIMITS,
): string {
  const header = exitCode !== undefined && exitCode !== null ? `[exit ${exitCode}]
` : "";
  const { text, trimmed } = trimOutput(output, limits);
  if (trimmed) return `${header}${text}

${longToolResultNote(logDisplayPath)}`;
  return `${header}${output}`.trim();
}

/** The finished note's limits: `MAX_FINISHED_NOTE_OUTPUT` chars, and lines in proportion. */
function finishedNoteLimits(limits: OutputLimits): OutputLimits {
  return { maxChars: Math.min(limits.maxChars, MAX_FINISHED_NOTE_OUTPUT), maxLines: Math.min(limits.maxLines, 100) };
}

/**
 * The command reached for a way to stop processes by name or job that Git
 * Bash lacks or that can't see the agent's shells (`pkill`, `killall`,
 * `kill %1`): their own error lines say so.
 */
const KILL_BY_NAME_RE =
  /\b(?:pkill|killall|pgrep|pidof|fuser): command not found|\bkill: (?:%\S*: no such job|\(\d+\) - No such process|%\S*: no current job)/;

export function triedToKillByName(output: string): boolean {
  return KILL_BY_NAME_RE.test(output);
}

/**
 * A `curl` run with `-s` but not `-S` (`--show-error`) failed: curl kept its
 * reason to itself, leaving only an exit code or a `000` status.
 */
export function curlFailedSilently(command: string, exitCode: number | null, output: string): boolean {
  const silent = command.split(/;|&&|\|\||\||\n/).some((part) => {
    const m = /(?:^|[\s(`$])curl(?:\.exe)?\s(.*)$/.exec(part);
    if (!m) return false;
    const args = m[1]!.split(/\s+/);
    const isSilent = args.some((a) => a === "--silent" || /^-[a-zA-Z]*s[a-zA-Z]*$/.test(a));
    const showsErrors = args.some((a) => a === "--show-error" || /^-[a-zA-Z]*S[a-zA-Z]*$/.test(a));
    return isSilent && !showsErrors;
  });
  if (!silent) return false;
  return (exitCode !== null && exitCode !== 0) || /(?:^|\s)000(?:\s|$)/.test(output);
}
