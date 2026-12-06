import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type DaemonEvent } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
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
    expect(res.output).toBe("Open teacode on your desktop to use the browser.");
    expect(commands(tabsOnly)).toHaveLength(0);
  });

  test("with no executor connected, commands fail at once", async () => {
    const start = Date.now();
    const res = await engine.runBrowserCommand({ sessionId, action: "page", params: { url: "https://example.com" } });
    expect(Date.now() - start).toBeLessThan(1_000);
    expect(res.ok).toBe(false);
    expect(res.output).toBe("Open teacode on your desktop to use the browser.");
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
