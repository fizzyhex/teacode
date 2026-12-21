import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isCompiled } from "../runtime.ts";
import { DAEMON_VERSION } from "./device-identity.ts";

/** `bun build --compile` targets the SSH installer can install. */
export const DAEMON_TARGETS = [
  "bun-windows-x64",
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-darwin-arm64",
  "bun-darwin-x64",
] as const;
export type DaemonTarget = (typeof DAEMON_TARGETS)[number];

export function binaryName(target: DaemonTarget): string {
  return target.startsWith("bun-windows") ? "teacode-daemon.exe" : "teacode-daemon";
}

/** The target for an OS and CPU as reported by `process.platform`/`process.arch`. */
export function daemonTargetFor(os: string, arch: string): DaemonTarget | null {
  const a = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : null;
  if (!a) return null;
  const name = `bun-${os === "win32" ? "windows" : os}-${a}`;
  return (DAEMON_TARGETS as readonly string[]).includes(name) ? (name as DaemonTarget) : null;
}

export function hostDaemonTarget(): DaemonTarget {
  const t = daemonTargetFor(process.platform, process.arch);
  if (!t) throw new Error(`No teacode-daemon build for ${process.platform}-${process.arch}`);
  return t;
}

/** `0.0.1` → `0.0.1.0`: the four numbers a Windows version resource holds. */
export function windowsVersion(version: string): string {
  const nums = version.split(/[^0-9]+/).filter(Boolean).slice(0, 4);
  while (nums.length < 4) nums.push("0");
  return nums.join(".");
}

/** The repository root, when running from source. */
function repoRoot(): string {
  return resolve(import.meta.dir, "..", "..", "..", "..");
}

export interface BuildOptions {
  target: DaemonTarget;
  /** Default: `<repo>/dist/daemon/<target>`. */
  outDir?: string;
  /** Build the PWA and ship it as `<outDir>/pwa`. Default true. */
  pwa?: boolean;
  log?: (line: string) => void;
  /** Git commit to stamp into the binary (served as `/health`'s `commit`). */
  commit?: string;
}

export interface BuildResult {
  dir: string;
  binary: string;
  pwaDir: string | null;
}

/** Packages @discordjs/voice (and prism-media) try at runtime and do without. */
export const VOICE_OPTIONAL_DEPS = ["@discordjs/opus", "node-opus", "ffmpeg-static", "sodium-native", "sodium", "libsodium-wrappers", "@stablelib/xchacha20poly1305", "@noble/ciphers"];

/**
 * Compile the daemon for `target` (cross-compiling as needed). Needs the
 * source tree and bun, so a compiled daemon can't build: it can only reuse a
 * cached build.
 */
export async function buildDaemonBinary(opts: BuildOptions): Promise<BuildResult> {
  if (isCompiled()) throw new Error("This teacode daemon is a compiled binary and can't build others; run it from source.");
  const root = repoRoot();
  const dir = resolve(opts.outDir ?? join(root, "dist", "daemon", opts.target));
  const binary = join(dir, binaryName(opts.target));
  const log = opts.log ?? (() => {});
  mkdirSync(dir, { recursive: true });

  const args = [
    process.execPath,
    "build",
    "--compile",
    `--target=${opts.target}`,
    "--minify-syntax",
    "--minify-whitespace",
    // Parsed at build time: `tc` and the daemon start in about half the time.
    "--bytecode",
    "--format=esm",
    `--outfile=${binary}`,
    // @discordjs/voice's optional codecs and crypto: voice uses opusscript and node:crypto's AES-GCM.
    ...VOICE_OPTIONAL_DEPS.map((d) => `--external=${d}`),
  ];
  if (opts.commit) args.push("--define", `TEACODE_BUILD_COMMIT=${JSON.stringify(opts.commit)}`);
  if (opts.target.startsWith("bun-windows")) {
    // Started at logon by Task Scheduler: no console window for the user to close. Helper
    // subcommands still read and write their pipes, and every child is spawned windowsHide.
    // The version resource matches teacode-ui's (crates/teacode-ui/build.rs): code signing
    // wants the same product name and version on every signed binary.
    args.push(
      "--windows-hide-console",
      "--windows-title=teacode",
      "--windows-description=teacode daemon",
      "--windows-publisher=fizzyhex",
      "--windows-copyright=Copyright (c) 2026 fizzyhex",
      `--windows-version=${windowsVersion(DAEMON_VERSION)}`,
    );
  }
  args.push(join(root, "packages", "daemon", "src", "index.ts"));
  log(`[build-daemon] bun build --compile --target=${opts.target}`);
  const proc = Bun.spawn(args, { cwd: root, stdout: "pipe", stderr: "pipe", windowsHide: true });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0 || !existsSync(binary)) {
    throw new Error(`bun build --compile failed (${code}): ${(err || out).trim().slice(-2000)}`);
  }

  let pwaDir: string | null = null;
  if (opts.pwa !== false) {
    log("[build-daemon] building the PWA");
    const buildModule = join(root, "packages", "pwa", "build.ts");
    const mod = (await import(buildModule)) as { buildPwa: () => Promise<string> };
    const built = await mod.buildPwa();
    pwaDir = join(dir, "pwa");
    rmSync(pwaDir, { recursive: true, force: true });
    cpSync(built, pwaDir, { recursive: true });
  }
  return { dir, binary, pwaDir };
}

/**
 * A fingerprint of the sources a build is made from, so a cached build is
 * redone when the code changed but the version didn't.
 */
export function sourceFingerprint(root = repoRoot()): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (name === "node_modules" || name === "dist" || name === "__tests__" || name.startsWith(".")) continue;
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else hash.update(`${path.slice(root.length)}\0${st.size}\0${Math.floor(st.mtimeMs)}\n`);
    }
  };
  for (const pkg of ["daemon", "protocol", "pwa"]) {
    walk(join(root, "packages", pkg, "src"));
    const pj = join(root, "packages", pkg, "package.json");
    if (existsSync(pj)) hash.update(readFileSync(pj));
  }
  for (const lock of ["bun.lock", "bun.lockb"]) {
    const p = join(root, lock);
    if (existsSync(p)) hash.update(readFileSync(p));
  }
  return hash.digest("hex").slice(0, 16);
}

interface BuildStamp {
  version: string;
  target: string;
  fingerprint: string;
  builtAt: string;
}

/** `<TEACODE_HOME>/dist/<version>/<target>/`: where installer builds are cached. */
export function cachedBuildDir(home: string, target: DaemonTarget, version = DAEMON_VERSION): string {
  return join(home, "dist", version, target);
}

/**
 * The cached build for `target`, rebuilt when missing or made from other
 * sources. A compiled daemon reuses whatever is cached (it can't build).
 */
export async function cachedOrBuild(
  home: string,
  target: DaemonTarget,
  log?: (line: string) => void,
): Promise<BuildResult & { reused: boolean }> {
  const dir = cachedBuildDir(home, target);
  const binary = join(dir, binaryName(target));
  const stampPath = join(dir, "build.json");
  const pwaDir = existsSync(join(dir, "pwa", "index.html")) ? join(dir, "pwa") : null;
  const compiled = isCompiled();
  const fingerprint = compiled ? null : sourceFingerprint();
  if (existsSync(binary)) {
    try {
      const stamp = JSON.parse(readFileSync(stampPath, "utf8")) as BuildStamp;
      if (compiled || (stamp.version === DAEMON_VERSION && stamp.fingerprint === fingerprint)) {
        return { dir, binary, pwaDir, reused: true };
      }
    } catch {
      if (compiled) return { dir, binary, pwaDir, reused: true };
    }
  }
  const built = await buildDaemonBinary({ target, outDir: dir, log });
  const stamp: BuildStamp = {
    version: DAEMON_VERSION,
    target,
    fingerprint: fingerprint ?? "",
    builtAt: new Date().toISOString(),
  };
  writeFileSync(stampPath, `${JSON.stringify(stamp, null, 2)}\n`);
  return { ...built, reused: false };
}
