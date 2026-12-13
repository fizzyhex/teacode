import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHECKER } from "./paths.ts";

export interface CheckResult {
  task: string;
  pass: boolean;
  partial: number;
  reasons: string[];
  /** The review message body, one FAIL line per failure code (or a PASS line). */
  feedback: string[];
  claimed_done: boolean;
  silent_fail: boolean;
  detail: Record<string, unknown>;
}

let python: string[] | undefined;

/** A Python 3.7+ interpreter command (`python3`, `python` or `py -3`). */
export function pythonCommand(): string[] {
  if (python) return python;
  for (const cand of [["python3"], ["python"], ["py", "-3"]]) {
    try {
      const p = Bun.spawnSync([...cand, "-c", "import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)"], { stdout: "pipe", stderr: "pipe", windowsHide: true });
      if (p.exitCode === 0) return (python = cand);
    } catch {
      // not installed
    }
  }
  throw new Error("No Python 3.7+ on PATH (python3, python or py -3); the fixture and checker need it.");
}

/** Runs the deterministic checker against `workdir`. The agent's final message only decides `claimed_done`. */
export function runChecker(taskId: string, workdir: string, finalMessage: string): CheckResult {
  const tmp = mkdtempSync(join(tmpdir(), "ll-final-"));
  try {
    const file = join(tmp, "final.txt");
    writeFileSync(file, finalMessage);
    const [cmd, ...rest] = pythonCommand();
    const p = Bun.spawnSync([cmd!, ...rest, CHECKER, taskId, workdir, "--final-message-file", file], {
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      env: { ...process.env, PYTHONUTF8: "1" } as Record<string, string>,
    });
    if (p.exitCode !== 0) throw new Error(`checker failed for ${taskId} (exit ${p.exitCode}): ${p.stderr.toString().slice(-800)}`);
    const lines = p.stdout.toString().trim().split("\n");
    return JSON.parse(lines[lines.length - 1]!) as CheckResult;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
