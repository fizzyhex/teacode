import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import type { ProviderInstallPhase } from "@teacode/protocol";
import type { InstallSpec, ProviderSpec } from "./catalog.ts";
import { currentPlatformKey } from "./catalog.ts";
import { managedProviderDir, readVersion, refreshSystemPath } from "./platform.ts";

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
  /** Where the managed binary landed; global installs are found by detection. */
  binaryPath?: string;
  version?: string;
}

export class InstallCancelledError extends Error {
  constructor() {
    super("Install cancelled");
  }
}

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;

/** Feeds a child's output to `log` line by line, stripping colours and spinners. */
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

function npmUrl(pkg: string, version = "latest"): string {
  return `https://registry.npmjs.org/${pkg.replace("/", "%2f")}/${version}`;
}

async function fetchJson(url: string, signal: AbortSignal): Promise<Record<string, unknown>> {
  const res = await fetch(url, { signal, headers: { accept: "application/json", "user-agent": "teacode" } });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

function matchesPlatform(meta: Record<string, unknown>): boolean {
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

/** Latest published version of an npm package (for update checks). */
export async function npmLatestVersion(pkg: string, signal: AbortSignal): Promise<string | undefined> {
  const meta = await fetchJson(npmUrl(pkg), signal);
  return typeof meta.version === "string" ? meta.version : undefined;
}

/** Swaps a finished staging folder into place, keeping the old one until the move succeeds. */
async function promote(staging: string, finalDir: string): Promise<void> {
  await mkdir(dirname(finalDir), { recursive: true });
  let old: string | null = null;
  if (existsSync(finalDir)) {
    old = `${finalDir}.old-${randomBytes(4).toString("hex")}`;
    await rename(finalDir, old);
  }
  try {
    await rename(staging, finalDir);
  } catch (err) {
    if (old) await rename(old, finalDir).catch(() => {});
    throw err;
  }
  if (old) await rm(old, { recursive: true, force: true }).catch(() => {});
}

function findBinIn(dir: string, bin: string): string | null {
  const names = process.platform === "win32" ? [`${bin}.exe`, `${bin}.cmd`, `${bin}.bunx`, bin] : [bin];
  for (const n of names) {
    const p = join(dir, n);
    if (existsSync(p)) return p.endsWith(".bunx") ? p.replace(/\.bunx$/, ".exe") : p;
  }
  return null;
}

async function findFileRecursive(dir: string, names: string[], depth = 4): Promise<string | null> {
  if (depth < 0) return null;
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) if (e.isFile() && names.includes(e.name)) return join(dir, e.name);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const hit = await findFileRecursive(join(dir, e.name), names, depth - 1);
    if (hit) return hit;
  }
  return null;
}

/** Path of a managed npm install's executable shim, if present. */
export function managedNpmBinary(providerId: string, bin: string): string | null {
  return findBinIn(join(managedProviderDir(providerId), "node_modules", ".bin"), bin);
}

/** Path of a managed GitHub-release install's executable, if present. */
export function managedReleaseBinary(providerId: string, bin: string): string | null {
  return findBinIn(join(managedProviderDir(providerId), "bin"), bin);
}

/**
 * npm package installed with Bun into `~/.teacode/providers/<id>`.
 *
 * Bun's download cache is pointed at a fresh folder inside the staging
 * directory, so the bytes landing there measure real download progress
 * against the registry's unpacked sizes (main package + this platform's
 * native package). Bun checks npm's integrity hashes; postinstall steps run
 * only for the provider's own package, as `npm i -g` would.
 */
async function installNpm(
  spec: ProviderSpec,
  install: Extract<InstallSpec, { kind: "npm" }>,
  signal: AbortSignal,
  report: InstallReporter,
): Promise<InstallOutcome> {
  report.update({ phase: "resolving", message: `Looking up ${install.package}` });
  const meta = await fetchJson(npmUrl(install.package), signal);
  const version = String(meta.version ?? "latest");
  const dist = (meta.dist ?? {}) as { unpackedSize?: number };
  let total = dist.unpackedSize ?? 0;
  const optional = Object.entries((meta.optionalDependencies ?? {}) as Record<string, string>);
  const platformDeps = await Promise.all(
    optional.map(async ([name, range]) => {
      try {
        const m = await fetchJson(npmUrl(name, range.replace(/^[\^~]/, "")), signal);
        return matchesPlatform(m) ? ((m.dist as { unpackedSize?: number })?.unpackedSize ?? 0) : 0;
      } catch {
        return 0;
      }
    }),
  );
  total += platformDeps.reduce((a, b) => a + b, 0);
  report.update({ version, totalBytes: total || undefined, message: `${install.package}@${version}` });
  report.log(`Installing ${install.package}@${version}${total ? ` (~${Math.round(total / 1048576)} MB)` : ""}`);

  const finalDir = managedProviderDir(spec.id);
  const staging = `${finalDir}.staging-${randomBytes(4).toString("hex")}`;
  const cacheDir = join(staging, ".bun-cache");
  await mkdir(cacheDir, { recursive: true });
  await writeFile(
    join(staging, "package.json"),
    JSON.stringify(
      {
        name: `teacode-provider-${spec.id}`,
        private: true,
        description: `Managed by TeaCode: ${spec.displayName}`,
        dependencies: { [install.package]: version },
        trustedDependencies: [install.package],
      },
      null,
      2,
    ),
  );

  report.update({ phase: "downloading", downloadedBytes: 0 });
  const proc = Bun.spawn([process.execPath, "install", "--no-progress", "--no-summary", "--production"], {
    cwd: staging,
    env: { ...process.env, BUN_INSTALL_CACHE_DIR: cacheDir, BUN_CONFIG_NO_UPDATE_NOTIFIER: "1" },
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
    windowsHide: true,
  });
  const onAbort = () => proc.kill();
  signal.addEventListener("abort", onAbort, { once: true });
  let phase: ProviderInstallPhase = "downloading";
  const poll = setInterval(async () => {
    const bytes = await dirSize(cacheDir);
    if (phase === "downloading" && total > 0 && bytes >= total * 0.97) {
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
  if (signal.aborted) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw new InstallCancelledError();
  }
  if (code !== 0) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw new Error(`bun install exited with code ${code}`);
  }

  report.update({ phase: "verifying", downloadedBytes: total || undefined, message: "Checking the installed CLI" });
  await rm(cacheDir, { recursive: true, force: true }).catch(() => {});
  if (!findBinIn(join(staging, "node_modules", ".bin"), install.bin)) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw new Error(`${install.package} did not provide a '${install.bin}' executable`);
  }
  report.update({ phase: "finalizing", message: "Moving into place" });
  await promote(staging, finalDir);
  const binaryPath = managedNpmBinary(spec.id, install.bin)!;
  const installed = await readVersion(binaryPath, spec.versionArgs, 60_000);
  return { binaryPath, version: installed ?? version };
}

/** Release asset from GitHub, verified against GitHub's sha256 digest. */
async function installGithubRelease(
  spec: ProviderSpec,
  install: Extract<InstallSpec, { kind: "github-release" }>,
  signal: AbortSignal,
  report: InstallReporter,
): Promise<InstallOutcome> {
  const assetName = install.assets[currentPlatformKey()];
  if (!assetName) throw new Error(`${spec.displayName} has no release for ${currentPlatformKey()}`);
  report.update({ phase: "resolving", message: `Finding the latest ${install.repo} release` });
  const res = await fetch(`https://api.github.com/repos/${install.repo}/releases?per_page=10`, {
    signal,
    headers: { accept: "application/vnd.github+json", "user-agent": "teacode" },
  });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${install.repo}`);
  const releases = (await res.json()) as Array<{
    tag_name: string;
    draft?: boolean;
    prerelease?: boolean;
    assets: Array<{ name: string; size: number; browser_download_url: string; digest?: string | null }>;
  }>;
  let chosen: { tag: string; asset: (typeof releases)[number]["assets"][number] } | null = null;
  for (const r of releases) {
    if (r.draft || r.prerelease) continue;
    const asset = r.assets.find((a) => a.name === assetName);
    if (asset) {
      chosen = { tag: r.tag_name, asset };
      break;
    }
  }
  if (!chosen) throw new Error(`No recent ${install.repo} release has ${assetName}`);
  const version = chosen.tag.replace(/^v/, "");
  const expected = chosen.asset.digest?.startsWith("sha256:") ? chosen.asset.digest.slice(7).toLowerCase() : null;
  report.update({ version, totalBytes: chosen.asset.size, message: `${assetName} (${version})` });
  report.log(`Downloading ${chosen.asset.browser_download_url}`);

  const finalDir = managedProviderDir(spec.id);
  const staging = `${finalDir}.staging-${randomBytes(4).toString("hex")}`;
  await mkdir(join(staging, "bin"), { recursive: true });
  const archive = join(staging, assetName);
  try {
    report.update({ phase: "downloading", downloadedBytes: 0 });
    const dl = await fetch(chosen.asset.browser_download_url, { signal, redirect: "follow", headers: { "user-agent": "teacode" } });
    if (!dl.ok || !dl.body) throw new Error(`Download failed (${dl.status})`);
    const hasher = new Bun.CryptoHasher("sha256");
    const out = createWriteStream(archive);
    let received = 0;
    let lastReport = 0;
    const reader = dl.body.getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      hasher.update(value);
      received += value.byteLength;
      if (!out.write(value)) await new Promise((r) => out.once("drain", r));
      const now = Date.now();
      if (now - lastReport > 120) {
        lastReport = now;
        report.update({ downloadedBytes: received });
      }
    }
    await new Promise<void>((r, j) => out.end((err?: Error | null) => (err ? j(err) : r())));
    report.update({ phase: "verifying", downloadedBytes: received, message: "Checking sha256" });
    const actual = hasher.digest("hex");
    if (expected && actual !== expected) throw new Error(`Checksum mismatch for ${assetName}`);
    report.log(expected ? `sha256 verified (${actual.slice(0, 16)}…)` : "GitHub published no digest; skipped verification");

    report.update({ phase: "extracting", message: "Unpacking" });
    const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
    const extractDir = join(staging, "bin");
    const args = assetName.endsWith(".zip") && process.platform !== "win32" ? ["unzip", "-q", archive, "-d", extractDir] : [tar, "-xf", archive, "-C", extractDir];
    const x = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", windowsHide: true });
    await Promise.all([pipeLines(x.stdout, report.log), pipeLines(x.stderr, report.log)]);
    if ((await x.exited) !== 0) throw new Error("Could not unpack the release archive");
    await rm(archive, { force: true });
    const exeName = process.platform === "win32" ? `${install.bin}.exe` : install.bin;
    const found = await findFileRecursive(extractDir, [exeName]);
    if (!found) throw new Error(`${assetName} does not contain ${exeName}`);
    if (found !== join(extractDir, exeName)) await rename(found, join(extractDir, exeName));
    if (process.platform !== "win32") await Bun.spawn(["chmod", "755", join(extractDir, exeName)]).exited;
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
    if (signal.aborted) throw new InstallCancelledError();
    throw err;
  }
  report.update({ phase: "finalizing", message: "Moving into place" });
  await promote(staging, finalDir);
  const binaryPath = managedReleaseBinary(spec.id, install.bin)!;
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
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore", windowsHide: true, env: { ...process.env, CI: "1" } });
  const onAbort = () => proc.kill();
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
  if (process.platform === "win32") {
    return install.windows
      ? ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", `irm '${install.windows}' | iex`]
      : null;
  }
  return install.posix ? ["bash", "-c", install.posix] : null;
}

export function scriptDisplay(install: Extract<InstallSpec, { kind: "script" }>): string {
  return process.platform === "win32" ? `irm ${install.windows} | iex` : (install.posix ?? "");
}

export function runInstall(
  spec: ProviderSpec,
  install: InstallSpec,
  signal: AbortSignal,
  report: InstallReporter,
): Promise<InstallOutcome> {
  switch (install.kind) {
    case "npm":
      return installNpm(spec, install, signal, report);
    case "github-release":
      return installGithubRelease(spec, install, signal, report);
    case "script":
      return installScript(spec, install, signal, report);
  }
}

/** Removes a managed install (never touches global installs). */
export async function removeManagedInstall(providerId: string): Promise<void> {
  await rm(managedProviderDir(providerId), { recursive: true, force: true });
}
