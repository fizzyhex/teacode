import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceTip, RpcErrorCodes, sessionTips, TIP_SNOOZE_MS, type DaemonEvent, type ModelInfo, type TipInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { TipService, TIP_DONE_LINGER_MS, UNLESS_TIMEOUT_MS, type TipCandidate, type TipDetector, type TipRunner } from "../tips/tip-service.ts";
import { autostartDetector, claudeUpdateDetector, scheduledTaskEnabled, type Exec } from "../tips/detectors.ts";
import { shellQuote, tipCommandFromArgv } from "../tips/command.ts";
import { mergeEndpointKeys, readSettings, settingsInfo, writeSettings } from "../storage/settings.ts";
import { METHOD_RULES } from "../auth/authorization.ts";
import { STATIC_SYSTEM_PROMPT, TIP_HELP } from "../context/system-prompt.ts";
import { NATIVE_AGENT_INSTRUCTIONS } from "../models/native/common.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";

setDefaultTimeout(30_000);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-tips-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}

function service(opts: { now?: () => number; runner?: TipRunner; emitted?: TipInfo[][] } = {}): TipService {
  return new TipService({
    home: root,
    now: opts.now,
    runner: opts.runner ?? (async () => ({ exitCode: 0, output: "ok" })),
    emit: (tips) => opts.emitted?.push(tips),
  });
}

function detector(id: string, found: () => TipCandidate[]): TipDetector {
  return { id, detect: async () => found() };
}

describe("tips: the service", () => {
  test("an agent tip shows in its session only, and the same key updates it", () => {
    const emitted: TipInfo[][] = [];
    const tips = service({ emitted });
    const a = tips.addFromAgent({ sessionId: "s1", title: "Enable it?", action: { label: "Enable", command: "echo on" } });
    expect(a.ok).toBe(true);
    const again = tips.addFromAgent({ sessionId: "s1", title: "Enable it?", why: "Now with a reason", action: { label: "Enable", command: "echo on" } });
    expect(again.ok && again.tip.id).toBe(a.ok && a.tip.id);
    expect(tips.list()).toHaveLength(1);
    expect(tips.list()[0]!.why).toBe("Now with a reason");
    expect(emitted.length).toBe(2);
    // How it runs never leaves the daemon.
    expect(JSON.stringify(tips.list())).not.toContain('"run"');
    expect(sessionTips(tips.list(), "s1").map((t) => t.title)).toEqual(["Enable it?"]);
    expect(sessionTips(tips.list(), "s2")).toEqual([]);
    // A subagent's tip sits in its own tab.
    tips.addFromAgent({ sessionId: "s1", subagentId: "sub1", title: "From the subagent" });
    expect(sessionTips(tips.list(), "s1").map((t) => t.title)).toEqual(["Enable it?"]);
    expect(sessionTips(tips.list(), "s1", "sub1").map((t) => t.title)).toEqual(["From the subagent"]);
  });

  test("Not now puts a key off; Don't show again mutes it for good; both survive a restart", () => {
    let now = Date.parse("2026-12-09T10:00:00Z");
    const tips = service({ now: () => now });
    const a = tips.addFromAgent({ sessionId: "s1", title: "A", key: "a" });
    const b = tips.addFromAgent({ sessionId: "s1", title: "B", key: "b" });
    if (!a.ok || !b.ok) throw new Error("not added");
    expect(tips.dismiss(a.tip.id)).toBe(true);
    expect(tips.dismiss(b.tip.id, true)).toBe(true);
    expect(tips.list()).toEqual([]);
    expect(tips.get(b.tip.id)?.muted).toBe(true);

    const reopened = service({ now: () => now });
    expect(reopened.addFromAgent({ sessionId: "s1", title: "A", key: "a" })).toMatchObject({ ok: false, reason: "snoozed" });
    expect(reopened.addFromAgent({ sessionId: "s2", title: "B", key: "b" })).toMatchObject({ ok: false, reason: "muted" });
    now += TIP_SNOOZE_MS + 1;
    expect(reopened.addFromAgent({ sessionId: "s1", title: "A", key: "a" }).ok).toBe(true);
    expect(reopened.addFromAgent({ sessionId: "s1", title: "B", key: "b" }).ok).toBe(false);
  });

  test("accepting runs the action: an agent's success stays as a note, a failure until closed", async () => {
    let now = Date.parse("2026-12-09T10:00:00Z");
    const ran: unknown[] = [];
    const tips = service({
      now: () => now,
      runner: async (run) => {
        ran.push(run);
        return "shell" in run && run.shell === "false" ? { exitCode: 3, output: "nope" } : { exitCode: 0, output: "fine" };
      },
    });
    const good = tips.addFromAgent({ sessionId: "s1", title: "Good", action: { label: "Go", command: "true" }, cwd: root });
    const bad = tips.addFromAgent({ sessionId: "s1", title: "Bad", action: { label: "Go", command: "false" } });
    if (!good.ok || !bad.ok) throw new Error("not added");
    expect(tips.accept(good.tip.id).state).toBe("running");
    await tips.settled(good.tip.id);
    expect(ran[0]).toEqual({ shell: "true", cwd: root });
    expect(tips.get(good.tip.id)).toMatchObject({ state: "done", result: { ok: true, exitCode: 0, output: "fine" } });
    expect(tips.list().some((t) => t.id === good.tip.id)).toBe(true);
    now += TIP_DONE_LINGER_MS;
    // Its transcript keeps a one-line note where the agent left it.
    expect(tips.list().find((t) => t.id === good.tip.id)?.state).toBe("done");
    expect(tips.dismiss(good.tip.id)).toBe(true);
    expect(tips.list().some((t) => t.id === good.tip.id)).toBe(false);

    tips.accept(bad.tip.id);
    await tips.settled(bad.tip.id);
    expect(tips.list().find((t) => t.id === bad.tip.id)).toMatchObject({ state: "failed", result: { ok: false, exitCode: 3 } });
    expect(tips.dismiss(bad.tip.id)).toBe(true);
    expect(tips.list()).toEqual([]);
    // The outcome is still there for the agent.
    expect(tips.get(bad.tip.id)?.state).toBe("failed");
    // A tip with nothing to run can't be accepted.
    const info = tips.addFromAgent({ sessionId: "s1", title: "Just so you know" });
    expect(() => tips.accept(info.ok ? info.tip.id : "")).toThrow("nothing to run");
  });

  test("a run the daemon didn't live to finish comes back failed", () => {
    const tips = service({ runner: () => new Promise(() => {}) });
    const t = tips.addFromAgent({ sessionId: "s1", title: "Slow", action: { label: "Go", command: "sleep 99" } });
    if (!t.ok) throw new Error("not added");
    tips.accept(t.tip.id);
    expect(service().get(t.tip.id)?.state).toBe("failed");
  });

  test("detectors: a condition that holds raises a tip; one that's gone takes it away", async () => {
    let holds = true;
    const tips = service();
    tips.setDetectors([
      detector("x", () => (holds ? [{ key: "x:one", title: "One?", action: { label: "Do", command: "do" }, run: { argv: ["do"] } }] : [])),
      { id: "broken", detect: async () => { throw new Error("boom"); } },
    ]);
    await tips.refresh();
    expect(tips.list().map((t) => [t.source, t.key, t.sessionId])).toEqual([["teacode", "x:one", undefined]]);
    await tips.refresh();
    expect(tips.list()).toHaveLength(1);
    holds = false;
    await tips.refresh();
    expect(tips.list()).toEqual([]);
    // A device-wide tip shows in any session on this device, not in a linked one's.
    expect(deviceTip(tips.list(), "@laptop/s1")).toBeNull();
    holds = true;
    await tips.refresh();
    tips.addFromAgent({ sessionId: "s1", title: "Mine" });
    expect(deviceTip(tips.list(), "s9")?.key).toBe("x:one");
    // ...but it waits while the session has an agent tip open.
    expect(deviceTip(tips.list(), "s1")).toBeNull();
    expect(deviceTip(tips.list(), null)).toBeNull();
    // Don't show again: never raised again.
    tips.dismiss(tips.list().find((t) => t.key === "x:one")!.id, true);
    await tips.refresh();
    expect(tips.list().some((t) => t.key === "x:one")).toBe(false);
  });

  test("--unless: a tip whose check passes no longer applies and goes; one still waiting on the user only", async () => {
    const holding = new Set<string>();
    const ran: unknown[] = [];
    const tips = service({
      runner: async (run) => {
        ran.push(run);
        if (!("shell" in run)) return { exitCode: 1, output: "" };
        if (run.shell === "throws") throw new Error("no shell");
        if (run.shell === "go") return new Promise(() => {});
        return { exitCode: holding.has(run.shell) ? 0 : 1, output: "" };
      },
    });
    const a = tips.addFromAgent({ sessionId: "s1", title: "A", unless: "check-a", cwd: root });
    const b = tips.addFromAgent({ sessionId: "s1", title: "B", unless: "check-b", action: { label: "Go", command: "go" } });
    const c = tips.addFromAgent({ sessionId: "s1", title: "C", unless: "throws" });
    const plain = tips.addFromAgent({ sessionId: "s1", title: "Plain" });
    if (!a.ok || !b.ok || !c.ok || !plain.ok) throw new Error("not added");
    // The check never leaves the daemon.
    expect(JSON.stringify(tips.list())).not.toContain("check-a");

    await tips.refresh();
    expect(tips.list()).toHaveLength(4);
    // Run like the action: in the session's folder, cut short after a few seconds.
    expect(ran).toContainEqual({ shell: "check-a", cwd: root, timeoutMs: UNLESS_TIMEOUT_MS });

    holding.add("check-a");
    holding.add("check-b");
    // B is being run: the user's choice stands.
    tips.accept(b.tip.id);
    await tips.refresh();
    expect(tips.list().map((t) => t.title).sort()).toEqual(["B", "C", "Plain"]);
    expect(tips.get(a.tip.id)).toBeNull();

    // Already true: the API asks first (see the end-to-end test); the service just says so.
    expect(await tips.unlessHolds("check-a")).toBe(true);
    expect(await tips.unlessHolds("throws")).toBe(false);
  });

  test("an agent can't flood a session", () => {
    const tips = service();
    for (let i = 0; i < 5; i++) expect(tips.addFromAgent({ sessionId: "s1", title: `T${i}` }).ok).toBe(true);
    expect(tips.addFromAgent({ sessionId: "s1", title: "T5" })).toMatchObject({ ok: false, reason: "limit" });
    expect(tips.addFromAgent({ sessionId: "s2", title: "T5" }).ok).toBe(true);
  });
});

describe("tips: autostart detector", () => {
  const strata = {
    name: "strata",
    baseUrl: "http://127.0.0.1:8080/v1",
    autostart: { kind: "scheduled-task" as const, name: "\\strata-gsq" },
  };
  const taskXml = (enabled: boolean) =>
    `<?xml version="1.0" encoding="UTF-16"?>\n<Task version="1.2"><Settings><StartWhenAvailable>true</StartWhenAvailable>${
      enabled ? "" : "<Enabled>false</Enabled>"
    }</Settings><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers></Task>`;
  const execFor = (xml: string | null): Exec => async (argv) => {
    expect(argv.slice(0, 4)).toEqual(["schtasks", "/Query", "/TN", "\\strata-gsq"]);
    return xml === null ? { exitCode: 1, stdout: new Uint8Array() } : { exitCode: 0, stdout: new TextEncoder().encode(xml) };
  };

  test("reads a task's own Enabled, not its triggers'", () => {
    expect(scheduledTaskEnabled(taskXml(true))).toBe(true);
    expect(scheduledTaskEnabled(taskXml(false))).toBe(false);
    expect(scheduledTaskEnabled("ERROR")).toBeNull();
  });

  test("reachable + disabled task: one tip whose command is exactly what it runs", async () => {
    const d = autostartDetector({ endpoints: () => [strata], reachable: async () => true, exec: execFor(taskXml(false)), platform: "win32" });
    const [tip, ...rest] = await d.detect();
    expect(rest).toEqual([]);
    expect(tip).toMatchObject({
      key: "autostart:strata",
      title: "Start strata when you sign in?",
      why: "It's answering at 127.0.0.1:8080, but nothing starts it after a restart.",
      action: { label: "Start at sign-in", command: "schtasks /Change /TN \\strata-gsq /ENABLE" },
      run: { argv: ["schtasks", "/Change", "/TN", "\\strata-gsq", "/ENABLE"] },
    });
  });

  test("no tip when enabled, unreachable, missing, unconfigured or on another platform", async () => {
    const cases = [
      autostartDetector({ endpoints: () => [strata], reachable: async () => true, exec: execFor(taskXml(true)), platform: "win32" }),
      autostartDetector({ endpoints: () => [strata], reachable: async () => false, exec: execFor(taskXml(false)), platform: "win32" }),
      autostartDetector({ endpoints: () => [strata], reachable: async () => true, exec: execFor(null), platform: "win32" }),
      autostartDetector({ endpoints: () => [{ name: "plain", baseUrl: strata.baseUrl }], reachable: async () => true, platform: "win32" }),
      autostartDetector({ endpoints: () => [strata], reachable: async () => true, exec: execFor(taskXml(false)), platform: "linux" }),
    ];
    for (const d of cases) expect(await d.detect()).toEqual([]);
  });

  test("systemd user units", async () => {
    const d = autostartDetector({
      endpoints: () => [{ name: "llama", baseUrl: "http://127.0.0.1:8081/v1", autostart: { kind: "systemd-user", name: "llama.service" } }],
      reachable: async () => true,
      exec: async () => ({ exitCode: 1, stdout: new TextEncoder().encode("disabled\n") }),
      platform: "linux",
    });
    expect((await d.detect())[0]?.action?.command).toBe("systemctl --user enable llama.service");
  });

  test("settings.json keeps an endpoint's autostart across edits that don't mention it", () => {
    writeSettings(root, { endpoints: [strata] });
    expect(readSettings(root).endpoints[0]!.autostart).toEqual(strata.autostart);
    const kept = mergeEndpointKeys(readSettings(root).endpoints, [{ name: "strata", baseUrl: "http://127.0.0.1:9090/v1" }]);
    expect(kept[0]).toEqual({ name: "strata", baseUrl: "http://127.0.0.1:9090/v1", autostart: strata.autostart });
    expect(mergeEndpointKeys(kept, [{ name: "strata", baseUrl: strata.baseUrl, autostart: null }])[0]!.autostart).toBeUndefined();
    expect(settingsInfo(readSettings(root)).endpoints[0]).toEqual({
      name: "strata",
      baseUrl: strata.baseUrl,
      hasApiKey: false,
      autostart: strata.autostart,
    });
  });
});

describe("tips: claude-update detector", () => {
  const need = { binaryPath: "C:/bin/claude.exe", version: "2.1.290", min: "2.1.302", reason: "Claude Code 2.1.290 is older than 2.1.302. Update it (claude update)." };

  test("too old for what Auto review asks: offers `claude update` with the copy teacode drives", async () => {
    const d = claudeUpdateDetector({ need: () => need, readVersion: async () => "2.1.290" });
    const [tip] = await d.detect();
    expect(tip?.key).toBe("claude-update:2.1.302");
    expect(tip?.action?.command).toBe("claude update");
    expect(tip?.run).toEqual({ argv: ["C:/bin/claude.exe", "update"] });
    expect(tip?.why).toContain("teacode's reviewer");
    expect(tip?.why).not.toContain("(claude update)");
  });

  test("nothing needed, or already updated elsewhere: no tip, and teacode re-detects the install", async () => {
    expect(await claudeUpdateDetector({ need: () => null }).detect()).toEqual([]);
    let redetected = 0;
    const d = claudeUpdateDetector({ need: () => need, readVersion: async () => "2.1.339", redetect: () => redetected++ });
    expect(await d.detect()).toEqual([]);
    expect(redetected).toBe(1);
  });
});

describe("tips: commands as shown", () => {
  test("one argument is the command as written; several are quoted and joined", () => {
    expect(tipCommandFromArgv(["systemctl --user enable x && echo ok"])).toBe("systemctl --user enable x && echo ok");
    expect(tipCommandFromArgv(["echo", "it's", "a b", "plain"])).toBe("echo 'it'\\''s' 'a b' plain");
    expect(shellQuote("")).toBe("''");
  });

  test("how it is taught, and who may act on one", () => {
    expect(TIP_HELP).toStartWith('Usage: tc tip "<title>"');
    for (const doc of [STATIC_SYSTEM_PROMPT, NATIVE_AGENT_INSTRUCTIONS]) expect(doc).toContain("`tc tip \"<title>\"");
    expect(METHOD_RULES["tips.list"]).toEqual({ kind: "owner" });
    expect(METHOD_RULES["tip.accept"]).toEqual({ kind: "owner" });
    expect(METHOD_RULES["tip.dismiss"]).toEqual({ kind: "owner" });
  });
});

const MODEL: ModelInfo = {
  id: "claude-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Claude Test",
  agentAlias: "Claude",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

describe("tips: end to end with a daemon", () => {
  let engine: SessionEngine | null = null;
  let server: DaemonRpcServer | null = null;
  const clients: TestClient[] = [];

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    if (server) await server.stop();
    server = null;
    await engine?.shutdown();
    engine = null;
  });

  function start(): string {
    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    const registry = new ModelRegistry({ enableAgyProbe: false });
    registry.registerModels([MODEL]);
    engine = new SessionEngine({ store, registry });
    // No built-in detectors: they would probe this machine's servers and tasks.
    server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", pwa: null, tips: { detectors: [] } });
    return server.start().url;
  }

  test("an agent leaves a tip; accepting runs exactly its command; a dismissal persists", async () => {
    const url = start();
    const owner = await TestClient.connect(url, server!.access.getOwnerToken(), { name: "Desk" });
    clients.push(owner);
    const session = await engine!.createSession({ cwd: root });
    const run = (command: string) =>
      engine!.shells.runShell({ sessionId: session.id, command, yieldSeconds: 20, title: "tc tip", cwd: root });

    // An agent finishing a setup leaves the decision instead of acting.
    const created = await run(`tc tip "Turn on the widget?" --why "It's set up but off." --action "Turn on" -- 'echo on > widget.txt'`);
    expect(created.tool.exitCode).toBe(0);
    expect(created.outputForAgent).toContain("is waiting for the user. Its command runs only if they accept.");
    const id = /tip-([a-z0-9]+)/.exec(created.outputForAgent)![1]!;
    const shown = await owner.call<TipInfo[]>("tips.list", {});
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      id,
      source: "agent",
      sessionId: session.id,
      title: "Turn on the widget?",
      why: "It's set up but off.",
      action: { label: "Turn on", command: "echo on > widget.txt" },
      state: "open",
    });
    // Nothing ran yet.
    expect(existsSync(join(root, "widget.txt"))).toBe(false);
    expect((await run(`tc tip --status ${id}`)).outputForAgent).toContain(`tip-${id} is waiting for the user.`);

    // Accept: the command runs in the session's folder, the outcome comes back as an update.
    const updated = owner.waitForEvent<Extract<DaemonEvent, { type: "tips.updated" }>>(
      (e) => e.type === "tips.updated" && e.tips.some((t) => t.id === id && t.state === "done"),
      15_000,
    );
    expect((await owner.call<TipInfo>("tip.accept", { tipId: id })).state).toBe("running");
    const done = (await updated).tips.find((t) => t.id === id)!;
    expect(done.result).toMatchObject({ ok: true, exitCode: 0 });
    expect((await readFile(join(root, "widget.txt"), "utf8")).trim()).toBe("on");
    expect((await run(`tc tip --status ${id}`)).outputForAgent).toContain("the command succeeded");

    // Another tip, dismissed for good: gone now and after a restart, and the agent can't raise it again.
    const second = await run(`tc tip "Also sync on start?" --key sync --action Sync -- 'echo sync'`);
    const secondId = /tip-([a-z0-9]+)/.exec(second.outputForAgent)![1]!;
    expect(await owner.call("tip.dismiss", { tipId: secondId, forever: true })).toEqual({ ok: true });
    expect((await owner.call<TipInfo[]>("tips.list", {})).some((t) => t.id === secondId)).toBe(false);
    expect((await run(`tc tip --status ${secondId}`)).outputForAgent).toContain("doesn't want to see it again");

    for (const c of clients.splice(0)) c.close();
    await server!.stop();
    server = new DaemonRpcServer(engine!, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", pwa: null, tips: { detectors: [] } });
    const url2 = server.start().url;
    const owner2 = await TestClient.connect(url2, server.access.getOwnerToken(), { name: "Desk" });
    clients.push(owner2);
    expect((await owner2.call<TipInfo[]>("tips.list", {})).some((t) => t.id === secondId)).toBe(false);
    const again = await engine!.shells.runShell({
      sessionId: session.id,
      command: `tc tip "Also sync on start?" --key sync --action Sync -- 'echo sync'`,
      yieldSeconds: 20,
      title: "tc tip",
      cwd: root,
    });
    expect(again.outputForAgent).toContain("chose not to see this tip again");
    // The accepted one stays as a note in its transcript.
    expect((await owner2.call<TipInfo[]>("tips.list", {})).map((t) => [t.id, t.state])).toEqual([[id, "done"]]);
  });

  test("--unless: checked first, then now and then; once it passes the tip is gone", async () => {
    start();
    const session = await engine!.createSession({ cwd: root });
    const run = (command: string) =>
      engine!.shells.runShell({ sessionId: session.id, command, yieldSeconds: 20, title: "tc tip", cwd: root });

    // Already true: nothing to leave the user.
    const already = await run(`tc tip "Install it?" --unless "true" --action Install -- 'echo install'`);
    expect(already.outputForAgent).toContain("Not added: its --unless check already passes.");
    expect(server!.tips.list()).toEqual([]);

    // Checked in the session's folder, without the agent's credentials.
    const created = await run(
      `tc tip "Create marker?" --unless 'test -f marker.txt && test -z "$TEACODE_DAEMON_TOKEN"' --action Create -- 'touch marker.txt'`,
    );
    expect(created.outputForAgent).toContain("is waiting for the user.");
    const id = /tip-([a-z0-9]+)/.exec(created.outputForAgent)![1]!;
    await server!.tips.refresh();
    expect(server!.tips.list().map((t) => t.id)).toEqual([id]);

    // Done another way: the next check takes the tip away.
    await Bun.write(join(root, "marker.txt"), "");
    await server!.tips.refresh();
    expect(server!.tips.list()).toEqual([]);
  });

  test("bad input is refused before the user sees anything; guests can't see or run tips", async () => {
    const url = start();
    const session = await engine!.createSession({ cwd: root });
    const bad = await engine!.shells.runShell({
      sessionId: session.id,
      command: `tc tip "" --action Go`,
      yieldSeconds: 20,
      title: "tc tip",
      cwd: root,
    });
    expect(bad.tool.exitCode).not.toBe(0);
    expect(server!.tips.list()).toEqual([]);

    const owner = await TestClient.connect(url, server!.access.getOwnerToken(), { name: "Desk" });
    clients.push(owner);
    const { token } = await owner.call<{ token: string }>("invite.create", { sessionId: session.id, level: "drive" });
    const guest = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
    clients.push(guest);
    expect(await rpcErrorCode(guest.call("tips.list", {}))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(guest.call("tip.accept", { tipId: "abcd" }))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(guest.call("tip.dismiss", { tipId: "abcd" }))).toBe(RpcErrorCodes.forbidden);
  });
});
