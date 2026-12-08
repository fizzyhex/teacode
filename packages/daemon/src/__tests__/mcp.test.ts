import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DaemonEvent, McpServerInfo, McpCallResult } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { codexImportedServerNames, McpConfigStore } from "../mcp/mcp-config.ts";
import { formatMcpIndexNote } from "../context/system-prompt.ts";
import { describeServer } from "../mcp/mcp-client.ts";
import { exposedToolName, MAX_EXPOSED_TOOL_NAME, McpHub } from "../mcp/mcp-hub.ts";
import { DAEMON_CAPABILITIES } from "../mesh/device-identity.ts";
import { ModelRegistry } from "../models/registry.ts";
import { MCP_BASH_SERVER_PATH } from "../models/native/common.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore } from "../storage/session-store.ts";
import { TestClient } from "./support/rpc-client.ts";

const FIXTURE = resolve(import.meta.dir, "fixtures/mcp-fixture-server.ts");
const CLI = resolve(import.meta.dir, "../tools/teacode-cli.ts");

/** Every file and env var these tests touch lives under one scratch folder. */
const root = mkdtempSync(join(tmpdir(), "teacode-mcp-"));
const userHome = join(root, "user");
const codexHome = join(root, "codex");
const teacodeHomeDir = join(root, "teacode-home");
const chatRoot = join(root, "chat");
const project = join(root, "user", "work", "proj");

const ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "CODEX_HOME",
  "TEACODE_HOME",
  "TEACODE_CHAT_DIR",
  "TEACODE_TMP_DIR",
  "TEACODE_MCP_IN_TESTS",
  "TEACODE_TEST_TOK",
] as const;
const savedEnv = new Map<string, string | undefined>();

beforeAll(() => {
  for (const k of ENV_KEYS) savedEnv.set(k, process.env[k]);
  process.env.HOME = userHome;
  process.env.USERPROFILE = userHome;
  process.env.CODEX_HOME = codexHome;
  process.env.TEACODE_HOME = teacodeHomeDir;
  process.env.TEACODE_CHAT_DIR = chatRoot;
  process.env.TEACODE_TMP_DIR = join(root, "tmp");
  process.env.TEACODE_MCP_IN_TESTS = "1";
  for (const dir of [userHome, codexHome, teacodeHomeDir, chatRoot, project]) mkdirSync(dir, { recursive: true });
  mkdirSync(join(project, ".git"), { recursive: true });
});

afterAll(() => {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

describe("mcp-config: sources, dedupe, toggles", () => {
  test("imports ~/.claude.json (user + project), .mcp.json and codex TOML; dedupes; skips teacode itself", () => {
    writeFileSync(
      join(userHome, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          shared: { command: "node", args: ["shared.js"], env: { CLAUDE_SECRET: "claude-secret-value" } },
          userOnly: { type: "sse", url: "http://127.0.0.1:9/sse" },
          teacode: { command: "bun", args: ["run", "/x/tools/mcp-bash-server.ts"] },
        },
        projects: {
          [project.replace(/\\/g, "/")]: {
            mcpServers: {
              claudeProj: {
                type: "http",
                url: "http://user:pw@127.0.0.1:9/mcp?apikey=query-secret",
                headers: { Authorization: "Bearer header-secret" },
              },
            },
          },
        },
      }),
    );
    writeFileSync(
      join(project, ".mcp.json"),
      JSON.stringify({ mcpServers: { shared: { command: "node", args: ["shared.js"] }, dot: { command: "dot-cmd" } } }),
    );
    writeFileSync(
      join(codexHome, "config.toml"),
      [
        'model = "gpt"',
        "[mcp_servers.cx]",
        'command = "cx-cmd"',
        'args = ["--flag"]',
        "enabled = false",
        "[mcp_servers.cx.env]",
        'CX_KEY = "codex-secret"',
        "[mcp_servers.remote]",
        'url = "http://127.0.0.1:9/codex"',
        'bearer_token_env_var = "TEACODE_TEST_TOK"',
      ].join("\n"),
    );

    const store = new McpConfigStore({ home: teacodeHomeDir, chatRoot });
    const defs = store.loadDefinitions([project]);
    const byId = new Map(defs.map((d) => [d.id, d]));

    // teacode's own server is never imported.
    expect(defs.some((d) => d.name === "teacode")).toBe(false);
    // `shared` is in .mcp.json and ~/.claude.json with the same command: the project's wins.
    expect(defs.filter((d) => d.name === "shared").map((d) => d.source)).toEqual(["project"]);
    expect(defs.find((d) => d.name === "dot")?.source).toBe("project");
    expect(defs.find((d) => d.name === "dot")?.projectPath).toBe(project);
    expect(defs.find((d) => d.name === "claudeProj")?.source).toBe("claude-project");
    expect(defs.find((d) => d.name === "claudeProj")?.transport).toBe("http");
    expect(byId.get("claude:userOnly")?.transport).toBe("sse");
    const cx = byId.get("codex:cx")!;
    expect(cx.command).toBe("cx-cmd");
    expect(cx.env).toEqual({ CX_KEY: "codex-secret" });
    expect(store.isEnabled(cx)).toBe(false);
    // Codex threads turn these off natively (teacode serves them to it already).
    expect(codexImportedServerNames(codexHome).sort()).toEqual(["cx", "remote"]);
    const remote = byId.get("codex:remote")!;
    expect(remote.transport).toBe("http");
    expect(remote.envHeaders).toEqual({ Authorization: "Bearer ${TEACODE_TEST_TOK}" });
    expect(store.isEnabled(remote)).toBe(true);

    // Without a project only user-level servers show.
    const userLevel = store.loadDefinitions();
    expect(userLevel.some((d) => d.source === "project" || d.source === "claude-project")).toBe(false);
    expect(userLevel.find((d) => d.name === "shared")?.source).toBe("claude");
  });

  test("toggles persist in <chatRoot>/mcp-config.json", async () => {
    const hub = new McpHub({ home: teacodeHomeDir, chatRoot });
    hub.noteProject(project);
    const before = await hub.list();
    const dot = before.find((s) => s.name === "dot")!;
    expect(dot.enabled).toBe(true);
    await hub.setEnabled(dot.id, false);
    await hub.setEnabled("codex:cx", true);
    await hub.shutdown();

    const saved = JSON.parse(readFileSync(join(chatRoot, "mcp-config.json"), "utf8"));
    expect(saved.enabled[dot.id]).toBe(false);
    expect(saved.enabled["codex:cx"]).toBe(true);

    const again = new McpHub({ home: teacodeHomeDir, chatRoot });
    again.noteProject(project);
    const after = await again.list();
    expect(after.find((s) => s.id === dot.id)).toMatchObject({ enabled: false, status: "disabled" });
    expect(after.find((s) => s.id === "codex:cx")?.enabled).toBe(true);
    // Leave the imports off for the daemon tests below.
    for (const s of after) await again.setEnabled(s.id, false);
    await again.shutdown();
  });

  test("server info carries env and header names, never their values", async () => {
    const hub = new McpHub({ home: teacodeHomeDir, chatRoot });
    hub.noteProject(project);
    const servers = await hub.list();
    const text = JSON.stringify(servers);
    for (const secret of ["claude-secret-value", "header-secret", "query-secret", "codex-secret", "pw@"]) {
      expect(text).not.toContain(secret);
    }
    // Outside the project, ~/.claude.json's `shared` (with its env) is the one shown.
    const userLevel = await new McpHub({ home: teacodeHomeDir, chatRoot }).list();
    expect(userLevel.find((s) => s.id === "claude:shared")?.envKeys).toEqual(["CLAUDE_SECRET"]);
    expect(JSON.stringify(userLevel)).not.toContain("claude-secret-value");
    const claudeProj = servers.find((s) => s.name === "claudeProj")!;
    expect(claudeProj.headerKeys).toEqual(["Authorization"]);
    expect(claudeProj.url).toBe("http://127.0.0.1:9/mcp");
    expect(servers.find((s) => s.id === "codex:remote")?.headerKeys).toEqual(["Authorization"]);
    await hub.shutdown();
  });

  test("exposed tool names are sanitised, at most 55 characters and unique", () => {
    const used = new Set<string>();
    expect(exposedToolName("git hub", "create.issue", used)).toBe("mcp__git_hub__create_issue");
    expect(exposedToolName("git hub", "create.issue", used)).toBe("mcp__git_hub__create_issue_2");
    const long = exposedToolName("a-really-long-server-name-for-testing", "x".repeat(80), used);
    expect(long.length).toBeLessThanOrEqual(MAX_EXPOSED_TOOL_NAME);
    expect(long).toMatch(/^mcp__[A-Za-z0-9_-]+$/);
    // As a vendor agent sees it: mcp__teacode__<name without mcp__> fits Claude's 64.
    expect(`mcp__teacode__${long.slice("mcp__".length)}`.length).toBeLessThanOrEqual(64);
  });
});

describe("daemon: mcp.* RPCs, the aggregator and tc mcp", () => {
  let engine: SessionEngine;
  let server: DaemonRpcServer;
  let owner: TestClient;
  let httpBase: string;
  let sessionId: string;
  let serverId: string;

  beforeAll(async () => {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map() });
    engine = new SessionEngine({
      store: new SessionStore({ chatRoot, tmpRoot: join(root, "tmp") }),
      registry,
    });
    server = new DaemonRpcServer(engine, {
      home: teacodeHomeDir,
      port: 0,
      hostname: "127.0.0.1",
      pwa: null,
      tailscale: null,
    });
    const started = server.start();
    httpBase = `http://127.0.0.1:${started.port}`;
    owner = await TestClient.connect(started.url, server.access.getOwnerToken(), { name: "Desk" });
    sessionId = (await engine.createSession({ cwd: project })).id;
  });

  afterAll(async () => {
    owner?.close();
    await server?.stop();
    await engine?.shutdown();
  });

  test("advertises the mcp capability", () => {
    expect(DAEMON_CAPABILITIES).toContain("mcp");
  });

  test("mcp.add, mcp.list (connects, lists tools) and mcp.call; secrets stay out", async () => {
    const added = await owner.call<McpServerInfo>("mcp.add", {
      name: "fixture",
      transport: "stdio",
      command: process.execPath,
      args: ["run", FIXTURE],
      env: { FIXTURE_TOKEN: "TOP-SECRET-TOKEN" },
    });
    serverId = added.id;
    expect(added).toMatchObject({ id: "teacode:fixture", source: "teacode", enabled: true, envKeys: ["FIXTURE_TOKEN"] });
    expect(added.device.id).toBe(server.device.id);

    const list = await owner.call<McpServerInfo[]>("mcp.list", { refresh: true });
    const fixture = list.find((s) => s.id === serverId)!;
    expect(fixture.status).toBe("ready");
    expect(fixture.tools.map((t) => t.name).sort()).toEqual(["add", "echo"]);
    expect(JSON.stringify(list)).not.toContain("TOP-SECRET-TOKEN");
    expect(JSON.stringify(owner.events)).not.toContain("TOP-SECRET-TOKEN");
    // The file teacode owns does keep it (the daemon needs it to start the server).
    expect(readFileSync(join(teacodeHomeDir, "mcp.json"), "utf8")).toContain("TOP-SECRET-TOKEN");

    const sum = await owner.call<McpCallResult>("mcp.call", { serverId, tool: "add", arguments: { a: 2, b: 3 } });
    expect(sum.content[0]).toMatchObject({ type: "text", text: "5" });
    expect(sum.structuredContent).toEqual({ sum: 5 });
    const echo = await owner.call<McpCallResult>("mcp.call", { serverId, tool: "echo", arguments: { text: "hi" } });
    expect(echo.content[0]?.text).toBe("echo: hi (token:yes)");
  }, 30_000);

  test("the teacode MCP server lists bash plus the hub's tools, calls them, and announces toggles", async () => {
    const proc = Bun.spawn([process.execPath, "run", MCP_BASH_SERVER_PATH], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: {
        ...process.env,
        TEACODE_DAEMON_HTTP: httpBase,
        TEACODE_DAEMON_TOKEN: server.agentToken,
        TEACODE_SESSION_ID: sessionId,
        TEACODE_MCP_POLL_MS: "100",
      },
    });
    const messages: Array<Record<string, unknown>> = [];
    const reader = (async () => {
      const decoder = new TextDecoder();
      let buf = "";
      for await (const chunk of proc.stdout) {
        buf += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) messages.push(JSON.parse(line));
        }
      }
    })();
    const sendMsg = (msg: Record<string, unknown>) => {
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
      proc.stdin.flush();
    };
    const waitFor = async (pred: (m: Record<string, unknown>) => boolean, ms = 10_000) => {
      const until = Date.now() + ms;
      while (Date.now() < until) {
        const hit = messages.find(pred);
        if (hit) return hit;
        await Bun.sleep(25);
      }
      throw new Error("timed out waiting for an MCP message");
    };
    try {
      sendMsg({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
      const init = (await waitFor((m) => m.id === 1)).result as { capabilities: { tools: { listChanged?: boolean } } };
      expect(init.capabilities.tools.listChanged).toBe(true);
      sendMsg({ method: "notifications/initialized" });

      sendMsg({ id: 2, method: "tools/list" });
      const listed = (await waitFor((m) => m.id === 2)).result as { tools: Array<{ name: string }> };
      expect(listed.tools.map((t) => t.name)).toEqual(["bash", "fixture__echo", "fixture__add"]);

      sendMsg({ id: 3, method: "tools/call", params: { name: "fixture__echo", arguments: { text: "via aggregator" } } });
      const called = (await waitFor((m) => m.id === 3)).result as McpCallResult;
      expect(called.content[0]?.text).toBe("echo: via aggregator (token:yes)");

      // Turning the server off tells the agent its tools changed.
      await owner.call("mcp.setEnabled", { serverId, enabled: false });
      await waitFor((m) => m.method === "notifications/tools/list_changed");
      sendMsg({ id: 4, method: "tools/list" });
      const after = (await waitFor((m) => m.id === 4)).result as { tools: Array<{ name: string }> };
      expect(after.tools.map((t) => t.name)).toEqual(["bash"]);
      sendMsg({ id: 5, method: "tools/call", params: { name: "fixture__echo", arguments: { text: "x" } } });
      const refused = (await waitFor((m) => m.id === 5)).result as McpCallResult;
      expect(refused.isError).toBe(true);

      const lastStatus = () =>
        owner.events
          .filter((e): e is Extract<DaemonEvent, { type: "mcp.updated" }> => e.type === "mcp.updated")
          .at(-1)
          ?.servers.find((s) => s.id === serverId)?.status;
      const until = Date.now() + 3000;
      while (lastStatus() !== "disabled" && Date.now() < until) await Bun.sleep(25);
      expect(lastStatus()).toBe("disabled");
    } finally {
      proc.stdin.end();
      proc.kill();
      await reader.catch(() => {});
      await owner.call("mcp.setEnabled", { serverId, enabled: true });
    }
  }, 30_000);

  test("tc mcp list / describe / call, and the index note for teacode's own loop", async () => {
    const env = {
      ...process.env,
      TEACODE_DAEMON_HTTP: httpBase,
      TEACODE_DAEMON_TOKEN: server.agentToken,
      TEACODE_SESSION_ID: sessionId,
    };
    // Async: the daemon answering the CLI runs in this process.
    const tc = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, "run", CLI, "mcp", ...args], {
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { code, out, err };
    };
    // A second server that says what it is, and a linked device's, so the index shows all three shapes.
    await owner.call<McpServerInfo>("mcp.add", {
      name: "paint",
      transport: "stdio",
      command: process.execPath,
      args: ["run", FIXTURE],
      env: { FIXTURE_DESCRIPTION: "Draws and edits pictures." },
    });
    const remote: McpServerInfo = {
      id: "teacode:blender",
      name: "blender",
      device: { id: "laptop", name: "Laptop" },
      source: "teacode",
      transport: "stdio",
      enabled: true,
      status: "ready",
      description: "Drives a live Blender session",
      tools: [{ name: "get_scene_info" }, { name: "execute_code" }, { name: "look" }],
    };
    engine.mcp.setPeerProvider({
      listRemote: () => [remote],
      callRemote: async () => ({ content: [] }),
    });
    try {
      const until = Date.now() + 10_000;
      while ((await engine.mcp.agentServers(project)).length < 3 && Date.now() < until) await Bun.sleep(50);

      // Without a server: one line per server, the same as the index note, no tool names.
      const list = await tc("list");
      expect(list.code).toBe(0);
      expect(list.out).toContain("- fixture (2 tools)\n");
      expect(list.out).toContain("- paint \u2014 Draws and edits pictures (2 tools)\n");
      expect(list.out).toContain("- blender \u2014 Drives a live Blender session (3 tools) (on Laptop)\n");
      expect(list.out).toContain("`tc mcp list <server>`");
      expect(list.out).not.toContain("mcp__");

      // With a server: just its tools, one line each (case does not matter).
      const one = await tc("list", "Fixture");
      expect(one.code).toBe(0);
      expect(one.out.split("\n")[0]).toBe("fixture (2 tools)");
      expect(one.out).toContain("  mcp__fixture__add - Add two numbers.");
      expect(one.out).toContain("  mcp__fixture__echo - Echo the text back.");
      expect(one.out).not.toContain("paint");
      expect(one.out).not.toContain("blender");

      const remoteOne = await tc("list", "blender");
      expect(remoteOne.code).toBe(0);
      expect(remoteOne.out.split("\n")[0]).toBe("blender \u2014 Drives a live Blender session (3 tools) (on Laptop)");
      expect(remoteOne.out).toMatch(/^ {2}mcp__blender_Laptop__get_scene_info$/m);

      // An unknown server says which ones exist; a tool name is pointed at `describe`.
      const unknown = await tc("list", "photoshop");
      expect(unknown.code).toBe(1);
      expect(unknown.out).toBe("");
      expect(unknown.err).toContain("Unknown MCP server: photoshop");
      expect(unknown.err).toContain("Servers that are on: fixture, paint, blender");
      const asTool = await tc("list", "mcp__fixture__add");
      expect(asTool.code).toBe(1);
      expect(asTool.err).toContain("`tc mcp describe mcp__fixture__add`");

      // The note: servers only, framed as reference, in teacode's note format.
      const note = (await engine.mcp.indexNote(project))!;
      expect(note.startsWith("<note>\n ")).toBe(true);
      expect(note.endsWith("\n</note>")).toBe(true);
      expect(note).toContain("for reference: use one only when the task calls for it");
      expect(note).toContain("`tc mcp list <server>`");
      expect(note).toContain("`tc mcp call <tool> '<json>'`");
      const lines = note.split("\n").filter((l) => l.startsWith("- "));
      expect(lines).toEqual([
        "- fixture (2 tools)",
        "- paint \u2014 Draws and edits pictures (2 tools)",
        "- blender \u2014 Drives a live Blender session (3 tools) (on Laptop)",
      ]);
      expect(note).not.toContain("mcp__");
      expect(note).not.toContain("echo");
      expect(note).not.toContain("get_scene_info");
    } finally {
      engine.mcp.setPeerProvider(null);
      await owner.call("mcp.remove", { serverId: "teacode:paint" });
    }

    const describe_ = await tc("describe", "fixture__add");
    expect(describe_.code).toBe(0);
    expect(describe_.out).toContain('"required"');

    const call = await tc("call", "mcp__fixture__add", '{"a":2,"b":40}');
    expect(call.err).toBe("");
    expect(call.out.trim()).toBe("42");

    const bad = await tc("call", "mcp__fixture__nope", "{}");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("Unknown MCP tool");

    // `mcp.list` carries a server's description to clients and linked devices.
    const listed = await owner.call<McpServerInfo[]>("mcp.list", {});
    expect(listed.find((s) => s.id === serverId)?.description).toBeUndefined();
  }, 30_000);

  test("mcp.restart reconnects; mcp.remove only removes teacode's own entries", async () => {
    const restarted = await owner.call<McpServerInfo>("mcp.restart", { serverId });
    expect(restarted.status).toBe("ready");
    await expect(owner.call("mcp.remove", { serverId: "claude:shared" })).rejects.toThrow();
    expect(await owner.call("mcp.remove", { serverId })).toEqual({ ok: true });
    const list = await owner.call<McpServerInfo[]>("mcp.list", {});
    expect(list.some((s) => s.id === serverId)).toBe(false);
    expect(JSON.parse(readFileSync(join(teacodeHomeDir, "mcp.json"), "utf8")).mcpServers).toEqual({});
  }, 30_000);
});

describe("mcp index: what a server says it is", () => {
  test("describeServer: description, else the first sentence of the instructions, else a title that adds something", () => {
    expect(describeServer({ name: "x", description: "Drives Blender." }, "Ignored. More.")).toBe("Drives Blender");
    expect(describeServer({ name: "x" }, "Controls a live Blender session. Call get_addon_status first.\n\nMore text.")).toBe(
      "Controls a live Blender session",
    );
    // A heading is not a description: the prose under it is.
    expect(describeServer({ name: "x" }, "# Blender MCP\n\nPaints in 3D! Second sentence.")).toBe("Paints in 3D");
    expect(describeServer({ name: "x" }, "  \n ")).toBeUndefined();
    expect(describeServer({ name: "blender", title: "Blender" }, undefined, "blender")).toBeUndefined();
    expect(describeServer({ name: "bl", title: "Blender (3D modelling)" }, undefined, "blender")).toBe("Blender (3D modelling)");
    expect(describeServer(undefined, undefined)).toBeUndefined();
    const long = describeServer({ name: "x", description: `${"word ".repeat(40)}end` }, undefined)!;
    expect(long.length).toBeLessThanOrEqual(100);
    expect(long.endsWith("\u2026")).toBe(true);
  });

  test("formatMcpIndexNote: server lines only; singular tool; nothing when there are no servers", () => {
    expect(formatMcpIndexNote([])).toBeNull();
    const note = formatMcpIndexNote([{ name: "solo", toolCount: 1 }])!;
    expect(note).toContain("- solo (1 tool)");
    expect(note).not.toContain("1 tools");
  });

  test("a server's initialize description and instructions reach mcp.list and the index", async () => {
    const hub = new McpHub({
      home: join(root, "idx-home"),
      chatRoot: join(root, "idx-chat"),
      homeDir: join(root, "idx-user"),
      codexHome: join(root, "idx-codex"),
    });
    try {
      const stdio = { transport: "stdio" as const, command: process.execPath, args: ["run", FIXTURE] };
      await hub.add({ ...stdio, name: "viaDescription", env: { FIXTURE_DESCRIPTION: "Says it in serverInfo." } });
      await hub.add({
        ...stdio,
        name: "viaInstructions",
        env: { FIXTURE_INSTRUCTIONS: "Use this to do the thing. Then do the other thing." },
      });
      await hub.add({ ...stdio, name: "silent" });
      const listed = await hub.list({ waitMs: 15_000 });
      const by = new Map(listed.map((s) => [s.name, s]));
      expect(by.get("viaDescription")?.description).toBe("Says it in serverInfo");
      expect(by.get("viaInstructions")?.description).toBe("Use this to do the thing");
      expect(by.get("silent")?.description).toBeUndefined();
      const note = (await hub.indexNote(undefined, 15_000))!;
      expect(note).toContain("- viaDescription \u2014 Says it in serverInfo (2 tools)");
      expect(note).toContain("- viaInstructions \u2014 Use this to do the thing (2 tools)");
      expect(note).toContain("- silent (2 tools)");
    } finally {
      await hub.shutdown();
    }
  }, 40_000);
});
