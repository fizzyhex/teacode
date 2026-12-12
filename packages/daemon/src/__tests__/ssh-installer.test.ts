import { afterEach, describe, expect, test } from "bun:test";
import type { DaemonIdentity, PeerInstallProgress } from "@teacode/protocol";
import { DAEMON_VERSION } from "../mesh/device-identity.ts";
import {
  autostartScript,
  decodePowershellCommand,
  finishUploadScript,
  healthCommand,
  type InstallCompletion,
  type ExecResult,
  type ExecRunner,
  PeerInstaller,
  planRemoteSandbox,
  posixCommand,
  powershellCommand,
  prepareUploadScript,
  PROBE_CMD,
  PROBE_POSIX,
  PROBE_POWERSHELL,
  remotePlatform,
  scpArgv,
  selfCommandScript,
  setInstallCompletionHandler,
  sshArgv,
  startScript,
  stopScript,
  validSshTarget,
} from "../mesh/ssh-installer.ts";
import { daemonTargetFor } from "../mesh/daemon-build.ts";
import { isCompiledPath } from "../runtime.ts";

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: "" });
const fail = (code: number, stderr: string): ExecResult => ({ code, stdout: "", stderr });

const IDENTITY: DaemonIdentity = {
  teacode: true,
  version: DAEMON_VERSION,
  protocol: 2,
  deviceId: "dev-remote01",
  deviceName: "box",
  os: "win32",
  arch: "x64",
  capabilities: [],
};
const HEALTH = { ok: true as const, service: "teacode-daemon" as const, ...IDENTITY };
const TOKEN = "tok_".padEnd(43, "x");
const URL_ = "https://box.tail1234.ts.net";

/** Forbidden anywhere in what the installer sends. */
const POWER_ACTIONS = /\b(shutdown|reboot|poweroff|halt|logoff|Restart-Computer|Stop-Computer)\b/i;

interface FakeOptions {
  shell: "cmd" | "powershell" | "posix";
  os?: "linux" | "darwin";
  running?: boolean;
  runningVersion?: string;
  scpFail?: boolean;
  stopSays?: string;
  sshDown?: boolean;
  serveUrl?: string | null;
  /** Resolve this promise before answering the scp (to hold an install mid-flight). */
  holdScp?: Promise<void>;
  /** What `sandbox status --json` says there. */
  sandbox?: { installed?: boolean; elevated?: boolean | null };
}

/** A remote machine behind a fake ssh/scp. Records every argv. */
function fakeRemote(opts: FakeOptions) {
  const calls: string[][] = [];
  const scripts: string[] = [];
  let up = opts.running ?? false;
  const exec: ExecRunner = async (argv) => {
    calls.push(argv);
    if (argv[0] === "scp") {
      if (opts.holdScp) await opts.holdScp;
      return opts.scpFail ? fail(1, "scp: Connection closed") : ok("");
    }
    expect(argv[0]).toBe("ssh");
    if (opts.sshDown) return fail(255, "Permission denied (publickey).");
    const cmd = argv[argv.length - 1]!;
    const script = cmd.startsWith("powershell ") ? decodePowershellCommand(cmd) : cmd;
    scripts.push(script);
    if (cmd === PROBE_CMD) {
      if (opts.shell === "cmd") return ok("Windows_NT AMD64\r\nC:\\Users\\u\\AppData\\Local\r\n");
      if (opts.shell === "posix") return ok("%LOCALAPPDATA%\n%OS% %PROCESSOR_ARCHITECTURE%\n");
      return fail(1, "The ampersand (&) character is not allowed.");
    }
    if (cmd === PROBE_POWERSHELL) return opts.shell === "powershell" ? ok("5\r\n") : fail(127, "not found");
    if (cmd === PROBE_POSIX) return ok(`${opts.os === "darwin" ? "Darwin arm64" : "Linux x86_64"}\n/home/u\n`);
    if (script.includes("PROCESSOR_ARCHITECTURE|")) return ok("AMD64|C:\\Users\\u\\AppData\\Local|C:\\Users\\u\r\n");
    if (cmd.includes("/health")) {
      return up ? ok(JSON.stringify({ ...HEALTH, version: opts.runningVersion ?? DAEMON_VERSION })) : fail(7, "");
    }
    if (script.includes("Stop-Process") || script.includes("pgrep")) {
      const said = opts.stopSays ?? "stopped";
      if (said === "stopped") up = false;
      return ok(`${said}\n`);
    }
    if (script.includes("mint-device")) {
      return ok(`${JSON.stringify({ token: TOKEN, deviceId: "dev-forus", identity: IDENTITY })}\r\n`);
    }
    if (script.includes("'sandbox' 'status'")) {
      return ok(`${JSON.stringify({ platform: "win32", installed: false, elevated: true, ...opts.sandbox })}\r\n`);
    }
    if (script.includes("'sandbox' 'install'")) return ok(`${JSON.stringify({ ok: true, message: "The sandbox is installed." })}\r\n`);
    if (script.includes("available-to-devices")) return ok("on\n");
    if (script.includes("serve-url")) return opts.serveUrl === null ? fail(1, "") : ok(`${opts.serveUrl ?? URL_}\n`);
    if (script.includes("Register-ScheduledTask")) return ok("task\n");
    if (script.includes("systemd/user")) return ok("systemd-linger\n");
    if (script.includes("TEACODE_PLIST")) return ok("launchagent\n");
    if (script.includes("Start-ScheduledTask") || script.includes("systemctl --user restart") || script.includes("launchctl bootstrap") || script.includes("nohup")) {
      up = true;
      return ok("task\n");
    }
    if (script.includes("New-Item -ItemType Directory") || script.includes("mkdir -p")) return ok("ready\n");
    if (script.includes("Move-Item") || script.includes("mv -f")) return ok("installed\n");
    throw new Error(`unexpected remote command: ${script.slice(0, 200)}`);
  };
  return { exec, calls, scripts };
}

function installer(remote: ReturnType<typeof fakeRemote>, overrides: { fetchHealthy?: boolean } = {}) {
  const events: PeerInstallProgress[] = [];
  const builds: string[] = [];
  const inst = new PeerInstaller({
    home: "/nonexistent-home",
    localName: "laptop",
    localDeviceId: "dev-laptop",
    emit: (p) => events.push(p),
    exec: remote.exec,
    build: async (target) => {
      builds.push(target);
      return { dir: "/cache", binary: "/cache/teacode-daemon.exe", pwaDir: "/cache/pwa", reused: true };
    },
    fetchHealth: async () => (overrides.fetchHealthy === false ? null : HEALTH),
    sleep: async () => {},
    waitMs: { start: 0, serve: 0, link: 0 },
  });
  return { inst, events, builds };
}

const steps = (events: PeerInstallProgress[]) => events.map((e) => `${e.step}:${e.status}`);

let completed: InstallCompletion[] = [];
setInstallCompletionHandler((r) => {
  completed.push(r);
});
afterEach(() => {
  completed = [];
});

describe("ssh installer: command construction", () => {
  test("ssh and scp never prompt and time out connecting", () => {
    expect(sshArgv("coi-sim", "ver")).toEqual([
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-T",
      "coi-sim",
      "ver",
    ]);
    expect(scpArgv("u@host", "/a/pwa", "C:/x/teacode/pwa.new", true)).toEqual([
      "scp",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-q",
      "-r",
      "/a/pwa",
      "u@host:C:/x/teacode/pwa.new",
    ]);
  });

  test("targets are ssh aliases or user@host, never options", () => {
    for (const good of ["coi-sim", "simul@coi-sim", "box.tail1234.ts.net", "u_1@10.0.0.2"]) expect(validSshTarget(good)).toBe(true);
    for (const bad of ["-oProxyCommand=calc", "a b", "host;rm", "a|b", "", "x/../y", "$(id)", "h:22"]) {
      expect(validSshTarget(bad)).toBe(false);
    }
  });

  test("cmd: the probe chains with &, everything after is one encoded PowerShell command", () => {
    expect(PROBE_CMD).toContain(" & ");
    expect(PROBE_CMD).toContain("%OS%");
    const cmd = powershellCommand("Write-Output 'it''s'");
    // Nothing cmd.exe, PowerShell or sh would reinterpret.
    expect(cmd).toMatch(/^powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/);
    expect(decodePowershellCommand(cmd)).toContain("Write-Output 'it''s'");
    expect(decodePowershellCommand(cmd)).toContain("$ProgressPreference='SilentlyContinue'");
    expect(() => powershellCommand("x".repeat(4000))).toThrow();
  });

  test("PowerShell: probed by its version, then the same encoded commands", () => {
    expect(PROBE_POWERSHELL).toBe("$PSVersionTable.PSVersion.Major");
    const p = remotePlatform("windows", "AMD64", "powershell", "C:\\Users\\u\\AppData\\Local");
    expect(p).toMatchObject({
      target: "bun-windows-x64",
      installDir: "C:\\Users\\u\\AppData\\Local\\teacode",
      exe: "C:\\Users\\u\\AppData\\Local\\teacode\\teacode-daemon.exe",
      scpDir: "C:/Users/u/AppData/Local/teacode",
    });
    // In PowerShell `curl` is Invoke-WebRequest.
    expect(healthCommand(p, 4789)).toBe("curl.exe -s -m 5 http://127.0.0.1:4789/health");
    expect(selfCommandScript(p, ["mint-device", "--name", "Bob's laptop"])).toBe(
      "& 'C:\\Users\\u\\AppData\\Local\\teacode\\teacode-daemon.exe' 'mint-device' '--name' 'Bob''s laptop' | Out-String",
    );
  });

  test("POSIX: sh -c with single quotes escaped, ~/.local/share/teacode", () => {
    expect(posixCommand("echo 'hi'")).toBe(`sh -c 'echo '\\''hi'\\'''`);
    const p = remotePlatform("linux", "aarch64", "posix", "/home/u");
    expect(p).toMatchObject({
      target: "bun-linux-arm64",
      installDir: "/home/u/.local/share/teacode",
      exe: "/home/u/.local/share/teacode/teacode-daemon",
    });
    expect(healthCommand(p, 4789)).toBe("curl -s -m 5 http://127.0.0.1:4789/health");
    expect(selfCommandScript(p, ["serve-url"])).toBe("'/home/u/.local/share/teacode/teacode-daemon' 'serve-url'");
    expect(remotePlatform("darwin", "arm64", "posix", "/Users/u").target).toBe("bun-darwin-arm64");
    expect(() => remotePlatform("linux", "riscv64", "posix", "/home/u")).toThrow();
    expect(daemonTargetFor("win32", "arm64")).toBeNull();
  });

  test("stopping only ever kills the teacode-daemon at the install path", () => {
    const win = remotePlatform("windows", "AMD64", "cmd", "C:\\Users\\u\\AppData\\Local");
    const ps = stopScript(win, 4789);
    expect(ps).toContain("-LocalPort 4789 -State Listen");
    expect(ps).toContain("$proc.Path -ne $exe");
    expect(ps.match(/Stop-Process/g)).toHaveLength(1);
    expect(ps).toContain("Stop-Process -Id $proc.Id -Force");
    const linux = stopScript(remotePlatform("linux", "x86_64", "posix", "/home/u"), 4789);
    expect(linux).toContain('if [ "$path" = "$exe" ]; then kill "$pid"');
    expect(linux).not.toContain("kill -9");
  });

  test("autostart per OS: scheduled task (schtasks /sc onlogon fallback), systemd user unit + linger, LaunchAgent", () => {
    const win = autostartScript(remotePlatform("windows", "AMD64", "cmd", "C:\\L"));
    expect(win).toContain("New-ScheduledTaskTrigger -AtLogOn");
    expect(win).toContain("-ExecutionTimeLimit ([TimeSpan]::Zero)");
    expect(win).toContain("schtasks.exe /create /sc onlogon /tn 'teacode-daemon'");
    const linux = autostartScript(remotePlatform("linux", "x86_64", "posix", "/home/u"));
    expect(linux).toContain("ExecStart=/home/u/.local/share/teacode/teacode-daemon");
    expect(linux).toContain("systemctl --user enable teacode-daemon");
    expect(linux).toContain('loginctl enable-linger "$(id -un)"');
    expect(linux).toContain("echo nohup");
    const mac = autostartScript(remotePlatform("darwin", "arm64", "posix", "/Users/u"));
    expect(mac).toContain("<key>RunAtLoad</key><true/>");
    expect(mac).toContain(`cat > "$agents/dev.teacode.daemon.plist"`);
  });

  test("no script ever reboots, shuts down or logs off", () => {
    const platforms = [
      remotePlatform("windows", "AMD64", "cmd", "C:\\L"),
      remotePlatform("linux", "x86_64", "posix", "/home/u"),
      remotePlatform("darwin", "arm64", "posix", "/Users/u"),
    ];
    for (const p of platforms) {
      for (const s of [
        stopScript(p, 4789),
        prepareUploadScript(p),
        finishUploadScript(p, true),
        autostartScript(p),
        startScript(p, "task"),
        startScript(p, "systemd"),
        startScript(p, "nohup"),
      ]) {
        expect(s).not.toMatch(POWER_ACTIONS);
      }
    }
  });

  test("compiled-binary detection", () => {
    expect(isCompiledPath("B:/~BUN/root/teacode-daemon.exe")).toBe(true);
    expect(isCompiledPath("B:\\~BUN\\root\\index.js")).toBe(true);
    expect(isCompiledPath("/$bunfs/root/teacode-daemon")).toBe(true);
    expect(isCompiledPath("E:/Dev/teacode/packages/daemon/src/index.ts")).toBe(false);
  });
});

describe("ssh installer: the install", () => {
  test("fresh install over cmd: every step in order, then the completion hook", async () => {
    const remote = fakeRemote({ shell: "cmd" });
    const { inst, events, builds } = installer(remote);
    expect(inst.start({ target: "coi-sim" })).toEqual({ ok: true, target: "coi-sim" });
    const result = await inst.wait("coi-sim");
    expect(steps(events)).toEqual([
      "connect:running",
      "connect:done",
      "detect:running",
      "detect:done",
      "build:running",
      "build:done",
      "upload:running",
      "upload:done",
      "configure:running",
      "configure:done",
      "autostart:running",
      "autostart:done",
      "start:running",
      "start:done",
      "serve:running",
      "serve:done",
      "link:running",
      "link:done",
      "done:done",
    ]);
    expect(events.every((e) => e.target === "coi-sim")).toBe(true);
    expect(builds).toEqual(["bun-windows-x64"]);
    expect(result).toEqual({ url: URL_, token: TOKEN, identity: IDENTITY, target: "coi-sim" });
    expect(completed).toEqual([result!]);
    // cmd needed no second probe; nothing was stopped; binary and PWA went up as .new.
    expect(remote.scripts).not.toContain(PROBE_POWERSHELL);
    expect(remote.scripts.some((s) => s.includes("Stop-Process"))).toBe(false);
    const scps = remote.calls.filter((c) => c[0] === "scp").map((c) => c[c.length - 1]);
    expect(scps).toEqual([
      "coi-sim:C:/Users/u/AppData/Local/teacode/teacode-daemon.exe.new",
      "coi-sim:C:/Users/u/AppData/Local/teacode/pwa.new",
    ]);
    expect(remote.scripts.find((s) => s.includes("mint-device"))).toContain("'--name' 'laptop'");
    // A re-install replaces the remote's earlier record for this device.
    expect(remote.scripts.find((s) => s.includes("mint-device"))).toContain("'--peer-id' 'dev-laptop'");
    for (const s of remote.scripts) expect(s).not.toMatch(POWER_ACTIONS);
    expect(inst.isRunning("coi-sim")).toBe(false);
  });

  test("sandbox: true runs sandbox install there after the token; off by default", async () => {
    const without = fakeRemote({ shell: "cmd" });
    const a = installer(without);
    a.inst.start({ target: "coi-sim" });
    await a.inst.wait("coi-sim");
    expect(without.scripts.some((s) => s.includes("'sandbox'"))).toBe(false);

    const remote = fakeRemote({ shell: "cmd" });
    const { inst, events } = installer(remote);
    inst.start({ target: "coi-sim", sandbox: true });
    expect(await inst.wait("coi-sim")).not.toBeNull();
    const sandboxScripts = remote.scripts.filter((s) => s.includes("'sandbox'"));
    expect(sandboxScripts.map((s) => /'(status|install)'/.exec(s)![1])).toEqual(["status", "install"]);
    expect(remote.scripts.findIndex((s) => s.includes("'sandbox' 'install'"))).toBeGreaterThan(remote.scripts.findIndex((s) => s.includes("mint-device")));
    expect(events.some((e) => e.step === "configure" && e.message === "sandbox: The sandbox is installed.")).toBe(true);
  });

  test("sandbox: true on a remote whose SSH account isn't elevated skips with a note, and the install still completes", async () => {
    const remote = fakeRemote({ shell: "cmd", sandbox: { elevated: false } });
    const { inst, events } = installer(remote);
    inst.start({ target: "coi-sim", sandbox: true });
    expect(await inst.wait("coi-sim")).not.toBeNull();
    expect(remote.scripts.some((s) => s.includes("'sandbox' 'install'"))).toBe(false);
    const note = events.find((e) => e.status === "skipped" && e.message?.startsWith("sandbox:"));
    expect(note?.message).toContain("teacode-daemon sandbox install");
  });

  test("planRemoteSandbox: install, done, skip", () => {
    expect(planRemoteSandbox('{"platform":"win32","installed":false,"elevated":true}')).toEqual({ action: "install" });
    expect(planRemoteSandbox('{"platform":"linux","installed":false,"elevated":null}')).toEqual({ action: "install" });
    expect(planRemoteSandbox('{"platform":"win32","installed":true}').action).toBe("done");
    expect(planRemoteSandbox('{"platform":"win32","installed":false,"elevated":false}').action).toBe("skip");
    expect(planRemoteSandbox("'sandbox' is not recognized").action).toBe("skip");
  });

  test("PowerShell login shell is detected and treated as Windows", async () => {
    const remote = fakeRemote({ shell: "powershell" });
    const { inst, events } = installer(remote);
    inst.start({ target: "pc" });
    expect(await inst.wait("pc")).not.toBeNull();
    expect(events.find((e) => e.step === "connect" && e.status === "done")?.message).toBe("powershell shell");
    expect(remote.scripts.slice(0, 2)).toEqual([PROBE_CMD, PROBE_POWERSHELL]);
  });

  test("POSIX Linux: systemd unit, restarted through systemd", async () => {
    const remote = fakeRemote({ shell: "posix", os: "linux" });
    const { inst, events, builds } = installer(remote);
    inst.start({ target: "me@linuxbox" });
    expect(await inst.wait("me@linuxbox")).not.toBeNull();
    expect(builds).toEqual(["bun-linux-x64"]);
    expect(events.find((e) => e.step === "autostart")?.status).toBe("running");
    expect(events.find((e) => e.step === "autostart" && e.status === "done")?.message).toContain("lingering");
    expect(remote.scripts.some((s) => s.startsWith("sh -c ") && s.includes("systemctl --user restart"))).toBe(true);
    const scps = remote.calls.filter((c) => c[0] === "scp").map((c) => c[c.length - 1]);
    expect(scps[0]).toBe("me@linuxbox:/home/u/.local/share/teacode/teacode-daemon.new");
  });

  test("upgrade: stops exactly the running daemon before uploading, then starts the new one", async () => {
    const remote = fakeRemote({ shell: "cmd", running: true, runningVersion: "0.0.9" });
    const { inst, events } = installer(remote);
    inst.start({ target: "coi-sim", upgrade: true });
    expect(await inst.wait("coi-sim")).not.toBeNull();
    expect(events.find((e) => e.step === "detect" && e.status === "done")?.message).toContain("0.0.9 is running, upgrading");
    const stopAt = remote.calls.findIndex((c) => c[0] === "ssh" && decodePowershellCommand(c[c.length - 1]!).includes("Stop-Process"));
    const scpAt = remote.calls.findIndex((c) => c[0] === "scp");
    expect(stopAt).toBeGreaterThan(0);
    expect(scpAt).toBeGreaterThan(stopAt);
    expect(steps(events)).toContain("start:done");
  });

  test("without upgrade a running daemon is left alone: no build, stop, upload or restart", async () => {
    const remote = fakeRemote({ shell: "cmd", running: true, runningVersion: "0.0.9" });
    const { inst, events, builds } = installer(remote);
    inst.start({ target: "coi-sim" });
    expect(await inst.wait("coi-sim")).not.toBeNull();
    expect(builds).toEqual([]);
    expect(remote.calls.some((c) => c[0] === "scp")).toBe(false);
    expect(remote.scripts.some((s) => s.includes("Stop-Process") || s.includes("Start-ScheduledTask"))).toBe(false);
    expect(steps(events)).toEqual(
      expect.arrayContaining(["build:skipped", "upload:skipped", "start:skipped", "configure:done", "link:done"]),
    );
    expect(events.find((e) => e.step === "detect" && e.status === "done")?.message).toContain("upgrade to update it");
  });

  test("a failed step ends the install there and nothing is linked", async () => {
    const remote = fakeRemote({ shell: "cmd", scpFail: true });
    const { inst, events } = installer(remote);
    inst.start({ target: "coi-sim" });
    expect(await inst.wait("coi-sim")).toBeNull();
    const last = events[events.length - 1]!;
    expect(last).toMatchObject({ step: "upload", status: "failed" });
    expect(last.message).toContain("Connection closed");
    expect(steps(events)).not.toContain("configure:running");
    expect(completed).toEqual([]);
    expect(inst.isRunning("coi-sim")).toBe(false);
  });

  test("ssh that would prompt fails at connect", async () => {
    const remote = fakeRemote({ shell: "cmd", sshDown: true });
    const { inst, events } = installer(remote);
    inst.start({ target: "coi-sim" });
    expect(await inst.wait("coi-sim")).toBeNull();
    expect(events[events.length - 1]).toMatchObject({ step: "connect", status: "failed" });
    expect(events[events.length - 1]!.message).toContain("Permission denied");
  });

  test("never stops a program that isn't the installed teacode", async () => {
    const remote = fakeRemote({ shell: "cmd", running: true, stopSays: "other:C:\\tools\\bun.exe" });
    const { inst, events } = installer(remote);
    inst.start({ target: "coi-sim", upgrade: true });
    expect(await inst.wait("coi-sim")).toBeNull();
    expect(events[events.length - 1]).toMatchObject({ step: "upload", status: "failed" });
    expect(events[events.length - 1]!.message).toContain("bun.exe");
    expect(remote.calls.some((c) => c[0] === "scp")).toBe(false);
  });

  test("not served, or not reachable from here: fails at serve / link", async () => {
    const a = installer(fakeRemote({ shell: "cmd", serveUrl: null }));
    a.inst.start({ target: "h1" });
    expect(await a.inst.wait("h1")).toBeNull();
    expect(a.events[a.events.length - 1]).toMatchObject({ step: "serve", status: "failed" });

    const b = installer(fakeRemote({ shell: "cmd" }), { fetchHealthy: false });
    b.inst.start({ target: "h2" });
    expect(await b.inst.wait("h2")).toBeNull();
    expect(b.events[b.events.length - 1]).toMatchObject({ step: "link", status: "failed" });
    expect(completed).toEqual([]);
  });

  test("one install per target at a time; cancel stops it", async () => {
    let release!: () => void;
    const holdScp = new Promise<void>((r) => (release = r));
    const remote = fakeRemote({ shell: "cmd", holdScp });
    const { inst, events } = installer(remote);
    inst.start({ target: "coi-sim" });
    expect(() => inst.start({ target: "coi-sim" })).toThrow(/already being installed/);
    expect(() => inst.start({ target: "-oProxyCommand=x" })).toThrow();
    // Wait until it is uploading, then cancel.
    for (let i = 0; i < 100 && !remote.calls.some((c) => c[0] === "scp"); i++) await Bun.sleep(1);
    expect(inst.cancel("coi-sim")).toBe(true);
    release();
    expect(await inst.wait("coi-sim")).toBeNull();
    expect(events[events.length - 1]).toMatchObject({ status: "failed", message: "Cancelled" });
    expect(inst.cancel("coi-sim")).toBe(false);
    // A new install can start once it ended.
    expect(inst.start({ target: "coi-sim" }).ok).toBe(true);
    await inst.wait("coi-sim");
  });
});
