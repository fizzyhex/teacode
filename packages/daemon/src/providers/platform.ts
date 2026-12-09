import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { assertVendorSpawnAllowed } from "../vendor-guard.ts";

const IS_WINDOWS = process.platform === "win32";
const WINDOWS_EXTS = [".exe", ".cmd", ".bat", ".ps1", ""];

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? join(homedir(), p.slice(1)) : p;
}

let extraPath: string[] = [];

/**
 * Re-reads the user's PATH from the registry (Windows) so CLIs that a vendor
 * installer just added become visible without restarting the daemon.
 */
export async function refreshSystemPath(): Promise<void> {
  if (!IS_WINDOWS) return;
  try {
    const proc = Bun.spawn(
      [
        "powershell.exe",
        "-NoProfile",
        "-Command",
        "[Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine')",
      ],
      { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true },
    );
    const timer = setTimeout(() => proc.kill(), 8_000);
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    clearTimeout(timer);
    if (proc.exitCode !== 0) return;
    const current = new Set((process.env.PATH ?? "").split(delimiter).map((p) => p.toLowerCase()));
    extraPath = out
      .trim()
      .split(";")
      .map((p) => p.trim())
      .filter((p) => p && !current.has(p.toLowerCase()));
  } catch {
    // Keep the PATH we have.
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function findIn(dir: string, name: string): string | null {
  for (const ext of IS_WINDOWS ? WINDOWS_EXTS : [""]) {
    const candidate = join(dir, name + ext);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/** Finds `name` on PATH (plus anything a recent installer added). */
export function whichBinary(name: string): string | null {
  const found = Bun.which(name);
  if (found) return found;
  for (const dir of extraPath) {
    const hit = findIn(dir, name);
    if (hit) return hit;
  }
  return null;
}

/** Every copy of `name` on PATH (plus recent installer additions), in PATH order. */
export function whichAll(name: string): string[] {
  const dirs = [...(process.env.PATH ?? "").split(delimiter), ...extraPath].filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const dir of dirs) {
    const hit = findIn(dir, name);
    if (!hit) continue;
    const key = IS_WINDOWS ? hit.toLowerCase() : hit;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
  }
  return out;
}

/** Looks for one of `names` in explicit folders (vendor install locations). */
export function findInFolders(names: string[], folders: string[]): string | null {
  for (const folder of folders) {
    const dir = expandHome(folder);
    if (!existsSync(dir)) continue;
    for (const name of names) {
      const hit = findIn(dir, name);
      if (hit) return hit;
    }
  }
  return null;
}

export function parseVersion(text: string): string | undefined {
  return text.match(/\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?/)?.[0];
}

/** Compares dotted numeric versions (pre-release tags ignored). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[-+]/)[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(/[-+]/)[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Runs `<binary> [...args] --version` with a timeout and returns the parsed version. */
export async function readVersion(binaryPath: string, preArgs: string[] = [], timeoutMs = 15_000): Promise<string | undefined> {
  try {
    assertVendorSpawnAllowed([binaryPath, ...preArgs]);
    const proc = Bun.spawn([binaryPath, ...preArgs, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      windowsHide: true,
    });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    await proc.exited;
    clearTimeout(timer);
    return parseVersion(out) ?? parseVersion(err);
  } catch {
    return undefined;
  }
}

let nodeVersionCache: Promise<string | undefined> | null = null;

export function nodeVersion(): Promise<string | undefined> {
  if (!nodeVersionCache) {
    const node = whichBinary("node");
    nodeVersionCache = node ? readVersion(node, [], 10_000) : Promise.resolve(undefined);
  }
  return nodeVersionCache;
}

export function resetNodeVersionCache(): void {
  nodeVersionCache = null;
}
