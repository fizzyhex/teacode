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

  test("an open tip follows its detector: a renamed server or moved task rewrites the card and its command", async () => {
    let name = "strata";
    let task = "strata-gsq";
    const ran: string[][] = [];
    const tips = service({
      runner: async (run) => {
        ran.push(run.argv);
        return { exitCode: 0, output: "ok" };
      },
    });
    tips.setDetectors([detector("d", () => [{ key: "d:srv", title: `Start ${name}?`, action: { label: "Go", command: `enable ${task}` }, run: { argv: ["enable", task] } }])]);
    await tips.refresh();
    const id = tips.list()[0]!.id;
    name = "Qwen4";
    task = "qwen4-server";
    await tips.refresh();
    expect(tips.list().map((t) => [t.id, t.title])).toEqual([[id, "Start Qwen4?"]]);
    tips.accept(id);
    await tips.settled(id);
    expect(ran).toEqual([["enable", "qwen4-server"]]);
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
    id: "strata",
    name: "Strata",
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
  /** Only the owner's endpoints (no built-in servers). */
  const endpointsOnly = (deps: Parameters<typeof autostartDetector>[0]) => autostartDetector({ localServers: [], ...deps });

  test("reads a task's own Enabled, not its triggers'", () => {
    expect(scheduledTaskEnabled(taskXml(true))).toBe(true);
    expect(scheduledTaskEnabled(taskXml(false))).toBe(false);
    expect(scheduledTaskEnabled("ERROR")).toBeNull();
  });

  test("reachable + disabled task: one tip, titled with the endpoint's name, whose command is exactly what it runs", async () => {
    const d = endpointsOnly({ endpoints: () => [strata], reachable: async () => true, exec: execFor(taskXml(false)), platform: "win32" });
    const [tip, ...rest] = await d.detect();
    expect(rest).toEqual([]);
    expect(tip).toMatchObject({
      key: "autostart:strata",
      title: "Start Strata when you sign in?",
      why: "It's answering at 127.0.0.1:8080, but nothing starts it after a restart.",
      action: { label: "Start at sign-in", command: "schtasks /Change /TN \\strata-gsq /ENABLE" },
      run: { argv: ["schtasks", "/Change", "/TN", "\\strata-gsq", "/ENABLE"] },
    });
  });

  test("no tip when enabled, unreachable, missing, unconfigured or on another platform", async () => {
    const cases = [
      endpointsOnly({ endpoints: () => [strata], reachable: async () => true, exec: execFor(taskXml(true)), platform: "win32" }),
      endpointsOnly({ endpoints: () => [strata], reachable: async () => false, exec: execFor(taskXml(false)), platform: "win32" }),
      endpointsOnly({ endpoints: () => [strata], reachable: async () => true, exec: execFor(null), platform: "win32" }),
      endpointsOnly({ endpoints: () => [{ id: "plain", name: "plain", baseUrl: strata.baseUrl }], reachable: async () => true, platform: "win32" }),
      endpointsOnly({ endpoints: () => [strata], reachable: async () => true, exec: execFor(taskXml(false)), platform: "linux" }),
    ];
    for (const d of cases) expect(await d.detect()).toEqual([]);
  });

  test("systemd user units", async () => {
    const d = endpointsOnly({
      endpoints: () => [{ id: "llama", name: "llama", baseUrl: "http://127.0.0.1:8081/v1", autostart: { kind: "systemd-user", name: "llama.service" } }],
      reachable: async () => true,
      exec: async () => ({ exitCode: 1, stdout: new TextEncoder().encode("disabled\n") }),
      platform: "linux",
    });
    expect((await d.detect())[0]?.action?.command).toBe("systemctl --user enable llama.service");
  });

  const APPDATA = "C:\\Users\\me\\AppData\\Roaming";
  const STARTUP = join(APPDATA, "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  const APPROVED = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved";
  const RUN = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
  const regOut = (key: string, values: Array<[string, string, string]>) =>
    new TextEncoder().encode(`\r\n${key}\r\n${values.map(([n, t, d]) => `    ${n}    ${t}    ${d}`).join("\r\n")}\r\n\r\n`);
  /** A fake `reg query`: the Run values and Task Manager's StartupApproved entries. */
  const regExec = (opts: { run?: Array<[string, string]>; approved?: Record<string, string> }): { exec: Exec; calls: string[][] } => {
    const calls: string[][] = [];
    const exec: Exec = async (argv) => {
      calls.push(argv);
      if (argv[0] !== "reg" || argv[1] !== "query") return { exitCode: null, stdout: new Uint8Array() };
      const [, , key, flag, name] = argv;
      if (key === RUN) {
        const rows = (opts.run ?? []).filter(([n]) => flag !== "/v" || n === name);
        if (rows.length === 0) return { exitCode: 1, stdout: new Uint8Array() };
        return { exitCode: 0, stdout: regOut(RUN, rows.map(([n, d]) => [n, "REG_SZ", d])) };
      }
      const data = opts.approved?.[name!];
      return data === undefined
        ? { exitCode: 1, stdout: new Uint8Array() }
        : { exitCode: 0, stdout: regOut(key!, [[name!, "REG_BINARY", data]]) };
    };
    return { exec, calls };
  };
  const OFF = "030000000A7FE8E7F5DADB01";
  const ON = "020000000000000000000000";
  const ollamaLnk = join(STARTUP, "Ollama.lnk");

  test("built-in Ollama on Windows: its Startup shortcut, disabled in Task Manager", async () => {
    const reached: string[] = [];
    const d = autostartDetector({
      endpoints: () => [],
      reachable: async (s) => {
        reached.push(s.baseUrl);
        return s.id === "ollama";
      },
      ...regExec({ approved: { "Ollama.lnk": OFF } }),
      exists: (p) => p === ollamaLnk,
      env: { APPDATA },
      platform: "win32",
    });
    const tips = await d.detect();
    expect(tips).toHaveLength(1);
    expect(tips[0]).toMatchObject({
      key: "autostart:ollama",
      title: "Start Ollama when you sign in?",
      why: "It's answering at 127.0.0.1:11434, but nothing starts it after a restart.",
      run: { argv: ["reg", "add", `${APPROVED}\\StartupFolder`, "/v", "Ollama.lnk", "/t", "REG_BINARY", "/d", ON, "/f"] },
    });
    // Only Ollama had something to check.
    expect(reached).toEqual(["http://127.0.0.1:11434/v1"]);
  });

  test("built-in Ollama: no tip when its shortcut is on, missing, it isn't answering, or off Windows", async () => {
    const base = { endpoints: () => [], env: { APPDATA }, platform: "win32" };
    const cases = [
      // Enabled in Task Manager, or never touched there.
      autostartDetector({ ...base, reachable: async () => true, ...regExec({ approved: { "Ollama.lnk": ON } }), exists: (p) => p === ollamaLnk }),
      autostartDetector({ ...base, reachable: async () => true, ...regExec({}), exists: (p) => p === ollamaLnk }),
      // No shortcut (not installed, or the user deleted it): nothing teacode would turn on.
      autostartDetector({ ...base, reachable: async () => true, ...regExec({ approved: { "Ollama.lnk": OFF } }), exists: () => false }),
      autostartDetector({ ...base, reachable: async () => false, ...regExec({ approved: { "Ollama.lnk": OFF } }), exists: (p) => p === ollamaLnk }),
      autostartDetector({
        ...base,
        platform: "darwin",
        reachable: async () => true,
        ...regExec({ approved: { "Ollama.lnk": OFF } }),
        exists: () => true,
      }),
      // An endpoint the owner gave the id "ollama" replaces the built-in server.
      autostartDetector({
        ...base,
        endpoints: () => [{ id: "ollama", name: "Box Ollama", baseUrl: "http://10.0.0.2:11434/v1" }],
        reachable: async () => true,
        ...regExec({ approved: { "Ollama.lnk": OFF } }),
        exists: (p) => p === ollamaLnk,
      }),
    ];
    for (const d of cases) expect(await d.detect()).toEqual([]);
  });

  test("built-in LM Studio on Windows: its login item (a Run value), disabled in Task Manager", async () => {
    const lms = `"C:\\Users\\me\\AppData\\Local\\Programs\\LM Studio\\LM Studio.exe" --run-as-service`;
    const run: Array<[string, string]> = [
      ["OneDrive", `"C:\\Program Files\\Microsoft OneDrive\\OneDrive.exe" /background`],
      ["electron.app.LM Studio", lms],
    ];
    const d = autostartDetector({
      endpoints: () => [],
      reachable: async (s) => s.id === "lmstudio",
      ...regExec({ run, approved: { "electron.app.LM Studio": OFF } }),
      exists: () => false,
      env: { APPDATA },
      platform: "win32",
    });
    expect(await d.detect()).toMatchObject([
      {
        key: "autostart:lmstudio",
        title: "Start LM Studio when you sign in?",
        run: { argv: ["reg", "add", `${APPROVED}\\Run`, "/v", "electron.app.LM Studio", "/t", "REG_BINARY", "/d", ON, "/f"] },
      },
    ]);
    // "Run LLM server on login" off (no Run value), or on: no tip.
    for (const opts of [{ run: run.slice(0, 1) }, { run, approved: { "electron.app.LM Studio": ON } }]) {
      const quiet = autostartDetector({ endpoints: () => [], reachable: async () => true, ...regExec(opts), exists: () => false, env: { APPDATA }, platform: "win32" });
      expect(await quiet.detect()).toEqual([]);
    }
  });

  test("an endpoint can name a Startup shortcut or Run value too", async () => {
    const d = endpointsOnly({
      endpoints: () => [
        { id: "box", name: "Box", baseUrl: "http://127.0.0.1:9000/v1", autostart: { kind: "startup-shortcut", name: "box.lnk" } },
        { id: "bad", name: "Bad", baseUrl: "http://127.0.0.1:9001/v1", autostart: { kind: "startup-shortcut", name: "..\\evil.lnk" } },
        { id: "run", name: "Runner", baseUrl: "http://127.0.0.1:9002/v1", autostart: { kind: "run-key", name: "runner" } },
      ],
      reachable: async () => true,
      ...regExec({ run: [["runner", "C:\\runner.exe"]], approved: { "box.lnk": "07000000", runner: OFF } }),
      exists: () => true,
      env: { APPDATA },
      platform: "win32",
    });
    expect((await d.detect()).map((t) => [t.key, t.title])).toEqual([
      ["autostart:box", "Start Box when you sign in?"],
      ["autostart:run", "Start Runner when you sign in?"],
    ]);
  });

  test("of two servers that share the GPU, only one is offered a start at sign-in", async () => {
    const launch = { start: ["start"], stop: ["stop"], shares: "gpu" };
    const detect = (other: string) =>
      endpointsOnly({
        endpoints: () => [
          { id: "one", name: "One", baseUrl: "http://127.0.0.1:9000/v1", autostart: { kind: "run-key", name: "one" }, launch },
          { id: "two", name: "Two", baseUrl: "http://127.0.0.1:9001/v1", autostart: { kind: "run-key", name: "two" }, launch },
        ],
        reachable: async (s) => s.id === "one",
        ...regExec({ run: [["one", "C:\\one.exe"], ["two", "C:\\two.exe"]], approved: { one: OFF, two: other } }),
        exists: () => true,
        env: { APPDATA },
        platform: "win32",
      }).detect();
    expect((await detect(OFF)).map((t) => t.key)).toEqual(["autostart:one"]);
    expect(await detect(ON)).toEqual([]);
  });

  test("settings.json keeps an endpoint's autostart across edits that don't mention it", () => {
    writeSettings(root, { endpoints: [strata] });
    expect(readSettings(root).endpoints[0]!.autostart).toEqual(strata.autostart);
    const kept = mergeEndpointKeys(readSettings(root).endpoints, [{ id: "strata", name: "Strata", baseUrl: "http://127.0.0.1:9090/v1" }]);
    expect(kept[0]).toEqual({ id: "strata", name: "Strata", baseUrl: "http://127.0.0.1:9090/v1", autostart: strata.autostart });
    expect(mergeEndpointKeys(kept, [{ id: "strata", name: "Strata", baseUrl: strata.baseUrl, autostart: null }])[0]!.autostart).toBeUndefined();
    // Renaming keeps it (and the key): they go with the id.
    const renamed = mergeEndpointKeys(kept, [{ id: "strata", name: "Strata (GPU box)", baseUrl: strata.baseUrl }]);
    expect(renamed[0]).toEqual({ id: "strata", name: "Strata (GPU box)", baseUrl: strata.baseUrl, autostart: strata.autostart });
    expect(settingsInfo(readSettings(root)).endpoints[0]).toEqual({
      id: "strata",
      name: "Strata",
      baseUrl: strata.baseUrl,
      hasApiKey: false,
      autostart: strata.autostart,
    });
  });
});

describe("endpoints: the name is a label, the id stays", () => {
  test("an entry saved before ids reads with its name as id, and gets it written on the next save", async () => {
    await writeFile(
      join(root, "settings.json"),
      JSON.stringify({ endpoints: [{ name: "strata", baseUrl: "http://127.0.0.1:8080/v1", apiKey: "k" }], memory: true }),
    );
    expect(readSettings(root).endpoints).toEqual([{ id: "strata", name: "strata", baseUrl: "http://127.0.0.1:8080/v1", apiKey: "k" }]);
    writeSettings(root, { pushIdleMinutes: 5 });
    const raw = JSON.parse(await readFile(join(root, "settings.json"), "utf8"));
    expect(raw.endpoints).toEqual([{ id: "strata", name: "strata", baseUrl: "http://127.0.0.1:8080/v1", apiKey: "k" }]);
    expect(raw.memory).toBe(true);
  });

  test("new endpoints get an id made from the name, unique and clear of the built-in servers", () => {
    const saved = [{ id: "strata", name: "Strata", baseUrl: "http://127.0.0.1:8080/v1", apiKey: "k" }];
    const merged = mergeEndpointKeys(
      saved,
      [
        // A client from before ids: the saved endpoint of that name (its key kept).
        { name: "Strata", baseUrl: "http://127.0.0.1:8080/v1" },
        { name: "strata", baseUrl: "http://127.0.0.1:8081/v1" },
        { name: "Ollama", baseUrl: "http://10.0.0.2:11434/v1" },
        { name: "  Café box #2 ", baseUrl: "http://10.0.0.3:8000/v1" },
        { name: "!!!", baseUrl: "http://10.0.0.4:8000/v1" },
      ],
      ["ollama", "vllm"],
    );
    expect(merged.map((e) => [e.id, e.name])).toEqual([
      ["strata", "Strata"],
      ["strata-2", "strata"],
      ["ollama-2", "Ollama"],
      ["cafe-box-2", "Café box #2"],
      ["endpoint", "!!!"],
    ]);
    expect(merged[0]!.apiKey).toBe("k");
    // Removing is leaving the id out.
    expect(mergeEndpointKeys(merged, merged.slice(1).map(({ id, name, baseUrl }) => ({ id, name, baseUrl }))).map((e) => e.id)).toEqual([
      "strata-2",
      "ollama-2",
      "cafe-box-2",
      "endpoint",
    ]);
  });

  test("names: trimmed, 1-40 characters, no control characters", () => {
    const one = (name: string) => mergeEndpointKeys([], [{ id: "x", name, baseUrl: "http://127.0.0.1:1/v1" }]);
    expect(one("  GPU box  ")[0]!.name).toBe("GPU box");
    expect(one("x".repeat(40))).toHaveLength(1);
    expect(one("x".repeat(41))).toEqual([]);
    expect(one("a\u0007b")).toEqual([]);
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
