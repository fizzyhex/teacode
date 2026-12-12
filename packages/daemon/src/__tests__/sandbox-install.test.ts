import { describe, expect, test } from "bun:test";
import { availabilityFromCheck, notInstalledReason } from "../sandbox/availability.ts";
import { runSandboxCommand, sandboxStatus, statusLines, type SandboxCommandDeps } from "../sandbox/install.ts";
import { sandboxInstallCommand, SRT_INSTALL_COMMAND } from "../sandbox/staging.ts";
import type { SandboxAvailability } from "../sandbox/types.ts";

function harness(over: SandboxCommandDeps & { avail?: SandboxAvailability[] } = {}) {
  const lines: string[] = [];
  const calls: string[] = [];
  const avail = [...(over.avail ?? [{ ok: true } as SandboxAvailability])];
  const deps: SandboxCommandDeps = {
    platform: "win32",
    isElevated: () => true,
    sessionId: () => 1,
    probe: async () => (avail.length > 1 ? avail.shift()! : avail[0]!),
    stage: async () => "C:\\staged\\srt-win.exe",
    install: async (p) => (calls.push(`install ${p}`), {}),
    uninstall: async (p) => (calls.push(`uninstall ${p}`), {}),
    installCommand: () => "teacode-daemon sandbox install",
    out: (l) => lines.push(l),
    ...over,
  };
  return { deps, lines, calls };
}
const MISSING: SandboxAvailability = { ok: false, code: "not-installed", reason: "x" };
const OUTDATED: SandboxAvailability = { ok: false, code: "outdated", reason: "y" };

describe("sandbox status", () => {
  test("--json carries the install state, elevation and desktop session", async () => {
    const h = harness({ avail: [MISSING], isElevated: () => false, sessionId: () => 0 });
    expect(await runSandboxCommand(["status", "--json"], h.deps)).toBe(1);
    const s = JSON.parse(h.lines[0]!);
    expect(s).toMatchObject({ platform: "win32", installed: false, state: "not-installed", elevated: false, desktopSession: false, needsInstall: true, srtVersion: "0.0.83" });
  });

  test("an install by another release is reported as outdated, and the text names the fix", async () => {
    const s = await sandboxStatus(harness({ avail: [OUTDATED] }).deps);
    expect(s.outdated).toBe(true);
    expect(s.needsInstall).toBe(true);
    expect(statusLines(s).join("\n")).toContain("needs an upgrade");
    expect(statusLines(s).join("\n")).toContain("fix: teacode-daemon sandbox install");
  });

  test("installed: exit 0; over SSH (session 0) it still says installed but warns", async () => {
    const h = harness({ sessionId: () => 0 });
    expect(await runSandboxCommand(["status"], h.deps)).toBe(0);
    expect(h.lines.join("\n")).toContain("Sandbox: installed");
    expect(h.lines.join("\n")).toContain("desktop session: no");
  });
});

describe("sandbox install / uninstall", () => {
  test("installs through the staged srt-win, then reads the status back", async () => {
    const h = harness({ avail: [{ ok: true }] });
    expect(await runSandboxCommand(["install"], h.deps)).toBe(0);
    expect(h.calls).toEqual(["install C:\\staged\\srt-win.exe"]);
    expect(h.lines.at(-1)).toBe("The sandbox is installed.");
  });

  test("not elevated: says Windows will ask; elevated or --json: silent about it", async () => {
    const a = harness({ avail: [{ ok: true }], isElevated: () => false });
    await runSandboxCommand(["install"], a.deps);
    expect(a.lines[0]).toContain("Windows will ask for permission");
    const b = harness({ avail: [{ ok: true }], isElevated: () => false });
    await runSandboxCommand(["install", "--json"], b.deps);
    expect(b.lines).toHaveLength(1);
    expect(JSON.parse(b.lines[0]!)).toMatchObject({ ok: true, action: "install" });
  });

  test("a declined prompt exits 3 and changes nothing", async () => {
    const h = harness({ avail: [MISSING], install: async () => ({ cancelled: true }) });
    expect(await runSandboxCommand(["install", "--json"], h.deps)).toBe(3);
    expect(JSON.parse(h.lines.at(-1)!)).toMatchObject({ ok: false, cancelled: true });
  });

  test("a failing library call exits 1 with its first line", async () => {
    const h = harness({ install: async () => { throw new Error("boom\nstack"); } });
    expect(await runSandboxCommand(["install"], h.deps)).toBe(1);
    expect(h.lines.at(-1)).toContain("boom");
    expect(h.lines.at(-1)).not.toContain("stack");
  });

  test("an install that srt still doesn't accept is a failure", async () => {
    const h = harness({ avail: [OUTDATED] });
    expect(await runSandboxCommand(["install"], h.deps)).toBe(1);
  });

  test("--if-outdated upgrades only an install another release made", async () => {
    const none = harness({ avail: [MISSING] });
    expect(await runSandboxCommand(["install", "--if-outdated"], none.deps)).toBe(0);
    expect(none.calls).toEqual([]);
    const current = harness({ avail: [{ ok: true }] });
    await runSandboxCommand(["install", "--if-outdated"], current.deps);
    expect(current.calls).toEqual([]);
    const old = harness({ avail: [OUTDATED, { ok: true }] });
    expect(await runSandboxCommand(["install", "--if-outdated"], old.deps)).toBe(0);
    expect(old.calls).toHaveLength(1);
  });

  test("uninstall goes through the library", async () => {
    const h = harness();
    expect(await runSandboxCommand(["uninstall"], h.deps)).toBe(0);
    expect(h.calls).toEqual(["uninstall C:\\staged\\srt-win.exe"]);
  });

  test("unknown or missing action prints usage and exits 2", async () => {
    const h = harness();
    expect(await runSandboxCommand([], h.deps)).toBe(2);
    expect(await runSandboxCommand(["frobnicate"], h.deps)).toBe(2);
    expect(h.lines[0]).toContain("usage: teacode-daemon sandbox");
  });

  test("Linux: nothing to install, but missing dependencies are named", async () => {
    const ok = harness({ platform: "linux", dependencies: async () => ({ errors: [], warnings: [] }) });
    expect(await runSandboxCommand(["install"], ok.deps)).toBe(0);
    const missing = harness({ platform: "linux", dependencies: async () => ({ errors: ["bubblewrap not found"], warnings: [] }) });
    expect(await runSandboxCommand(["install"], missing.deps)).toBe(1);
    expect(missing.lines.join("\n")).toContain("bubblewrap not found");
    expect(missing.lines.join("\n")).toContain("apt install bubblewrap socat ripgrep");
    expect(missing.calls).toEqual([]);
  });
});

describe("availability reasons", () => {
  test("compiled points at the daemon command, source keeps the npx form", () => {
    expect(sandboxInstallCommand(true)).toBe("teacode-daemon sandbox install");
    expect(sandboxInstallCommand(false)).toBe(SRT_INSTALL_COMMAND);
    expect(notInstalledReason("teacode-daemon sandbox install")).toContain("`teacode-daemon sandbox install`");
  });

  test("outdated installs get the same command", () => {
    const a = availabilityFromCheck({ errors: ["setup differs"], warnings: [], reinstallRequired: "yes" });
    expect(a).toMatchObject({ ok: false, code: "outdated" });
  });
});
