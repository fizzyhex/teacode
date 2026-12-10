// Claude Code's own auto-memory: <config dir>/projects/<cwd slug>/memory/. It is independent of
// teacode's memory, so for claude-code models it confounds both conditions: `none` is not "no
// memory" if the model finds notes it saved before, and `notes` may save there instead of `tc memory`.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Claude Code's folder name for a cwd: every character other than a letter or digit becomes `-`. */
export function nativeSlug(cwd: string): string {
  return resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
}

export function nativeMemoryDir(cwd: string, configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")): string {
  return join(configDir, "projects", nativeSlug(cwd), "memory");
}

export interface NativeMemory {
  files: number;
  bytes: number;
}

export function nativeMemoryStats(cwd: string, configDir?: string): NativeMemory {
  const out: NativeMemory = { files: 0, bytes: 0 };
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else {
        out.files++;
        out.bytes += statSync(p).size;
      }
    }
  };
  const dir = nativeMemoryDir(cwd, configDir);
  try {
    if (existsSync(dir)) walk(dir);
  } catch {
    // unreadable: report what was counted
  }
  return out;
}

/** Removes the memory folder only (the session transcripts next to it stay). Never throws. */
export function clearNativeMemory(cwd: string, configDir?: string): { cleared: boolean; error?: string } {
  const dir = nativeMemoryDir(cwd, configDir);
  if (!existsSync(dir)) return { cleared: false };
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return { cleared: true };
  } catch (e) {
    return { cleared: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export const isClaudeCode = (provider: string) => provider === "claude-code";
