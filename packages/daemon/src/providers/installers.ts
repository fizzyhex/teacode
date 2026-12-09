import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderInstallPhase } from "@teacode/protocol";
import type { InstallSpec, ProviderSpec } from "./catalog.ts";
import { assertInstallAllowed } from "../vendor-guard.ts";
import { readVersion, refreshSystemPath, whichBinary } from "./platform.ts";

/**
 * Installs vendor CLIs where the user's own terminal finds them: `npm
 * install -g` (honouring their npm prefix) or the vendor's official installer.
 * There is one copy of each CLI, shared by TeaCode and the shell, and updates
 * replace that copy in place.
 */

const IS_WINDOWS = process.platform === "win32";

export interface InstallUpdate {
  phase?: ProviderInstallPhase;
  message?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  percent?: number;
  version?: string;
}

export interface InstallReporter {
  update(u: InstallUpdate): void;
  log(line: string): void;
}

export interface InstallOutcome {
  /** Where the CLI landed, when the installer can tell; otherwise detection finds it. */
  binaryPath?: string;
  version?: string;
}

export class InstallCancelledError extends Error {
  constructor() {
    super("Install cancelled");
  }
}

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

/** Feeds a child's output to `onLine` line by line, stripping colours and spinners. */
async function pipeLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split(/\r\n|\r|\n/);
      buf = parts.pop() ?? "";
      for (const part of parts) {
        const line = part.replace(ANSI_RE, "").trim();
        if (line) onLine(line.length > 240 ? `${line.slice(0, 239)}…` : line);
      }
    }
  } catch {
    // Stream closed.
  }
  const rest = buf.replace(ANSI_RE, "").trim();
  if (rest) onLine(rest);
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  await Promise.all(
    entries.map(async (e) => {
      const p = join(dir, e.name);
      if (e.isDirectory()) total += await dirSize(p);
      else if (e.isFile()) total += await stat(p).then((s) => s.size).catch(() => 0);
    }),
  );
  return total;
}

/** Kills a process and everything it started (npm runs node, installers run curl…). */
function killTree(proc: { pid: number; kill(): void }): void {
  if (IS_WINDOWS) {
    Bun.spawn(["taskkill", "/pid", String(proc.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore", windowsHide: true });
  } else {
    proc.kill();
  }
}

function npmUrl(pkg: string, version = "latest"): string {
  return `https://registry.npmjs.org/${pkg.replace("/", "%2f")}/${version}`;
}

async function fetchJson(url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const res = await fetch(url, { signal, headers: { accept: "application/json", "user-agent": "teacode" } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

export function matchesPlatform(meta: Record<string, unknown>): boolean {
  const os = meta.os as string[] | undefined;
  const cpu = meta.cpu as string[] | undefined;
  // npm semantics: an empty list allows all; `!x` entries exclude; plain entries allow-list.
  const allows = (list: string[] | undefined, value: string) => {
    if (!list || list.length === 0) return true;
    if (list.includes(`!${value}`)) return false;
    const positive = list.filter((v) => !v.startsWith("!"));
    return positive.length === 0 || positive.includes(value);
  };
  return allows(os, process.platform) && allows(cpu, process.arch);
}

/** Latest published version of an npm package (for update hints). */
export async function npmLatestVersion(pkg: string, signal: AbortSignal): Promise<string | undefined> {
  const meta = await fetchJson(npmUrl(pkg), signal);
  return typeof meta.version === "string" ? meta.version : undefined;
}

// ---------------------------------------------------------------------------
// npm's global location
// ---------------------------------------------------------------------------

export interface NpmGlobal {
  npm: string;
  prefix: string;
  /** Where `npm i -g` puts executables (on PATH for a working npm setup). */
  binDir: string;
  /** Whether this user can install there without elevation. */
  writable: boolean;
}

let npmGlobalCache: Promise<NpmGlobal | null> | null = null;

function npmArgv(npm: string, args: string[]): string[] {
  // npm is a .cmd shim on Windows, which CreateProcess can't run directly.
  return IS_WINDOWS ? ["cmd.exe", "/d", "/c", npm, ...args] : [npm, ...args];
}

function canWrite(dir: string): boolean {
  try {
    accessSync(dir, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Finds npm and its global prefix (cached; reset after installs that may add Node). */
export function npmGlobal(): Promise<NpmGlobal | null> {
  npmGlobalCache ??= (async () => {
    const npm = whichBinary("npm");
    if (!npm) return null;
    try {
      const proc = Bun.spawn(npmArgv(npm, ["prefix", "-g"]), { stdout: "pipe", stderr: "ignore", stdin: "ignore", windowsHide: true });
      const timer = setTimeout(() => killTree(proc), 15_000);
      const prefix = (await new Response(proc.stdout).text()).trim().split(/\r?\n/).pop()?.trim() ?? "";
      await proc.exited;
      clearTimeout(timer);
      if (!prefix) return null;
      const binDir = IS_WINDOWS ? prefix : join(prefix, "bin");
      const libDir = IS_WINDOWS ? prefix : join(prefix, "lib", "node_modules");
      return { npm, prefix, binDir, writable: canWrite(existsSync(libDir) ? libDir : prefix) };
    } catch {
      return null;
    }
  })();
  return npmGlobalCache;
}

export function resetNpmGlobalCache(): void {
  npmGlobalCache = null;
}

function findBinIn(dir: string, bin: string): string | null {
  const names = IS_WINDOWS ? [`${bin}.exe`, `${bin}.cmd`, bin] : [bin];
  for (const n of names) {
    const p = join(dir, n);
    if (existsSync(p)) return p;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Where an existing copy came from
// ---------------------------------------------------------------------------

/**
 * How an installed CLI got there, so updates replace it in place:
 * - `npm`: npm's global bin folder, so run `npm install -g` again.
 * - `installer`: the vendor installer's location, so run that installer again.
 * - anything else names the package manager the user updates it with.
 */
export type InstallOrigin = string;

const PACKAGE_MANAGERS: Array<[RegExp, string]> = [
  [/[\\/](homebrew|cellar|linuxbrew)[\\/]/i, "Homebrew"],
  [/[\\/]scoop[\\/]/i, "Scoop"],
  [/[\\/]winget[\\/]/i, "WinGet"],
  [/[\\/]chocolatey[\\/]/i, "Chocolatey"],
  [/[\\/]\.volta[\\/]/i, "Volta"],
  [/[\\/](pnpm|\.pnpm-global)[\\/]/i, "pnpm"],
  [/[\\/]\.bun[\\/]bin[\\/]/i, "Bun"],
  [/[\\/]\.yarn[\\/]bin[\\/]/i, "Yarn"],
  [/[\\/]\.nix-profile[\\/]|^\/nix\//i, "Nix"],
  [/[\\/]\.cargo[\\/]bin[\\/]/i, "Cargo"],
];

function isUnder(path: string, dir: string): boolean {
  const norm = (p: string) => {
    const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
    return IS_WINDOWS ? s.toLowerCase() : s;
  };
  return norm(path).startsWith(`${norm(dir)}/`);
}

/** Classifies `binaryPath` (pure; `npmBinDir` comes from `npmGlobal()`). */
export function installOrigin(binaryPath: string, spec: ProviderSpec, npmBinDir?: string): InstallOrigin {
  if (npmBinDir && isUnder(binaryPath, npmBinDir)) return "npm";
  for (const [re, name] of PACKAGE_MANAGERS) if (re.test(binaryPath)) return name;
  if (spec.install.some((i) => i.kind === "script")) return "installer";
  return "its package manager";
}

/** The install method that replaces a copy of the given origin, if TeaCode can run it. */
export function installForOrigin(spec: ProviderSpec, origin: InstallOrigin): InstallSpec | undefined {
  if (origin === "npm") return spec.install.find((i) => i.kind === "npm");
  if (origin === "installer") return spec.install.find((i) => i.kind === "script" && scriptArgv(i) !== null);
  return undefined;
}

// ---------------------------------------------------------------------------
// Installers
// ---------------------------------------------------------------------------

/** Compressed size of a package tarball, from the registry's Content-Length. */
async function tarballSize(meta: Record<string, unknown>, signal: AbortSignal): Promise<number> {
  const url = (meta.dist as { tarball?: string } | undefined)?.tarball;
  if (!url) return 0;
  try {
    const res = await fetch(url, { method: "HEAD", signal, headers: { "user-agent": "teacode" } });
    return Number(res.headers.get("content-length") ?? 0) || 0;
  } catch {
    return 0;
  }
}

/**
 * `npm install -g <pkg>@<version>`, into the user's own npm prefix.
 *
 * npm's cache is pointed at a fresh temporary folder, so the tarballs landing
 * there measure real download progress against the registry's tarball sizes
 * (main package + this platform's native package). npm checks integrity
 * hashes as usual.
 */
async function installNpmGlobal(
  spec: ProviderSpec,
  install: Extract<InstallSpec, { kind: "npm" }>,
  signal: AbortSignal,
  report: InstallReporter,
): Promise<InstallOutcome> {
  const npm = await npmGlobal();
  if (!npm) throw new Error("npm was not found");
  report.update({ phase: "resolving", message: `Looking up ${install.package}` });
  const meta = await fetchJson(npmUrl(install.package), signal);
  const version = String(meta.version ?? "latest");
  const optional = Object.entries((meta.optionalDependencies ?? {}) as Record<string, string>);
  const sizes = await Promise.all([
    tarballSize(meta, signal),
    ...optional.map(async ([name, range]) => {
      try {
        const m = await fetchJson(npmUrl(name, range.replace(/^[\^~]/, "")), signal);
        return matchesPlatform(m) ? tarballSize(m, signal) : 0;
      } catch {
        return 0;
      }
    }),
  ]);
  const total = sizes.reduce((a, b) => a + b, 0);
  report.update({ version, totalBytes: total || undefined, message: `${install.package}@${version}` });
  report.log(`npm install -g ${install.package}@${version}${total ? ` (~${(total / 1048576).toFixed(1)} MB)` : ""}`);
  report.log(`Installing into ${npm.binDir}`);

  const cacheDir = await mkdtemp(join(tmpdir(), "teacode-npm-"));
  try {
    report.update({ phase: "downloading", downloadedBytes: 0 });
    const proc = Bun.spawn(
      npmArgv(npm.npm, ["install", "-g", `${install.package}@${version}`, "--no-fund", "--no-audit", "--loglevel=warn"]),
      {
        env: { ...process.env, npm_config_cache: cacheDir, npm_config_update_notifier: "false" },
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
        windowsHide: true,
      },
    );
    const onAbort = () => killTree(proc);
    signal.addEventListener("abort", onAbort, { once: true });
    let phase: ProviderInstallPhase = "downloading";
    const poll = setInterval(async () => {
      const raw = await dirSize(cacheDir);
      const bytes = total > 0 ? Math.min(raw, total) : raw;
      if (phase === "downloading" && total > 0 && raw >= total * 0.97) {
        phase = "installing";
        report.update({ phase, downloadedBytes: bytes, message: "Linking and running setup" });
      } else {
        report.update({ downloadedBytes: bytes });
      }
    }, 350);
    const logs = Promise.all([pipeLines(proc.stdout, report.log), pipeLines(proc.stderr, report.log)]);
    const code = await proc.exited;
    clearInterval(poll);
    await logs;
    signal.removeEventListener("abort", onAbort);
    if (signal.aborted) throw new InstallCancelledError();
    if (code !== 0) throw new Error(`npm install -g exited with code ${code}`);
  } finally {
    await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
  }

  report.update({ phase: "verifying", downloadedBytes: total || undefined, message: "Checking the installed CLI" });
  const binaryPath = findBinIn(npm.binDir, install.bin);
  if (!binaryPath) throw new Error(`npm finished, but '${install.bin}' isn't in ${npm.binDir}`);
  report.update({ phase: "finalizing", message: "Done" });
  return { binaryPath, version: (await readVersion(binaryPath, spec.versionArgs, 60_000)) ?? version };
}

/** Vendor's official installer script, run as the vendor documents it. */
async function installScript(
  spec: ProviderSpec,
  install: Extract<InstallSpec, { kind: "script" }>,
  signal: AbortSignal,
  report: InstallReporter,
): Promise<InstallOutcome> {
  const argv = scriptArgv(install);
  if (!argv) throw new Error(`${spec.displayName} has no installer for this platform`);
  report.update({ phase: "installing", message: "Running the official installer" });
  report.log(`$ ${scriptDisplay(install)}`);
  const proc = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
    env: { ...process.env, CI: "1", ...install.env },
  });
  const onAbort = () => killTree(proc);
  signal.addEventListener("abort", onAbort, { once: true });
  const onLine = (line: string) => {
    report.log(line);
    const pct = line.match(/(\d{1,3}(?:\.\d+)?)\s?%/);
    if (pct) {
      const v = Number(pct[1]);
      if (v >= 0 && v <= 100) report.update({ percent: v });
    }
  };
  await Promise.all([pipeLines(proc.stdout, onLine), pipeLines(proc.stderr, onLine)]);
  const code = await proc.exited;
  signal.removeEventListener("abort", onAbort);
  if (signal.aborted) throw new InstallCancelledError();
  if (code !== 0) throw new Error(`The installer exited with code ${code}`);
  report.update({ phase: "finalizing", percent: 100, message: "Looking for the installed CLI" });
  await refreshSystemPath();
  return {};
}

export function scriptArgv(install: Extract<InstallSpec, { kind: "script" }>): string[] | null {
  if (IS_WINDOWS) {
    return install.windows
      ? ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm '${install.windows}' | iex`]
      : null;
  }
  return install.posix ? ["bash", "-c", install.posix] : null;
}

export function scriptDisplay(install: Extract<InstallSpec, { kind: "script" }>): string {
  return IS_WINDOWS ? `irm ${install.windows} | iex` : (install.posix ?? "");
}

export async function runInstall(
  spec: ProviderSpec,
  install: InstallSpec,
  signal: AbortSignal,
  report: InstallReporter,
): Promise<InstallOutcome> {
  assertInstallAllowed(spec.id);
  return install.kind === "npm" ? installNpmGlobal(spec, install, signal, report) : installScript(spec, install, signal, report);
}
