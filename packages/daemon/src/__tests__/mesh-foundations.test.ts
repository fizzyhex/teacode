import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AuthHelloResultSchema,
  DaemonEventSchema,
  HealthResponseSchema,
  PROTOCOL_VERSION,
  RpcErrorCodes,
  RpcMethods,
  SESSION_REF_PARAMS,
  formatSessionRef,
  isPeerSessionRef,
  localizeSessionRef,
  parseSessionRef,
  type AuthHelloResult,
  type DaemonEvent,
  type DaemonSettingsInfo,
  type ModelInfo,
} from "@teacode/protocol";
import { METHOD_RULES, authorize, preauthAllowed, ruleFor } from "../auth/authorization.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { loadDeviceIdentity } from "../mesh/device-identity.ts";
import { peerDisplayName, secondaryHostName, sshTargetName, tailnetShortName } from "../mesh/peer-names.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk } from "../models/types.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore } from "../storage/session-store.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

/** Methods teacode Mesh (protocol 2) added; all owner-only except the auth.peerLink handshake. */
const MESH_METHODS = [
  "settings.get",
  "settings.set",
  "peers.list",
  "peers.discover",
  "peer.link",
  "peer.unlink",
  "peer.install",
  "model.stream",
  "model.stream.cancel",
  "mcp.list",
  "mcp.setEnabled",
  "mcp.add",
  "mcp.remove",
  "mcp.restart",
  "mcp.call",
] as const;

describe("protocol v2: session refs", () => {
  test("parse and format plain and namespaced ids", () => {
    expect(parseSessionRef("abc-123")).toEqual({ deviceId: null, sessionId: "abc-123" });
    expect(parseSessionRef("@dev-1a2b/abc_9")).toEqual({ deviceId: "dev-1a2b", sessionId: "abc_9" });
    expect(formatSessionRef("dev-1a2b", "abc_9")).toBe("@dev-1a2b/abc_9");
    expect(formatSessionRef(null, "abc")).toBe("abc");
    expect(isPeerSessionRef("@d/s")).toBe(true);
    expect(isPeerSessionRef("s")).toBe(false);
    for (const bad of ["", "@", "@d", "@d/", "@/s", "d/s", "@d/s/t", "@d/../s", "@d/s x", "../x"]) {
      expect(parseSessionRef(bad)).toBeNull();
    }
    expect(() => formatSessionRef("bad/dev", "s")).toThrow();
    expect(() => formatSessionRef("d", "../s")).toThrow();
  });

  test("a ref to the daemon itself is local", () => {
    expect(localizeSessionRef("@me/s1", "me")).toEqual({ deviceId: null, sessionId: "s1" });
    expect(localizeSessionRef("@peer/s1", "me")).toEqual({ deviceId: "peer", sessionId: "s1" });
  });

  test("only the listed methods take a namespaced id; the rest still refuse it", () => {
    expect(RpcMethods["session.get"].safeParse({ id: "@dev-1/s1" }).success).toBe(true);
    expect(RpcMethods["chat.send"].safeParse({ sessionId: "@dev-1/s1", text: "hi" }).success).toBe(true);
    expect(RpcMethods["session.get"].safeParse({ id: "@dev-1/../s1" }).success).toBe(false);
    expect(RpcMethods["invite.create"].safeParse({ sessionId: "@dev-1/s1", level: "view" }).success).toBe(false);
    for (const [method, param] of Object.entries(SESSION_REF_PARAMS)) {
      expect(method in RpcMethods).toBe(true);
      expect(["id", "sessionId"]).toContain(param);
    }
  });
});

describe("protocol v2: hello, identity and events", () => {
  test("hello results from version 1 and version 2 daemons both parse", () => {
    const principal = { id: "owner", kind: "owner", name: "me" };
    const v1 = AuthHelloResultSchema.parse({ principal, protocolVersion: 1, host: "pc" });
    expect(v1.capabilities).toEqual([]);
    expect(v1.identity).toBeUndefined();
    const v2 = AuthHelloResultSchema.parse({
      principal,
      protocolVersion: 2,
      host: "pc",
      capabilities: ["mesh", "mcp"],
      identity: { teacode: true, version: "0.1.0", protocol: 2, deviceId: "dev-1", deviceName: "pc", os: "linux" },
    });
    expect(v2.capabilities).toEqual(["mesh", "mcp"]);
    expect(PROTOCOL_VERSION).toBe(2);
  });

  test("an old /health still parses; auth.hello takes kind daemon and an optional protocolVersion", () => {
    expect(HealthResponseSchema.safeParse({ ok: true, service: "teacode-daemon" }).success).toBe(true);
    const hello = { token: "t", client: { name: "laptop", kind: "daemon", capabilities: [] } };
    expect(RpcMethods["auth.hello"].safeParse(hello).success).toBe(true);
    expect(RpcMethods["auth.hello"].safeParse({ ...hello, client: { ...hello.client, protocolVersion: 2 } }).success).toBe(
      true,
    );
  });

  test("new events validate", () => {
    const events: DaemonEvent[] = [
      { type: "model.chunk", requestId: "r1", chunk: { type: "text_delta", delta: "hi" } },
      { type: "peer.install.progress", target: "coi-sim", step: "upload", status: "running" },
      {
        type: "peers.updated",
        peers: [
          {
            deviceId: "dev-2",
            name: "coi-sim",
            os: "win32",
            tailscale: { dnsName: "coi-sim.ts.net", ips: ["100.64.0.2"], online: true },
            teacode: null,
            ssh: { alias: "coi-sim", host: "coi-sim", installable: true },
            state: "installable",
            sameUser: true,
          },
        ],
      },
      {
        type: "mcp.updated",
        servers: [
          {
            id: "claude:blender",
            name: "blender",
            device: { id: "dev-1", name: "pc" },
            source: "claude",
            transport: "stdio",
            command: "uvx",
            envKeys: ["API_KEY"],
            enabled: true,
            status: "ready",
            tools: [{ name: "get_scene_info", inputSchema: { type: "object" } }],
          },
        ],
      },
    ];
    for (const e of events) expect(DaemonEventSchema.safeParse(e).success).toBe(true);
  });

  test("peer.link needs a target; mcp.add needs a command or url", () => {
    expect(RpcMethods["peer.link"].safeParse({}).success).toBe(false);
    expect(RpcMethods["peer.link"].safeParse({ dnsName: "coi-sim.ts.net" }).success).toBe(true);
    expect(RpcMethods["mcp.add"].safeParse({ name: "x", transport: "stdio" }).success).toBe(false);
    expect(RpcMethods["mcp.add"].safeParse({ name: "x", transport: "http", url: "http://127.0.0.1:9/mcp" }).success).toBe(
      true,
    );
  });
});

describe("authorization for teacode Mesh methods", () => {
  test("every new method is owner-only", () => {
    for (const m of MESH_METHODS) {
      expect(ruleFor(m)).toEqual({ kind: "owner" });
      const guest = { id: "inv", kind: "guest" as const, name: "g", level: "drive" as const, sessionId: "s1" };
      expect(authorize(guest, m, { sessionId: "s1" }, () => undefined).ok).toBe(false);
      expect(authorize({ id: "owner", kind: "owner", name: "me" }, m, {}, () => undefined).ok).toBe(true);
    }
    expect(Object.keys(METHOD_RULES).length).toBe(Object.keys(RpcMethods).length);
  });

  test("auth.peerLink is a pre-auth handshake on the tailnet serve listener only", () => {
    expect(ruleFor("auth.peerLink")).toEqual({ kind: "preauth", gateways: ["serve"] });
    expect(preauthAllowed("auth.peerLink", "serve")).toBe(true);
    expect(preauthAllowed("auth.peerLink", "main")).toBe(false);
    expect(preauthAllowed("auth.peerLink", "share")).toBe(false);
    expect(preauthAllowed("auth.pair", "share")).toBe(false);
    expect(preauthAllowed("auth.hello", "share")).toBe(true);
    expect(preauthAllowed("session.list", "main")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Against a running daemon (scratch home, chat and tmp dirs; port 0)
// ---------------------------------------------------------------------------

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
let home: string;
let engine: SessionEngine;
let server: DaemonRpcServer;
let url: string;
let httpBase: string;
let clients: TestClient[];

function startServer(): void {
  server = new DaemonRpcServer(engine, { home, port: 0, hostname: "127.0.0.1", pwa: null, tailscale: null });
  const started = server.start();
  url = started.url;
  httpBase = `http://127.0.0.1:${started.port}`;
}

async function owner(): Promise<TestClient> {
  const c = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
  clients.push(c);
  return c;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-mesh-"));
  home = join(root, "home");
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

describe("/health identity and device.json", () => {
  test("/health names this daemon; the id is persisted and survives a restart", async () => {
    const body = HealthResponseSchema.parse(await (await fetch(`${httpBase}/health`)).json());
    expect(body).toMatchObject({ ok: true, service: "teacode-daemon", teacode: true, protocol: PROTOCOL_VERSION });
    expect(body.deviceId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(body.os).toBe(process.platform);
    expect(typeof body.version).toBe("string");

    const stored = JSON.parse(await readFile(join(home, "device.json"), "utf8"));
    expect(stored.id).toBe(body.deviceId);
    expect(stored.name).toBe(body.deviceName);

    await server.stop();
    startServer();
    const again = HealthResponseSchema.parse(await (await fetch(`${httpBase}/health`)).json());
    expect(again.deviceId).toBe(body.deviceId);
  });

  test("a corrupt device.json gets a fresh, valid id", async () => {
    await writeFile(join(home, "device.json"), "{ nope");
    const fresh = loadDeviceIdentity(home);
    expect(fresh.id).toMatch(/^dev-[0-9a-f]{12}$/);
    expect(loadDeviceIdentity(home).id).toBe(fresh.id);
  });
});

describe("RPC: hello v2, stubs, session refs, settings", () => {
  test("hello reports protocol 2, capabilities and the same identity as /health", async () => {
    const c = await TestClient.open(url);
    clients.push(c);
    const hello = await c.call<AuthHelloResult>("auth.hello", {
      token: server.access.getOwnerToken(),
      client: { name: "Old desktop", kind: "desktop", capabilities: [] },
    });
    expect(hello.protocolVersion).toBe(2);
    expect(Array.isArray(hello.capabilities)).toBe(true);
    expect(hello.identity?.deviceId).toBe(server.device.id);
    expect(AuthHelloResultSchema.safeParse(hello).success).toBe(true);
  });

  test("a linked daemon can sign in as ClientKind daemon", async () => {
    const c = await TestClient.connect(url, server.access.getOwnerToken(), { name: "coi-sim", kind: "daemon" });
    clients.push(c);
    expect(await c.call("peers.list")).toEqual([]);
  });

  test("unimplemented Mesh methods answer notImplemented to the owner and forbidden to guests", async () => {
    const o = await owner();
    // Every Mesh method is implemented now. peer.install refuses an option-like target before any ssh runs.
    expect(await rpcErrorCode(o.call("peer.install", { target: "-oProxyCommand=x" }))).not.toBe(
      RpcErrorCodes.notImplemented,
    );
    expect(
      await o.call("model.stream", {
        requestId: "r1",
        request: { model: { provider: "mock", id: "claude-test" }, systemPrompt: "", messages: [], reasoning: "none" },
      }),
    ).toEqual({ accepted: true });

    const session = await o.call<{ id: string }>("session.create", {});
    const { token } = await o.call<{ token: string }>("invite.create", { sessionId: session.id, level: "drive" });
    const g = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
    clients.push(g);
    expect(await rpcErrorCode(g.call("mcp.list"))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("settings.get"))).toBe(RpcErrorCodes.forbidden);
    // A guest can't reach a peer session either, even through a namespaced id.
    expect(await rpcErrorCode(g.call("session.get", { id: `@other-dev/${session.id}` }))).toBe(RpcErrorCodes.forbidden);
  });

  test("@<this device>/<id> is the local session; @<unlinked device>/<id> is refused", async () => {
    const o = await owner();
    const session = await o.call<{ id: string }>("session.create", { title: "Here" });
    const local = await o.call<{ id: string; title: string }>("session.get", { id: `@${server.device.id}/${session.id}` });
    expect(local.id).toBe(session.id);
    expect(local.title).toBe("Here");
    expect(await rpcErrorCode(o.call("session.get", { id: `@dev-elsewhere/${session.id}` }))).toBe(-32000);
    expect(await rpcErrorCode(o.call("session.create", { device: "dev-elsewhere" }))).toBe(-32000);
    const here = await o.call<{ id: string }>("session.create", { device: server.device.id });
    expect(here.id).toMatch(/^[A-Za-z0-9_-]+$/);
    // includePeers with no linked devices lists the local sessions.
    const list = await o.call<{ id: string }[]>("session.list", { includePeers: true });
    expect(list.map((s) => s.id)).toContain(session.id);
  });

  test("settings: defaults, saving, key redaction and settings.updated", async () => {
    const o = await owner();
    const initial = await o.call<DaemonSettingsInfo>("settings.get");
    expect(initial).toEqual({
      approvals: false,
      approvalMode: "unrestricted",
      licensing: null,
      availableToDevices: false,
      endpoints: [],
      pushIdleMinutes: 3,
      appIcon: { variant: "riso-green-orange", form: "detailed" },
      memory: false,
      memoryDir: join(home, "memory"),
      // Magic images are always described, off with their defaults until the owner turns them on.
      magicImages: { enabled: false, hasKey: false, verified: false, licence: "any", hideSensitive: true },
      // "Open sites from web results without asking" is on by default.
      openSearchResults: true,
      // Discord voice is off until its downloads are installed.
      voice: { enabled: false, asr: "parakeet-tdt-0.6b-v2-int8", tts: "pocket-tts-int8", hasElevenLabsKey: false },
    });
    // The ElevenLabs key is kept, never shown.
    const voiced = await o.call<DaemonSettingsInfo>("settings.set", { voice: { elevenLabsKey: "el-secret" } });
    expect(voiced.voice?.hasElevenLabsKey).toBe(true);
    expect(JSON.stringify(voiced)).not.toContain("el-secret");
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).voice.elevenLabsKey).toBe("el-secret");
    // Memory is a plain switch, saved like the rest.
    expect((await o.call<DaemonSettingsInfo>("settings.set", { memory: true })).memory).toBe(true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).memory).toBe(true);
    // So is opening search results; only "off" is written down.
    expect((await o.call<DaemonSettingsInfo>("settings.set", { openSearchResults: false })).openSearchResults).toBe(false);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).openSearchResults).toBe(false);
    expect((await o.call<DaemonSettingsInfo>("settings.set", { openSearchResults: true })).openSearchResults).toBe(true);
    expect(JSON.parse(await readFile(join(home, "settings.json"), "utf8")).openSearchResults).toBeUndefined();

    const set = await o.call<DaemonSettingsInfo>("settings.set", {
      availableToDevices: true,
      endpoints: [{ name: "box-vllm", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-secret" }],
    });
    expect(set.availableToDevices).toBe(true);
    expect(set.endpoints).toEqual([{ id: "box-vllm", name: "box-vllm", baseUrl: "http://127.0.0.1:9/v1", hasApiKey: true }]);
    expect(JSON.stringify(set)).not.toContain("sk-secret");
    const ev = await o.waitForEvent((e) => e.type === "settings.updated");
    expect(JSON.stringify(ev)).not.toContain("sk-secret");

    // Omitting the key keeps it; "" clears it.
    await o.call("settings.set", { endpoints: [{ name: "box-vllm", baseUrl: "http://127.0.0.1:9/v1" }] });
    let saved = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    expect(saved.endpoints[0].apiKey).toBe("sk-secret");
    const cleared = await o.call<DaemonSettingsInfo>("settings.set", {
      endpoints: [{ name: "box-vllm", baseUrl: "http://127.0.0.1:9/v1", apiKey: "" }],
    });
    expect(cleared.endpoints[0]!.hasApiKey).toBe(false);
    saved = JSON.parse(await readFile(join(home, "settings.json"), "utf8"));
    expect(saved.endpoints[0].apiKey).toBeUndefined();
    expect(saved.availableToDevices).toBe(true);

    // The name is only a label: renaming keeps the id; a new one gets an id made from its name.
    const renamed = await o.call<DaemonSettingsInfo>("settings.set", {
      endpoints: [
        { id: "box-vllm", name: "Box (vLLM)", baseUrl: "http://127.0.0.1:9/v1" },
        { name: "Lab Box", baseUrl: "http://127.0.0.1:10/v1" },
      ],
    });
    expect(renamed.endpoints.map((e) => [e.id, e.name])).toEqual([
      ["box-vllm", "Box (vLLM)"],
      ["lab-box", "Lab Box"],
    ]);

    expect(await rpcErrorCode(o.call("settings.set", { endpoints: [{ name: "ok", baseUrl: "x" }] }))).toBe(-32602);
    expect(await rpcErrorCode(o.call("settings.set", { endpoints: [{ name: "  ", baseUrl: "http://127.0.0.1:9/v1" }] }))).toBe(-32602);
    expect(
      await rpcErrorCode(o.call("settings.set", { endpoints: [{ id: "bad id!", name: "ok", baseUrl: "http://127.0.0.1:9/v1" }] })),
    ).toBe(-32602);
  });
});

describe("peer names", () => {
  test("ssh alias, else tailnet name, else the reported name; the host name stays secondary", () => {
    expect(tailnetShortName("coi-sim.tail3129a7.ts.net")).toBe("coi-sim");
    expect(tailnetShortName("coi-sim.tail3129a7.ts.net.")).toBe("coi-sim");
    expect(tailnetShortName("100.117.100.83")).toBeUndefined();
    expect(tailnetShortName("fd7a:115c:a1e0::1")).toBeUndefined();
    expect(sshTargetName("coi-sim")).toBe("coi-sim");
    expect(sshTargetName("simul@coi-sim")).toBe("coi-sim");
    expect(sshTargetName("me@10.0.0.5")).toBeUndefined();
    expect(peerDisplayName({ dnsName: "coi-sim.tail3129a7.ts.net", reported: "XRSimPC" })).toBe("coi-sim");
    expect(peerDisplayName({ sshAlias: "sim", dnsName: "coi-sim.tail3129a7.ts.net", reported: "XRSimPC" })).toBe("sim");
    expect(peerDisplayName({ url: "https://coi-sim.tail3129a7.ts.net:8443", reported: "XRSimPC" })).toBe("coi-sim");
    expect(peerDisplayName({ reported: "XRSimPC" })).toBe("XRSimPC");
    expect(peerDisplayName({ dnsName: `${"x".repeat(60)}.ts.net` }).length).toBeLessThanOrEqual(32);
    expect(secondaryHostName("coi-sim", "XRSimPC")).toBe("XRSimPC");
    expect(secondaryHostName("coi-sim", "COI-SIM")).toBeUndefined();
  });
});
