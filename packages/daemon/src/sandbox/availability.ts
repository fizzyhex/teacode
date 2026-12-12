// Can sandboxed sessions run on this device right now? Fail closed: any
// doubt is a "no" with a reason the user can act on.

import { sandboxInstallCommand, stageSrtWin } from "./staging.ts";
import type { SandboxAvailability } from "./types.ts";

export const NO_DESKTOP_REASON = "the sandbox needs teacode running in a signed-in desktop session";
export function notInstalledReason(command = sandboxInstallCommand()): string {
  return `the sandbox isn't installed on this device: run \`${command}\` once (Windows asks for permission)`;
}
export function outdatedReason(command = sandboxInstallCommand()): string {
  return `the sandbox was installed by another teacode release: run \`${command}\` once more (Windows asks for permission)`;
}
export const NOT_INSTALLED_REASON = notInstalledReason();

/**
 * Windows: the session this process runs in (0: services, SSH and other
 * non-interactive logons, where srt-win can't start sandboxed processes).
 * Null when it can't be told.
 */
export function windowsSessionId(): number | null {
  if (process.platform !== "win32") return null;
  try {
    const { dlopen, FFIType, ptr } = require("bun:ffi") as typeof import("bun:ffi");
    const k32 = dlopen("kernel32.dll", {
      GetCurrentProcessId: { args: [], returns: FFIType.u32 },
      ProcessIdToSessionId: { args: [FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    });
    try {
      const out = new Uint32Array(1);
      const ok = k32.symbols.ProcessIdToSessionId(k32.symbols.GetCurrentProcessId(), ptr(out));
      return ok ? out[0]! : null;
    } finally {
      k32.close();
    }
  } catch {
    return null;
  }
}

/** srt's dependency check, as availability. */
export function availabilityFromCheck(check: { errors: string[]; warnings: string[]; reinstallRequired?: string }): SandboxAvailability {
  if (check.errors.length === 0) return { ok: true };
  const all = check.errors.join(" ");
  if (check.reinstallRequired) {
    return {
      ok: false,
      code: "outdated",
      reason: outdatedReason(),
    };
  }
  if (/not provisioned|not installed|windows-install|install the sandbox|no sandbox user|credential/i.test(all)) {
    return { ok: false, code: "not-installed", reason: notInstalledReason() };
  }
  return { ok: false, code: "error", reason: `the sandbox can't run: ${check.errors[0]!.split(/\r?\n/)[0]!.slice(0, 300)}` };
}

/**
 * srt's own install check without the desktop-session test: what `sandbox
 * status` reports, and what holds over SSH too (an install is there or not
 * whichever session asks).
 */
export async function probeInstall(): Promise<SandboxAvailability> {
  try {
    if (process.platform === "win32") {
      const srtWin = await stageSrtWin();
      if (!srtWin) return { ok: false, code: "unsupported-os", reason: `the sandbox has no build for Windows on ${process.arch}` };
      const srt = await import("@anthropic-ai/sandbox-runtime");
      const spawn = srt.resolveSrtWin({ path: srtWin });
      const check = await srt.checkWindowsDependenciesAsync({ srtWin: spawn });
      const available = availabilityFromCheck(check);
      if (!available.ok) return available;
      return { ok: true, profileGrant: await windowsProfileGrant(() => srt.getWindowsProfileReadStatusAsync({ srtWin: spawn })) };
    }
    if (process.platform !== "darwin" && process.platform !== "linux") {
      return { ok: false, code: "unsupported-os", reason: `the sandbox doesn't run on ${process.platform}` };
    }
    const srt = await import("@anthropic-ai/sandbox-runtime");
    if (!srt.SandboxManager.isSupportedPlatform()) {
      return { ok: false, code: "unsupported-os", reason: "the sandbox doesn't support this system" };
    }
    const check = await srt.SandboxManager.checkDependenciesAsync();
    if (check.errors.length === 0) return { ok: true };
    return {
      ok: false,
      code: "not-installed",
      reason: `the sandbox is missing what it needs: ${check.errors[0]!.split(/\r?\n/)[0]!.slice(0, 300)}`,
    };
  } catch (err) {
    return { ok: false, code: "error", reason: `the sandbox check failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Whether srt's profile read grant is there (`srt-win profile status`). Only
 * "none" counts as absent: a current, outdated or half-made grant, or a
 * status that can't be read (a grant or forget running), is "granted", so the
 * in-profile denies go in whenever the profile might be readable.
 */
export async function windowsProfileGrant(status: () => Promise<{ state: string }>): Promise<"none" | "granted"> {
  try {
    return (await status()).state === "none" ? "none" : "granted";
  } catch {
    return "granted";
  }
}

/** The real check: srt's own, plus the desktop session on Windows. */
export async function probeAvailability(): Promise<SandboxAvailability> {
  if (process.platform === "win32" && windowsSessionId() === 0) {
    return { ok: false, code: "no-desktop-session", reason: NO_DESKTOP_REASON };
  }
  return probeInstall();
}
