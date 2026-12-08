import { describe, expect, test } from "bun:test";
import {
  cachedProbe,
  cleanIdleMinutes,
  decidePush,
  machineAttendance,
  parseIoregIdle,
  parseLoginctl,
  type ClientPresence,
  type PushGateInput,
  type SystemIdle,
} from "../push/attendance.ts";

const NOW = 1_000_000_000;
const MIN = 60_000;
const T = 3 * MIN;

function client(p: Partial<ClientPresence>): ClientPresence {
  return { local: true, focused: false, visible: false, activeAt: NOW, ...p };
}

function gate(p: Partial<PushGateInput>): ReturnType<typeof decidePush> {
  return decidePush({ system: null, clients: [], sessionId: "s1", idleThresholdMs: T, now: NOW, ...p });
}

describe("machineAttendance", () => {
  test("locked is unattended, whatever the idle time or focus says", () => {
    expect(machineAttendance({ idleMs: 0, locked: true }, [client({ focused: true })], T, NOW)).toEqual({
      unattended: true,
      reason: "locked",
    });
  });

  test("the OS idle time decides when there is one", () => {
    expect(machineAttendance({ idleMs: T - 1, locked: false }, [], T, NOW)).toEqual({ unattended: false, reason: "active" });
    expect(machineAttendance({ idleMs: T, locked: false }, [], T, NOW)).toEqual({ unattended: true, reason: "idle" });
    // Unknown lock state: idle still decides.
    expect(machineAttendance({ idleMs: T * 2, locked: null }, [], T, NOW).unattended).toBe(true);
  });

  test("with an OS probe, focus doesn't matter: minimised but typing elsewhere is attended", () => {
    expect(machineAttendance({ idleMs: 1000, locked: false }, [client({ focused: false })], T, NOW).unattended).toBe(false);
    // A focused window nobody touched for ages is not.
    expect(machineAttendance({ idleMs: T * 10, locked: false }, [client({ focused: true })], T, NOW).unattended).toBe(true);
  });

  test("without one, a focused local client used recently stands in", () => {
    expect(machineAttendance(null, [client({ focused: true })], T, NOW)).toEqual({ unattended: false, reason: "focused-client" });
    expect(machineAttendance({ idleMs: null, locked: null }, [client({ focused: true })], T, NOW).unattended).toBe(false);
    expect(machineAttendance(null, [], T, NOW)).toEqual({ unattended: true, reason: "no-focused-client" });
    // Unfocused, stale, or on another machine (the phone): nobody here.
    expect(machineAttendance(null, [client({ focused: false })], T, NOW).unattended).toBe(true);
    expect(machineAttendance(null, [client({ focused: true, activeAt: NOW - T })], T, NOW).unattended).toBe(true);
    expect(machineAttendance(null, [client({ focused: true, local: false })], T, NOW).unattended).toBe(true);
  });
});

describe("decidePush", () => {
  const away: SystemIdle = { idleMs: 10 * MIN, locked: false };

  test("unattended machine: push", () => {
    expect(gate({ system: away })).toEqual({ push: true, reason: "idle" });
    expect(gate({ system: { idleMs: 0, locked: true } })).toEqual({ push: true, reason: "locked" });
  });

  test("attended machine: no push (the desktop's own toasts cover it)", () => {
    expect(gate({ system: { idleMs: 5000, locked: false } })).toEqual({ push: false, reason: "active" });
  });

  test("the session on screen and in use anywhere (the phone included): no push for it", () => {
    const phone = client({ local: false, visible: true, focused: true, sessionId: "s1" });
    expect(gate({ system: away, clients: [phone] })).toEqual({ push: false, reason: "session-on-screen" });
    // Another session on screen, or this one hidden or left alone: push.
    expect(gate({ system: away, clients: [{ ...phone, sessionId: "s2" }] }).push).toBe(true);
    expect(gate({ system: away, clients: [{ ...phone, visible: false }] }).push).toBe(true);
    expect(gate({ system: away, clients: [{ ...phone, activeAt: NOW - T - 1 }] }).push).toBe(true);
  });

  test("a peer's session: the peer's answer decides; this machine's only for on screen", () => {
    expect(gate({ system: { idleMs: 0, locked: false }, peer: true })).toEqual({ push: true, reason: "peer-unattended" });
    expect(gate({ system: away, peer: false })).toEqual({ push: false, reason: "peer-attended" });
    expect(gate({ peer: null })).toEqual({ push: true, reason: "peer-unknown" });
    const looking = client({ visible: true, sessionId: "s1" });
    expect(gate({ peer: true, clients: [looking] })).toEqual({ push: false, reason: "session-on-screen" });
  });
});

describe("probes", () => {
  test("cachedProbe: one call per ttl, idle time keeps counting, errors read as null", async () => {
    let now = 0;
    let calls = 0;
    const probe = cachedProbe(
      async () => {
        calls++;
        return { idleMs: 1000, locked: false };
      },
      10_000,
      () => now,
    );
    expect(await probe()).toEqual({ idleMs: 1000, locked: false });
    now = 4000;
    expect(await probe()).toEqual({ idleMs: 5000, locked: false });
    expect(calls).toBe(1);
    now = 20_000;
    await probe();
    expect(calls).toBe(2);
    // Concurrent callers share one call.
    now = 40_000;
    await Promise.all([probe(), probe(), probe()]);
    expect(calls).toBe(3);

    const failing = cachedProbe(async () => {
      throw new Error("no");
    }, 1000);
    expect(await failing()).toBeNull();
  });

  test("macOS ioreg HIDIdleTime is nanoseconds", () => {
    expect(parseIoregIdle(`  |   "HIDIdleTime" = 123456789000\n`)).toBe(123456);
    expect(parseIoregIdle("nothing")).toBeNull();
  });

  test("logind: idle hint, idle since, lock hint", () => {
    expect(parseLoginctl("IdleHint=no\nLockedHint=no\n", 5e9)).toEqual({ idleMs: 0, locked: false });
    expect(parseLoginctl("IdleHint=yes\nIdleSinceHintMonotonic=4000000000\nLockedHint=yes\n", 5e9)).toEqual({
      idleMs: 1_000_000,
      locked: true,
    });
    expect(parseLoginctl("Other=1", 0)).toBeNull();
  });

  test("cleanIdleMinutes: whole minutes within bounds, default 3", () => {
    expect(cleanIdleMinutes(undefined)).toBe(3);
    expect(cleanIdleMinutes("5")).toBe(3);
    expect(cleanIdleMinutes(0)).toBe(1);
    expect(cleanIdleMinutes(7.4)).toBe(7);
    expect(cleanIdleMinutes(10_000)).toBe(240);
  });
});
