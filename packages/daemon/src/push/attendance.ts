// Is anyone at the machine a session runs on? Push notifications go to the
// phone only when nobody is: the desktop app's own toasts cover the user who
// is sitting there. The decision is pure (`decidePush`); what feeds it comes
// from injectable probes: the OS idle time and lock state, and what clients
// report about themselves (`client.presence`).

import { spawn } from "node:child_process";

/** Default minutes without input before a machine counts as unattended. */
export const DEFAULT_IDLE_MINUTES = 3;
export const IDLE_MINUTES_MIN = 1;
export const IDLE_MINUTES_MAX = 240;

/** What the OS says about the user at this machine. Null fields: unknown on this platform. */
export interface SystemIdle {
  /** Milliseconds since the last keyboard or mouse input. */
  idleMs: number | null;
  /** The session is locked (or the screen is off). */
  locked: boolean | null;
}

/** What one connected client last said about itself (`client.presence`). */
export interface ClientPresence {
  /** It connected from this machine (the desktop app, a browser here). */
  local: boolean;
  /** Its window has focus. */
  focused: boolean;
  /** It is on screen (not minimised, not a background tab). */
  visible: boolean;
  /** The session it shows, if any. */
  sessionId?: string;
  /** When the user last did something in it (ms since epoch). */
  activeAt: number;
}

export interface PushGateInput {
  /** The OS probe's answer, or null when there is no probe for this platform. */
  system: SystemIdle | null;
  /** Every connected client's latest report. */
  clients: readonly ClientPresence[];
  /** The session the notification is about (as clients name it). */
  sessionId: string;
  idleThresholdMs: number;
  now: number;
  /**
   * The session lives on a linked device, which answered for its own machine
   * (true: unattended; null: it couldn't say). This machine's signals then
   * only count for "someone has the session on screen".
   */
  peer?: boolean | null;
}

export type PushGateReason =
  | "locked"
  | "idle"
  | "active"
  | "no-focused-client"
  | "focused-client"
  | "session-on-screen"
  | "peer-unattended"
  | "peer-attended"
  | "peer-unknown";

export interface PushGateDecision {
  push: boolean;
  reason: PushGateReason;
}

/**
 * Whether the machine is unattended: locked, or no input for the threshold.
 * Without an OS idle probe, a focused local client the user used recently
 * stands in for "someone is here"; with one, the OS wins (a minimised window
 * with the user typing elsewhere is still attended, and a focused window
 * nobody has touched for an hour is not).
 */
export function machineAttendance(
  system: SystemIdle | null,
  clients: readonly ClientPresence[],
  idleThresholdMs: number,
  now: number,
): { unattended: boolean; reason: "locked" | "idle" | "active" | "no-focused-client" | "focused-client" } {
  if (system?.locked === true) return { unattended: true, reason: "locked" };
  if (system && system.idleMs !== null) {
    return system.idleMs >= idleThresholdMs ? { unattended: true, reason: "idle" } : { unattended: false, reason: "active" };
  }
  const here = clients.some((c) => c.local && c.focused && now - c.activeAt < idleThresholdMs);
  return here ? { unattended: false, reason: "focused-client" } : { unattended: true, reason: "no-focused-client" };
}

/**
 * Push only when the session's machine is unattended, and never while some
 * client (the phone included) has that very session on screen and in use.
 */
export function decidePush(input: PushGateInput): PushGateDecision {
  const onScreen = input.clients.some(
    (c) => c.visible && c.sessionId === input.sessionId && input.now - c.activeAt < input.idleThresholdMs,
  );
  if (onScreen) return { push: false, reason: "session-on-screen" };
  if (input.peer !== undefined) {
    // An older peer that can't say: notify, as before the gate existed.
    if (input.peer === null) return { push: true, reason: "peer-unknown" };
    return input.peer ? { push: true, reason: "peer-unattended" } : { push: false, reason: "peer-attended" };
  }
  const m = machineAttendance(input.system, input.clients, input.idleThresholdMs, input.now);
  return { push: m.unattended, reason: m.reason };
}

/** Minutes as stored in settings: whole minutes within bounds, else the default. */
export function cleanIdleMinutes(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_IDLE_MINUTES;
  return Math.min(IDLE_MINUTES_MAX, Math.max(IDLE_MINUTES_MIN, Math.round(raw)));
}

// ---------------------------------------------------------------------------
// OS probes
// ---------------------------------------------------------------------------

export type IdleProbe = () => Promise<SystemIdle | null>;

/**
 * Cache a probe: at most one call per `ttlMs` (and one at a time), so a burst
 * of events never spawns a process each. A probe that throws reads as null.
 */
export function cachedProbe(probe: IdleProbe, ttlMs: number, now: () => number = Date.now): IdleProbe {
  let last: { at: number; value: SystemIdle | null } | null = null;
  let pending: Promise<SystemIdle | null> | null = null;
  return () => {
    const t = now();
    if (last && t - last.at < ttlMs) {
      // Idle time keeps growing while cached; a reading taken a moment ago is still good.
      const v = last.value;
      return Promise.resolve(v && v.idleMs !== null ? { ...v, idleMs: v.idleMs + (t - last.at) } : v);
    }
    pending ??= probe()
      .catch(() => null)
      .then((value) => {
        last = { at: now(), value };
        pending = null;
        return value;
      });
    return pending;
  };
}

/** Windows: user32 GetLastInputInfo against kernel32 GetTickCount64, and the input desktop's name for the lock. */
function windowsProbe(): IdleProbe | null {
  type Ffi = typeof import("bun:ffi");
  let ffi: Ffi;
  try {
    ffi = require("bun:ffi") as Ffi;
  } catch {
    return null;
  }
  const { dlopen, FFIType, ptr } = ffi;
  let user32: ReturnType<typeof openUser32>;
  let kernel32: ReturnType<typeof openKernel32>;
  function openUser32() {
    return dlopen("user32.dll", {
      GetLastInputInfo: { args: [FFIType.ptr], returns: FFIType.i32 },
      OpenInputDesktop: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      GetUserObjectInformationW: {
        args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
      CloseDesktop: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
  }
  function openKernel32() {
    return dlopen("kernel32.dll", { GetTickCount64: { args: [], returns: FFIType.u64 } });
  }
  try {
    user32 = openUser32();
    kernel32 = openKernel32();
  } catch {
    return null;
  }
  const UOI_NAME = 2;
  const DESKTOP_READOBJECTS = 0x0001;
  return async () => {
    // LASTINPUTINFO { cbSize: u32, dwTime: u32 }: a 32-bit tick count.
    const info = new Uint32Array([8, 0]);
    if (!user32.symbols.GetLastInputInfo(ptr(info))) return null;
    const now32 = Number(BigInt.asUintN(32, BigInt(kernel32.symbols.GetTickCount64())));
    const idleMs = (now32 - info[1]!) >>> 0;
    // While locked the input desktop is Winlogon's, which we can't open (or isn't "Default").
    let locked = true;
    const desk = user32.symbols.OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
    if (desk) {
      const name = new Uint16Array(64);
      const needed = new Uint32Array(1);
      if (user32.symbols.GetUserObjectInformationW(desk, UOI_NAME, ptr(name), name.byteLength, ptr(needed))) {
        locked = String.fromCharCode(...name).replace(/\0[\s\S]*$/, "").toLowerCase() !== "default";
      }
      user32.symbols.CloseDesktop(desk);
    }
    return { idleMs, locked };
  };
}

/** Run a command, its stdout or null (missing, failed, or slower than 3 s). */
function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (v: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, 3000);
    child.stdout?.on("data", (d: Buffer) => {
      if (out.length < 1 << 20) out += d.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code === 0 ? out : null));
  });
}

/** macOS: IOHIDSystem's HIDIdleTime (nanoseconds). The lock state isn't read: idle covers it. */
export function parseIoregIdle(out: string): number | null {
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(out);
  return m ? Math.floor(Number(m[1]) / 1e6) : null;
}

/** Linux, logind: `loginctl show-session` key=value lines. */
export function parseLoginctl(out: string, nowMonotonicUs: number | null): SystemIdle | null {
  const kv = new Map<string, string>();
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv.set(line.slice(0, i).trim(), line.slice(i + 1).trim());
  }
  if (!kv.has("IdleHint") && !kv.has("LockedHint")) return null;
  const locked = kv.has("LockedHint") ? kv.get("LockedHint") === "yes" : null;
  let idleMs: number | null = null;
  if (kv.get("IdleHint") === "no") idleMs = 0;
  else if (kv.get("IdleHint") === "yes") {
    const since = Number(kv.get("IdleSinceHintMonotonic") ?? "");
    // Idle since an unknown time: at least idle, which is all logind promises.
    idleMs = since > 0 && nowMonotonicUs !== null ? Math.max(0, Math.floor((nowMonotonicUs - since) / 1000)) : Number.MAX_SAFE_INTEGER;
  }
  return { idleMs, locked };
}

function macProbe(): IdleProbe {
  return async () => {
    const out = await run("ioreg", ["-c", "IOHIDSystem", "-d", "4"]);
    const idleMs = out ? parseIoregIdle(out) : null;
    return idleMs === null ? null : { idleMs, locked: null };
  };
}

function linuxProbe(): IdleProbe {
  return async () => {
    const session = process.env.XDG_SESSION_ID;
    if (session) {
      const out = await run("loginctl", [
        "show-session",
        session,
        "-p",
        "IdleHint",
        "-p",
        "IdleSinceHintMonotonic",
        "-p",
        "LockedHint",
      ]);
      // CLOCK_MONOTONIC in microseconds, as logind reports it.
      const uptime = await Bun.file("/proc/uptime")
        .text()
        .then((t) => Math.floor(Number(t.split(/\s+/)[0]) * 1e6))
        .catch(() => null);
      const parsed = out ? parseLoginctl(out, uptime) : null;
      // A desktop that doesn't feed logind's idle hint leaves it "no" forever; xprintidle knows better.
      if (parsed && parsed.idleMs !== 0) return parsed;
      const x = await run("xprintidle", []);
      const ms = x ? Number(x.trim()) : NaN;
      if (Number.isFinite(ms)) return { idleMs: ms, locked: parsed?.locked ?? null };
      return parsed;
    }
    const x = await run("xprintidle", []);
    const ms = x ? Number(x.trim()) : NaN;
    return Number.isFinite(ms) ? { idleMs: ms, locked: null } : null;
  };
}

/**
 * This machine's idle probe, cached: an FFI call on Windows (cheap, cached
 * briefly), a short process on macOS and Linux (cached longer). Null on
 * platforms without one: the gate then falls back to client focus.
 */
export function systemIdleProbe(platform: NodeJS.Platform = process.platform): IdleProbe | null {
  if (process.env.TEACODE_IDLE_PROBE === "off") return null;
  if (platform === "win32") {
    const p = windowsProbe();
    return p ? cachedProbe(p, 2_000) : null;
  }
  if (platform === "darwin") return cachedProbe(macProbe(), 15_000);
  if (platform === "linux") return cachedProbe(linuxProbe(), 15_000);
  return null;
}
