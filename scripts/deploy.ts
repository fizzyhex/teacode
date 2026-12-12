/**
 * `bun run stack deploy <ssh-alias> [--no-build] [--no-ui] [--sandbox] [--shot <file.png>]`
 *
 * Deploys this checkout to another Windows machine that already runs teacode
 * (installed with `peer.install`) and restarts it there:
 *
 *   build    the compiled daemon (bun-windows-x64) + PWA, and teacode-ui in release for
 *            x86_64-pc-windows-msvc, all stamped with the git commit
 *   upload   scp to `.new` names in %LOCALAPPDATA%\teacode\ while everything still runs
 *   stop     teacode-ui (closed in its own session, by exact PID), then the daemon
 *            (its scheduled task, then any leftover process running that exact exe)
 *   swap     the `.new` files into place
 *   start    the daemon through its scheduled task; wait for /health with the new commit
 *   shortcut Start menu "teacode" with AppUserModelID dev.teacode.ui (toasts); idempotent
 *   launch   teacode-ui in the user's interactive desktop session (a one-shot interactive
 *            scheduled task runs the shortcut through explorer, then is deleted)
 *   verify   /health at the tailnet URL from here; peers on the remote
 *
 * Identity, tokens, peers and settings (~/.teacode, ~/.chat) are never touched.
 * Only teacode's own processes and scheduled tasks are stopped or started; it never
 * reboots, logs off or powers anything off. Reuses the SSH installer's command builders.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HealthResponseSchema, type HealthResponse } from "../packages/protocol/src/index.ts";
import { binaryName, buildDaemonBinary, type DaemonTarget } from "../packages/daemon/src/mesh/daemon-build.ts";
import {
  defaultExecRunner,
  finishUploadScript,
  healthCommand,
  powershellCommand,
  prepareUploadScript,
  PROBE_WINDOWS_SCRIPT,
  planRemoteSandbox,
  psQuote,
  remotePlatform,
  scpArgv,
  selfCommandScript,
  sshArgv,
  startScript,
  TASK_NAME,
  validSshTarget,
  type ExecResult,
  type ExecRunner,
  type RemotePlatform,
} from "../packages/daemon/src/mesh/ssh-installer.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

export const UI_TARGET_TRIPLE = "x86_64-pc-windows-msvc";
export const UI_EXE = "teacode-ui.exe";
export const AUMID = "dev.teacode.ui";
/** The one-shot task that runs things in the user's desktop session. Deleted after each use. */
export const UI_TASK = "teacode-ui-launch";
/** Helper files on the remote, inside the install dir. */
export const HELPER_DIR = "deploy";
export const SHORTCUT_SCRIPT = "make-shortcut.ps1";
/** Written by the release installer (crates/teacode-ui/src/setup/layout.rs MARKER). */
export const RELEASE_MARKER = "install.json";

// ---------------------------------------------------------------------------
// Remote scripts (pure; unit-tested)
// ---------------------------------------------------------------------------

export function uiExePath(p: RemotePlatform): string {
  return `${p.installDir}\\${UI_EXE}`;
}

export function helperDir(p: RemotePlatform): string {
  return `${p.installDir}\\${HELPER_DIR}`;
}

/** Install dir and helper dir exist; no half-finished upload is left over. */
export function deployPrepareScript(p: RemotePlatform): string {
  return [
    prepareUploadScript(p),
    `Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $dir '${UI_EXE}.new')`,
    `New-Item -ItemType Directory -Force -Path ${psQuote(helperDir(p))} | Out-Null`,
  ].join("\n");
}

/** The current user, as Task Scheduler names them. Not $env:USERDOMAIN: in SSH that can be the workgroup. */
const WHOAMI = "[System.Security.Principal.WindowsIdentity]::GetCurrent().Name";

/**
 * Register `UI_TASK` to run an action in the logged-on user's interactive
 * session, and start it. `action` is the parameters of New-ScheduledTaskAction
 * (PowerShell, evaluated on the remote). The caller unregisters it.
 */
function interactiveTask(action: string): string[] {
  return [
    `$action = New-ScheduledTaskAction ${action}`,
    `$principal = New-ScheduledTaskPrincipal -UserId (${WHOAMI}) -LogonType Interactive -RunLevel Limited`,
    "$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries",
    `Register-ScheduledTask -TaskName '${UI_TASK}' -Action $action -Principal $principal -Settings $settings -Description 'teacode deploy: runs in your desktop session' -Force | Out-Null`,
    `Start-ScheduledTask -TaskName '${UI_TASK}'`,
  ];
}

const UNREGISTER_UI_TASK = `Unregister-ScheduledTask -TaskName '${UI_TASK}' -Confirm:$false -ErrorAction SilentlyContinue`;

/** PIDs of processes running exactly `$exe` (path compared case-insensitively). */
const PIDS_OF_EXE = "@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -ieq $exe } | ForEach-Object { $_.Id })";

/**
 * Close a running teacode-ui (exactly the installed exe) gracefully: `taskkill /PID`
 * without /F sends WM_CLOSE, which only works from the window's own session, so it
 * runs through the interactive task. Anything still open after 10 s is stopped by PID.
 * Prints `none`, `closed:<pids>` or `stopped:<pids>`.
 */
export function stopUiScript(p: RemotePlatform): string {
  return [
    `$exe = ${psQuote(uiExePath(p))}`,
    `$pids = ${PIDS_OF_EXE}`,
    "if ($pids.Count -eq 0) { Write-Output 'none'; exit 0 }",
    ...interactiveTask("-Execute 'taskkill.exe' -Argument ('/PID ' + ($pids -join ' /PID '))"),
    "for ($i = 0; $i -lt 50 -and @($pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count -gt 0; $i++) { Start-Sleep -Milliseconds 200 }",
    UNREGISTER_UI_TASK,
    "$left = @($pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })",
    "if ($left.Count -eq 0) { Write-Output \"closed:$($pids -join ',')\"; exit 0 }",
    "foreach ($id in $left) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p -and $p.Path -ieq $exe) { Stop-Process -Id $id -Force } }",
    "Start-Sleep -Milliseconds 500",
    "Write-Output \"stopped:$($left -join ',')\"",
  ].join("\n");
}

/**
 * Stop the daemon: end its scheduled task, then stop by exact PID any process
 * still running the installed daemon exe. Prints `none` or `stopped:<pids>`.
 */
export function stopDaemonScript(p: RemotePlatform): string {
  return [
    `$exe = ${psQuote(p.exe)}`,
    `$pids = ${PIDS_OF_EXE}`,
    `$task = Get-ScheduledTask -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue`,
    `if ($task -and $task.State -eq 'Running') { Stop-ScheduledTask -TaskName '${TASK_NAME}' }`,
    "for ($i = 0; $i -lt 50 -and @($pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count -gt 0; $i++) { Start-Sleep -Milliseconds 100 }",
    "foreach ($id in $pids) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p -and $p.Path -ieq $exe) { Stop-Process -Id $id -Force } }",
    "for ($i = 0; $i -lt 50 -and @($pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count -gt 0; $i++) { Start-Sleep -Milliseconds 100 }",
    "if (@($pids | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count -gt 0) { throw \"teacode-daemon is still running ($($pids -join ','))\" }",
    "if ($pids.Count -eq 0) { Write-Output 'none' } else { Write-Output \"stopped:$($pids -join ',')\" }",
  ].join("\n");
}

/**
 * Swap the uploaded daemon, PWA and (optionally) UI into place. A release install
 * there (its `install.json`) becomes a dev build: the marker goes, so the daemon
 * stops offering release updates. The Apps entry and shortcuts stay valid (same
 * paths); running the release setup again puts the release back.
 */
export function deploySwapScript(p: RemotePlatform, withUi: boolean): string {
  return [
    finishUploadScript(p, true),
    ...(withUi ? [`Move-Item -Force (Join-Path $dir '${UI_EXE}.new') (Join-Path $dir '${UI_EXE}')`] : []),
    `Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $dir '${RELEASE_MARKER}')`,
    "Write-Output 'swapped'",
  ].join("\n");
}

/** `%APPDATA%\Microsoft\Windows\Start Menu\Programs\teacode.lnk`, resolved on the remote. */
const START_MENU_LNK = "(Join-Path ([Environment]::GetFolderPath('Programs')) 'teacode.lnk')";

/** Run the uploaded shortcut helper: Start menu "teacode" for the installed UI, with the AUMID. */
export function shortcutScript(p: RemotePlatform): string {
  return [
    `$lnk = ${START_MENU_LNK}`,
    `& ${psQuote(`${helperDir(p)}\\${SHORTCUT_SCRIPT}`)} -Exe ${psQuote(uiExePath(p))} -Lnk $lnk -Aumid '${AUMID}'`,
  ].join("\n");
}

/**
 * Start teacode-ui in the user's desktop session: explorer opens the Start menu
 * shortcut (so it starts as the user would start it, with the shortcut's AUMID,
 * and outlives the task). If nothing appears, the task runs the exe directly.
 * Prints `<pid> <session>` (or throws).
 */
export function launchUiScript(p: RemotePlatform): string {
  return [
    `$exe = ${psQuote(uiExePath(p))}`,
    `$lnk = ${START_MENU_LNK}`,
    `$before = ${PIDS_OF_EXE}`,
    "$found = $null",
    "$how = 'shortcut'",
    "if (Test-Path $lnk) {",
    ...interactiveTask("-Execute 'explorer.exe' -Argument ('\"' + $lnk + '\"')").map((l) => `  ${l}`),
    "  for ($i = 0; $i -lt 50 -and -not $found; $i++) { Start-Sleep -Milliseconds 200; $found = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe -and $before -notcontains $_.Id } | Select-Object -First 1 }",
    `  ${UNREGISTER_UI_TASK}`,
    "}",
    "if (-not $found) {",
    "  $how = 'exe'",
    ...interactiveTask("-Execute $exe -WorkingDirectory (Split-Path $exe)").map((l) => `  ${l}`),
    "  for ($i = 0; $i -lt 50 -and -not $found; $i++) { Start-Sleep -Milliseconds 200; $found = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe -and $before -notcontains $_.Id } | Select-Object -First 1 }",
    `  ${UNREGISTER_UI_TASK}`,
    "}",
    "if (-not $found) { throw 'teacode-ui did not start in the desktop session (is anybody signed in at the console?)' }",
    "Write-Output \"$($found.Id) $($found.SessionId) $how\"",
  ].join("\n");
}

/**
 * A second teacode-ui that replays `scriptPath` (TEACODE_AUTOMATION: in-app input
 * and PrintWindow captures, no global input) in the desktop session, then quits.
 * Waits for it to exit. Prints `done` or `timeout`.
 */
export function automationRunScript(p: RemotePlatform, scriptPath: string, timeoutSec = 60): string {
  const command = `$env:TEACODE_AUTOMATION=${psQuote(scriptPath)}; & ${psQuote(uiExePath(p))}`;
  const args = `-NoProfile -WindowStyle Hidden -Command "${command}"`;
  return [
    `$exe = ${psQuote(uiExePath(p))}`,
    `$before = ${PIDS_OF_EXE}`,
    ...interactiveTask(`-Execute 'powershell.exe' -Argument ${psQuote(args)}`),
    "$run = $null",
    "for ($i = 0; $i -lt 50 -and -not $run; $i++) { Start-Sleep -Milliseconds 200; $run = Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe -and $before -notcontains $_.Id } | Select-Object -First 1 }",
    `for ($i = 0; $i -lt ${timeoutSec * 5} -and $run -and (Get-Process -Id $run.Id -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 200 }`,
    "$timedOut = $run -and (Get-Process -Id $run.Id -ErrorAction SilentlyContinue)",
    "if ($timedOut) { Stop-Process -Id $run.Id -Force }",
    UNREGISTER_UI_TASK,
    "if ($timedOut) { Write-Output 'timeout' } else { Write-Output 'done' }",
  ].join("\n");
}

/** teacode-ui's processes on the remote: `<pid> <session>` per line. */
export function uiProcessesScript(p: RemotePlatform): string {
  return [
    `$exe = ${psQuote(uiExePath(p))}`,
    "Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe } | ForEach-Object { Write-Output \"$($_.Id) $($_.SessionId)\" }",
  ].join("\n");
}

/** Linked peers by name and id (never their tokens). */
export const PEERS_SCRIPT = [
  "$f = Join-Path $env:USERPROFILE '.teacode\\peers.json'",
  "if (-not (Test-Path $f)) { Write-Output 'none'; exit 0 }",
  "(Get-Content -Raw $f | ConvertFrom-Json).peers | ForEach-Object { Write-Output \"$($_.name) $($_.deviceId) $($_.url)\" }",
].join("\n");

/**
 * Uploaded as `deploy\make-shortcut.ps1`: writes the Start menu shortcut with
 * System.AppUserModel.ID set (IShellLinkW + IPropertyStore), then reads the id
 * back through the shell. Prints `shortcut <path> <aumid>`.
 */
export const SHORTCUT_PS1 = String.raw`param([string]$Exe, [string]$Lnk, [string]$Aumid)
$ErrorActionPreference = 'Stop'
if (-not ('TeacodeDeploy.Shortcut' -as [type])) {
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
namespace TeacodeDeploy {
  [ComImport, Guid("000214F9-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellLinkW {
    void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder f, int c, IntPtr fd, uint fl);
    void GetIDList(out IntPtr p);
    void SetIDList(IntPtr p);
    void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder s, int c);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string s);
    void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder s, int c);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string s);
    void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder s, int c);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string s);
    void GetHotkey(out short h);
    void SetHotkey(short h);
    void GetShowCmd(out int i);
    void SetShowCmd(int i);
    void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder s, int c, out int i);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string s, int i);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string s, uint r);
    void Resolve(IntPtr h, uint f);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string s);
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PropertyKey { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Sequential)]
  public struct PropVariant { public ushort vt; public ushort r1; public ushort r2; public ushort r3; public IntPtr p; public IntPtr p2; }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    void GetCount(out uint c);
    void GetAt(uint i, out PropertyKey k);
    void GetValue(ref PropertyKey k, out PropVariant v);
    void SetValue(ref PropertyKey k, ref PropVariant v);
    void Commit();
  }
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
  class CShellLink { }
  public static class Shortcut {
    public static void Write(string exe, string lnk, string aumid) {
      var link = (IShellLinkW)new CShellLink();
      link.SetPath(exe);
      link.SetWorkingDirectory(System.IO.Path.GetDirectoryName(exe));
      link.SetIconLocation(exe, 0);
      link.SetDescription("teacode");
      var store = (IPropertyStore)link;
      var key = new PropertyKey { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
      var value = new PropVariant { vt = 31, p = Marshal.StringToCoTaskMemUni(aumid) };
      try { store.SetValue(ref key, ref value); store.Commit(); }
      finally { Marshal.FreeCoTaskMem(value.p); }
      ((IPersistFile)link).Save(lnk, true);
    }
  }
}
"@
}
[TeacodeDeploy.Shortcut]::Write($Exe, $Lnk, $Aumid)
$item = (New-Object -ComObject Shell.Application).NameSpace((Split-Path $Lnk)).ParseName((Split-Path -Leaf $Lnk))
Write-Output ("shortcut " + $Lnk + " " + $item.ExtendedProperty('System.AppUserModel.ID'))
`;

/** One line the automation run replays: give the window time to load, capture it, quit. */
export function automationScript(shotPath: string): string {
  return ["wait 6000", `shot ${shotPath}`, "wait 300", "quit", ""].join("\n");
}

// ---------------------------------------------------------------------------
// Local build
// ---------------------------------------------------------------------------

/** `abc123def456`, or `abc123def456-dirty` when tracked files have changes. */
export function gitCommit(cwd = REPO_ROOT): string {
  const rev = spawnSync("git", ["rev-parse", "--short=12", "HEAD"], { cwd, encoding: "utf8" });
  const sha = rev.status === 0 ? rev.stdout.trim() : "unknown";
  const st = spawnSync("git", ["status", "--porcelain", "--untracked-files=no"], { cwd, encoding: "utf8" });
  return st.status === 0 && st.stdout.trim() ? `${sha}-dirty` : sha;
}

export function cargoTargetDir(): string {
  return process.env.CARGO_TARGET_DIR?.trim() || path.join(REPO_ROOT, "target");
}

export function uiBuildArgv(): string[] {
  return ["cargo", "build", "--release", "-p", "teacode-ui", "--target", UI_TARGET_TRIPLE];
}

export function uiBuildOutput(): string {
  return path.join(cargoTargetDir(), UI_TARGET_TRIPLE, "release", UI_EXE);
}

export interface Artifacts {
  daemon: string;
  pwaDir: string;
  ui: string | null;
  helperDir: string;
}

/** Where builds for a deploy are staged: TEACODE_DEPLOY_DIR, else the system temp folder. */
export function stageDir(alias: string): string {
  return path.join(process.env.TEACODE_DEPLOY_DIR?.trim() || path.join(tmpdir(), "teacode-deploy"), alias);
}

async function buildArtifacts(alias: string, commit: string, opts: { ui: boolean; build: boolean }, log: (l: string) => void): Promise<Artifacts> {
  const dir = stageDir(alias);
  const target: DaemonTarget = "bun-windows-x64";
  const daemonDir = path.join(dir, "daemon");
  const daemon = path.join(daemonDir, binaryName(target));
  const pwaDir = path.join(daemonDir, "pwa");
  const helpers = path.join(dir, HELPER_DIR);
  mkdirSync(helpers, { recursive: true });
  writeFileSync(path.join(helpers, SHORTCUT_SCRIPT), SHORTCUT_PS1.replace(/\r?\n/g, "\r\n"));
  if (opts.build) {
    log(`building the daemon and PWA (bun-windows-x64, ${commit})`);
    await buildDaemonBinary({ target, outDir: daemonDir, pwa: true, commit, log });
    if (opts.ui) {
      log(`building teacode-ui (release, ${UI_TARGET_TRIPLE})`);
      const [cmd, ...args] = uiBuildArgv();
      const res = spawnSync(cmd!, args, {
        cwd: REPO_ROOT,
        stdio: "inherit",
        env: { ...process.env, TEACODE_BUILD_COMMIT: commit },
      });
      if (res.status !== 0) throw new Error(`cargo build failed (exit ${res.status ?? 1})`);
    }
  }
  if (!existsSync(daemon) || !existsSync(path.join(pwaDir, "index.html"))) {
    throw new Error(`No daemon build in ${daemonDir}; run without --no-build.`);
  }
  const ui = opts.ui ? uiBuildOutput() : null;
  if (ui && !existsSync(ui)) throw new Error(`No teacode-ui build at ${ui}; run without --no-build.`);
  return { daemon, pwaDir, ui, helperDir: helpers };
}

// ---------------------------------------------------------------------------
// The deploy
// ---------------------------------------------------------------------------

export interface DeployOptions {
  alias: string;
  /** Build first (default). Off: deploy what's staged. */
  build?: boolean;
  /** Deploy and restart teacode-ui too (default). */
  ui?: boolean;
  /** Capture the remote's UI with an in-app automation run and copy it here. */
  shot?: string;
  /** Also run `teacode-daemon sandbox install` there after the swap (the remote's SSH account must be an administrator). */
  sandbox?: boolean;
  port?: number;
}

export interface DeployDeps {
  exec?: ExecRunner;
  artifacts?: (alias: string, commit: string, opts: { ui: boolean; build: boolean }, log: (l: string) => void) => Promise<Artifacts>;
  commit?: () => string;
  fetchHealth?: (url: string) => Promise<HealthResponse | null>;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}

export interface DeployResult {
  commit: string;
  before: HealthResponse | null;
  local: HealthResponse;
  tailnetUrl: string | null;
  tailnet: HealthResponse | null;
  ui: { pid: number; session: number; how: string } | null;
  peers: string[];
  shot: string | null;
  /** The remote's sandbox status (always read; null when the daemon there couldn't say). */
  sandbox: string | null;
}

function lastLine(s: string): string {
  const lines = s.trim().split(/\r?\n/).filter((l) => l.trim());
  return lines[lines.length - 1]?.trim() ?? "";
}

function detail(res: ExecResult): string {
  const text = (res.stderr.trim() || res.stdout.trim()).replace(/#< CLIXML[\s\S]*/, "").trim();
  return text.split(/\r?\n/).slice(-4).join(" ").slice(0, 400);
}

function parseHealth(stdout: string): HealthResponse | null {
  const text = stdout.trim();
  if (!text.startsWith("{")) return null;
  try {
    const parsed = HealthResponseSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function defaultFetchHealth(url: string): Promise<HealthResponse | null> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    const parsed = HealthResponseSchema.safeParse(await res.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function describe(h: HealthResponse | null): string {
  if (!h) return "not answering";
  return `teacode ${h.version ?? "?"}${h.commit ? ` @ ${h.commit}` : " (no commit stamp)"}, ${h.deviceName ?? "?"} ${h.deviceId ?? ""}`.trim();
}

/** One line for a remote's `sandbox status --json`. */
export function sandboxStatusLine(statusStdout: string): string | null {
  const line = statusStdout.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
  try {
    const s = JSON.parse(line ?? "") as { installed?: boolean; outdated?: boolean; elevated?: boolean | null; desktopSession?: boolean | null };
    if (s.installed) return "installed";
    const why = s.outdated ? "installed by another release, needs `sandbox install`" : "not installed";
    return `${why}${s.elevated === false ? "; its SSH account isn't elevated, so run `teacode-daemon sandbox install` there once" : ""}`;
  } catch {
    return null;
  }
}

export async function deploy(opts: DeployOptions, deps: DeployDeps = {}): Promise<DeployResult> {
  const alias = opts.alias.trim();
  if (!validSshTarget(alias)) throw new Error(`"${opts.alias}" isn't an SSH host or alias.`);
  const exec = deps.exec ?? defaultExecRunner;
  const log = deps.log ?? ((l: string) => console.log(`[deploy] ${l}`));
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const fetchHealth = deps.fetchHealth ?? defaultFetchHealth;
  const port = opts.port ?? 4789;
  const withUi = opts.ui !== false;

  const ssh = (command: string, timeoutMs = 60_000) => exec(sshArgv(alias, command), { timeoutMs });
  const ps = async (script: string, what: string, timeoutMs?: number): Promise<string> => {
    const res = await ssh(powershellCommand(script), timeoutMs);
    if (res.code !== 0) throw new Error(`${what}: ${detail(res) || `exit ${res.code}`}`);
    return res.stdout;
  };
  const scp = async (local: string, remote: string, recursive = false) => {
    const res = await exec(scpArgv(alias, local, remote, recursive), { timeoutMs: 15 * 60_000 });
    if (res.code !== 0) throw new Error(`scp ${path.basename(local)} to ${alias}: ${detail(res)}`);
  };
  const localHealth = async () => parseHealth((await ssh(healthCommand({ os: "windows" }, port), 20_000)).stdout);

  // 1. where, and what runs there now
  const probe = await ssh(powershellCommand(PROBE_WINDOWS_SCRIPT), 30_000);
  if (probe.code === 255) throw new Error(`Couldn't sign in to ${alias} over SSH without a prompt: ${detail(probe)}`);
  const [arch = "", localAppData = ""] = lastLine(probe.stdout).split("|");
  if (probe.code !== 0 || !localAppData) {
    throw new Error(`stack deploy supports Windows remotes only; ${alias} answered: ${detail(probe) || "nothing"}`);
  }
  const p = remotePlatform("windows", arch, "cmd", localAppData);
  if (p.arch !== "x64") throw new Error(`teacode-ui is built for x64 only; ${alias} is ${p.arch}.`);
  const before = await localHealth();
  log(`${alias}: ${p.installDir}; now ${describe(before)}`);

  // 2. build here
  const commit = (deps.commit ?? gitCommit)();
  const art = await (deps.artifacts ?? buildArtifacts)(alias, commit, { ui: withUi, build: opts.build !== false }, log);

  // 3. upload next to the running files
  log("uploading");
  await ps(deployPrepareScript(p), "Couldn't prepare the install folder");
  const name = binaryName(p.target);
  await scp(art.daemon, `${p.scpDir}/${name}.new`);
  await scp(art.pwaDir, `${p.scpDir}/pwa.new`, true);
  if (art.ui) await scp(art.ui, `${p.scpDir}/${UI_EXE}.new`);
  await scp(path.join(art.helperDir, SHORTCUT_SCRIPT), `${p.scpDir}/${HELPER_DIR}/${SHORTCUT_SCRIPT}`);

  // 4. stop (UI first: it's the user's window, so it's down only for the swap)
  if (withUi) log(`teacode-ui: ${lastLine(await ps(stopUiScript(p), "Couldn't close teacode-ui"))}`);
  log(`daemon: ${lastLine(await ps(stopDaemonScript(p), "Couldn't stop the daemon"))}`);

  // 5. swap, 6. start the daemon
  await ps(deploySwapScript(p, Boolean(art.ui)), "Couldn't swap the new files in");
  const how = lastLine(await ps(startScript(p, "task"), "Couldn't start the daemon"));
  let local: HealthResponse | null = null;
  for (let i = 0; i < 45 && !(local && local.commit === commit); i++) {
    if (i > 0) await sleep(1_000);
    local = await localHealth();
  }
  if (!local) throw new Error(`The daemon started (${how}) but doesn't answer on 127.0.0.1:${port} there.`);
  if (local.commit !== commit) throw new Error(`127.0.0.1:${port} on ${alias} answers with ${describe(local)}, not ${commit}.`);
  if (before?.deviceId && local.deviceId !== before.deviceId) {
    throw new Error(`The device id changed (${before.deviceId} -> ${local.deviceId}).`);
  }
  log(`daemon up (${how}): ${describe(local)}`);

  // 7. Start menu shortcut, then the UI in the desktop session
  let ui: DeployResult["ui"] = null;
  if (art.ui) {
    log(lastLine(await ps(shortcutScript(p), "Couldn't create the Start menu shortcut", 120_000)));
    const [pid = "", session = "", launched = ""] = lastLine(await ps(launchUiScript(p), "Couldn't start teacode-ui", 90_000)).split(/\s+/);
    ui = { pid: Number(pid), session: Number(session), how: launched };
    log(`teacode-ui: PID ${ui.pid} in session ${ui.session} (via ${ui.how})`);
  }

  // 8. reachable on the tailnet, still linked
  const urlRes = await ssh(powershellCommand(selfCommandScript(p, ["serve-url"])), 30_000);
  const tailnetUrl = urlRes.code === 0 && /^https:\/\/\S+$/.test(lastLine(urlRes.stdout)) ? lastLine(urlRes.stdout) : null;
  let tailnet: HealthResponse | null = null;
  if (tailnetUrl) {
    for (let i = 0; i < 20 && !(tailnet && tailnet.commit === commit); i++) {
      if (i > 0) await sleep(1_500);
      tailnet = await fetchHealth(tailnetUrl);
    }
    log(`${tailnetUrl}: ${describe(tailnet)}`);
  } else {
    log("not served on the tailnet (serve-url printed nothing)");
  }
  const peersOut = await ps(PEERS_SCRIPT, "Couldn't read the peers");
  const peers = peersOut.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && l !== "none");
  log(`peers: ${peers.length ? peers.join("; ") : "none"}`);

  // 8b. the sandbox: installed on request, its status always reported
  const sandboxCmd = (args: string[]) => ssh(powershellCommand(selfCommandScript(p, ["sandbox", ...args])), 10 * 60_000);
  if (opts.sandbox) {
    const plan = planRemoteSandbox((await sandboxCmd(["status", "--json"])).stdout);
    if (plan.action === "install") {
      const res = await sandboxCmd(["install", "--json"]);
      log(`sandbox install: ${res.code === 0 ? "done" : `failed (${detail(res) || lastLine(res.stdout) || `exit ${res.code}`})`}`);
    } else log(`sandbox install: ${plan.message}`);
  }
  const sandbox = sandboxStatusLine((await sandboxCmd(["status", "--json"])).stdout);
  log(`sandbox: ${sandbox ?? "this build can't say"}`);

  // 9. optional capture of the remote UI (in-app automation only)
  let shot: string | null = null;
  if (opts.shot && art.ui) {
    const remotePng = `${helperDir(p)}\\shot.png`;
    const remoteScriptPath = `${helperDir(p)}\\shot.automation`;
    const localScript = path.join(art.helperDir, "shot.automation");
    writeFileSync(localScript, automationScript(remotePng));
    await scp(localScript, `${p.scpDir}/${HELPER_DIR}/shot.automation`);
    const said = lastLine(await ps(automationRunScript(p, remoteScriptPath), "The automation run failed", 120_000));
    const back = await exec(["scp", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-q", `${alias}:${p.scpDir}/${HELPER_DIR}/shot.png`, opts.shot], { timeoutMs: 120_000 });
    if (back.code === 0) shot = opts.shot;
    log(`screenshot: ${said}${shot ? ` -> ${shot}` : ` (copy failed: ${detail(back)})`}`);
  }

  return { commit, before, local, tailnetUrl, tailnet, ui, peers, shot, sandbox };
}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** `stack deploy <alias> …` and `bun scripts/deploy.ts <alias> …`. */
export async function runDeployCli(args: string[]): Promise<void> {
  const shot = flagValue(args, "--shot");
  const alias = args.find((a, i) => !a.startsWith("-") && a !== "deploy" && args[i - 1] !== "--shot");
  if (!alias) throw new Error("Usage: bun run stack deploy <ssh-alias> [--no-build] [--no-ui] [--sandbox] [--shot <file.png>]");
  const started = Date.now();
  const r = await deploy({
    alias,
    build: !args.includes("--no-build"),
    ui: !args.includes("--no-ui"),
    sandbox: args.includes("--sandbox"),
    shot: shot ? path.resolve(shot) : undefined,
  });
  console.log(`[deploy] ${alias} is on ${r.commit} (${((Date.now() - started) / 1000).toFixed(0)}s)`);
  if (r.tailnetUrl && r.tailnet?.commit !== r.commit) {
    console.log(`[deploy] warning: ${r.tailnetUrl} still answers with ${describe(r.tailnet)}`);
  }
}

if (import.meta.main) {
  runDeployCli(process.argv.slice(2)).catch((err) => {
    console.error(`[deploy] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
