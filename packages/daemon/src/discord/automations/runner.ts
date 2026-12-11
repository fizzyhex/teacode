// One automation run: the approved script under Bun, the event as JSON on
// stdin, a run-scoped Discord capability in its env, killed after the timeout.
// What it printed is kept (the tail of each stream) for `logs`.

import { isCompiled, bunScriptCommand } from "../../runtime.ts";
import type { RunOutcome } from "./store.ts";

export const RUN_TIMEOUT_MS = 60_000;
/** Each stream's tail kept for logs. */
const KEEP_CHARS = 4_000;

export interface RunInput {
  scriptPath: string;
  cwd: string;
  /** Written to stdin as JSON. */
  event: unknown;
  /** Added to the script's environment. */
  env: Record<string, string>;
  timeoutMs?: number;
  /** Aborting kills the script (the kill switch, the bot stopping). */
  signal?: AbortSignal;
}

export interface RunResult {
  /** "refused": stopped by `signal` before it finished. */
  outcome: RunOutcome;
  exitCode: number | null;
  durationMs: number;
  output: string;
}

/**
 * How to run a script: Bun itself from source (process.execPath is bun), and
 * in the compiled daemon the same way `tc` scripts run there (`bun` when the
 * machine has it, else the daemon's own `run-script` subcommand, see runtime.ts).
 */
export function scriptArgv(scriptPath: string): string[] {
  if (!isCompiled()) return [process.execPath, scriptPath];
  const { cmd, prefix } = bunScriptCommand();
  return [cmd, ...prefix, scriptPath];
}

/**
 * What a script inherits from the daemon's environment: only what a program
 * needs to start and find its way (PATH, the system and temp folders, the
 * user's profile, locale and time zone). Everything else, API keys and tokens
 * among it, stays out; a run gets its own capability in `extra`.
 */
export const ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "LANG",
  "LANGUAGE",
  "TZ",
];

export function inheritedEnvAllowed(name: string): boolean {
  const upper = name.toUpperCase();
  return ENV_ALLOWLIST.includes(upper) || upper.startsWith("LC_");
}

/** The allowed part of the daemon's environment, plus `extra`. */
export function scriptEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && inheritedEnvAllowed(k)) env[k] = v;
  }
  return { ...env, ...extra };
}

/**
 * Kill the script and everything it started. Windows: `taskkill /T` on its
 * PID (the tree under that one process, nothing matched by name). Elsewhere it
 * leads its own process group, which is killed whole.
 */
export function killTree(proc: { pid: number; kill(signal?: number | NodeJS.Signals): void }): void {
  if (process.platform === "win32") {
    try {
      Bun.spawnSync(["taskkill", "/PID", String(proc.pid), "/T", "/F"], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
    } catch {
      // Falls back to the script alone below.
    }
  } else {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // Already gone, or no group: the script alone below.
    }
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

const tail = (s: string): string => (s.length > KEEP_CHARS ? `…${s.slice(-KEEP_CHARS)}` : s);

export async function runScript(input: RunInput): Promise<RunResult> {
  const started = Date.now();
  const proc = Bun.spawn(scriptArgv(input.scriptPath), {
    cwd: input.cwd,
    env: scriptEnv(input.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
    // Its own process group, so a timeout takes what it started too (Windows: taskkill /T).
    ...(process.platform === "win32" ? {} : { detached: true }),
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc);
  }, input.timeoutMs ?? RUN_TIMEOUT_MS);
  const stop = () => killTree(proc);
  input.signal?.addEventListener("abort", stop, { once: true });
  if (input.signal?.aborted) stop();
  try {
    proc.stdin.write(JSON.stringify(input.event));
    await proc.stdin.end();
  } catch {
    // A script that never reads stdin may close it first.
  }
  const outP = new Response(proc.stdout).text().catch(() => "");
  const errP = new Response(proc.stderr).text().catch(() => "");
  const code = await proc.exited;
  clearTimeout(timer);
  input.signal?.removeEventListener("abort", stop);
  const stopped = Boolean(input.signal?.aborted) && !timedOut;
  // Something the script started may still hold its output open: don't wait on it for long.
  const [out, err] = await Promise.race([
    Promise.all([outP, errP]),
    new Promise<[string, string]>((resolve) => setTimeout(() => resolve(["", "(output still held open by a child process)"]), 2_000)),
  ]);
  const output = [out.trim() && tail(out.trim()), err.trim() && `[stderr]\n${tail(err.trim())}`].filter(Boolean).join("\n");
  return {
    outcome: stopped ? "refused" : timedOut ? "timeout" : code === 0 ? "ok" : "failed",
    exitCode: timedOut || stopped ? null : code,
    durationMs: Date.now() - started,
    output,
  };
}
