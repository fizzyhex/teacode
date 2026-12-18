import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type DaemonEvent } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { AgentBrowserMissing, HeadlessBrowsers } from "../browser/headless.ts";
import { agentBrowserMissingText } from "../browser/agent-browser.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";

type UiCommand = Extract<DaemonEvent, { type: "browser.command" | "tab.command" }>;

let root: string;
let engine: SessionEngine;
let server: DaemonRpcServer;
let url: string;
let clients: TestClient[];
let sessionId: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-exec-"));
  clients = [];
  engine = new SessionEngine({
    store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }),
    registry: new ModelRegistry({ enableAgyProbe: false }),
    // With no desktop to run them, browser commands go to the headless browser; here
    // agent-browser is "missing", so nothing real is launched.
    headless: new HeadlessBrowsers({
      launcher: async () => {
        throw new AgentBrowserMissing("not installed");
      },
    }),
  });
  server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
  url = server.start().url;
  sessionId = (await engine.createSession({ cwd: root })).id;
});

afterEach(async () => {
  for (const c of clients) c.close();
  await server.stop();
  await engine.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function connect(
  token: string,
  capabilities: Array<"browser" | "tabs"> = [],
  answer = true,
): Promise<TestClient> {
  const c = await TestClient.connect(url, token, { capabilities });
  clients.push(c);
  if (answer) {
    c.onEvent = (e) => {
      if (e.type !== "browser.command" && e.type !== "tab.command") return;
      const method = e.type === "browser.command" ? "browser.commandResult" : "tab.commandResult";
      void c.call(method, { requestId: e.requestId, ok: true, result: { output: `done ${e.action}` } });
    };
  }
  return c;
}

const commands = (c: TestClient) =>
  c.events.filter((e): e is UiCommand => e.type === "browser.command" || e.type === "tab.command");

describe("executor routing", () => {
  test("commands go to exactly one client: the newest capable owner connection", async () => {
    const owner = server.access.getOwnerToken();
    const first = await connect(owner, ["browser", "tabs"]);
    const second = await connect(owner, ["browser", "tabs"]);
    const cli = await connect(owner, []);
    const { token } = await cli.call<{ token: string }>("invite.create", { sessionId, level: "drive" });
    const guest = await connect(token, ["browser", "tabs"]);

    const res = await engine.runTabCommand({ sessionId, action: "focus", tabId: `${sessionId}:chat` });
    expect(res.ok).toBe(true);
    const br = await engine.runBrowserCommand({ sessionId, action: "logs" });
    expect(br.ok).toBe(true);

    expect(commands(second).map((e) => e.type)).toEqual(["tab.command", "browser.command"]);
    expect(commands(first)).toHaveLength(0);
    expect(commands(cli)).toHaveLength(0);
    expect(commands(guest)).toHaveLength(0);
  });

  test("a capability is required: tab-only clients don't get browser commands", async () => {
    const owner = server.access.getOwnerToken();
    const tabsOnly = await connect(owner, ["tabs"]);
    const start = Date.now();
    const res = await engine.runBrowserCommand({ sessionId, action: "logs" });
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(res.ok).toBe(false);
    // The headless browser's answer: it has no tab yet.
    expect(res.output).toBe("No open browser tab found. Run `tc browser new` first.");
    expect(commands(tabsOnly)).toHaveLength(0);
  });

  test("with no executor connected, commands go to the headless browser and fail at once without it", async () => {
    const start = Date.now();
    const res = await engine.runBrowserCommand({ sessionId, action: "page", params: { url: "https://example.com" } });
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(res.ok).toBe(false);
    expect(res.output).toBe("No open browser tab found. Run `tc browser new` first.");
    const opened = await engine.runBrowserCommand({ sessionId, action: "new", params: { url: "https://example.com" } });
    expect(opened.ok).toBe(false);
    expect(opened.output).toBe(agentBrowserMissingText(true));
  });

  test("only the chosen connection can answer, and guests can't answer at all", async () => {
    const owner = server.access.getOwnerToken();
    const executor = await connect(owner, ["browser"], false);
    const bystander = await connect(owner, []);
    const { token } = await bystander.call<{ token: string }>("invite.create", { sessionId, level: "drive" });
    const guest = await connect(token);

    const pending = engine.runBrowserCommand({ sessionId, action: "logs" });
    const cmd = await executor.waitForEvent<UiCommand>((e) => e.type === "browser.command");

    expect(await bystander.call("browser.commandResult", { requestId: cmd.requestId, ok: true })).toEqual({ ok: false });
    expect(await rpcErrorCode(guest.call("browser.commandResult", { requestId: cmd.requestId, ok: true }))).toBe(
      RpcErrorCodes.forbidden,
    );
    expect(
      await rpcErrorCode(guest.call("browser.closed", { sessionId, browserId: "b-1" })),
    ).toBe(RpcErrorCodes.forbidden);

    expect(
      await executor.call("browser.commandResult", { requestId: cmd.requestId, ok: true, result: { output: "logs" } }),
    ).toEqual({ ok: true });
    expect((await pending).ok).toBe(true);
  });

  test("the desktop's wire shape resolves at once: null error on success, null result on failure", async () => {
    const executor = await connect(server.access.getOwnerToken(), ["browser", "tabs"], false);
    executor.onEvent = (e) => {
      if (e.type !== "browser.command" && e.type !== "tab.command") return;
      const method = e.type === "browser.command" ? "browser.commandResult" : "tab.commandResult";
      // Exactly what teacode-ui's serde_json sends for Option::None.
      const reply =
        e.action === "capture"
          ? { requestId: e.requestId, ok: false, result: null, error: "Capture failed: nope" }
          : { requestId: e.requestId, ok: true, result: { output: `done ${e.action}` }, error: null };
      void executor.call(method, reply);
    };

    const start = Date.now();
    const exec = await engine.runBrowserCommand({ sessionId, action: "exec", params: { code: "1+1" } });
    const tab = await engine.runTabCommand({ sessionId, action: "focus", tabId: `${sessionId}:chat` });
    const capture = await engine.runBrowserCommand({ sessionId, action: "capture" });
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(exec).toMatchObject({ ok: true, output: "done exec" });
    expect(tab.ok).toBe(true);
    expect(capture).toMatchObject({ ok: false, output: "Capture failed: nope" });
  });

  test("browser.opened takes a tab that fits the window (null width and height)", async () => {
    const desk = await connect(server.access.getOwnerToken(), ["browser"], false);
    const browser = {
      id: "b-0001",
      tabId: `${sessionId}:browser:b-0001`,
      sessionId,
      title: "Page",
      url: "http://127.0.0.1/",
      width: null,
      height: null,
      ephemeral: false,
      paused: false,
      createdAt: new Date().toISOString(),
    };
    expect(await desk.call("browser.opened", { sessionId, browser })).toEqual({ ok: true });
    const saved = (await engine.store.loadMeta(sessionId))?.browsers ?? [];
    expect(saved).toHaveLength(1);
    expect(saved[0]!.width).toBeUndefined();
  });

  test("an answer that doesn't validate fails the command at once, but only from the executor", async () => {
    const owner = server.access.getOwnerToken();
    const executor = await connect(owner, ["browser"], false);
    const bystander = await connect(owner, []);
    const pending = engine.runBrowserCommand({ sessionId, action: "logs" });
    const cmd = await executor.waitForEvent<UiCommand>((e) => e.type === "browser.command");

    const bad = { requestId: cmd.requestId, ok: "yes", error: 42 };
    expect(await rpcErrorCode(bystander.call("browser.commandResult", bad))).toBe(-32602);
    let settled = false;
    void pending.then(() => (settled = true));
    await sleep(20);
    expect(settled).toBe(false);

    const start = Date.now();
    expect(await rpcErrorCode(executor.call("browser.commandResult", bad))).toBe(-32602);
    const res = await pending;
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("couldn't read");
  });

  test("if the executor disconnects mid-command, the command fails immediately", async () => {
    const executor = await connect(server.access.getOwnerToken(), ["browser"], false);
    const pending = engine.runBrowserCommand({ sessionId, action: "logs" });
    await executor.waitForEvent((e) => e.type === "browser.command");
    const start = Date.now();
    executor.close();
    const res = await pending;
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("disconnected");
    await sleep(10);
  });
});
