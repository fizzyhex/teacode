// Windows: what the sandbox runs has to be readable by the `srt-sandbox`
// account, which can't read the user's profile (where teacode, bun and
// node_modules live). So teacode copies it into C:\ProgramData\teacode\sandbox\,
// whose inherited ACL lets every local user read and run files (and, with srt
// installed, never lets srt-sandbox write there).
//
//   <root>\srt-<srt version>-<hash>\srt-win.exe     srt's broker/runner (embedded in the daemon)
//   <root>\rt-<hash>\teacode-daemon.exe | bun.exe   what runs `tc` (compiled daemon, or bun from source)
//   <root>\cli-<hash>\tc[.cmd], teacode[.cmd]       the shims, PATH'd into sandboxed shells
//   <root>\cli-<hash>\tc.js                         from source: the bundled tc CLI
//   <root>\cli-<hash>\uv.exe                        a copy of the uv on PATH, when there is one
//   <root>\python\                                  the shared Python (python.ts)
//   <root>\tools\                                   pandoc, ImageMagick, ripgrep, Remotion, a copied ffmpeg (toolchain.ts)
//   <root>\sessions\<id>\                           each sandboxed session's own folder (tmp, home, caches; on macOS/Linux too, under ~/.teacode/sandbox)
//   <root>\work\<name>\                             the working folder a sandboxed session gets when it has none
//
// Working folders live here, not under the user's sessions root: srt-sandbox
// can't list the user's profile, and tools that resolve real paths (node
// running a script, for one) stat every folder above their own and fail with
// EPERM on the first one inside the profile.
//
// Always COPY, never move: a moved file keeps its profile ACL. Each folder is
// made under a temporary name and renamed into place once complete, so a
// half-copied one is never used.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import srtWinArm64 from "@anthropic-ai/sandbox-runtime/vendor/srt-win/arm64/srt-win.exe" with { type: "file" };
import srtWinX64 from "@anthropic-ai/sandbox-runtime/vendor/srt-win/x64/srt-win.exe" with { type: "file" };
import { BUILD_COMMIT, DAEMON_VERSION } from "../mesh/device-identity.ts";
import { teacodeHome } from "../models/native/common.ts";
import { isCompiled } from "../runtime.ts";
import { buildCliBundle } from "../tools/bin-shims.ts";

/** The pinned sandbox-runtime release (package.json pins it exactly). */
export const SRT_VERSION = "0.0.83";
/** From source: what the user runs once, elevated, to install the sandbox on Windows. */
export const SRT_INSTALL_COMMAND = `npx @anthropic-ai/sandbox-runtime@${SRT_VERSION} windows-install --skip-profile-grant`;

/**
 * The command that installs (or upgrades) the sandbox: the daemon's own
 * subcommand when compiled (no node needed), srt's npx form from source.
 */
export function sandboxInstallCommand(compiled = isCompiled()): string {
  return compiled ? "teacode-daemon sandbox install" : SRT_INSTALL_COMMAND;
}

/** Where staged files and sandboxed sessions' folders live. TEACODE_SANDBOX_ROOT overrides (tests). */
export function sandboxRoot(): string {
  const forced = process.env.TEACODE_SANDBOX_ROOT?.trim();
  if (forced) return forced;
  if (process.platform === "win32") {
    return join(process.env.ProgramData || process.env.PROGRAMDATA || "C:\\ProgramData", "teacode", "sandbox");
  }
  // macOS/Linux: srt runs commands as the same user, so nothing needs staging.
  return join(teacodeHome(), "sandbox");
}

/** The embedded srt-win.exe for this machine (from source: the package's own copy). */
export function embeddedSrtWin(): string | null {
  if (process.platform !== "win32") return null;
  if (process.arch === "x64") return srtWinX64;
  if (process.arch === "arm64") return srtWinArm64;
  return null;
}

function shortHash(...parts: (string | number)[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 12);
}

export function fileStamp(path: string): string {
  const st = statSync(path);
  return `${st.size}:${Math.floor(st.mtimeMs)}`;
}

/** Copies `src` (a real path or Bun's embedded `$bunfs` one) to `dest`. */
async function copyInto(src: string, dest: string): Promise<void> {
  await Bun.write(dest, Bun.file(src));
}

/**
 * Windows: a folder whose files were just written can't be renamed while an
 * antivirus or the indexer still has one open (EPERM/EACCES/EBUSY), so the
 * rename is retried for a few seconds.
 */
export async function renameSettled(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= 20 || !(code === "EPERM" || code === "EACCES" || code === "EBUSY")) throw err;
      await Bun.sleep(Math.min(50 * (attempt + 1), 500));
    }
  }
}

/**
 * Makes `<root>/<name>` with `fill` unless it is there and complete; returns
 * its path. Concurrent stagers race harmlessly: the loser's copy is dropped.
 */
export async function stageDir(root: string, name: string, fill: (dir: string) => Promise<void>): Promise<string> {
  const final = join(root, name);
  if (existsSync(join(final, ".complete"))) return final;
  const tmp = join(root, `.${name}.${process.pid}.${Date.now().toString(36)}`);
  mkdirSync(tmp, { recursive: true });
  try {
    await fill(tmp);
    writeFileSync(join(tmp, ".complete"), new Date().toISOString());
    if (existsSync(final)) rmSync(final, { recursive: true, force: true });
    await renameSettled(tmp, final);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    if (existsSync(join(final, ".complete"))) return final;
    throw err;
  }
  return final;
}

let hardened: Promise<void> | null = null;

/** A Windows system tool by full path: PATH may put Git's `whoami` first. */
function system32(exe: string): string {
  return join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", exe);
}

/**
 * Windows, once: the root stops granting what ProgramData grants every user
 * (create files and folders in any subfolder: a planted DLL beside srt-win.exe,
 * say). Its inherited entries are copied, srt's deny on srt-sandbox included,
 * then Users keep read + run only. `sessions\` and `work\` are listable by
 * Users and readable by this user alone (srt grants each session its own
 * folder). Best effort: where an ACL can't be set, ProgramData's stays, which
 * still keeps srt-sandbox from writing (srt's own deny and its write-restricted
 * token).
 *
 * Each change is passed on to every file below, minutes in all with a big
 * toolchain there: so it never blocks the daemon, and a start that finds the
 * ACLs as the last complete run left them changes nothing.
 */
function hardenRoot(root: string): Promise<void> {
  if (process.platform !== "win32" || process.env.TEACODE_SANDBOX_ROOT) return Promise.resolve();
  hardened ??= hardenFolders(root, join(teacodeHome(), "sandbox-acl.json")).then(
    () => {},
    () => {},
  );
  return hardened;
}

/**
 * hardenRoot's work. `record` (in the user's own folder, so no one else can
 * write it) holds the three folders' ACLs as a complete run left them; it's
 * dropped before anything changes, so a run cut short is done again. Returns
 * whether the ACLs had to be set.
 */
export async function hardenFolders(root: string, record: string): Promise<boolean> {
  const folders = [root, join(root, "sessions"), join(root, "work")];
  for (const dir of folders) mkdirSync(dir, { recursive: true });
  const before = await readAcls(folders, record);
  if (before !== null && before === recordedAcls(record)) return false;
  rmSync(record, { force: true });
  const sid = await currentUserSid();
  if (!sid) return false;
  let ok = true;
  const icacls = async (args: string[]) => {
    if ((await runQuiet([system32("icacls.exe"), ...args])) !== 0) ok = false;
  };
  const users = "*S-1-5-32-545";
  await icacls([root, "/inheritance:d"]);
  await icacls([root, "/remove:g", users]);
  await icacls([root, "/grant", `${users}:(OI)(CI)RX`, `*${sid}:(OI)(CI)F`]);
  for (const dir of folders.slice(1)) {
    await icacls([dir, "/inheritance:d"]);
    await icacls([dir, "/remove:g", users, "*S-1-3-0"]);
    // Listable (so a path inside resolves), not readable.
    await icacls([dir, "/grant", `${users}:RX`]);
  }
  const after = ok ? await readAcls(folders, record) : null;
  if (after !== null) writeFileSync(record, after, "utf8");
  return true;
}

function recordedAcls(record: string): string | null {
  try {
    return readFileSync(record, "utf8");
  } catch {
    return null;
  }
}

/** The folders' own ACLs (SDDL), as one text to compare; null when one can't be read. */
async function readAcls(folders: string[], record: string): Promise<string | null> {
  const acls: Record<string, string> = {};
  const out = `${record}.${process.pid}.tmp`;
  try {
    for (const dir of folders) {
      if ((await runQuiet([system32("icacls.exe"), dir, "/save", out])) !== 0) return null;
      // UTF-16: the folder's name, then its SDDL.
      const sddl = /^D:.*$/m.exec(readFileSync(out, "utf16le"))?.[0].trim();
      if (!sddl) return null;
      acls[dir] = sddl;
    }
    return JSON.stringify(acls, null, 2);
  } catch {
    return null;
  } finally {
    rmSync(out, { force: true });
  }
}

/** Runs a system tool off the daemon's thread; its exit code. */
function runQuiet(argv: string[]): Promise<number> {
  return Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true }).exited;
}

async function currentUserSid(): Promise<string | null> {
  try {
    const out = Bun.spawn([system32("whoami.exe"), "/user", "/fo", "csv", "/nh"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
    const m = /"(S-1-[0-9-]+)"/.exec(await new Response(out.stdout).text());
    return m ? m[1]! : null;
  } catch {
    return null;
  }
}

/** Makes the sandbox root and its `sessions` and `work` folders, with their ACLs (once per process). */
export async function prepareSandboxRoot(root = sandboxRoot()): Promise<void> {
  mkdirSync(join(root, "sessions"), { recursive: true });
  mkdirSync(join(root, "work"), { recursive: true });
  await hardenRoot(root);
}

/**
 * Where a sandboxed session's working folder is made when it has none: the
 * sandbox root's `work` on Windows (see the top of this file), else null (the
 * user's sessions root).
 */
export function sandboxWorkRoot(root = sandboxRoot()): string | null {
  return process.platform === "win32" ? join(root, "work") : null;
}

/** The staged srt-win.exe (copied on first use). Null where there is none for this machine. */
export async function stageSrtWin(root = sandboxRoot()): Promise<string | null> {
  const src = embeddedSrtWin();
  if (!src) return null;
  await prepareSandboxRoot(root);
  const bytes = await Bun.file(src).arrayBuffer();
  const name = `srt-${SRT_VERSION}-${createHash("sha256").update(new Uint8Array(bytes)).digest("hex").slice(0, 12)}`;
  const dir = await stageDir(root, name, async (d) => copyInto(src, join(d, "srt-win.exe")));
  return join(dir, "srt-win.exe");
}

export interface StagedRuntime {
  /** Folder with `tc`/`teacode` shims (and uv.exe when staged): first on the sandbox's PATH. */
  binDir: string;
  /** The staged uv, or null when no uv was found on PATH. */
  uv: string | null;
  /** The staged teacode-daemon.exe (compiled) or bun.exe (from source). */
  exe?: string;
}

function posix(p: string): string {
  const n = p.replace(/\\/g, "/");
  return /^[A-Za-z]:\//.test(n) ? `/${n[0]!.toLowerCase()}${n.slice(2)}` : n;
}

function writeShims(dir: string, argvPrefix: string[]): void {
  const sh = `#!/bin/sh\nexec ${argvPrefix.map((a) => `"${posix(a)}"`).join(" ")} "$@"\n`;
  const cmd = `@echo off\r\n${argvPrefix.map((a) => `"${a}"`).join(" ")} %*\r\n`;
  for (const name of ["tc", "teacode"]) {
    writeFileSync(join(dir, name), sh, "utf8");
    writeFileSync(join(dir, `${name}.cmd`), cmd, "utf8");
  }
}

/**
 * Windows: stages what runs `tc` inside the sandbox (the compiled daemon, or
 * bun and the bundled CLI from source) and uv, and returns the shims' folder.
 */
export async function stageRuntime(root = sandboxRoot()): Promise<StagedRuntime> {
  await prepareSandboxRoot(root);
  const exe = process.execPath;
  const exeName = isCompiled() ? "teacode-daemon.exe" : "bun.exe";
  const rtDir = await stageDir(root, `rt-${shortHash(exeName, fileStamp(exe), DAEMON_VERSION, BUILD_COMMIT ?? "")}`, async (d) =>
    copyInto(exe, join(d, exeName)),
  );
  const stagedExe = join(rtDir, exeName);
  const uvSrc = Bun.which("uv");
  let bundle: string | null = null;
  if (!isCompiled()) {
    bundle = await buildCliBundle();
    if (!bundle) throw new Error("couldn't bundle the tc CLI for the sandbox");
  }
  const cliDir = await stageDir(root, `cli-${shortHash(rtDir, bundle ?? "", uvSrc ? fileStamp(uvSrc) : "no-uv")}`, async (d) => {
    if (bundle !== null) {
      writeFileSync(join(d, "tc.js"), bundle, "utf8");
      writeShims(d, [stagedExe, join(rootFinalOf(d, root), "tc.js")]);
    } else writeShims(d, [stagedExe, "tc"]);
    if (uvSrc) await copyInto(uvSrc, join(d, "uv.exe"));
  });
  return { binDir: cliDir, uv: uvSrc ? join(cliDir, "uv.exe") : null, exe: stagedExe };
}

/** The final path of a folder `stageDir` is filling under a temporary name. */
function rootFinalOf(tmpDir: string, root: string): string {
  const base = tmpDir.slice(root.length + 1).replace(/^\./, "").replace(/\.\d+\.[0-9a-z]+$/, "");
  return join(root, base);
}

/**
 * A sandboxed session's own folder: its tmp, home and caches (writable inside
 * the sandbox). Under the sandbox root on every system, never in teacode's
 * temp root, which holds every session's tool output and stays unreadable.
 */
export function sessionSandboxDir(sessionId: string, opts: { root?: string; tmpRoot?: string } = {}): string {
  return join(opts.root ?? sandboxRoot(), "sessions", sessionId);
}
