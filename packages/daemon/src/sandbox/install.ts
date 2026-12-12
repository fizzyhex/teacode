// `teacode-daemon sandbox install|status|uninstall`: sandbox-runtime (srt) as
// an optional part of a teacode install, through the library embedded in the
// daemon (no npx, no node).
//
// Windows: install makes the `srt-sandbox` account and the network filters,
// which takes an elevated process. srt-win does the elevating itself (one
// UAC prompt, or none when this process already is elevated, as over SSH on
// an administrator account), so this only starts the library's install,
// pointed at the staged copy of srt-win.exe, and never asks to read the
// user's profile (--skip-profile-grant). Exit codes: 0 done, 1 failed or not
// ready, 2 usage, 3 the permission prompt was declined.
//
// macOS and Linux have nothing to install: `install` checks what srt needs
// (bubblewrap, socat and ripgrep on Linux) and says what is missing.

import { probeInstall, windowsSessionId } from "./availability.ts";
import { SRT_VERSION, sandboxInstallCommand, stageSrtWin } from "./staging.ts";
import type { SandboxAvailability } from "./types.ts";

export const SANDBOX_USAGE = `usage: teacode-daemon sandbox install|status|uninstall [--json]

  install     set the sandbox up on this PC (Windows asks for permission once)
              --if-outdated: only upgrade an install another release made
  status      say whether sandboxed sessions can run here
  uninstall   remove the sandbox account and filters (Windows asks for permission once)`;

export type InstallOutcome = { cancelled?: boolean };

export interface SandboxCommandDeps {
  platform?: NodeJS.Platform;
  /** Whether this process is elevated (administrator at High integrity). Windows only. */
  isElevated?: () => boolean;
  /** The install check without the desktop-session test. */
  probe?: () => Promise<SandboxAvailability>;
  /** The Windows session id of this process (0: SSH or a service), null when unknown. */
  sessionId?: () => number | null;
  /** The staged srt-win.exe the library runs. */
  stage?: () => Promise<string | null>;
  /** The library's install (Windows): self-elevating, profile grant skipped. */
  install?: (srtWin: string) => Promise<InstallOutcome>;
  uninstall?: (srtWin: string) => Promise<InstallOutcome>;
  /** Linux/macOS: the dependency check's findings. */
  dependencies?: () => Promise<{ errors: string[]; warnings: string[] }>;
  /** The command to name in hints. */
  installCommand?: () => string;
  out?: (line: string) => void;
}

export interface SandboxStatus {
  platform: string;
  /** Sandboxed sessions can run (once a desktop session is there on Windows). */
  installed: boolean;
  /** "ok" when installed and current; else the availability code. */
  state: "ok" | "not-installed" | "outdated" | "unsupported-os" | "error";
  /** The install is there but was made by another release: `sandbox install` upgrades it. */
  outdated: boolean;
  /** Windows: this process runs in the signed-in desktop session (sandboxed sessions need it). Null elsewhere or unknown. */
  desktopSession: boolean | null;
  /** Windows: this process is elevated. */
  elevated: boolean | null;
  srtVersion: string;
  /** What to do, when something is not right. */
  reason?: string;
  installCommand: string;
  /** Not installed or not current: `sandbox install` is the fix. */
  needsInstall: boolean;
}

/** Windows: whether this process runs elevated (High mandatory integrity level, S-1-16-12288). */
export function windowsIsElevated(): boolean {
  if (process.platform !== "win32") return false;
  try {
    const root = process.env.SystemRoot || process.env.windir || "C:\\Windows";
    const out = Bun.spawnSync([`${root}\\System32\\whoami.exe`, "/groups"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true });
    return /S-1-16-1(2288|6384)/.test(out.stdout.toString());
  } catch {
    return false;
  }
}

async function defaultInstall(srtWin: string): Promise<InstallOutcome> {
  const srt = await import("@anthropic-ai/sandbox-runtime");
  const res = await srt.installWindowsSandboxAsync({ srtWin: srt.resolveSrtWin({ path: srtWin }), skipProfileGrant: true });
  return { cancelled: res.cancelled === true };
}

async function defaultUninstall(srtWin: string): Promise<InstallOutcome> {
  const srt = await import("@anthropic-ai/sandbox-runtime");
  const res = srt.uninstallWindowsSandbox({ srtWin: srt.resolveSrtWin({ path: srtWin }) });
  return { cancelled: res.cancelled === true };
}

async function defaultDependencies(): Promise<{ errors: string[]; warnings: string[] }> {
  const srt = await import("@anthropic-ai/sandbox-runtime");
  return srt.SandboxManager.checkDependenciesAsync();
}

/** The status, with every probe injectable. */
export async function sandboxStatus(deps: SandboxCommandDeps = {}): Promise<SandboxStatus> {
  const platform = deps.platform ?? process.platform;
  const win = platform === "win32";
  const avail = await (deps.probe ?? probeInstall)();
  const command = (deps.installCommand ?? sandboxInstallCommand)();
  const session = win ? (deps.sessionId ?? windowsSessionId)() : null;
  const code = avail.ok ? "ok" : avail.code;
  // A missing desktop session isn't an install state: report what the install check found.
  const state: SandboxStatus["state"] = code === "no-desktop-session" ? "ok" : code;
  const installed = avail.ok;
  const outdated = !avail.ok && avail.code === "outdated";
  const status: SandboxStatus = {
    platform,
    installed,
    state,
    outdated,
    desktopSession: session === null ? null : session !== 0,
    elevated: win ? (deps.isElevated ?? windowsIsElevated)() : null,
    srtVersion: SRT_VERSION,
    installCommand: command,
    needsInstall: !avail.ok && (avail.code === "not-installed" || avail.code === "outdated"),
  };
  if (!avail.ok) status.reason = avail.reason;
  else if (win && session === 0) {
    status.reason = "the sandbox is installed, but sandboxed sessions need teacode running in a signed-in desktop session (not SSH or a service)";
  }
  return status;
}

/** The status as the lines `sandbox status` prints. */
export function statusLines(s: SandboxStatus): string[] {
  const lines: string[] = [];
  if (s.installed) lines.push("Sandbox: installed");
  else if (s.outdated) lines.push("Sandbox: installed by another teacode release (needs an upgrade)");
  else if (s.state === "not-installed") lines.push(s.platform === "win32" ? "Sandbox: not installed" : "Sandbox: missing dependencies");
  else if (s.state === "unsupported-os") lines.push("Sandbox: not supported here");
  else lines.push("Sandbox: can't tell");
  lines.push(`  sandbox-runtime ${s.srtVersion} on ${s.platform}`);
  if (s.platform === "win32") {
    lines.push(`  desktop session: ${s.desktopSession === null ? "unknown" : s.desktopSession ? "yes" : "no (SSH or a service)"}`);
    lines.push(`  elevated: ${s.elevated ? "yes" : "no"}`);
  }
  if (s.reason) lines.push(`  ${s.reason}`);
  if (s.needsInstall && s.platform === "win32") lines.push(`  fix: ${s.installCommand}`);
  return lines;
}

function linuxHint(errors: string[]): string[] {
  const out = [...errors];
  out.push("On Debian/Ubuntu: sudo apt install bubblewrap socat ripgrep. On Fedora: sudo dnf install bubblewrap socat ripgrep.");
  return out;
}

/**
 * Runs `sandbox <args>`: returns the process exit code.
 */
export async function runSandboxCommand(args: string[], deps: SandboxCommandDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const platform = deps.platform ?? process.platform;
  const json = args.includes("--json");
  const action = args.find((a) => !a.startsWith("-"));

  if (action === "status") {
    const status = await sandboxStatus(deps);
    if (json) out(JSON.stringify(status));
    else for (const line of statusLines(status)) out(line);
    return status.installed ? 0 : 1;
  }

  if (action !== "install" && action !== "uninstall") {
    out(SANDBOX_USAGE);
    return 2;
  }

  const emit = (ok: boolean, message: string, extra: Record<string, unknown> = {}) => {
    if (json) out(JSON.stringify({ ok, action, message, ...extra }));
    else out(message);
  };

  if (platform === "darwin" || platform === "linux") {
    if (action === "uninstall") {
      emit(true, "Nothing to remove: the sandbox installs nothing on this system.");
      return 0;
    }
    const deps2 = await (deps.dependencies ?? defaultDependencies)().catch((err) => ({
      errors: [`the sandbox check failed: ${err instanceof Error ? err.message : String(err)}`],
      warnings: [] as string[],
    }));
    if (deps2.errors.length === 0) {
      emit(true, "The sandbox has everything it needs; nothing to install.");
      return 0;
    }
    const lines = platform === "linux" ? linuxHint(deps2.errors) : deps2.errors;
    emit(false, `The sandbox is missing what it needs:\n${lines.map((l) => `  ${l}`).join("\n")}`, { missing: deps2.errors });
    return 1;
  }
  if (platform !== "win32") {
    emit(false, `The sandbox doesn't run on ${platform}.`);
    return 1;
  }

  // After a teacode update: upgrade a sandbox an older release installed, never add one.
  if (action === "install" && args.includes("--if-outdated")) {
    const before = await sandboxStatus(deps);
    if (!before.outdated) {
      emit(true, before.installed ? "The sandbox is up to date." : "The sandbox isn't installed, so there is nothing to upgrade.", { status: before });
      return 0;
    }
  }

  const srtWin = await (deps.stage ?? stageSrtWin)().catch(() => null);
  if (!srtWin) {
    emit(false, `The sandbox has no build for Windows on ${process.arch}.`);
    return 1;
  }
  const elevated = (deps.isElevated ?? windowsIsElevated)();
  if (!elevated && !json) {
    out(`${action === "install" ? "Installing" : "Removing"} the sandbox: Windows will ask for permission once.`);
  }
  try {
    const res = await (action === "install" ? (deps.install ?? defaultInstall) : (deps.uninstall ?? defaultUninstall))(srtWin);
    if (res.cancelled) {
      emit(false, "The permission prompt was declined, so nothing was changed. Run it again when you're ready.", { cancelled: true });
      return 3;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emit(false, `The sandbox ${action} failed: ${msg.split(/\r?\n/)[0]!.slice(0, 400)}`, { elevated });
    return 1;
  }
  if (action === "uninstall") {
    emit(true, "The sandbox is removed.");
    return 0;
  }
  // Read it back: the install is only done when srt agrees.
  const status = await sandboxStatus(deps);
  if (status.installed) {
    emit(true, "The sandbox is installed.", { status });
    return 0;
  }
  emit(false, `The install ran but the sandbox still isn't ready: ${status.reason ?? status.state}`, { status });
  return 1;
}
