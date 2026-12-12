import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  decodePowershellCommand,
  PROBE_WINDOWS_SCRIPT,
  remotePlatform,
  type ExecResult,
  type ExecRunner,
} from "../packages/daemon/src/mesh/ssh-installer.ts";
import {
  automationRunScript,
  deploy,
  launchUiScript,
  PEERS_SCRIPT,
  shortcutScript,
  stopDaemonScript,
  stopUiScript,
  UI_TASK,
  uiBuildArgv,
  type Artifacts,
} from "./deploy.ts";

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });
const P = remotePlatform("windows", "AMD64", "cmd", "C:\\Users\\simul\\AppData\\Local");
const COMMIT = "abc123def456";
const health = (commit?: string) =>
  JSON.stringify({ ok: true, service: "teacode-daemon", teacode: true, version: "0.1.0", protocol: 2, deviceId: "dev-29d9d2d9b3ae", deviceName: "coi-sim", os: "win32", ...(commit ? { commit } : {}) });

/** Forbidden anywhere in what a deploy sends. */
const POWER_ACTIONS = /\b(shutdown|reboot|poweroff|logoff|Restart-Computer|Stop-Computer)\b/i;

function fakeRemote(opts: { newCommit?: string; uiRunning?: boolean; sandbox?: "installed" | "missing" | "missing-unelevated" } = {}) {
  const steps: string[] = [];
  const scripts: string[] = [];
  const scps: string[][] = [];
  let swapped = false;
  let sandboxInstalled = opts.sandbox === "installed";
  const exec: ExecRunner = async (argv) => {
    if (argv[0] === "scp") {
      scps.push(argv);
      steps.push(`scp ${argv[argv.length - 1]}`);
      return ok("");
    }
    expect(argv.slice(0, 2)).toEqual(["ssh", "-o"]);
    expect(argv).toContain("coi-sim");
    const cmd = argv[argv.length - 1]!;
    if (cmd.includes("/health")) {
      steps.push("health");
      return ok(health(swapped ? (opts.newCommit ?? COMMIT) : undefined));
    }
    expect(cmd.startsWith("powershell ")).toBe(true);
    const script = decodePowershellCommand(cmd);
    scripts.push(script);
    if (script.includes(PROBE_WINDOWS_SCRIPT)) return ok("AMD64|C:\\Users\\simul\\AppData\\Local|C:\\Users\\simul\n");
    if (script.includes("pwa.new") && script.includes("ready")) return steps.push("prepare"), ok("ready\n");
    if (script.includes("taskkill.exe")) return steps.push("stop-ui"), ok(opts.uiRunning ? "closed:42\n" : "none\n");
    if (script.includes("Stop-ScheduledTask")) return steps.push("stop-daemon"), ok("stopped:137108\n");
    if (script.includes("swapped")) return (swapped = true), steps.push("swap"), ok("installed\nswapped\n");
    if (script.includes("Start-ScheduledTask -TaskName 'teacode-daemon'")) return steps.push("start"), ok("task\n");
    if (script.includes("make-shortcut.ps1")) return steps.push("shortcut"), ok("shortcut C:\\x\\teacode.lnk dev.teacode.ui\n");
    if (script.includes("explorer.exe")) return steps.push("launch"), ok("5120 1 shortcut\n");
    if (script.includes("'sandbox' 'install'")) return (sandboxInstalled = true), steps.push("sandbox-install"), ok('{"ok":true,"message":"The sandbox is installed."}\n');
    if (script.includes("'sandbox' 'status'")) {
      steps.push("sandbox-status");
      const elevated = opts.sandbox !== "missing-unelevated";
      return ok(JSON.stringify({ platform: "win32", installed: sandboxInstalled, outdated: false, elevated, desktopSession: true }) + "\n");
    }
    if (script.includes("serve-url")) return steps.push("serve-url"), ok("https://coi-sim.tail3129a7.ts.net\n");
    if (script.endsWith(PEERS_SCRIPT)) return steps.push("peers"), ok("cayd-pc dev-4c1f52a8a422 https://cayd-pc.tail3129a7.ts.net\n");
    throw new Error(`unexpected script:\n${script}`);
  };
  return { exec, steps, scripts, scps };
}

const artifacts = async (): Promise<Artifacts> => {
  const dir = mkdtempSync(path.join(tmpdir(), "teacode-deploy-test-"));
  return { daemon: path.join(dir, "teacode-daemon.exe"), pwaDir: path.join(dir, "pwa"), ui: path.join(dir, "teacode-ui.exe"), helperDir: dir };
};

describe("stack deploy", () => {
  test("uploads first, stops UI then daemon, swaps, starts, waits for the new commit, then launches the UI", async () => {
    const remote = fakeRemote({ uiRunning: true });
    const r = await deploy(
      { alias: "coi-sim" },
      {
        exec: remote.exec,
        artifacts,
        commit: () => COMMIT,
        fetchHealth: async () => JSON.parse(health(COMMIT)),
        sleep: async () => {},
        log: () => {},
      },
    );
    expect(r.local.commit).toBe(COMMIT);
    expect(r.tailnet?.commit).toBe(COMMIT);
    expect(r.tailnetUrl).toBe("https://coi-sim.tail3129a7.ts.net");
    expect(r.ui).toEqual({ pid: 5120, session: 1, how: "shortcut" });
    expect(r.peers).toEqual(["cayd-pc dev-4c1f52a8a422 https://cayd-pc.tail3129a7.ts.net"]);
    const order = remote.steps.filter((s) => s !== "health");
    expect(order).toEqual([
      "prepare",
      "scp coi-sim:C:/Users/simul/AppData/Local/teacode/teacode-daemon.exe.new",
      "scp coi-sim:C:/Users/simul/AppData/Local/teacode/pwa.new",
      "scp coi-sim:C:/Users/simul/AppData/Local/teacode/teacode-ui.exe.new",
      "scp coi-sim:C:/Users/simul/AppData/Local/teacode/deploy/make-shortcut.ps1",
      "stop-ui",
      "stop-daemon",
      "swap",
      "start",
      "shortcut",
      "launch",
      "serve-url",
      "peers",
      "sandbox-status",
    ]);
    expect(r.sandbox).toBe("not installed");
    expect(remote.scps.find((a) => a.includes("-r"))?.at(-1)).toContain("pwa.new");
    for (const s of remote.scripts) expect(s).not.toMatch(POWER_ACTIONS);
    // Nothing reads or writes teacode's home except the peers list, read-only.
    for (const s of remote.scripts.filter((x) => /\.teacode\\|\.chat\\/.test(x))) expect(s).toEndWith(PEERS_SCRIPT);
  });

  const run = (remote: ReturnType<typeof fakeRemote>, sandbox?: boolean) =>
    deploy(
      { alias: "coi-sim", ui: false, sandbox },
      { exec: remote.exec, artifacts, commit: () => COMMIT, fetchHealth: async () => JSON.parse(health(COMMIT)), sleep: async () => {}, log: () => {} },
    );

  test("--sandbox installs the sandbox after the swap, and the status is read either way", async () => {
    const remote = fakeRemote({ sandbox: "missing" });
    const r = await run(remote, true);
    expect(remote.steps.filter((s) => s.startsWith("sandbox"))).toEqual(["sandbox-status", "sandbox-install", "sandbox-status"]);
    expect(remote.steps.indexOf("sandbox-install")).toBeGreaterThan(remote.steps.indexOf("start"));
    expect(r.sandbox).toBe("installed");
  });

  test("without --sandbox only the status is read", async () => {
    const remote = fakeRemote({ sandbox: "missing" });
    const r = await run(remote);
    expect(remote.steps.filter((s) => s.startsWith("sandbox"))).toEqual(["sandbox-status"]);
    expect(r.sandbox).toBe("not installed");
  });

  test("--sandbox on a remote whose SSH account isn't elevated doesn't try, and says what to do", async () => {
    const remote = fakeRemote({ sandbox: "missing-unelevated" });
    const r = await run(remote, true);
    expect(remote.steps).not.toContain("sandbox-install");
    expect(r.sandbox).toContain("run `teacode-daemon sandbox install` there once");
  });

  test("fails when the daemon comes back without the new commit", async () => {
    const remote = fakeRemote({ newCommit: "0000000old00" });
    await expect(
      deploy({ alias: "coi-sim" }, { exec: remote.exec, artifacts, commit: () => COMMIT, sleep: async () => {}, log: () => {} }),
    ).rejects.toThrow(/not abc123def456/);
    expect(remote.steps).not.toContain("launch");
  });

  test("--no-ui leaves teacode-ui alone", async () => {
    const remote = fakeRemote();
    await deploy(
      { alias: "coi-sim", ui: false },
      {
        exec: remote.exec,
        artifacts: async () => ({ ...(await artifacts()), ui: null }),
        commit: () => COMMIT,
        fetchHealth: async () => null,
        sleep: async () => {},
        log: () => {},
      },
    );
    expect(remote.steps).not.toContain("stop-ui");
    expect(remote.steps).not.toContain("launch");
    expect(remote.steps.some((s) => s.includes("teacode-ui.exe"))).toBe(false);
  });

  test("rejects anything that isn't an ssh alias", async () => {
    await expect(deploy({ alias: "-oProxyCommand=x" }, { exec: fakeRemote().exec })).rejects.toThrow(/isn't an SSH host/);
  });
});

describe("remote scripts", () => {
  test("stop only processes running the installed exes, by PID", () => {
    for (const s of [stopUiScript(P), stopDaemonScript(P)]) {
      expect(s).not.toMatch(/Stop-Process -Name|taskkill[^\n]*\/IM|\/F\b/);
      for (const line of s.split("\n").filter((l) => l.includes("Stop-Process"))) {
        expect(line).toContain("$p.Path -ieq $exe");
      }
    }
    expect(stopUiScript(P)).toContain("'C:\\Users\\simul\\AppData\\Local\\teacode\\teacode-ui.exe'");
    expect(stopDaemonScript(P)).toContain("'C:\\Users\\simul\\AppData\\Local\\teacode\\teacode-daemon.exe'");
    expect(stopDaemonScript(P)).toContain("Stop-ScheduledTask -TaskName 'teacode-daemon'");
  });

  test("the desktop-session task is interactive, unlimited, and removed after use", () => {
    for (const s of [stopUiScript(P), launchUiScript(P), automationRunScript(P, "C:\\x\\a.txt")]) {
      expect(s).toContain("-LogonType Interactive");
      expect(s).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero)");
      expect(s.split(`Register-ScheduledTask -TaskName '${UI_TASK}'`).length - 1).toBe(
        s.split(`Unregister-ScheduledTask -TaskName '${UI_TASK}'`).length - 1,
      );
    }
    expect(launchUiScript(P)).toContain("-Execute 'explorer.exe'");
    expect(automationRunScript(P, "C:\\x\\a.txt")).toContain("TEACODE_AUTOMATION=''C:\\x\\a.txt''");
  });

  test("the shortcut carries the toast AUMID", () => {
    expect(shortcutScript(P)).toContain("-Aumid 'dev.teacode.ui'");
    expect(shortcutScript(P)).toContain("[Environment]::GetFolderPath('Programs')");
  });

  test("teacode-ui is built in release for x86_64-pc-windows-msvc", () => {
    expect(uiBuildArgv()).toEqual(["cargo", "build", "--release", "-p", "teacode-ui", "--target", "x86_64-pc-windows-msvc"]);
  });
});
