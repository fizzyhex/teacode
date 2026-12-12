import {
  DaemonIdentitySchema,
  HealthResponseSchema,
  type DaemonIdentity,
  type HealthResponse,
  type PeerInstallProgress,
  type PeerInstallStatus,
  type PeerInstallStep,
} from "@teacode/protocol";
import { binaryName, cachedOrBuild, daemonTargetFor, type BuildResult, type DaemonTarget } from "./daemon-build.ts";
import { DAEMON_VERSION } from "./device-identity.ts";
import { sshTargetName } from "./peer-names.ts";

/**
 * One-click install of teacode on another machine over SSH (`peer.install`).
 *
 * Uses the system `ssh`/`scp` with BatchMode, so the user's own keys and
 * ~/.ssh/config apply and nothing ever prompts. Steps, each reported as a
 * `peer.install.progress` event:
 *
 *   connect    ssh answers; which shell it gives us (cmd, PowerShell or POSIX)
 *   detect     OS and CPU, and any teacode already answering /health on the remote's loopback
 *   build      the compiled daemon for that target (cached under <TEACODE_HOME>/dist/<version>/<target>/)
 *   upload     scp it (and the PWA) to %LOCALAPPDATA%\teacode\ or ~/.local/share/teacode/;
 *              for an upgrade, first stop exactly the running teacode-daemon from that path
 *   configure  mint an owner device token for us there; keep it served on the tailnet from startup
 *   autostart  start at logon: a scheduled task (Windows), a systemd user unit (Linux), a LaunchAgent (macOS)
 *   start      start it so it outlives the SSH session, and wait for its /health
 *   serve      the daemon serves itself with `tailscale serve` (as /ts-serve does); read its URL
 *   link       /health at that URL from here, then hand {url, token, identity, target} to the completion handler
 *
 * It never reboots, shuts down or logs anybody off, and only writes inside the
 * teacode install directory and teacode's home on the remote (plus the
 * autostart entry itself).
 *
 * Windows remotes: every command after the probe runs as
 * `powershell -EncodedCommand <base64>`, which means the same in cmd.exe,
 * PowerShell and a POSIX login shell, so no quoting survives three parsers.
 */

// ---------------------------------------------------------------------------
// Running commands
// ---------------------------------------------------------------------------

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Runs one process to completion. Injectable so tests never touch ssh. */
export type ExecRunner = (argv: string[], opts?: ExecOptions) => Promise<ExecResult>;

export const defaultExecRunner: ExecRunner = async (argv, opts = {}) => {
  if (opts.signal?.aborted) throw new InstallCancelled();
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const kill = () => proc.kill();
  opts.signal?.addEventListener("abort", kill, { once: true });
  const timer = opts.timeoutMs ? setTimeout(kill, opts.timeoutMs) : null;
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (opts.signal?.aborted) throw new InstallCancelled();
    return { code, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener("abort", kill);
  }
};

export class InstallCancelled extends Error {
  constructor() {
    super("Install cancelled");
  }
}

/** A step that failed, with what to tell the user. */
export class InstallStepError extends Error {}

// ---------------------------------------------------------------------------
// Command construction (pure, unit-tested)
// ---------------------------------------------------------------------------

export const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];

/** An ssh destination: a config alias or user@host. Never an option. */
export function validSshTarget(target: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,254}$/.test(target) && !target.includes("..");
}

export function sshArgv(target: string, command: string): string[] {
  return ["ssh", ...SSH_OPTIONS, "-T", target, command];
}

export function scpArgv(target: string, localPath: string, remotePath: string, recursive = false): string[] {
  return ["scp", ...SSH_OPTIONS, "-q", ...(recursive ? ["-r"] : []), localPath, `${target}:${remotePath}`];
}

/** `powershell -EncodedCommand`: UTF-16LE, base64. The same text in cmd, PowerShell and sh. */
export function powershellCommand(script: string): string {
  const body = `$ProgressPreference='SilentlyContinue'\n$ErrorActionPreference='Stop'\n${script}`;
  const encoded = Buffer.from(body, "utf16le").toString("base64");
  const command = `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
  // cmd.exe's command line limit is 8191 characters.
  if (command.length > 8000) throw new Error("Remote PowerShell script too long");
  return command;
}

/** The script inside a `powershellCommand` (tests). */
export function decodePowershellCommand(command: string): string {
  const b64 = command.split(" ").pop() ?? "";
  return Buffer.from(b64, "base64").toString("utf16le");
}

/** `sh -c '<script>'` for any POSIX login shell. */
export function posixCommand(script: string): string {
  return `sh -c ${shQuote(script)}`;
}

export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A PowerShell single-quoted string. */
export function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

export type RemoteShell = "cmd" | "powershell" | "posix";
export type RemoteOs = "windows" | "linux" | "darwin";

/**
 * Probe 1, sent to whatever shell ssh gives us. cmd.exe expands it (chained
 * with `&`); PowerShell 5 refuses `&` and prints nothing; sh prints it literally.
 */
export const PROBE_CMD = "echo %OS% %PROCESSOR_ARCHITECTURE% & echo %LOCALAPPDATA%";
/** Probe 2: PowerShell prints its major version; in sh it's an unknown command. */
export const PROBE_POWERSHELL = "$PSVersionTable.PSVersion.Major";
/** Probe 3: POSIX. */
export const PROBE_POSIX = 'uname -sm; echo "$HOME"';
/** Windows details, whichever shell we came in through. */
export const PROBE_WINDOWS_SCRIPT = 'Write-Output "$env:PROCESSOR_ARCHITECTURE|$env:LOCALAPPDATA|$env:USERPROFILE"';

export function normalizeArch(raw: string): "x64" | "arm64" | null {
  const a = raw.trim().toLowerCase();
  if (a === "amd64" || a === "x86_64" || a === "x64") return "x64";
  if (a === "arm64" || a === "aarch64") return "arm64";
  return null;
}

export interface RemotePlatform {
  os: RemoteOs;
  arch: "x64" | "arm64";
  shell: RemoteShell;
  target: DaemonTarget;
  /** Where teacode is installed, in the remote's own path syntax. */
  installDir: string;
  exe: string;
  /** scp destination for installDir (forward slashes on Windows). */
  scpDir: string;
}

export function remotePlatform(os: RemoteOs, archRaw: string, shell: RemoteShell, base: string): RemotePlatform {
  const arch = normalizeArch(archRaw);
  if (!arch) throw new InstallStepError(`teacode isn't built for ${archRaw || "this CPU"}.`);
  const target = daemonTargetFor(os === "windows" ? "win32" : os, arch);
  if (!target) throw new InstallStepError(`teacode isn't built for ${os} on ${arch}.`);
  const trimmed = base.trim().replace(/[\\/]+$/, "");
  if (!trimmed) throw new InstallStepError("Couldn't find the remote's home folder.");
  if (os === "windows") {
    const installDir = `${trimmed}\\teacode`;
    return {
      os,
      arch,
      shell,
      target,
      installDir,
      exe: `${installDir}\\${binaryName(target)}`,
      scpDir: installDir.replace(/\\/g, "/"),
    };
  }
  const installDir = `${trimmed}/.local/share/teacode`;
  return { os, arch, shell, target, installDir, exe: `${installDir}/${binaryName(target)}`, scpDir: installDir };
}

/** Run a script on the remote in its own language: PowerShell on Windows, sh elsewhere. */
export function remoteScript(p: Pick<RemotePlatform, "os">, script: string): string {
  return p.os === "windows" ? powershellCommand(script) : posixCommand(script);
}

/** `/health` on the remote's loopback (curl.exe: in PowerShell plain `curl` is Invoke-WebRequest). */
export function healthCommand(p: Pick<RemotePlatform, "os">, port: number): string {
  const url = `http://127.0.0.1:${port}/health`;
  return p.os === "windows" ? `curl.exe -s -m 5 ${url}` : `curl -s -m 5 ${url}`;
}

/** Stop the teacode daemon listening on `port`, only if it is the binary at `exe`. */
export function stopScript(p: RemotePlatform, port: number): string {
  if (p.os === "windows") {
    return [
      `$exe = ${psQuote(p.exe)}`,
      `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
      `if (-not $c) { Write-Output 'none'; exit 0 }`,
      `$proc = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue`,
      `if (-not $proc -or $proc.Path -ne $exe) { Write-Output "other:$($proc.Path)"; exit 3 }`,
      `Stop-Process -Id $proc.Id -Force`,
      `for ($i = 0; $i -lt 50 -and (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 100 }`,
      `Write-Output 'stopped'`,
    ].join("\n");
  }
  const lines = [
    `exe=${shQuote(p.exe)}`,
    p.os === "linux"
      ? "systemctl --user stop teacode-daemon >/dev/null 2>&1"
      : `launchctl bootout "gui/$(id -u)/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1`,
    "found=",
    "for pid in $(pgrep -x teacode-daemon 2>/dev/null); do",
    '  path=$(readlink "/proc/$pid/exe" 2>/dev/null || ps -o comm= -p "$pid")',
    '  if [ "$path" = "$exe" ]; then kill "$pid" && found=1; fi',
    "done",
    'sleep 1; if [ -n "$found" ]; then echo stopped; else echo none; fi',
  ];
  return lines.join("\n");
}

/** Make the install dir and clear any half-finished upload. */
export function prepareUploadScript(p: RemotePlatform): string {
  if (p.os === "windows") {
    return [
      `$dir = ${psQuote(p.installDir)}`,
      "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
      `Remove-Item -Recurse -Force -ErrorAction SilentlyContinue (Join-Path $dir 'pwa.new'), (Join-Path $dir '${binaryName(p.target)}.new')`,
      "Write-Output 'ready'",
    ].join("\n");
  }
  return [
    `dir=${shQuote(p.installDir)}`,
    'mkdir -p "$dir" && rm -rf "$dir/pwa.new" "$dir/teacode-daemon.new" && echo ready',
  ].join("\n");
}

/** Swap the uploaded `.new` files into place. */
export function finishUploadScript(p: RemotePlatform, withPwa: boolean): string {
  const name = binaryName(p.target);
  if (p.os === "windows") {
    return [
      `$dir = ${psQuote(p.installDir)}`,
      `Move-Item -Force (Join-Path $dir '${name}.new') (Join-Path $dir '${name}')`,
      ...(withPwa
        ? [
            "Remove-Item -Recurse -Force -ErrorAction SilentlyContinue (Join-Path $dir 'pwa')",
            "Rename-Item (Join-Path $dir 'pwa.new') 'pwa'",
          ]
        : []),
      "Write-Output 'installed'",
    ].join("\n");
  }
  return [
    `dir=${shQuote(p.installDir)}`,
    `chmod 755 "$dir/${name}.new" && mv -f "$dir/${name}.new" "$dir/${name}"` +
      (withPwa ? ' && rm -rf "$dir/pwa" && mv "$dir/pwa.new" "$dir/pwa"' : "") +
      " && echo installed",
  ].join("\n");
}

/** Run the installed binary with arguments and print its output. */
export function selfCommandScript(p: RemotePlatform, args: string[]): string {
  if (p.os === "windows") {
    // Piped through Out-String so PowerShell waits for it and keeps its output.
    return `& ${psQuote(p.exe)} ${args.map(psQuote).join(" ")} | Out-String`;
  }
  return `${shQuote(p.exe)} ${args.map(shQuote).join(" ")}`;
}

export const TASK_NAME = "teacode-daemon";
export const LAUNCH_AGENT_LABEL = "dev.teacode.daemon";

/**
 * Start at logon. Windows: a scheduled task for this user at their logon
 * (no time limit, keeps running on battery), else `schtasks /create /sc
 * onlogon`, else the per-user Run key. Prints which one it used.
 */
export function autostartScript(p: RemotePlatform): string {
  if (p.os === "windows") {
    return [
      `$exe = ${psQuote(p.exe)}`,
      "try {",
      "  $action = New-ScheduledTaskAction -Execute $exe -WorkingDirectory (Split-Path $exe)",
      // Not $env:USERDOMAIN: in an SSH (network) logon that can be the workgroup name.
      "  $trigger = New-ScheduledTaskTrigger -AtLogOn -User ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name)",
      "  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew",
      `  Register-ScheduledTask -TaskName '${TASK_NAME}' -Action $action -Trigger $trigger -Settings $settings -Description 'teacode daemon (installed over SSH)' -Force | Out-Null`,
      "  Write-Output 'task'",
      "} catch {",
      `  & schtasks.exe /create /sc onlogon /tn '${TASK_NAME}' /tr "\`"$exe\`"" /f 2>&1 | Out-Null`,
      "  if ($LASTEXITCODE -eq 0) { Write-Output 'schtasks'; exit 0 }",
      `  New-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '${TASK_NAME}' -Value "\`"$exe\`"" -PropertyType String -Force | Out-Null`,
      "  Write-Output 'run-key'",
      "}",
    ].join("\n");
  }
  if (p.os === "linux") {
    const unit = [
      "[Unit]",
      "Description=teacode daemon",
      "After=network-online.target",
      "",
      "[Service]",
      `ExecStart=${p.exe}`,
      "Restart=on-failure",
      "RestartSec=5",
      "",
      "[Install]",
      "WantedBy=default.target",
    ].join("\n");
    return [
      'unitdir="$HOME/.config/systemd/user"',
      'mkdir -p "$unitdir"',
      `cat > "$unitdir/teacode-daemon.service" <<'TEACODE_UNIT'\n${unit}\nTEACODE_UNIT`,
      "if systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user enable teacode-daemon >/dev/null 2>&1; then",
      '  if loginctl enable-linger "$(id -un)" >/dev/null 2>&1; then echo systemd-linger; else echo systemd; fi',
      "else",
      '  rm -f "$unitdir/teacode-daemon.service"; echo nohup',
      "fi",
    ].join("\n");
  }
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>`,
    `<key>ProgramArguments</key><array><string>${xmlEscape(p.exe)}</string></array>`,
    "<key>RunAtLoad</key><true/>",
    "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    `<key>StandardOutPath</key><string>${xmlEscape(p.installDir)}/daemon.log</string>`,
    `<key>StandardErrorPath</key><string>${xmlEscape(p.installDir)}/daemon.log</string>`,
    "</dict></plist>",
  ].join("\n");
  return [
    'agents="$HOME/Library/LaunchAgents"',
    'mkdir -p "$agents"',
    `cat > "$agents/${LAUNCH_AGENT_LABEL}.plist" <<'TEACODE_PLIST'\n${plist}\nTEACODE_PLIST`,
    "echo launchagent",
  ].join("\n");
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Start the daemon so it outlives the SSH session. `mode` is what
 * autostartScript printed.
 */
export function startScript(p: RemotePlatform, mode: string): string {
  if (p.os === "windows") {
    // A scheduled task runs outside the SSH session's job object; without one (or
    // with nobody logged on to run it), WMI starts it outside the session too.
    return [
      `$exe = ${psQuote(p.exe)}`,
      "$started = $false",
      ...(mode === "task" || mode === "schtasks"
        ? [
            "try {",
            `  Start-ScheduledTask -TaskName '${TASK_NAME}'`,
            "  for ($i = 0; $i -lt 30 -and -not $started; $i++) {",
            "    Start-Sleep -Milliseconds 200",
            "    $started = [bool](Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })",
            "  }",
            "} catch { }",
          ]
        : []),
      "if ($started) { Write-Output 'task'; exit 0 }",
      "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = \"`\"$exe`\"\"; CurrentDirectory = (Split-Path $exe) }",
      "if ($r.ReturnValue -ne 0) { throw \"Couldn't start teacode (Win32_Process.Create returned $($r.ReturnValue))\" }",
      "Write-Output 'process'",
    ].join("\n");
  }
  if (p.os === "linux" && mode.startsWith("systemd")) {
    return "systemctl --user restart teacode-daemon && echo systemd";
  }
  if (p.os === "darwin") {
    return [
      'uid=$(id -u)',
      `plist="$HOME/Library/LaunchAgents/${LAUNCH_AGENT_LABEL}.plist"`,
      `launchctl bootout "gui/$uid/${LAUNCH_AGENT_LABEL}" >/dev/null 2>&1`,
      'if launchctl bootstrap "gui/$uid" "$plist" 2>/dev/null; then echo launchd; exit 0; fi',
      'launchctl bootstrap "user/$uid" "$plist" && echo launchd',
    ].join("\n");
  }
  return [
    `dir=${shQuote(p.installDir)}`,
    'cd "$HOME"',
    'if command -v setsid >/dev/null 2>&1; then run=setsid; else run=; fi',
    `nohup $run ${shQuote(p.exe)} >"$dir/daemon.log" 2>&1 </dev/null &`,
    "echo nohup",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The install
// ---------------------------------------------------------------------------

export interface InstallCompletion {
  /** The HTTPS tailnet URL the new peer is served at. */
  url: string;
  /** Owner device token (ClientKind "daemon") minted on it for this daemon. */
  token: string;
  identity: DaemonIdentity;
  /** The SSH target it was installed through. */
  target: string;
}

/** May return a note for the user, shown with the "link" step. */
export type InstallCompletionHandler = (result: InstallCompletion) => void | string | Promise<void | string>;

const defaultCompletionHandler: InstallCompletionHandler = (r) => {
  console.log(
    `[teacode-daemon] installed teacode ${r.identity.version} on ${r.target} (${r.identity.deviceName}, ${r.identity.deviceId}) at ${r.url}`,
  );
};

let completionHandler: InstallCompletionHandler = defaultCompletionHandler;

/**
 * What happens when an install finishes: the federation layer links the peer
 * (`registerLinkedPeer`). Default: log it. Pass null to restore the default.
 */
export function setInstallCompletionHandler(handler: InstallCompletionHandler | null): void {
  completionHandler = handler ?? defaultCompletionHandler;
}

export interface InstallerDeps {
  /** This daemon's TEACODE_HOME (build cache). */
  home: string;
  /** This device's name, given to the device record on the remote. */
  localName: string;
  /** This device's id: a re-install replaces the remote's earlier record for it. */
  localDeviceId?: string;
  emit: (progress: PeerInstallProgress) => void;
  exec?: ExecRunner;
  /** Build or reuse the binary for a target. */
  build?: (target: DaemonTarget, log: (line: string) => void) => Promise<BuildResult & { reused: boolean }>;
  /** GET a URL from this machine (the tailnet /health check). */
  fetchHealth?: (url: string, signal: AbortSignal) => Promise<HealthResponse | null>;
  sleep?: (ms: number) => Promise<void>;
  /** The daemon port on the remote. Default 4789. */
  port?: number;
  /** How long to wait for the daemon to come up, its tailnet URL and its /health there. */
  waitMs?: { start?: number; serve?: number; link?: number };
}

export interface InstallParams {
  target: string;
  upgrade?: boolean;
  /** Also set up the sandbox for Discord friends there (`teacode-daemon sandbox install`). */
  sandbox?: boolean;
}

/** What the remote's `sandbox status --json` prints (the fields the installer reads). */
interface RemoteSandboxStatus {
  platform?: string;
  installed?: boolean;
  outdated?: boolean;
  elevated?: boolean | null;
  reason?: string;
}

export type RemoteSandboxPlan = { action: "install" } | { action: "done" | "skip"; message: string };

/**
 * Whether to run `sandbox install` there, from its `sandbox status --json`.
 * Windows needs an elevated process (an SSH session on an administrator
 * account is one); with no one at that screen to answer a permission prompt,
 * anything else is left for a one-time elevated run on that machine.
 */
export function planRemoteSandbox(statusStdout: string): RemoteSandboxPlan {
  const line = statusStdout.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
  let status: RemoteSandboxStatus;
  try {
    status = JSON.parse(line ?? "") as RemoteSandboxStatus;
  } catch {
    return { action: "skip", message: "that teacode is too old to set up the sandbox; update it and try again" };
  }
  if (status.installed) return { action: "done", message: "sandbox already installed" };
  if (status.platform === "win32" && status.elevated === false) {
    return {
      action: "skip",
      message: "the sandbox needs an administrator: run `teacode-daemon sandbox install` once on that PC and accept the Windows prompt",
    };
  }
  return { action: "install" };
}

async function defaultFetchHealth(url: string, signal: AbortSignal): Promise<HealthResponse | null> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]) });
    if (!res.ok) return null;
    const parsed = HealthResponseSchema.safeParse(await res.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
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

function firstLine(s: string): string {
  return s.trim().split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
}

function lastLine(s: string): string {
  const lines = s.trim().split(/\r?\n/).filter((l) => l.trim());
  return lines[lines.length - 1]?.trim() ?? "";
}

function detail(res: ExecResult): string {
  const text = (res.stderr.trim() || res.stdout.trim()).replace(/#< CLIXML[\s\S]*/, "").trim();
  return text.split(/\r?\n/).slice(-3).join(" ").slice(0, 300);
}

/** One install, start to finish. */
class InstallRun {
  private readonly exec: ExecRunner;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly port: number;
  private step: PeerInstallStep = "connect";

  constructor(
    private readonly params: InstallParams,
    private readonly deps: InstallerDeps,
    private readonly signal: AbortSignal,
  ) {
    this.exec = deps.exec ?? defaultExecRunner;
    this.sleep = deps.sleep ?? ((ms) => Bun.sleep(ms));
    this.port = deps.port ?? 4789;
  }

  private emit(step: PeerInstallStep, status: PeerInstallStatus, message?: string): void {
    this.step = step;
    this.deps.emit({ target: this.params.target, step, status, ...(message ? { message } : {}) });
  }

  private check(): void {
    if (this.signal.aborted) throw new InstallCancelled();
  }

  private async ssh(command: string, timeoutMs = 60_000): Promise<ExecResult> {
    this.check();
    return this.exec(sshArgv(this.params.target, command), { signal: this.signal, timeoutMs });
  }

  private async sshOk(command: string, what: string, timeoutMs?: number): Promise<string> {
    const res = await this.ssh(command, timeoutMs);
    if (res.code !== 0) throw new InstallStepError(`${what}: ${detail(res) || `exit ${res.code}`}`);
    return res.stdout;
  }

  async run(): Promise<InstallCompletion> {
    const { target, upgrade } = this.params;

    // 1. connect + shell
    this.emit("connect", "running", `ssh ${target}`);
    const probe1 = await this.ssh(PROBE_CMD, 30_000);
    if (probe1.code === 255) {
      throw new InstallStepError(`Couldn't sign in to ${target} over SSH without a prompt: ${detail(probe1)}`);
    }
    let shell: RemoteShell;
    let platform: RemotePlatform;
    const words = firstLine(probe1.stdout).split(/\s+/);
    if (words[0] === "Windows_NT") {
      shell = "cmd";
    } else {
      const probe2 = await this.ssh(PROBE_POWERSHELL, 30_000);
      shell = /^\d+$/.test(firstLine(probe2.stdout)) ? "powershell" : "posix";
    }
    this.emit("connect", "done", `${shell} shell`);

    // 2. detect OS/arch and an existing daemon
    this.emit("detect", "running");
    if (shell === "posix") {
      const out = await this.sshOk(PROBE_POSIX, "Couldn't read the remote's OS", 30_000);
      const [uname = "", home = ""] = out.trim().split(/\r?\n/).map((l) => l.trim());
      const [sys = "", machine = ""] = uname.split(/\s+/);
      if (/^(MINGW|MSYS|CYGWIN)/i.test(sys)) {
        platform = await this.windowsPlatform(shell);
      } else if (sys === "Linux") {
        platform = remotePlatform("linux", machine, shell, home);
      } else if (sys === "Darwin") {
        platform = remotePlatform("darwin", machine, shell, home);
      } else {
        throw new InstallStepError(`teacode can't be installed on ${sys || "this system"}.`);
      }
    } else {
      platform = await this.windowsPlatform(shell);
    }
    const existing = parseHealth((await this.ssh(healthCommand(platform, this.port), 20_000)).stdout);
    const running = existing !== null;
    const where = `${platform.os} ${platform.arch}`;
    // Without `upgrade` a running daemon is left alone (and linked as it is), even an older one.
    const older =
      running && !upgrade && existing.version !== DAEMON_VERSION
        ? ` (this device has ${DAEMON_VERSION}; upgrade to update it)`
        : "";
    this.emit(
      "detect",
      "done",
      running
        ? `${where}; teacode ${existing.version ?? "(old)"} is running${upgrade ? ", upgrading" : older}`
        : `${where}; teacode isn't running`,
    );
    const replace = !running || upgrade === true;

    // 3. build or reuse the binary
    let build: (BuildResult & { reused: boolean }) | null = null;
    if (replace) {
      this.emit("build", "running", platform.target);
      const builder = this.deps.build ?? ((t, log) => cachedOrBuild(this.deps.home, t, log));
      build = await builder(platform.target, () => {});
      this.check();
      this.emit("build", "done", build.reused ? `reused cached ${platform.target} build` : `built ${platform.target}`);
    } else {
      this.emit("build", "skipped", "teacode is already running there");
    }

    // 4. upload (stopping the running daemon only for an upgrade)
    if (build) {
      this.emit("upload", "running", platform.installDir);
      if (running) {
        const stopped = await this.ssh(remoteScript(platform, stopScript(platform, this.port)));
        const said = lastLine(stopped.stdout);
        if (stopped.code !== 0 || (said !== "stopped" && said !== "none")) {
          throw new InstallStepError(
            said.startsWith("other:")
              ? `Port ${this.port} on ${target} is used by ${said.slice(6) || "another program"}, not teacode installed here; stop it yourself first.`
              : `Couldn't stop the running teacode: ${detail(stopped)}`,
          );
        }
      }
      await this.sshOk(remoteScript(platform, prepareUploadScript(platform)), "Couldn't create the install folder");
      const name = binaryName(platform.target);
      const up = await this.exec(scpArgv(target, build.binary, `${platform.scpDir}/${name}.new`), {
        signal: this.signal,
        timeoutMs: 15 * 60_000,
      });
      if (up.code !== 0) throw new InstallStepError(`Couldn't copy teacode to ${target}: ${detail(up)}`);
      if (build.pwaDir) {
        const pwa = await this.exec(scpArgv(target, build.pwaDir, `${platform.scpDir}/pwa.new`, true), {
          signal: this.signal,
          timeoutMs: 10 * 60_000,
        });
        if (pwa.code !== 0) throw new InstallStepError(`Couldn't copy the phone app to ${target}: ${detail(pwa)}`);
      }
      await this.sshOk(remoteScript(platform, finishUploadScript(platform, Boolean(build.pwaDir))), "Couldn't install teacode");
      this.emit("upload", "done", platform.exe);
    } else {
      this.emit("upload", "skipped");
    }

    // 5. a device token for us, and stay served on the tailnet
    this.emit("configure", "running");
    const minted = await this.sshOk(
      remoteScript(platform, selfCommandScript(platform, [
        "mint-device",
        "--name",
        this.deps.localName,
        ...(this.deps.localDeviceId ? ["--peer-id", this.deps.localDeviceId] : []),
      ])),
      "Couldn't create a device token there",
    );
    const mintJson = minted.trim().split(/\r?\n/).find((l) => l.trim().startsWith("{"));
    let token: string;
    let identity: DaemonIdentity;
    try {
      const parsed = JSON.parse(mintJson ?? "") as { token?: unknown; identity?: unknown };
      if (typeof parsed.token !== "string" || parsed.token.length < 16) throw new Error("no token");
      token = parsed.token;
      identity = DaemonIdentitySchema.parse(parsed.identity);
    } catch {
      throw new InstallStepError("The installed teacode didn't return a device token.");
    }
    await this.sshOk(
      remoteScript(platform, selfCommandScript(platform, ["available-to-devices", "on"])),
      "Couldn't turn on serving to your devices",
    );
    this.emit("configure", "done", `device token for ${this.deps.localName}`);
    if (this.params.sandbox) await this.installSandbox(platform);

    // 6. start at logon
    this.emit("autostart", "running");
    const autostart = lastLine(await this.sshOk(remoteScript(platform, autostartScript(platform)), "Couldn't set teacode to start at logon"));
    const autostartLabel: Record<string, string> = {
      task: `scheduled task "${TASK_NAME}" at logon`,
      schtasks: `scheduled task "${TASK_NAME}" at logon (schtasks defaults: stops after 72 hours, not on battery)`,
      "run-key": "HKCU Run key at logon",
      "systemd-linger": "systemd user unit (lingering)",
      systemd: "systemd user unit (starts when you log in)",
      launchagent: `LaunchAgent ${LAUNCH_AGENT_LABEL}`,
    };
    if (autostart === "nohup") this.emit("autostart", "skipped", "no systemd user session; started without autostart");
    else this.emit("autostart", "done", autostartLabel[autostart] ?? autostart);

    // 7. start
    if (replace) {
      this.emit("start", "running");
      const how = lastLine(await this.sshOk(remoteScript(platform, startScript(platform, autostart)), "Couldn't start teacode"));
      const health = await this.waitFor(
        async () => parseHealth((await this.ssh(healthCommand(platform, this.port), 20_000)).stdout),
        this.deps.waitMs?.start ?? 45_000,
      );
      if (!health) throw new InstallStepError(`teacode started (${how}) but didn't answer on 127.0.0.1:${this.port}.`);
      if (health.deviceId && health.deviceId !== identity.deviceId) {
        throw new InstallStepError(`Something else answers on 127.0.0.1:${this.port} there.`);
      }
      this.emit("start", "done", `running (${how})`);
    } else {
      this.emit("start", "skipped", "already running");
    }

    // 8. served on the tailnet (the daemon runs `tailscale serve` itself, like /ts-serve)
    this.emit("serve", "running");
    const url = await this.waitFor(async () => {
      const res = await this.ssh(remoteScript(platform, selfCommandScript(platform, ["serve-url"])), 20_000);
      const line = lastLine(res.stdout);
      return res.code === 0 && /^https:\/\/\S+$/.test(line) ? line : null;
    }, this.deps.waitMs?.serve ?? 45_000);
    if (!url) {
      throw new InstallStepError(
        replace
          ? "teacode couldn't serve itself on the tailnet there (is Tailscale running and signed in, and may this user run `tailscale serve`?)."
          : "The teacode already running there isn't served on the tailnet; install with upgrade to restart it.",
      );
    }
    this.emit("serve", "done", url);

    // 9-10. reachable from here, then link
    this.emit("link", "running", url);
    const remoteHealth = await this.waitFor(
      () => (this.deps.fetchHealth ?? defaultFetchHealth)(url, this.signal),
      this.deps.waitMs?.link ?? 60_000,
    );
    if (!remoteHealth) throw new InstallStepError(`${url} doesn't answer from this device.`);
    if (remoteHealth.deviceId && remoteHealth.deviceId !== identity.deviceId) {
      throw new InstallStepError(`${url} is a different teacode (${remoteHealth.deviceId}).`);
    }
    const result: InstallCompletion = { url, token, identity, target };
    const note = await completionHandler(result);
    // Named as the owner typed it: a fresh daemon may still report its OS host name.
    const shown = sshTargetName(this.params.target) ?? identity.deviceName;
    this.emit("link", "done", note ? `${shown}. ${note}` : shown);
    this.emit("done", "done", `teacode ${identity.version} on ${shown}`);
    return result;
  }

  /** The optional sandbox. Never fails the install: a problem is reported on the step. */
  private async installSandbox(platform: RemotePlatform): Promise<void> {
    this.emit("configure", "running", "sandbox");
    try {
      const run = (args: string[]) => this.ssh(remoteScript(platform, selfCommandScript(platform, args)), 10 * 60_000);
      const plan = planRemoteSandbox((await run(["sandbox", "status", "--json"])).stdout);
      if (plan.action !== "install") {
        this.emit("configure", plan.action === "done" ? "done" : "skipped", `sandbox: ${plan.message}`);
        return;
      }
      const res = await run(["sandbox", "install", "--json"]);
      const line = res.stdout.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
      let message = "";
      try {
        message = (JSON.parse(line ?? "") as { message?: string }).message ?? "";
      } catch {}
      if (res.code === 0) this.emit("configure", "done", `sandbox: ${message || "installed"}`);
      else this.emit("configure", "skipped", `sandbox: ${message || detail(res) || `exit ${res.code}`}`);
    } catch (err) {
      if (err instanceof InstallCancelled) throw err;
      this.emit("configure", "skipped", `sandbox: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async windowsPlatform(shell: RemoteShell): Promise<RemotePlatform> {
    const out = await this.sshOk(powershellCommand(PROBE_WINDOWS_SCRIPT), "Couldn't read the remote's Windows settings", 30_000);
    const [arch = "", localAppData = ""] = lastLine(out).split("|");
    return remotePlatform("windows", arch, shell, localAppData);
  }

  private async waitFor<T>(probe: () => Promise<T | null>, totalMs: number): Promise<T | null> {
    const deadline = Date.now() + totalMs;
    for (;;) {
      this.check();
      const value = await probe();
      if (value) return value;
      if (Date.now() >= deadline) return null;
      await this.sleep(1_000);
    }
  }

  /** Report a failure on the step that was running. */
  fail(err: unknown): void {
    const message = err instanceof InstallCancelled ? "Cancelled" : err instanceof Error ? err.message : String(err);
    this.emit(this.step, "failed", message);
  }
}

/**
 * Runs installs: at most one per target at a time. `start` returns at once and
 * progress streams through `deps.emit`. A failed step ends the install (any
 * command still running is killed); `cancel` does the same on request.
 */
export class PeerInstaller {
  private readonly running = new Map<string, { controller: AbortController; done: Promise<InstallCompletion | null> }>();

  constructor(private readonly deps: InstallerDeps) {}

  start(params: InstallParams): { ok: true; target: string } {
    const target = params.target.trim();
    if (!validSshTarget(target)) throw new Error(`"${params.target}" isn't an SSH host or alias.`);
    if (this.running.has(target)) throw new Error(`teacode is already being installed on ${target}.`);
    const controller = new AbortController();
    const run = new InstallRun({ target, upgrade: params.upgrade, sandbox: params.sandbox }, this.deps, controller.signal);
    const done = run
      .run()
      .catch((err) => {
        run.fail(err);
        controller.abort();
        return null;
      })
      .finally(() => this.running.delete(target));
    this.running.set(target, { controller, done });
    return { ok: true, target };
  }

  /** Stop an install in progress. Returns false if none was running. */
  cancel(target: string): boolean {
    const entry = this.running.get(target);
    if (!entry) return false;
    entry.controller.abort();
    return true;
  }

  isRunning(target: string): boolean {
    return this.running.has(target);
  }

  /** Resolves when the install for `target` ends (null if it failed). Tests and scripts. */
  wait(target: string): Promise<InstallCompletion | null> {
    return this.running.get(target)?.done ?? Promise.resolve(null);
  }
}
