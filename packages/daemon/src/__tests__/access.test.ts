import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, RpcMethods, type DaemonEvent, type ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { CloseCodes, DaemonRpcServer } from "../server/rpc-server.ts";
import { METHOD_RULES, ruleFor } from "../auth/authorization.ts";
import { PAIRING_TTL_MS } from "../auth/pairing.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";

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

const instantAdapter: ModelProviderAdapter = {
  async *stream(): AsyncIterable<StreamChunk> {
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  },
};

let root: string;
let engine: SessionEngine;
let server: DaemonRpcServer;
let url: string;
let httpBase: string;
let clock: number;
let clients: TestClient[];

function startServer(opts: { helloTimeoutMs?: number } = {}) {
  server = new DaemonRpcServer(engine, {
    home: join(root, "home"),
    port: 0,
    hostname: "127.0.0.1",
    now: () => clock,
    sweepIntervalMs: 60_000,
    pwa: null,
    ...opts,
  });
  const started = server.start();
  url = started.url;
  httpBase = `http://127.0.0.1:${started.port}`;
}

async function owner(name = "Desk"): Promise<TestClient> {
  const c = await TestClient.connect(url, server.access.getOwnerToken(), { name });
  clients.push(c);
  return c;
}

async function guest(token: string, name = "Sam"): Promise<TestClient> {
  const c = await TestClient.connect(url, token, { name, kind: "browser" });
  clients.push(c);
  return c;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-access-"));
  clock = Date.parse("2026-01-01T00:00:00Z");
  clients = [];
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", instantAdapter]]) });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({
    store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }),
    registry,
  });
  startServer();
});

afterEach(async () => {
  for (const c of clients) c.close();
  await server.stop();
  await engine.shutdown();
  await rm(root, { recursive: true, force: true });
});

describe("authorization table", () => {
  test("every RPC method has a rule (deny by default)", () => {
    const missing = Object.keys(RpcMethods).filter((m) => !ruleFor(m));
    expect(missing).toEqual([]);
    // And nothing in the table that the protocol doesn't define.
    const extra = Object.keys(METHOD_RULES).filter((m) => !(m in RpcMethods));
    expect(extra).toEqual([]);
  });

  test("unknown methods have no rule", () => {
    expect(ruleFor("session.nuke")).toBeUndefined();
  });
});

describe("connection auth", () => {
  test("calls before auth.hello are refused with unauthenticated, then the socket closes", async () => {
    const c = await TestClient.open(url);
    expect(await rpcErrorCode(c.call("session.list"))).toBe(RpcErrorCodes.unauthenticated);
    expect((await c.closed).code).toBe(CloseCodes.unauthenticated);
  });

  test("a bad token is refused and the socket closes with 4401", async () => {
    const c = await TestClient.open(url);
    const code = await rpcErrorCode(
      c.call("auth.hello", { token: "nope", client: { name: "X", kind: "desktop", capabilities: [] } }),
    );
    expect(code).toBe(RpcErrorCodes.unauthenticated);
    expect((await c.closed).code).toBe(CloseCodes.unauthenticated);
  });

  test("the agent callback token can't open a WebSocket session", async () => {
    const c = await TestClient.open(url);
    const code = await rpcErrorCode(
      c.call("auth.hello", { token: server.agentToken, client: { name: "X", kind: "desktop", capabilities: [] } }),
    );
    expect(code).toBe(RpcErrorCodes.unauthenticated);
  });

  test("sockets that never say hello are closed", async () => {
    await server.stop();
    startServer({ helloTimeoutMs: 100 });
    const c = await TestClient.open(url);
    expect((await c.closed).code).toBe(CloseCodes.unauthenticated);
  });

  test("unauthenticated sockets receive no events", async () => {
    const raw = await TestClient.open(url);
    clients.push(raw);
    const o = await owner();
    await o.call("session.create", { title: "Hello" });
    await o.waitForEvent((e) => e.type === "session.updated");
    await sleep(50);
    expect(raw.events).toHaveLength(0);
  });

  test("the owner token signs in as the owner, and hello can't be repeated", async () => {
    const c = await TestClient.open(url);
    clients.push(c);
    const res = await c.call<{ principal: { kind: string; id: string }; protocolVersion: number; host: string }>(
      "auth.hello",
      { token: server.access.getOwnerToken(), client: { name: "Desk", kind: "desktop", capabilities: [] } },
    );
    expect(res.principal).toMatchObject({ id: "owner", kind: "owner" });
    expect(res.protocolVersion).toBe(2);
    expect(typeof res.host).toBe("string");
    expect(await c.call<unknown[]>("session.list")).toEqual([]);
    expect(
      await rpcErrorCode(
        c.call("auth.hello", { token: server.access.getOwnerToken(), client: { name: "Desk", kind: "desktop" } }),
      ),
    ).toBe(RpcErrorCodes.forbidden);
  });

  test("daemon-token is created on start and auth.json holds only hashes", async () => {
    const ownerToken = (await readFile(join(root, "home", "daemon-token"), "utf8")).trim();
    expect(ownerToken).toBe(server.access.getOwnerToken());
    expect(Buffer.from(ownerToken, "base64url")).toHaveLength(32);

    const o = await owner();
    const session = await o.call<{ id: string }>("session.create", {});
    const { token: inviteToken } = await o.call<{ token: string }>("invite.create", {
      sessionId: session.id,
      level: "view",
    });
    const { code } = await o.call<{ code: string }>("pair.begin");
    const pairer = await TestClient.open(url);
    clients.push(pairer);
    const { token: deviceToken } = await pairer.call<{ token: string }>("auth.pair", {
      code,
      device: { name: "Phone", kind: "phone" },
    });
    const authJson = await readFile(join(root, "home", "auth.json"), "utf8");
    expect(authJson).not.toContain(inviteToken);
    expect(authJson).not.toContain(deviceToken);
    expect(authJson).not.toContain(ownerToken);
    expect(authJson).toContain("tokenHash");
  });
});

describe("Host and Origin checks", () => {
  test("a foreign Origin is rejected before upgrade", async () => {
    const res = await fetch(httpBase, { headers: { origin: "https://evil.example" } });
    expect(res.status).toBe(403);
  });

  test("an allowed host on the daemon's own port, and no Origin, are accepted", async () => {
    const port = new URL(httpBase).port;
    // Past the Host/Origin check (the phone app isn't built in tests, hence not 200).
    expect((await fetch(httpBase, { headers: { origin: `http://localhost:${port}` } })).status).not.toBe(403);
    expect((await fetch(httpBase)).status).not.toBe(403);
  });

  test("an allowed host on any other port is rejected (another local web server)", async () => {
    expect((await fetch(httpBase, { headers: { origin: "http://localhost:5173" } })).status).toBe(403);
    expect((await fetch(httpBase, { headers: { origin: "http://127.0.0.1" } })).status).toBe(403);
  });

  test("an Origin listed in TEACODE_ALLOWED_ORIGINS is accepted", async () => {
    process.env.TEACODE_ALLOWED_ORIGINS = "https://app.example.com";
    try {
      await server.stop();
      startServer();
      expect((await fetch(httpBase, { headers: { origin: "https://app.example.com" } })).status).not.toBe(403);
      expect((await fetch(httpBase, { headers: { origin: "https://other.example.com" } })).status).toBe(403);
    } finally {
      delete process.env.TEACODE_ALLOWED_ORIGINS;
    }
  });

  test("an unknown Host is rejected (DNS rebinding)", async () => {
    const res = await fetch(httpBase, { headers: { host: "attacker.example:4789" } });
    expect(res.status).toBe(403);
  });

  test("/health stays open and says only who this daemon is", async () => {
    const res = await fetch(`${httpBase}/health`, { headers: { origin: "https://evil.example" } });
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(
      ["arch", "capabilities", "deviceId", "deviceName", "ok", "os", "protocol", "service", "teacode", "version"].sort(),
    );
    expect(body).toMatchObject({ ok: true, service: "teacode-daemon", teacode: true, protocol: 2 });
  });
});

describe("/api agent callbacks", () => {
  const post = (token?: string, headers: Record<string, string> = {}) =>
    fetch(`${httpBase}/api/no-such-route`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: "{}",
    });

  test("require a bearer token", async () => {
    expect((await post()).status).toBe(401);
    expect((await post("wrong")).status).toBe(401);
  });

  test("accept the agent token and the owner token", async () => {
    expect((await post(server.agentToken)).status).toBe(404);
    expect((await post(server.access.getOwnerToken())).status).toBe(404);
  });

  test("reject a foreign Origin even with a valid token", async () => {
    expect((await post(server.agentToken, { origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("pairing", () => {
  const device = { name: "Phone", kind: "phone" };

  test("a code pairs a device once; its token then signs in as the owner", async () => {
    const o = await owner();
    const pc = await o.call<{ code: string; expiresAt: string; addresses: string[] }>("pair.begin");
    expect(pc.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    expect(pc.addresses).toEqual([url]);

    const pairer = await TestClient.open(url);
    clients.push(pairer);
    // Lower case, no dash: still accepted.
    const res = await pairer.call<{ token: string; deviceId: string }>("auth.pair", {
      code: pc.code.replace("-", "").toLowerCase(),
      device,
    });
    expect(res.deviceId).toMatch(/^dev-/);
    await o.waitForEvent((e) => e.type === "pair.completed");
    await o.waitForEvent((e) => e.type === "devices.updated");

    // Single use.
    const again = await TestClient.open(url);
    clients.push(again);
    expect(await rpcErrorCode(again.call("auth.pair", { code: pc.code, device }))).toBe(-32000);

    const hello = await pairer.call<{ principal: { kind: string; deviceId?: string } }>("auth.hello", {
      token: res.token,
      client: { name: "Phone", kind: "phone", capabilities: [] },
    });
    expect(hello.principal).toMatchObject({ kind: "owner", deviceId: res.deviceId });
    const devices = await o.call<Array<{ id: string; online: boolean; lastSeenAt?: string }>>("devices.list");
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ id: res.deviceId, online: true });
    expect(devices[0]!.lastSeenAt).toBeDefined();
  });

  test("codes expire after five minutes", async () => {
    const o = await owner();
    const { code } = await o.call<{ code: string }>("pair.begin");
    clock += PAIRING_TTL_MS + 1;
    const pairer = await TestClient.open(url);
    clients.push(pairer);
    expect(await rpcErrorCode(pairer.call("auth.pair", { code, device }))).toBe(-32000);
  });

  test("five wrong codes from one address rate-limit it; a new pair.begin starts clean", async () => {
    const o = await owner();
    const { code } = await o.call<{ code: string }>("pair.begin");
    const pairer = await TestClient.open(url);
    clients.push(pairer);
    for (let i = 0; i < 5; i++) {
      expect(await rpcErrorCode(pairer.call("auth.pair", { code: "0000-0000", device }))).toBe(-32000);
    }
    expect(await rpcErrorCode(pairer.call("auth.pair", { code, device }))).toBe(RpcErrorCodes.rateLimited);

    const { code: fresh } = await o.call<{ code: string }>("pair.begin");
    const res = await pairer.call<{ deviceId: string }>("auth.pair", { code: fresh, device });
    expect(res.deviceId).toMatch(/^dev-/);
  });

  test("wrong codes while no code is showing don't lock pairing out", async () => {
    const o = await owner();
    for (let i = 0; i < 10; i++) {
      const c = await TestClient.open(url);
      clients.push(c);
      expect(await rpcErrorCode(c.call("auth.pair", { code: "0000-0000", device }))).toBe(-32000);
    }
    const { code } = await o.call<{ code: string }>("pair.begin");
    const pairer = await TestClient.open(url);
    clients.push(pairer);
    expect((await pairer.call<{ deviceId: string }>("auth.pair", { code, device })).deviceId).toMatch(/^dev-/);
  });

  test("revoking a device drops its connections", async () => {
    const o = await owner();
    const { code } = await o.call<{ code: string }>("pair.begin");
    const phone = await TestClient.open(url);
    clients.push(phone);
    const { token, deviceId } = await phone.call<{ token: string; deviceId: string }>("auth.pair", { code, device });
    await phone.call("auth.hello", { token, client: { name: "Phone", kind: "phone", capabilities: [] } });

    await o.call("devices.revoke", { id: deviceId });
    const revoked = await phone.waitForEvent<Extract<DaemonEvent, { type: "access.revoked" }>>(
      (e) => e.type === "access.revoked",
    );
    expect(revoked.reason).toBe("device_revoked");
    expect((await phone.closed).code).toBe(CloseCodes.accessRevoked);

    const retry = await TestClient.open(url);
    expect(
      await rpcErrorCode(retry.call("auth.hello", { token, client: { name: "Phone", kind: "phone" } })),
    ).toBe(RpcErrorCodes.unauthenticated);
  });

  test("pair.* and devices.* are owner-only", async () => {
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", {});
    const { token } = await o.call<{ token: string }>("invite.create", { sessionId: s.id, level: "drive" });
    const g = await guest(token);
    expect(await rpcErrorCode(g.call("pair.begin"))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("devices.list"))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("invite.list", {}))).toBe(RpcErrorCodes.forbidden);
  });
});

describe("guests", () => {
  async function setup(level: "view" | "chat" | "drive") {
    const o = await owner();
    const mine = await o.call<{ id: string }>("session.create", { title: "Shared", cwd: root });
    const other = await o.call<{ id: string }>("session.create", { title: "Private", cwd: root });
    const { invite, token } = await o.call<{ invite: { id: string }; token: string }>("invite.create", {
      sessionId: mine.id,
      level,
      label: "For Sam",
    });
    const g = await guest(token);
    return { o, g, mine: mine.id, other: other.id, inviteId: invite.id, token };
  }

  test("view guests read their session only", async () => {
    const { g, mine, other } = await setup("view");
    expect((await g.call<{ id: string }>("session.get", { id: mine })).id).toBe(mine);
    expect((await g.call<Array<{ id: string }>>("session.list")).map((s) => s.id)).toEqual([mine]);
    expect(await rpcErrorCode(g.call("session.get", { id: other }))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("session.subscribe", { id: other }))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("chat.send", { sessionId: mine, text: "hi" }))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("session.create", {}))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("terminal.open", { sessionId: mine }))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("git.status", {}))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("providers.list", {}))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("macros.list", { sessionId: other }))).toBe(RpcErrorCodes.forbidden);
    await g.call("models.list", {});
  });

  test("chat guests send as themselves; drive is needed to stop", async () => {
    const { o, g, mine, other } = await setup("chat");
    await o.call("session.subscribe", { id: mine });
    expect(await g.call("chat.send", { sessionId: mine, text: "hello from Sam" })).toMatchObject({ accepted: true, messageId: expect.any(String) });
    const msg = await o.waitForEvent<Extract<DaemonEvent, { type: "user.message" }>>(
      (e) => e.type === "user.message",
    );
    expect(msg.message.author).toMatchObject({ kind: "guest", name: "Sam" });
    expect(await rpcErrorCode(g.call("chat.send", { sessionId: other, text: "x" }))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("chat.stop", { sessionId: mine }))).toBe(RpcErrorCodes.forbidden);
    expect(
      await rpcErrorCode(
        g.call("chat.send", {
          sessionId: mine,
          text: "look",
          attachments: [{ name: "x", kind: "image", mimeType: "image/png", path: "C:/secret.png" }],
        }),
      ),
    ).toBe(RpcErrorCodes.forbidden);
  });

  test("guests only get events for their session, and no global events", async () => {
    const { o, g, mine, other } = await setup("view");
    await o.call("session.subscribe", { id: other });
    await o.call("session.setCwd", { sessionId: other, cwd: root });
    await o.call("session.setCwd", { sessionId: mine, cwd: root });
    (engine as unknown as { emit: (e: DaemonEvent) => void }).emit({ type: "models.updated", models: [] });
    (engine as unknown as { emit: (e: DaemonEvent) => void }).emit({
      type: "terminal.data",
      sessionId: mine,
      terminalId: "t1",
      data: "secret",
    });
    await o.call("pair.begin");
    await o.call("invite.create", { sessionId: mine, level: "view" });
    await g.waitForEvent((e) => e.type === "session.updated" && e.session.id === mine);
    await o.waitForEvent((e) => e.type === "invites.updated");
    await sleep(50);
    for (const e of g.events) {
      const sid = "sessionId" in e ? e.sessionId : "session" in e ? (e.session?.id ?? null) : null;
      expect(sid).toBe(mine);
      expect(e.type).not.toBe("terminal.data");
    }
    expect(g.events.some((e) => e.type === "invites.updated" || e.type === "devices.updated")).toBe(false);
    expect(o.events.some((e) => e.type === "models.updated")).toBe(true);
  });

  test("session.delete broadcasts session.deleted: owners always, a guest only for their session", async () => {
    const { o, g, mine, other } = await setup("view");
    const second = await owner("Laptop");
    // Subscribed elsewhere, an owner still hears of every deletion (it feeds the sidebar).
    await o.call("session.subscribe", { id: mine });
    const spare = await o.call<{ id: string }>("session.create", { title: "Spare", cwd: root });

    await second.call("session.delete", { id: other });
    const seen = await o.waitForEvent<Extract<DaemonEvent, { type: "session.deleted" }>>(
      (e) => e.type === "session.deleted" && e.sessionId === other,
    );
    expect(seen.sessionId).toBe(other);
    await second.waitForEvent((e) => e.type === "session.deleted" && e.sessionId === other);
    // Gone from disk too.
    expect(await o.call<Array<{ id: string }>>("session.list")).not.toContainEqual(expect.objectContaining({ id: other }));
    await o.call("session.delete", { id: spare.id });
    await o.waitForEvent((e) => e.type === "session.deleted" && e.sessionId === spare.id);

    // The guest heard nothing of sessions that aren't theirs...
    await sleep(50);
    expect(g.events.some((e) => e.type === "session.deleted")).toBe(false);
    // ...but is told when theirs goes.
    await o.call("session.delete", { id: mine });
    const own = await g.waitForEvent<Extract<DaemonEvent, { type: "session.deleted" }>>(
      (e) => e.type === "session.deleted",
    );
    expect(own.sessionId).toBe(mine);
  });

  test("approval prompts can be answered only for the guest's session, at drive", async () => {
    const { g, mine, other } = await setup("drive");
    const broker = engine.registry.permissions;
    await engine.approvals.setMode({ mode: "manual" });
    const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }];
    const pendingOther = broker.ask({ sessionId: other, providerId: "mock", title: "Run rm", options });
    const pendingMine = broker.ask({ sessionId: mine, providerId: "mock", title: "Run ls", options });
    await sleep(30);
    const reqOther = broker.pending(other)[0]!;
    const reqMine = broker.pending(mine)[0]!;
    expect(
      await rpcErrorCode(g.call("permission.respond", { requestId: reqOther.requestId, optionId: "allow" })),
    ).toBe(RpcErrorCodes.forbidden);
    expect(await g.call("permission.respond", { requestId: reqMine.requestId, optionId: "allow" })).toEqual({
      ok: true,
    });
    expect(await pendingMine).toBe("allow");
    broker.respond(reqOther.requestId, null);
    await pendingOther;
  });

  test("invite.update changes access live and tells the guest", async () => {
    const { o, g, mine, inviteId } = await setup("view");
    expect(await rpcErrorCode(g.call("chat.send", { sessionId: mine, text: "hi" }))).toBe(RpcErrorCodes.forbidden);
    await o.call("invite.update", { id: inviteId, level: "chat" });
    const changed = await g.waitForEvent<Extract<DaemonEvent, { type: "access.changed" }>>(
      (e) => e.type === "access.changed",
    );
    expect(changed.principal.level).toBe("chat");
    expect(await g.call("chat.send", { sessionId: mine, text: "hi" })).toMatchObject({ accepted: true });
    const invites = await o.call<Array<{ id: string; online: string[]; label?: string }>>("invite.list", {});
    expect(invites[0]).toMatchObject({ id: inviteId, online: ["Sam"], label: "For Sam" });
  });

  test("invite.revoke drops the guest and the token stops working", async () => {
    const { o, g, inviteId, token } = await setup("chat");
    await o.call("invite.revoke", { id: inviteId });
    const ev = await g.waitForEvent<Extract<DaemonEvent, { type: "access.revoked" }>>(
      (e) => e.type === "access.revoked",
    );
    expect(ev.reason).toBe("invite_revoked");
    expect((await g.closed).code).toBe(CloseCodes.accessRevoked);
    const retry = await TestClient.open(url);
    expect(await rpcErrorCode(retry.call("auth.hello", { token, client: { name: "Sam", kind: "browser" } }))).toBe(
      RpcErrorCodes.unauthenticated,
    );
  });

  test("expired invites are swept and refused at hello", async () => {
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", {});
    const { token } = await o.call<{ token: string }>("invite.create", {
      sessionId: s.id,
      level: "view",
      expiresInMinutes: 1,
    });
    const g = await guest(token);
    clock += 2 * 60_000;
    server.sweepExpired();
    const ev = await g.waitForEvent<Extract<DaemonEvent, { type: "access.revoked" }>>(
      (e) => e.type === "access.revoked",
    );
    expect(ev.reason).toBe("invite_expired");
    expect((await g.closed).code).toBe(CloseCodes.accessRevoked);

    const { token: token2 } = await o.call<{ token: string }>("invite.create", {
      sessionId: s.id,
      level: "view",
      expiresInMinutes: 1,
    });
    clock += 2 * 60_000;
    const late = await TestClient.open(url);
    expect(
      await rpcErrorCode(late.call("auth.hello", { token: token2, client: { name: "Sam", kind: "browser" } })),
    ).toBe(RpcErrorCodes.unauthenticated);
    expect(await o.call<unknown[]>("invite.list", {})).toEqual([]);
  });
});

describe("approvals switch", () => {
  /** Opens a connection and returns it with its auth.hello result. */
  async function hello(token: string, kind: "desktop" | "browser" = "desktop") {
    const c = await TestClient.open(url);
    clients.push(c);
    const result = await c.call<{ approvals: boolean; principal: { kind: string } }>("auth.hello", {
      token,
      client: { name: "Test", kind, capabilities: [] },
    });
    return { c, result };
  }

  async function restart() {
    for (const c of clients) c.close();
    clients = [];
    await server.stop();
    await engine.shutdown();
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", instantAdapter]]) });
    registry.registerModels([MODEL]);
    engine = new SessionEngine({
      store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }),
      registry,
    });
    startServer();
  }

  test("off by default; the owner turns it on for everyone, and it survives a restart", async () => {
    const o = await hello(server.access.getOwnerToken());
    expect(o.result.approvals).toBe(false);
    expect(engine.registry.permissions.approvalsEnabled).toBe(false);

    const session = await o.c.call<{ id: string }>("session.create", { title: "Shared", cwd: root });
    const { token } = await o.c.call<{ token: string }>("invite.create", { sessionId: session.id, level: "drive" });
    const g = await hello(token, "browser");
    expect(g.result.principal.kind).toBe("guest");
    expect(g.result.approvals).toBe(false);

    // Guests (even at drive) can't change it.
    expect(await rpcErrorCode(g.c.call("approvals.set", { enabled: true }))).toBe(RpcErrorCodes.forbidden);
    expect(engine.registry.permissions.approvalsEnabled).toBe(false);

    expect(await o.c.call("approvals.set", { enabled: true })).toMatchObject({ enabled: true });
    expect(engine.registry.permissions.approvalsEnabled).toBe(true);
    // Every connected client hears about it.
    await o.c.waitForEvent((e) => e.type === "approvals.updated" && e.enabled);
    await g.c.waitForEvent((e) => e.type === "approvals.updated" && e.enabled);

    const file = join(root, "home", "settings.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ approvalMode: "manual" });
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

    await restart();
    const again = await hello(server.access.getOwnerToken());
    expect(again.result.approvals).toBe(true);
    expect(engine.registry.permissions.approvalsEnabled).toBe(true);

    expect(await again.c.call("approvals.set", { enabled: false })).toMatchObject({ enabled: false });
    await restart();
    expect((await hello(server.access.getOwnerToken())).result.approvals).toBe(false);
  });

  test("a corrupt settings file means off, and other settings are kept", async () => {
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    await writeFile(join(home, "settings.json"), "{ not json");
    await restart();
    const o = await hello(server.access.getOwnerToken());
    expect(o.result.approvals).toBe(false);

    await writeFile(join(home, "settings.json"), JSON.stringify({ approvals: "yes", other: 1 }));
    await restart();
    const o2 = await hello(server.access.getOwnerToken());
    expect(o2.result.approvals).toBe(false);
    await o2.c.call("approvals.set", { enabled: true });
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8"))).toEqual({ approvalMode: "manual", other: 1 });
  });

  test("turning approvals off allows what is waiting; asks while off raise no prompt", async () => {
    const o = await hello(server.access.getOwnerToken());
    await o.c.call("approvals.set", { enabled: true });
    const broker = engine.registry.permissions;
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const },
    ];
    const waiting = broker.ask({ sessionId: "s1", providerId: "mock", title: "Run ls", options });
    await o.c.waitForEvent((e) => e.type === "permission.requested");
    await o.c.call("approvals.set", { enabled: false });
    expect(await waiting).toBe("allow");
    await o.c.waitForEvent((e) => e.type === "permission.resolved");

    // While off, asks are answered without any event.
    const before = o.c.events.length;
    expect(await broker.ask({ sessionId: "s1", providerId: "mock", title: "Run ls", options })).toBe("allow");
    await sleep(50);
    expect(o.c.events.slice(before).some((e) => e.type.startsWith("permission."))).toBe(false);
  });

  test("a waiting approval reaches clients that subscribe later, within what they may see", async () => {
    const o = await hello(server.access.getOwnerToken());
    await o.c.call("approvals.set", { enabled: true });
    const a = await o.c.call<{ id: string }>("session.create", { title: "A", cwd: root });
    const b = await o.c.call<{ id: string }>("session.create", { title: "B", cwd: root });
    const broker = engine.registry.permissions;
    const options = [
      { optionId: "allow", name: "Allow", kind: "allow_once" as const },
      { optionId: "deny", name: "Deny", kind: "reject_once" as const },
    ];
    const waiting = broker.ask({ sessionId: a.id, providerId: "mock", title: "Run ls", options });
    await o.c.waitForEvent((e) => e.type === "permission.requested");

    // A desktop client launched afterwards: subscribing replays the card.
    const late = await hello(server.access.getOwnerToken());
    await late.c.call("session.subscribe", { id: b.id });
    await late.c.call("session.subscribe", { id: a.id });
    const replayed = await late.c.waitForEvent((e) => e.type === "permission.requested");
    expect(replayed.type === "permission.requested" && replayed.request.sessionId).toBe(a.id);

    // The desktop app only calls session.get (it never subscribes): that replays too.
    const desktop = await hello(server.access.getOwnerToken());
    await desktop.c.call("session.get", { id: a.id });
    await desktop.c.waitForEvent((e) => e.type === "permission.requested");

    // A guest of session A (even a viewer) sees it, as with the live broadcast.
    const { token: viewToken } = await o.c.call<{ token: string }>("invite.create", { sessionId: a.id, level: "view" });
    const viewer = await hello(viewToken, "browser");
    await viewer.c.call("session.subscribe", { id: a.id });
    await viewer.c.waitForEvent((e) => e.type === "permission.requested");

    // A guest of another session never does.
    const { token: otherToken } = await o.c.call<{ token: string }>("invite.create", { sessionId: b.id, level: "drive" });
    const other = await hello(otherToken, "browser");
    await other.c.call("session.subscribe", { id: b.id });
    await other.c.call("session.subscribe", { id: a.id }).catch(() => {});
    await sleep(50);
    expect(other.c.events.some((e) => e.type === "permission.requested")).toBe(false);

    // Answered requests aren't replayed.
    broker.respond(replayed.type === "permission.requested" ? replayed.request.requestId : "", "allow");
    expect(await waiting).toBe("allow");
    const again = await hello(server.access.getOwnerToken());
    await again.c.call("session.get", { id: a.id });
    await again.c.call("session.subscribe", { id: a.id });
    await sleep(50);
    expect(again.c.events.some((e) => e.type === "permission.requested")).toBe(false);
  });
});
