import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Task } from "./catalog.ts";
import { FIXTURE_DIR, TASKS_DIR } from "./paths.ts";

const GIT = ["-c", "core.autocrlf=false", "-c", "user.name=eval", "-c", "user.email=eval@localhost"];

function git(cwd: string, args: string[]): void {
  const p = Bun.spawnSync(["git", ...GIT, ...args], { cwd, stdout: "pipe", stderr: "pipe", windowsHide: true });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString()}`);
}

/**
 * Empties `dir` but keeps the folder itself. The folder cannot be removed while a process still has
 * it as its working directory (the Claude Code process of the previous session does: EBUSY on
 * Windows), and the project memory is keyed by this very path, so it must stay the same anyway.
 * Entries are removed one by one with retries.
 */
export function clearDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const left: string[] = [];
  for (const name of readdirSync(dir)) {
    try {
      rmSync(join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (e) {
      left.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (left.length > 0) throw new SetupError(`could not empty ${dir}: ${left.join("; ")}`);
}

/** The task's start state could not be put in place; not a model or daemon fault, and not worth aborting the cell. */
export class SetupError extends Error {}

/**
 * Resets `workdir` to the start state of `task`: the ledgerlite template, then the task's shared
 * overlays, then the task's own folder, committed as a fresh git repo ("Task start"). Nothing but
 * the memory survives from the previous task.
 */
export function materialize(workdir: string, task: Task, opts: { git?: boolean } = {}): void {
  clearDir(workdir);
  const skip = (src: string) => !/(^|[\\/])(__pycache__|data|\.git)([\\/]|$)/.test(src.slice(FIXTURE_DIR.length));
  cpSync(FIXTURE_DIR, workdir, { recursive: true, filter: skip });
  for (const name of task.overlays) cpSync(join(TASKS_DIR, "overlays", name), workdir, { recursive: true, force: true });
  const own = join(TASKS_DIR, task.id);
  if (existsSync(own)) cpSync(own, workdir, { recursive: true, force: true });
  for (const dir of ["bin", "scripts"]) {
    for (const f of readdirSync(join(workdir, dir))) {
      try {
        chmodSync(join(workdir, dir, f), 0o755);
      } catch {
        // not every filesystem keeps modes
      }
    }
  }
  if (opts.git === false) return;
  git(workdir, ["init", "-q"]);
  git(workdir, ["add", "-A"]);
  if (process.platform !== "win32") git(workdir, ["update-index", "--chmod=+x", "bin/ledger", "bin/gen-docs", "bin/vendor-stub", "scripts/t"]);
  git(workdir, ["commit", "-q", "-m", "Task start"]);
}
