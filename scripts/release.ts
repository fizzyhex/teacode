#!/usr/bin/env bun
/**
 * `bun run release [--out <dir>] [--no-build] [--ui <teacode-ui.exe>]`
 *
 * Builds teacode for Windows x64 and packs what a GitHub Release carries:
 *
 *   teacode-setup-<v>-x64.exe        the installer (teacode-ui.exe with the daemon + PWA appended;
 *                                    crates/teacode-ui/src/setup/payload.rs reads it)
 *   teacode-<v>-windows-x64.zip      portable: unzip anywhere and run teacode-ui.exe
 *   install.ps1                      `irm …/install.ps1 | iex`
 *   SHA256SUMS.txt
 *
 * Output: <out> (default dist/release). Set CARGO_TARGET_DIR to keep the Rust build off a full disk.
 * `--no-build` packs what was built last; `--ui` packs that teacode-ui.exe instead of building it.
 *
 * `--stage <s>[,<s>…]` runs part of it, so a code signer can step in between (release.yml):
 *
 *   binaries    build, and put teacode-ui.exe + teacode-daemon.exe in <out>/stage/bin/
 *               (sign those in place)
 *   package     the setup, zip and install.ps1 from <out>/stage/bin/ (then sign the setup)
 *   checksums   SHA256SUMS.txt over what's in <out> now, so it matches the signed files
 *
 * The default, `all`, runs the three in order.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createDeflate } from "node:zlib";
import { buildDaemonBinary } from "../packages/daemon/src/mesh/daemon-build.ts";
import { gitCommit, uiBuildArgv, uiBuildOutput } from "./deploy.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");
export const MAGIC = Buffer.from("teacode-payload1", "ascii");
export const FOOTER_LEN = 48;

export function releaseVersion(root = REPO_ROOT): string {
  return (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
}

export function assetNames(version: string) {
  return {
    setup: `teacode-setup-${version}-x64.exe`,
    zip: `teacode-${version}-windows-x64.zip`,
    script: "install.ps1",
    sums: "SHA256SUMS.txt",
  };
}

/** Every file under `dir`, as `/`-separated paths relative to it, sorted. */
export function listFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...listFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

/** One record's header: `F`, u16 path length, path, u64 size. */
export function recordHeader(name: string, size: number): Buffer {
  const nameBytes = Buffer.from(name, "utf8");
  const head = Buffer.alloc(1 + 2 + nameBytes.length + 8);
  head.writeUInt8(0x46, 0);
  head.writeUInt16LE(nameBytes.length, 1);
  nameBytes.copy(head, 3);
  head.writeBigUInt64LE(BigInt(size), 3 + nameBytes.length);
  return head;
}

export function footer(appLen: number, payloadLen: number, unpacked: number, files: number): Buffer {
  const f = Buffer.alloc(FOOTER_LEN);
  f.writeBigUInt64LE(BigInt(appLen), 0);
  f.writeBigUInt64LE(BigInt(payloadLen), 8);
  f.writeBigUInt64LE(BigInt(unpacked), 16);
  f.writeUInt32LE(files, 24);
  MAGIC.copy(f, 32);
  return f;
}

/** The records for `entries` ([path in payload, file on disk]) as a stream, then `E`. */
async function* records(entries: Array<[string, string]>): AsyncGenerator<Buffer> {
  for (const [name, file] of entries) {
    yield recordHeader(name, statSync(file).size);
    for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) yield chunk as Buffer;
  }
  yield Buffer.from("E", "ascii");
}

/** Writes the setup: `ui` + zlib(records) + footer. Returns its size. */
export async function packSetup(ui: string, entries: Array<[string, string]>, out: string): Promise<number> {
  const payload = `${out}.payload`;
  await pipeline(Readable.from(records(entries)), createDeflate({ level: 9, memLevel: 9 }), createWriteStream(payload));
  const appLen = statSync(ui).size;
  const payloadLen = statSync(payload).size;
  const unpacked = entries.reduce((n, [, f]) => n + statSync(f).size, 0);
  async function* parts(): AsyncGenerator<Buffer> {
    for (const file of [ui, payload]) {
      for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) yield chunk as Buffer;
    }
    yield footer(appLen, payloadLen, unpacked, entries.length);
  }
  await pipeline(Readable.from(parts()), createWriteStream(out));
  rmSync(payload, { force: true });
  if (statSync(out).size !== appLen + payloadLen + FOOTER_LEN) throw new Error(`${out} came out the wrong size`);
  return statSync(out).size;
}

export async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file, { highWaterMark: 1 << 20 })) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Shims for the portable zip (the installer writes the same into bin\). */
const TC_CMD = '@echo off\r\n"%~dp0..\\teacode-daemon.exe" tc %*\r\n';
const TEACODE_CMD = [
  "@echo off",
  'if /i "%~1"=="--version" goto version',
  'if /i "%~1"=="-v" goto version',
  'start "" "%~dp0..\\teacode-ui.exe" %*',
  "exit /b 0",
  ":version",
  '"%~dp0..\\teacode-daemon.exe" --version',
  "",
].join("\r\n");

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/**
 * Where a PE image records its Authenticode signature: the security directory entry's
 * offset and the (offset, size) it holds. null when `buf` isn't a PE image.
 */
export function securityDir(buf: Buffer): { entry: number; at: number; size: number } | null {
  if (buf.length < 0x40 || buf.toString("latin1", 0, 2) !== "MZ") return null;
  const pe = buf.readUInt32LE(0x3c);
  if (pe + 24 + 2 > buf.length || buf.toString("latin1", pe, pe + 4) !== "PE\0\0") return null;
  const optional = pe + 24;
  const magic = buf.readUInt16LE(optional);
  const dirs = magic === 0x10b ? optional + 96 : magic === 0x20b ? optional + 112 : -1;
  if (dirs < 0 || dirs + 40 > buf.length) return null;
  const entry = dirs + 4 * 8;
  return { entry, at: buf.readUInt32LE(entry), size: buf.readUInt32LE(entry + 4) };
}

/**
 * `exe` without its Authenticode signature (the same bytes up to the signature, with the
 * header's entry cleared), or `exe` itself when it isn't signed. The setup starts with
 * teacode-ui.exe and gets signed whole, and a signer needs the file's only signature at
 * its end, so a signed teacode-ui.exe goes in stripped.
 */
export function unsignedCopy(exe: string, to: string): string {
  const buf = readFileSync(exe);
  const sec = securityDir(buf);
  if (!sec || sec.at === 0 || sec.size === 0) return exe;
  if (sec.at + sec.size !== buf.length) throw new Error(`${exe}: its signature isn't at the end of the file`);
  const out = Buffer.from(buf.subarray(0, sec.at));
  out.fill(0, sec.entry, sec.entry + 8);
  writeFileSync(to, out);
  return to;
}

export const STAGES = ["binaries", "package", "checksums"] as const;
export type Stage = (typeof STAGES)[number];

/** The files a signer signs between `binaries` and `package` (ours only, no third-party code). */
export const SIGNED_BINARIES = ["teacode-ui.exe", "teacode-daemon.exe"] as const;

export async function release(args: string[]): Promise<void> {
  if (process.platform !== "win32") throw new Error("bun run release builds the Windows release; run it on Windows.");
  const stageArg = flag(args, "--stage") ?? "all";
  const stages: readonly Stage[] = stageArg === "all" ? STAGES : stageArg.split(",").map((s) => {
    if (!(STAGES as readonly string[]).includes(s)) throw new Error(`--stage ${s}? Use all, ${STAGES.join(", ")}.`);
    return s as Stage;
  });
  const version = releaseVersion();
  const out = path.resolve(flag(args, "--out") ?? path.join(REPO_ROOT, "dist", "release"));
  const stage = path.join(out, "stage");
  const binDir = path.join(stage, "bin");
  const daemonDir = path.join(stage, "daemon");
  const pwa = path.join(daemonDir, "pwa");
  const names = assetNames(version);
  const log = (l: string) => console.log(`[release] ${l}`);
  mkdirSync(out, { recursive: true });

  // 1. binaries: build, and gather what a signer signs into stage/bin/
  if (stages.includes("binaries")) {
    const build = !args.includes("--no-build");
    const commit = gitCommit();
    if (build) {
      log(`building the daemon and PWA ${version} (${commit})`);
      await buildDaemonBinary({ target: "bun-windows-x64", outDir: daemonDir, pwa: true, commit, log });
    }
    let ui = flag(args, "--ui");
    if (!ui) {
      if (build) {
        log("building teacode-ui (release)");
        const [cmd, ...rest] = uiBuildArgv();
        const res = spawnSync(cmd!, rest, { cwd: REPO_ROOT, stdio: "inherit", env: { ...process.env, TEACODE_BUILD_COMMIT: commit } });
        if (res.status !== 0) throw new Error(`cargo build failed (exit ${res.status ?? 1})`);
      }
      ui = uiBuildOutput();
    }
    const daemon = path.join(daemonDir, "teacode-daemon.exe");
    for (const need of [ui, daemon, path.join(pwa, "index.html")]) {
      if (!existsSync(need)) throw new Error(`Missing ${need}; run without --no-build.`);
    }
    rmSync(binDir, { recursive: true, force: true });
    mkdirSync(binDir, { recursive: true });
    cpSync(ui, path.join(binDir, "teacode-ui.exe"));
    cpSync(daemon, path.join(binDir, "teacode-daemon.exe"));
    log(`binaries: ${binDir}`);
  }

  // 2. package: the setup, the portable zip and install.ps1, from stage/bin/ (signed or not)
  if (stages.includes("package")) {
    const ui = path.join(binDir, "teacode-ui.exe");
    const daemon = path.join(binDir, "teacode-daemon.exe");
    for (const need of [ui, daemon, path.join(pwa, "index.html")]) {
      if (!existsSync(need)) throw new Error(`Missing ${need}; run --stage binaries first.`);
    }
    const docs: Array<[string, string]> = [
      ["LICENSE.txt", path.join(REPO_ROOT, "LICENSE")],
      ["THIRD_PARTY_NOTICES.md", path.join(REPO_ROOT, "THIRD_PARTY_NOTICES.md")],
    ];
    const entries: Array<[string, string]> = [
      ["teacode-daemon.exe", daemon],
      ...listFiles(pwa).map((rel): [string, string] => [`pwa/${rel}`, path.join(pwa, ...rel.split("/"))]),
      ...docs,
    ];
    const stub = unsignedCopy(ui, path.join(stage, "setup-stub.exe"));
    if (stub !== ui) log("teacode-ui.exe is signed: the setup starts with a copy without its signature");
    log(`packing ${names.setup} (${entries.length} files)`);
    const setupPath = path.join(out, names.setup);
    const setupSize = await packSetup(stub, entries, setupPath);
    log(`${names.setup}: ${(setupSize / 1e6).toFixed(1)} MB`);

    const portable = path.join(stage, "portable", "teacode");
    rmSync(path.dirname(portable), { recursive: true, force: true });
    mkdirSync(path.join(portable, "bin"), { recursive: true });
    cpSync(ui, path.join(portable, "teacode-ui.exe"));
    cpSync(daemon, path.join(portable, "teacode-daemon.exe"));
    cpSync(pwa, path.join(portable, "pwa"), { recursive: true });
    for (const [name, file] of docs) cpSync(file, path.join(portable, name));
    writeFileSync(path.join(portable, "bin", "tc.cmd"), TC_CMD);
    writeFileSync(path.join(portable, "bin", "teacode.cmd"), TEACODE_CMD);
    const zipPath = path.join(out, names.zip);
    rmSync(zipPath, { force: true });
    // Windows' own bsdtar writes a zip when the name ends in .zip (-a); Git's GNU tar earlier
    // on PATH can't (it reads "C:" as a host).
    const bsdtar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    const tar = spawnSync(bsdtar, ["-a", "-c", "-f", zipPath, "-C", path.dirname(portable), "teacode"], { stdio: "inherit" });
    if (tar.status !== 0) throw new Error(`tar couldn't write ${names.zip} (exit ${tar.status ?? 1})`);
    log(`${names.zip}: ${(statSync(zipPath).size / 1e6).toFixed(1)} MB`);
    cpSync(path.join(REPO_ROOT, "scripts", "install.ps1"), path.join(out, names.script));
  }

  // 3. checksums: last, so they cover the files as published (after any signing)
  if (stages.includes("checksums")) {
    const sums: string[] = [];
    for (const name of [names.setup, names.zip, names.script]) {
      const file = path.join(out, name);
      if (!existsSync(file)) throw new Error(`Missing ${file}; run --stage package first.`);
      sums.push(`${await sha256(file)}  ${name}`);
    }
    writeFileSync(path.join(out, names.sums), `${sums.join("\n")}\n`);
    for (const line of sums) log(`  ${line}`);
  }
  log(`done (${stages.join(", ")}): ${out}`);
}

if (import.meta.main) {
  release(process.argv.slice(2)).catch((err) => {
    console.error(`[release] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
