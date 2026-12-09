import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { PROVIDER_CATALOG } from "./providers/catalog.ts";

/**
 * One guard so a test run can never start a real vendor agent CLI (agy, codex,
 * copilot, claude, gemini, ...) and use the developer's real logins.
 *
 * `scripts/test-preload.ts` (bunfig `[test] preload`) sets TEACODE_TEST=1. While
 * it is set, every place that spawns a vendor CLI or runs a vendor installer
 * calls `assertVendorSpawnAllowed` first, which throws unless the command is an
 * explicit test stub:
 *   - an absolute path under the OS temp folder (a `mock-claude.exe` a test
 *     wrote there), or
 *   - a path a test registered with `allowVendorStub`.
 * A bare name like `agy` (resolved through PATH) or a path to a real install is
 * always refused.
 */

/** Executable names of the CLIs teacode can drive, plus the ones it probes outside the catalog. */
const EXTRA_VENDOR_BINARIES = ["agy", "claude", "codex", "copilot", "gemini"];

export const VENDOR_BINARY_NAMES: ReadonlySet<string> = new Set([
  ...PROVIDER_CATALOG.flatMap((p) => p.binaries.map((b) => b.toLowerCase())),
  ...EXTRA_VENDOR_BINARIES,
]);

/** Installing a vendor CLI (npm -g, the vendor's script) changes the machine: never from a test. */
export function assertInstallAllowed(providerId: string): void {
  if (isTestRun()) throw new VendorSpawnRefused(["install", providerId]);
}

export function isTestRun(): boolean {
  return process.env.TEACODE_TEST === "1";
}

export class VendorSpawnRefused extends Error {
  constructor(readonly argv: string[]) {
    super(
      `Refusing to start a real vendor CLI under tests: ${argv.slice(0, 3).join(" ")}. ` +
        "Use a stub in the temp folder (or allowVendorStub) instead.",
    );
    this.name = "VendorSpawnRefused";
  }
}

const stubs = new Set<string>();

/** Marks `path` as a test stub that may be run even though its name is a vendor's. */
export function allowVendorStub(path: string): void {
  stubs.add(normalize(path));
}

export function clearVendorStubs(): void {
  stubs.clear();
}

function normalize(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function underTemp(p: string): boolean {
  if (!isAbsolute(p)) return false;
  const rel = relative(normalize(realOrSelf(tmpdir())), normalize(realOrSelf(p)));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function stem(token: string): string {
  const name = basename(token.replaceAll("\\", "/"));
  const ext = extname(name);
  return (ext && ext.length <= 5 ? name.slice(0, -ext.length) : name).toLowerCase();
}

function vendorName(token: string): string | null {
  const s = stem(token);
  return VENDOR_BINARY_NAMES.has(s) ? s : null;
}

/**
 * Throws `VendorSpawnRefused` when running under tests and `argv` starts (or
 * wraps, as `cmd /c codex.cmd` does) a real vendor CLI. No-op outside tests.
 */
export function assertVendorSpawnAllowed(argv: readonly string[]): void {
  if (!isTestRun()) return;
  // The program itself, or (behind a shell wrapper) the program it is told to run.
  const wrapper = /^(cmd|sh|bash|powershell|pwsh|env)$/.test(stem(argv[0] ?? ""));
  for (const token of wrapper ? argv.slice(0, 6) : argv.slice(0, 1)) {
    if (!token || token.startsWith("-") || /^\/[a-z]$/i.test(token)) continue;
    if (!vendorName(token)) continue;
    if (stubs.has(normalize(token)) || underTemp(token)) continue;
    throw new VendorSpawnRefused([...argv]);
  }
}

// --- children that must not outlive the test process ---------------------------------

const live = new Set<{ kill: () => void }>();

/** Remembers a child so the test run kills it on exit if its test forgot to. */
export function trackChild(proc: { kill: () => void; exited: Promise<unknown> }): void {
  if (!isTestRun()) return;
  live.add(proc);
  void proc.exited.finally(() => live.delete(proc));
}

/** Kills every tracked child (by the exact handle we spawned). */
export function killTrackedChildren(): number {
  let n = 0;
  for (const proc of live) {
    try {
      proc.kill();
      n++;
    } catch {
      // Already gone.
    }
  }
  live.clear();
  return n;
}
