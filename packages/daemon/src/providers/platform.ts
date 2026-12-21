import { existsSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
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

/** File names in each PATH folder (lower-case on Windows); null for a folder that can't be listed. */
type PathListing = { dir: string; names: Set<string> | null }[];

let listing: { path: string; at: number; read: Promise<PathListing> } | undefined;

/** An installer ran: the next lookup lists the folders again. */
export function forgetPathListing(): void {
  listing = undefined;
}

/**
 * Lists every PATH folder once for a burst of lookups. Checking each name and extension in each
 * folder took thousands of blocking file checks, and the daemon answers nobody during those.
 */
function listPath(): Promise<PathListing> {
  const dirs = [...(process.env.PATH ?? "").split(delimiter), ...extraPath].filter(Boolean);
  const path = dirs.join(delimiter);
  if (listing && listing.path === path && Date.now() - listing.at < 2_000) return listing.read;
  const read = Promise.all(
    dirs.map(async (dir) => {
      try {
        const names = await readdir(dir);
        return { dir, names: new Set(IS_WINDOWS ? names.map((n) => n.toLowerCase()) : names) };
      } catch (err) {
        // Gone: nothing to find. Anything else (may be entered but not listed): look for each name.
        const gone = ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");
        return { dir, names: gone ? new Set<string>() : null };
      }
    }),
  );
  listing = { path, at: Date.now(), read };
  return read;
}

/** Every copy of `name` on PATH (plus recent installer additions), in PATH order. */
export async function whichAll(name: string): Promise<string[]> {
  const files = (IS_WINDOWS ? WINDOWS_EXTS : [""]).map((ext) => (IS_WINDOWS ? (name + ext).toLowerCase() : name + ext));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { dir, names } of await listPath()) {
    if (names && !files.some((f) => names.has(f))) continue;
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
