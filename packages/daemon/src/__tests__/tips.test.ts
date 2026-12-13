import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceTip, RpcErrorCodes, TIP_SNOOZE_MS, type DaemonEvent, type ModelInfo, type TipInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { TipService, TIP_DONE_LINGER_MS, type TipCandidate, type TipDetector, type TipRunner } from "../tips/tip-service.ts";
import { autostartDetector, claudeUpdateDetector, scheduledTaskEnabled, type Exec } from "../tips/detectors.ts";
import { shellQuote } from "../tips/command.ts";
import { mergeEndpointKeys, readSettings, settingsInfo, writeSettings } from "../storage/settings.ts";
import { METHOD_RULES } from "../auth/authorization.ts";
import { STATIC_SYSTEM_PROMPT } from "../context/system-prompt.ts";
import { NATIVE_AGENT_INSTRUCTIONS } from "../models/native/common.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

setDefaultTimeout(30_000);

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-tips-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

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

/** A detector raising the given tips (an `argv` run each). */
function raising(id: string, ...tips: { key: string; title: string; argv?: string[] }[]): TipDetector {
  return detector(id, () =>
    tips.map((t) => ({
      key: `${id}:${t.key}`,
      title: t.title,
      ...(t.argv ? { action: { label: "Go", command: t.argv.map(shellQuote).join(" ") }, run: { argv: t.argv } } : {}),
    })),
  );
}

describe("tips: the service", () => {
  test("detectors: a condition that holds raises a tip; one that's gone takes it away", async () => {
    let holds = true;
    const emitted: TipInfo[][] = [];
    const tips = service({ emitted });
    tips.setDetectors([
      detector("x", () => (holds ? [{ key: "x:one", title: "One?", action: { label: "Do", command: "do" }, run: { argv: ["do"] } }] : [])),
      // A key outside its detector's id is ignored.
      detector("y", () => [{ key: "x:stray", title: "Stray" }]),
      { id: "broken", detect: async () => { throw new Error("boom"); } },
    ]);
    await tips.refresh();
    expect(tips.list().map((t) => t.key)).toEqual(["x:one"]);
    // How it runs never leaves the daemon.
    expect(JSON.stringify(tips.list())).not.toContain('"run"');
    await tips.refresh();
    expect(tips.list()).toHaveLength(1);
    expect(emitted.length).toBe(1);
    holds = false;
    await tips.refresh();
    expect(tips.list()).toEqual([]);
    holds = true;
    await tips.refresh();
    // It shows in any session on this device, not in a linked one's.
    expect(deviceTip(tips.list(), "s9")?.key).toBe("x:one");
    expect(deviceTip(tips.list(), "@laptop/s1")).toBeNull();
    expect(deviceTip(tips.list(), null)).toBeNull();
  });

  test("Not now puts a key off; Don't show again mutes it for good; both survive a restart", async () => {
    let now = Date.parse("2026-12-09T10:00:00Z");
    const detectors = [raising("d", { key: "a", title: "A" }, { key: "b", title: "B" })];
    const tips = service({ now: () => now });
    tips.setDetectors(detectors);
    await tips.refresh();
    const [a, b] = tips.list();
    expect(tips.dismiss(a!.id)).toBe(true);
    expect(tips.dismiss(b!.id, true)).toBe(true);
    expect(tips.dismiss(b!.id)).toBe(false);
    expect(tips.list()).toEqual([]);
    await tips.refresh();
    expect(tips.list()).toEqual([]);

    const reopened = service({ now: () => now });
    reopened.setDetectors(detectors);
    await reopened.refresh();
    expect(reopened.list()).toEqual([]);
    now += TIP_SNOOZE_MS + 1;
    await reopened.refresh();
    expect(reopened.list().map((t) => t.key)).toEqual(["d:a"]);
  });

  test("accepting runs the action: a success shows a moment, a failure until closed", async () => {
    let now = Date.parse("2026-12-09T10:00:00Z");
    const ran: unknown[] = [];
    const tips = service({
      now: () => now,
      runner: async (run) => {
        ran.push(run);
        return run.argv[0] === "false" ? { exitCode: 3, output: "nope" } : { exitCode: 0, output: "fine" };
      },
    });
    tips.setDetectors([
      raising("d", { key: "good", title: "Good", argv: ["true"] }, { key: "bad", title: "Bad", argv: ["false"] }, { key: "info", title: "Info" }),
    ]);
    await tips.refresh();
    const id = (key: string) => tips.list().find((t) => t.key === `d:${key}`)!.id;
    const good = id("good");
    const bad = id("bad");
    expect(tips.accept(good).state).toBe("running");
    await tips.settled(good);
    expect(ran[0]).toEqual({ argv: ["true"] });
    expect(tips.list().find((t) => t.id === good)).toMatchObject({ state: "done", result: { ok: true, exitCode: 0, output: "fine" } });
    now += TIP_DONE_LINGER_MS;
    expect(tips.list().some((t) => t.id === good)).toBe(false);
    expect(() => tips.accept(good)).toThrow("gone");

    tips.accept(bad);
    await tips.settled(bad);
    expect(tips.list().find((t) => t.id === bad)).toMatchObject({ state: "failed", result: { ok: false, exitCode: 3 } });
    expect(tips.dismiss(bad)).toBe(true);
    expect(tips.list().some((t) => t.id === bad)).toBe(false);
    // A tip with nothing to run can't be accepted.
    expect(() => tips.accept(id("info"))).toThrow("nothing to run");
  });

  test("a run the daemon didn't live to finish comes back failed", async () => {
    const tips = service({ runner: () => new Promise(() => {}) });
    tips.setDetectors([raising("d", { key: "slow", title: "Slow", argv: ["sleep", "99"] })]);
    await tips.refresh();
    const id = tips.list()[0]!.id;
    tips.accept(id);
    expect(service().list().find((t) => t.id === id)?.state).toBe("failed");
  });

  test("tips agents left before `tc tip` was removed are forgotten", async () => {
    await writeFile(
      join(root, "tips.json"),
      JSON.stringify({
        tips: [
          { id: "agt1", key: "agent:x", source: "agent", title: "Sync?", sessionId: "s1", agent: "Claude", state: "open", createdAt: "2026-12-09T10:00:00Z", run: { shell: "echo sync" } },
          { id: "own1", key: "d:one", source: "teacode", title: "One?", state: "open", createdAt: "2026-12-09T10:00:01Z", run: { argv: ["do"] } },
          { id: "gone", key: "d:two", source: "teacode", title: "Two?", state: "dismissed", createdAt: "2026-12-09T10:00:02Z" },
        ],
        muted: ["agent:y"],
        snoozed: {},
      }),
    );
    const tips = service();
    expect(tips.list()).toEqual([{ id: "own1", key: "d:one", title: "One?", state: "open", createdAt: "2026-12-09T10:00:01Z" }]);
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
  test("argv is quoted for the card", () => {
    expect(["echo", "it's", "a b", "plain"].map(shellQuote).join(" ")).toBe("echo 'it'\\''s' 'a b' plain");
    expect(shellQuote("")).toBe("''");
  });

  test("agents aren't taught tips, and only the owner may act on one", () => {
    for (const doc of [STATIC_SYSTEM_PROMPT, NATIVE_AGENT_INSTRUCTIONS]) expect(doc).not.toContain("tc tip");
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

  function start(detectors: TipDetector[] = []): string {
    if (!engine) {
      const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
      const registry = new ModelRegistry({ enableAgyProbe: false });
      registry.registerModels([MODEL]);
      engine = new SessionEngine({ store, registry });
    }
    // Test detectors only: the built-in ones would probe this machine's servers and tasks.
    server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", pwa: null, tips: { detectors } });
    return server.start().url;
  }

  test("a detector's tip: accepting runs exactly its argv; a dismissal persists", async () => {
    const widget = join(root, "widget.txt");
    const detectors = [
      raising("w", { key: "widget", title: "Turn on the widget?", argv: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(widget)}, "on")`] }),
      raising("s", { key: "sync", title: "Also sync on start?", argv: [process.execPath, "-e", "0"] }),
    ];
    const url = start(detectors);
    const owner = await TestClient.connect(url, server!.access.getOwnerToken(), { name: "Desk" });
    clients.push(owner);
    await server!.tips.refresh();
    const shown = await owner.call<TipInfo[]>("tips.list", {});
    expect(shown.map((t) => t.key).sort()).toEqual(["s:sync", "w:widget"]);
    const id = shown.find((t) => t.key === "w:widget")!.id;
    expect(existsSync(widget)).toBe(false);

    const updated = owner.waitForEvent<Extract<DaemonEvent, { type: "tips.updated" }>>(
      (e) => e.type === "tips.updated" && e.tips.some((t) => t.id === id && t.state === "done"),
      15_000,
    );
    expect((await owner.call<TipInfo>("tip.accept", { tipId: id })).state).toBe("running");
    const done = (await updated).tips.find((t) => t.id === id)!;
    expect(done.result).toMatchObject({ ok: true, exitCode: 0 });
    expect((await readFile(widget, "utf8")).trim()).toBe("on");

    const syncId = shown.find((t) => t.key === "s:sync")!.id;
    expect(await owner.call("tip.dismiss", { tipId: syncId, forever: true })).toEqual({ ok: true });
    expect((await owner.call<TipInfo[]>("tips.list", {})).some((t) => t.key === "s:sync")).toBe(false);

    for (const c of clients.splice(0)) c.close();
    await server!.stop();
    start(detectors);
    await server!.tips.refresh();
    expect(server!.tips.list().some((t) => t.key === "s:sync")).toBe(false);
  });

  test("agents can't leave tips; guests can't see or run them", async () => {
    const url = start();
    const session = await engine!.createSession({ cwd: root });
    const res = await engine!.shells.runShell({
      sessionId: session.id,
      command: `tc tip "Turn on the widget?" --action Go -- 'echo on'`,
      yieldSeconds: 20,
      title: "tc tip",
      cwd: root,
    });
    expect(res.tool.exitCode).not.toBe(0);
    expect(res.outputForAgent).toContain("Unknown teacode tool: tip");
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
