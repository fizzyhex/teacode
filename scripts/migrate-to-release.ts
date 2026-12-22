#!/usr/bin/env bun
/**
 * `bun run scripts/migrate-to-release.ts <ssh-alias> (--setup <teacode-setup.exe> | --version <v>) [--dry-run]`
 * `bun run scripts/migrate-to-release.ts <ssh-alias> --setup <teacode-setup.exe> --sandbox-test`
 *
 * Moves a Windows machine that runs a dev deploy (`stack deploy`) onto the
 * release install, in place, keeping everything the user has:
 *
 *   check     what runs there now: /health (device id), peers, endpoints and their autostart
 *   back up   ~/.teacode (settings, endpoints, tokens, peers, tips, ui.json, cwd-history; not
 *             the browser profile) to ~/.teacode-backup-<stamp>; ~/.chat is never touched
 *   folders   cwd-history.json loses the entries in the temp folder (the smoke driver's
 *             ws-* folders), so nothing offers them as a place to start
 *   setup     uploaded (--setup) or downloaded from the GitHub release (--version, verified
 *             against its SHA256SUMS.txt)
 *   stop      teacode-ui (in its own session, by exact PID), then the daemon (its logon task,
 *             then by exact PID) — deploy.ts's scripts
 *   install   the setup with --silent --no-launch, in the signed-in desktop session when there
 *             is one (so the PATH change reaches Explorer), else over SSH
 *   start     the daemon through its `teacode-daemon` logon task; /health must answer with the
 *             same device id; then teacode-ui from the Start-menu shortcut
 *   verify    the shortcut opens the installed app with AUMID dev.teacode.ui; the Apps entry,
 *             install.json, peers, endpoints and the strata task are as before
 *
 * --dry-run does the checks and prints the plan, changing nothing. --sandbox-test installs
 * and uninstalls the setup there inside a scratch folder (TEACODE_INSTALL_SANDBOX, scratch
 * TEACODE_HOME) and leaves the real install alone.
 *
 * Never reboots, logs off or powers anything off; stops only teacode's own processes, by PID.
 * Rollback: `bun run stack deploy <alias>` (puts a dev build back over the same files), or
 * restore the backup folder over ~/.teacode.
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { HealthResponseSchema, type HealthResponse } from "../packages/protocol/src/index.ts";
import {
  defaultExecRunner,
  healthCommand,
  powershellCommand,
  PROBE_WINDOWS_SCRIPT,
  psQuote,
  remotePlatform,
  scpArgv,
  sshArgv,
  startScript,
  validSshTarget,
  type ExecRunner,
  type RemotePlatform,
} from "../packages/daemon/src/mesh/ssh-installer.ts";
import { AUMID, launchUiScript, PEERS_SCRIPT, stopDaemonScript, stopUiScript, uiExePath } from "./deploy.ts";

const REPO = "fizzyhex/teacode";
const INSTALL_TASK = "teacode-release-install";
const WHOAMI = "[System.Security.Principal.WindowsIdentity]::GetCurrent().Name";

// ---------------------------------------------------------------------------
// Remote scripts (pure; unit-tested)
// ---------------------------------------------------------------------------

/** Endpoints (name, URL, autostart) and the shell prefs: what must survive. Never secrets. */
export const STATE_SCRIPT = [
  "$b = Join-Path $env:USERPROFILE '.teacode'",
  "$s = Join-Path $b 'settings.json'",
  "if (Test-Path $s) { (Get-Content -Raw $s | ConvertFrom-Json).endpoints | ForEach-Object { Write-Output (\"endpoint \" + $_.name + \" \" + $_.baseUrl + \" autostart=\" + $_.autostart.kind + \":\" + $_.autostart.name) } }",
  "$u = Join-Path $b 'ui.json'",
  "if (Test-Path $u) { $j = Get-Content -Raw $u | ConvertFrom-Json; Write-Output (\"ui launchAtStartup=\" + $j.launchAtStartup + \" runInBackground=\" + $j.runInBackground) }",
  "$t = Get-ScheduledTask -TaskName 'teacode-daemon' -ErrorAction SilentlyContinue; if ($t) { Write-Output (\"task teacode-daemon \" + $t.State + \" \" + $t.Actions[0].Execute) }",
  "Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like '*strata*' } | ForEach-Object { Write-Output (\"task \" + $_.TaskName + \" \" + $_.State) }",
  "$run = (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -ErrorAction SilentlyContinue).teacode; if ($run) { Write-Output (\"run \" + $run) }",
  "$m = Join-Path $env:LOCALAPPDATA 'teacode\\install.json'; if (Test-Path $m) { Write-Output (\"marker \" + (Get-Content -Raw $m | ConvertFrom-Json).version) } else { Write-Output 'marker none' }",
].join("\n");

/** Copies ~/.teacode (without the browser profile) to ~/.teacode-backup-<stamp>. Prints the folder. */
export function backupScript(stamp: string): string {
  return [
    "$src = Join-Path $env:USERPROFILE '.teacode'",
    `$dst = Join-Path $env:USERPROFILE ${psQuote(`.teacode-backup-${stamp}`)}`,
    "New-Item -ItemType Directory -Force -Path $dst | Out-Null",
    "Get-ChildItem -Force $src | Where-Object { $_.Name -ne 'browser' } | ForEach-Object { Copy-Item -Recurse -Force $_.FullName (Join-Path $dst $_.Name) }",
    "Write-Output $dst",
  ].join("\n");
}

/**
 * Drops cwd-history entries inside the temp folder (the smoke driver's ws-* folders)
 * from `recent`; `dismissed` is kept. Prints `pruned:<n>` or `none`.
 */
export const PRUNE_TEMP_FOLDERS_SCRIPT = [
  "$f = Join-Path $env:USERPROFILE '.teacode\\cwd-history.json'",
  "if (-not (Test-Path $f)) { Write-Output 'none'; exit 0 }",
  "$j = Get-Content -Raw $f | ConvertFrom-Json",
  // GetTempPath gives long names; %TEMP%, and folders remembered from it, may have short ones (RUNNER~1).
  "function Long($p) { try { if ([IO.Path]::IsPathRooted($p)) { $p = [IO.Path]::GetFullPath($p) } } catch {}; $p.TrimEnd('\\').ToLower() }",
  "$tmp = Long ([IO.Path]::GetTempPath())",
  "$keep = @($j.recent | Where-Object { $l = Long $_; -not ($l -eq $tmp -or $l.StartsWith($tmp + '\\')) })",
  "$n = @($j.recent).Count - $keep.Count",
  "if ($n -eq 0) { Write-Output 'none'; exit 0 }",
  "$j.recent = $keep",
  "[IO.File]::WriteAllText($f, ($j | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))",
  "Write-Output \"pruned:$n\"",
].join("\n");

/** Downloads a release's setup to %TEMP% and checks it against SHA256SUMS.txt. Prints its path. */
export function downloadSetupScript(version: string): string {
  const name = `teacode-setup-${version}-x64.exe`;
  const base = `https://github.com/${REPO}/releases/download/v${version}`;
  return [
    "[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12",
    `$setup = Join-Path $env:TEMP ${psQuote(name)}`,
    "$sums = Join-Path $env:TEMP 'teacode-SHA256SUMS.txt'",
    `Invoke-WebRequest -UseBasicParsing ${psQuote(`${base}/${name}`)} -OutFile $setup`,
    `Invoke-WebRequest -UseBasicParsing ${psQuote(`${base}/SHA256SUMS.txt`)} -OutFile $sums`,
    `$line = Get-Content $sums | Where-Object { $_ -match ${psQuote(`\\s\\*?${name.replace(/\./g, "\\.")}\\s*$`)} } | Select-Object -First 1`,
    "if (-not $line) { throw 'SHA256SUMS.txt does not list the setup' }",
    "$want = ($line -split '\\s+')[0].ToLower()",
    "$got = (Get-FileHash -Algorithm SHA256 $setup).Hash.ToLower()",
    "if ($want -ne $got) { throw \"checksum mismatch: $got\" }",
    "Write-Output $setup",
  ].join("\n");
}

/**
 * Runs the setup silently and waits. In the signed-in desktop session (a one-shot
 * interactive task) when someone is signed in, so Explorer hears about the PATH
 * change; else here. Prints `<how> <exit code>` and the setup log's last lines.
 */
export function installScript(setupPath: string, env: Record<string, string> = {}): string {
  const envLines = Object.entries(env).map(([k, v]) => `$env:${k} = ${psQuote(v)}`);
  const sets = Object.entries(env).map(([k, v]) => `$env:${k}=${psQuote(v)}; `).join("");
  const inner = `${sets}$p = Start-Process -FilePath ${psQuote(setupPath)} -ArgumentList '--silent','--no-launch' -PassThru -Wait; exit $p.ExitCode`;
  return [
    `$setup = ${psQuote(setupPath)}`,
    "$log = Join-Path $env:TEMP 'teacode-setup.log'",
    "$before = if (Test-Path $log) { (Get-Item $log).Length } else { 0 }",
    "$session = (Get-Process -Name explorer -ErrorAction SilentlyContinue | Select-Object -First 1).SessionId",
    "$how = 'ssh'; $code = $null",
    ...(Object.keys(env).length ? [] : [
      "if ($session) {",
      "  $how = 'desktop'",
      `  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ${psQuote(`-NoProfile -WindowStyle Hidden -Command "${inner.replace(/"/g, '\\"')}"`)}`,
      `  $principal = New-ScheduledTaskPrincipal -UserId (${WHOAMI}) -LogonType Interactive -RunLevel Limited`,
      "  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::FromMinutes(10)) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries",
      `  Register-ScheduledTask -TaskName '${INSTALL_TASK}' -Action $action -Principal $principal -Settings $settings -Force | Out-Null`,
      `  Start-ScheduledTask -TaskName '${INSTALL_TASK}'`,
      `  for ($i = 0; $i -lt 600; $i++) { Start-Sleep -Milliseconds 500; $t = Get-ScheduledTask -TaskName '${INSTALL_TASK}'; if ($i -gt 4 -and $t.State -ne 'Running') { break } }`,
      `  $code = (Get-ScheduledTaskInfo -TaskName '${INSTALL_TASK}').LastTaskResult`,
      `  Unregister-ScheduledTask -TaskName '${INSTALL_TASK}' -Confirm:$false -ErrorAction SilentlyContinue`,
      "}",
    ]),
    "if ($how -eq 'ssh') {",
    ...envLines.map((l) => `  ${l}`),
    "  $p = Start-Process -FilePath $setup -ArgumentList '--silent','--no-launch' -PassThru -Wait",
    "  $code = $p.ExitCode",
    "}",
    "Write-Output \"$how $code\"",
    "if (Test-Path $log) { $all = [IO.File]::ReadAllText($log); Write-Output $all.Substring([math]::Min($before, $all.Length)).Trim() }",
  ].join("\n");
}

/** What Windows now knows: the shortcut's target and AUMID, the Apps entry, the marker, PATH. */
export const VERIFY_SCRIPT = [
  "$lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'teacode.lnk'",
  "$sh = New-Object -ComObject WScript.Shell",
  "if (Test-Path $lnk) { Write-Output (\"lnk \" + $sh.CreateShortcut($lnk).TargetPath) } else { Write-Output 'lnk missing' }",
  "$item = (New-Object -ComObject Shell.Application).NameSpace((Split-Path $lnk)).ParseName((Split-Path -Leaf $lnk))",
  "if ($item) { Write-Output (\"aumid \" + $item.ExtendedProperty('System.AppUserModel.ID')) }",
  "$k = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\teacode'",
  "if (Test-Path $k) { $e = Get-ItemProperty $k; Write-Output (\"apps \" + $e.DisplayName + \" \" + $e.DisplayVersion) } else { Write-Output 'apps missing' }",
  "$m = Join-Path $env:LOCALAPPDATA 'teacode\\install.json'",
  "if (Test-Path $m) { Write-Output (\"marker \" + (Get-Content -Raw $m | ConvertFrom-Json).version) } else { Write-Output 'marker missing' }",
  "$path = [Environment]::GetEnvironmentVariable('Path', 'User')",
  "Write-Output (\"path \" + [bool]($path -split ';' | Where-Object { $_ -like '*\\teacode\\bin' }))",
].join("\n");

/** Installs into a scratch folder and removes it again: nothing real is touched. */
export function sandboxTestScript(setupPath: string, root: string): string {
  return [
    `$root = ${psQuote(root)}`,
    "Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $root",
    "New-Item -ItemType Directory -Force -Path $root | Out-Null",
    "$env:TEACODE_INSTALL_SANDBOX = $root",
    "$env:TEACODE_HOME = Join-Path $root 'home'",
    "$env:TEACODE_CHAT_DIR = Join-Path $root 'chat'",
    "$env:TEACODE_TMP_DIR = Join-Path $root 'tmp'",
    `$p = Start-Process -FilePath ${psQuote(setupPath)} -ArgumentList '--silent','--no-launch' -PassThru -Wait`,
    "Write-Output (\"install \" + $p.ExitCode)",
    "$app = Join-Path $root 'LocalAppData\\teacode'",
    "foreach ($f in 'teacode-ui.exe','teacode-daemon.exe','pwa\\index.html','bin\\tc.cmd','install.json') { Write-Output (\"file \" + $f + \" \" + (Test-Path (Join-Path $app $f))) }",
    "Write-Output (\"lnk \" + (Test-Path (Join-Path $root 'Start Menu\\Programs\\teacode.lnk')))",
    "$vf = Join-Path $root 'version.txt'",
    "Start-Process -FilePath (Join-Path $app 'teacode-daemon.exe') -ArgumentList '--version' -RedirectStandardOutput $vf -Wait -WindowStyle Hidden",
    "Write-Output (\"version \" + (Get-Content -Raw $vf).Trim())",
    "$u = Start-Process -FilePath (Join-Path $app 'teacode-ui.exe') -ArgumentList '--uninstall','--silent' -PassThru -Wait",
    "Write-Output (\"uninstall \" + $u.ExitCode + \" gone=\" + (-not (Test-Path $app)))",
    "Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $root",
    "Remove-Item -Recurse -Force -ErrorAction SilentlyContinue 'HKCU:\\Software\\teacode-sandbox'",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// The migration
// ---------------------------------------------------------------------------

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

function lines(s: string): string[] {
  return s.replace(/#< CLIXML[\s\S]*/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

export interface MigrateOptions {
  alias: string;
  setup?: string;
  version?: string;
  dryRun?: boolean;
  sandboxTest?: boolean;
}

export async function migrate(opts: MigrateOptions, exec: ExecRunner = defaultExecRunner, log = (l: string) => console.log(`[migrate] ${l}`)): Promise<void> {
  const alias = opts.alias;
  if (!validSshTarget(alias)) throw new Error(`"${alias}" isn't an SSH host or alias.`);
  if (!opts.setup && !opts.version) throw new Error("Give --setup <teacode-setup.exe> or --version <v>.");
  if (opts.setup && !existsSync(opts.setup)) throw new Error(`No setup at ${opts.setup}.`);
  const ps = async (script: string, what: string, timeoutMs = 120_000): Promise<string[]> => {
    const res = await exec(sshArgv(alias, powershellCommand(script)), { timeoutMs });
    if (res.code !== 0) throw new Error(`${what}: ${lines(res.stderr).slice(-3).join(" ") || `exit ${res.code}`}`);
    return lines(res.stdout);
  };
  const health = async () => parseHealth((await exec(sshArgv(alias, healthCommand({ os: "windows" }, 4789)), { timeoutMs: 20_000 })).stdout);

  // check
  const probe = await ps(PROBE_WINDOWS_SCRIPT, "Couldn't reach the machine");
  const [arch = "", localAppData = ""] = (probe[probe.length - 1] ?? "").split("|");
  const p: RemotePlatform = remotePlatform("windows", arch, "cmd", localAppData);
  const remoteSetupPath = async (): Promise<string> => {
    if (opts.setup) {
      const name = path.basename(opts.setup);
      const tempRes = await ps("Write-Output $env:TEMP", "Couldn't find the temp folder");
      const temp = tempRes[tempRes.length - 1]!;
      log(`uploading ${name}`);
      const up = await exec(scpArgv(alias, opts.setup, `${temp.replace(/\\/g, "/")}/${name}`), { timeoutMs: 15 * 60_000 });
      if (up.code !== 0) throw new Error(`scp: ${up.stderr.trim()}`);
      return `${temp}\\${name}`;
    }
    log(`downloading teacode ${opts.version} there`);
    const out = await ps(downloadSetupScript(opts.version!), "Couldn't download the setup", 15 * 60_000);
    return out[out.length - 1]!;
  };

  if (opts.sandboxTest) {
    const setup = await remoteSetupPath();
    const root = `${localAppData}\\Temp\\teacode-sandbox-test`;
    log(`sandbox install in ${root}`);
    for (const l of await ps(sandboxTestScript(setup, root), "The sandbox test failed", 10 * 60_000)) log(`  ${l}`);
    await ps(`Remove-Item -Force -ErrorAction SilentlyContinue ${psQuote(setup)}`, "cleanup");
    return;
  }

  const before = await health();
  const state = await ps(STATE_SCRIPT, "Couldn't read the current state");
  const peers = await ps(PEERS_SCRIPT, "Couldn't read the peers");
  log(`${alias}: ${p.installDir}; ${before ? `teacode ${before.version} @ ${before.commit ?? "?"} (${before.deviceId})` : "daemon not answering"}`);
  for (const l of [...state, ...peers.map((x) => `peer ${x}`)]) log(`  ${l}`);
  if (opts.dryRun) {
    log("dry run: would back up ~/.teacode, prune temp folders from cwd-history, stop teacode by PID, run the setup silently, restart the daemon task and the UI, and verify.");
    return;
  }

  // back up, folders
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
  const backup = await ps(backupScript(stamp), "Couldn't back up ~/.teacode");
  log(`backup: ${backup[backup.length - 1]}`);
  log(`cwd-history: ${(await ps(PRUNE_TEMP_FOLDERS_SCRIPT, "Couldn't prune cwd-history")).pop()}`);

  // setup, stop, install
  const setup = await remoteSetupPath();
  log(`teacode-ui: ${(await ps(stopUiScript(p), "Couldn't close teacode-ui")).pop()}`);
  log(`daemon: ${(await ps(stopDaemonScript(p), "Couldn't stop the daemon")).pop()}`);
  const installed = await ps(installScript(setup), "The setup failed", 15 * 60_000);
  for (const l of installed) log(`  ${l}`);
  const [how = "", code = ""] = (installed[0] ?? "").split(" ");
  if (code !== "0") throw new Error(`The setup (${how}) exited with ${code || "?"}; see %TEMP%\\teacode-setup.log there. Roll back with: bun run stack deploy ${alias}`);

  // start
  log(`daemon: ${(await ps(startScript(p, "task"), "Couldn't start the daemon")).pop()}`);
  let after: HealthResponse | null = null;
  for (let i = 0; i < 45 && !after; i++) {
    if (i > 0) await Bun.sleep(1_000);
    after = await health();
  }
  if (!after) throw new Error("The daemon doesn't answer after the install.");
  if (before?.deviceId && after.deviceId !== before.deviceId) throw new Error(`The device id changed (${before.deviceId} -> ${after.deviceId}).`);
  log(`daemon up: teacode ${after.version} @ ${after.commit ?? "?"} (${after.deviceId})`);
  try {
    log(`teacode-ui: ${(await ps(launchUiScript(p), "Couldn't start teacode-ui", 90_000)).pop()}`);
  } catch (err) {
    log(`teacode-ui not started (${err instanceof Error ? err.message : err}); it opens from Start at the next sign-in.`);
  }

  // verify
  const verify = await ps(VERIFY_SCRIPT, "Couldn't verify");
  for (const l of verify) log(`  ${l}`);
  const exe = uiExePath(p).toLowerCase();
  const problems: string[] = [];
  if (!verify.some((l) => l.toLowerCase() === `lnk ${exe}`)) problems.push("the Start-menu shortcut doesn't open the installed app");
  if (!verify.includes(`aumid ${AUMID}`)) problems.push(`the shortcut's AUMID isn't ${AUMID}`);
  if (!verify.some((l) => l.startsWith("apps teacode "))) problems.push("no Apps entry");
  const stateAfter = await ps(STATE_SCRIPT, "Couldn't read the state");
  for (const l of state.filter((x) => x.startsWith("endpoint ") || x.startsWith("task "))) {
    const key = l.split(" ").slice(0, 2).join(" ");
    if (!stateAfter.some((x) => x.startsWith(key))) problems.push(`lost: ${l}`);
  }
  const peersAfter = await ps(PEERS_SCRIPT, "Couldn't read the peers");
  if (peersAfter.length !== peers.length) problems.push(`peers changed (${peers.length} -> ${peersAfter.length})`);
  if (problems.length) throw new Error(`Installed, but: ${problems.join("; ")}. Backup: ${backup[backup.length - 1]}`);
  log(`${alias} runs the teacode ${after.version} release. Backup kept at ${backup[backup.length - 1]}.`);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const alias = args.find((a, i) => !a.startsWith("-") && !["--setup", "--version"].includes(args[i - 1] ?? ""));
  migrate({
    alias: alias ?? "",
    setup: flag(args, "--setup") ? path.resolve(flag(args, "--setup")!) : undefined,
    version: flag(args, "--version")?.replace(/^v/, ""),
    dryRun: args.includes("--dry-run"),
    sandboxTest: args.includes("--sandbox-test"),
  }).catch((err) => {
    console.error(`[migrate] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
