import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type DaemonEvent, type ModelInfo, type RemoteStatus } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { parseTailscaleStatus, portInUse, portServesTarget } from "../remote/tailscale.ts";
import { pairingAddresses } from "../auth/pairing.ts";
import { HostPolicy } from "../auth/host-policy.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";

const FAKE_CLI = join(import.meta.dir, "fixtures", "fake-tailscale.ts");
const DNS = "box.tail1234.ts.net";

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

/** What `tailscale status --json` says on a node with HTTPS and Funnel (trimmed real output). */
function readyStatus(overrides: { caps?: string[]; certDomains?: string[] | null; state?: string } = {}) {
  const caps = overrides.caps ?? [
    "funnel",
    "https",
    "https://tailscale.com/cap/funnel-ports?ports=443,8443,10000",
  ];
  return {
    Version: "1.104.5",
    BackendState: overrides.state ?? "Running",
    CertDomains: overrides.certDomains === undefined ? [DNS] : overrides.certDomains,
    Self: {
      DNSName: `${DNS}.`,
      HostName: "box",
      Capabilities: caps,
      CapMap: Object.fromEntries(caps.map((c) => [c, null])),
    },
  };
}

interface FakeState {
  status: unknown;
  config: Record<string, unknown>;
  calls: string[][];
  failServe?: boolean;
  failFunnel?: boolean;
}

let root: string;
let home: string;
let statePath: string;
let engine: SessionEngine;
let server: DaemonRpcServer;
let url: string;
let port: number;
let clients: TestClient[];

async function writeState(state: Partial<FakeState>): Promise<void> {
  await writeFile(statePath, JSON.stringify({ status: readyStatus(), config: {}, calls: [], ...state }));
}

async function readState(): Promise<FakeState> {
  return JSON.parse(await readFile(statePath, "utf8")) as FakeState;
}

function startServer(tailscale: string[] | null = [process.execPath, FAKE_CLI, statePath]) {
  server = new DaemonRpcServer(engine, {
    home,
    port: 0,
    hostname: "127.0.0.1",
    sweepIntervalMs: 60_000,
    tailscale,
    pwa: null,
  });
  const started = server.start();
  url = started.url;
  port = started.port;
}

async function owner(): Promise<TestClient> {
  const c = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
  clients.push(c);
  return c;
}

async function connectTo(wsUrl: string, token: string, kind: "browser" | "phone" = "browser"): Promise<TestClient> {
  const c = await TestClient.connect(wsUrl, token, { name: "Sam", kind });
  clients.push(c);
  return c;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-remote-"));
  home = join(root, "home");
  statePath = join(root, "tailscale-state.json");
  clients = [];
  await writeState({});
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
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("tailscale status parsing", () => {
  test("ready node: DNS name without the trailing dot, HTTPS and Funnel", () => {
    const s = parseTailscaleStatus(JSON.stringify(readyStatus()));
    expect(s).toMatchObject({ installed: true, running: true, dnsName: DNS, httpsEnabled: true, funnelAllowed: true });
    expect(s.problem).toBeUndefined();
    expect(s.funnelPorts).toEqual([443, 8443, 10000]);
  });

  test("one actionable line when blocked", () => {
    expect(parseTailscaleStatus(JSON.stringify(readyStatus({ state: "NeedsLogin" }))).problem).toBe(
      "Sign in to Tailscale on this computer.",
    );
    expect(parseTailscaleStatus(JSON.stringify(readyStatus({ state: "Stopped" }))).problem).toBe(
      "Start Tailscale on this computer.",
    );
    const noHttps = parseTailscaleStatus(JSON.stringify(readyStatus({ caps: [], certDomains: null })));
    expect(noHttps.problem).toBe("Turn on HTTPS certificates in the Tailscale admin console.");
    expect(noHttps.funnelAllowed).toBe(false);
  });

  test("serve config: foreground sessions count as taken; only our exact handler is ours", () => {
    const config = {
      Foreground: { abc: { TCP: { "443": { HTTPS: true } }, Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8091" } } } } } },
      TCP: { "4443": { HTTPS: true } },
      Web: { [`${DNS}:4443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:4789" }, "/x": { Proxy: "http://127.0.0.1:1" } } } },
    };
    expect(portInUse(config, 443)).toBe(true);
    expect(portInUse(config, 4443)).toBe(true);
    expect(portInUse(config, 8443)).toBe(false);
    // Two handlers there: someone added to it, so it isn't only ours any more.
    expect(portServesTarget(config, DNS, 4443, "http://127.0.0.1:4789")).toBe(false);
  });
});

describe("pairing addresses", () => {
  test("never LAN: loopback when bound to every interface, the HTTPS URL while serving", () => {
    expect(pairingAddresses({ bindHostname: "0.0.0.0", port: 4789 })).toEqual(["ws://127.0.0.1:4789"]);
    expect(pairingAddresses({ bindHostname: "::", port: 4789 })).toEqual(["ws://127.0.0.1:4789"]);
    expect(pairingAddresses({ bindHostname: "127.0.0.1", port: 4789 })).toEqual(["ws://127.0.0.1:4789"]);
    expect(pairingAddresses({ servedUrl: `https://${DNS}`, bindHostname: "0.0.0.0", port: 4789 })).toEqual([
      `https://${DNS}`,
    ]);
    // Agents on this machine still call back over loopback.
    expect(HostPolicy.callbackHost("0.0.0.0")).toBe("127.0.0.1");
  });
});

describe("remote.status", () => {
  test("without Tailscale, says what's missing", async () => {
    await server.stop();
    startServer(null);
    const o = await owner();
    const status = await o.call<RemoteStatus>("remote.status");
    expect(status.tailscale).toEqual({
      installed: false,
      running: false,
      problem: "Install Tailscale to use teacode from your other devices.",
    });
    expect(status.serve.active).toBe(false);
    await expect(o.call("remote.serve.start")).rejects.toThrow("Install Tailscale");
  });

  test("guests can't see or change remote access", async () => {
    const o = await owner();
    const session = await o.call<{ id: string }>("session.create", {});
    const { token } = await o.call<{ token: string }>("invite.create", { sessionId: session.id, level: "drive" });
    const g = await connectTo(url, token);
    expect(await rpcErrorCode(g.call("remote.status"))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("remote.serve.start"))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("remote.share.start", { sessionId: session.id }))).toBe(RpcErrorCodes.forbidden);
  });
});

describe("/ts-serve", () => {
  test("serves on 443, accepts the tailnet name only while serving, and removes only its own config", async () => {
    const o = await owner();
    const status = await o.call<RemoteStatus>("remote.serve.start");
    expect(status.serve).toEqual({ active: true, url: `https://${DNS}` });

    const state = await readState();
    expect(state.calls).toContainEqual(["serve", "--bg", "--https=443", `http://127.0.0.1:${port}`]);
    const recorded = JSON.parse(await readFile(join(home, "remote.json"), "utf8"));
    expect(recorded.serve).toMatchObject({ kind: "serve", httpsPort: 443, target: `http://127.0.0.1:${port}`, dnsName: DNS });

    const updated = await o.waitForEvent((e) => e.type === "remote.updated");
    expect((updated as Extract<DaemonEvent, { type: "remote.updated" }>).status.serve.active).toBe(true);

    // The served name and its https origin are accepted.
    const served = await fetch(`http://127.0.0.1:${port}/`, { headers: { Host: DNS, Origin: `https://${DNS}` } });
    expect(served.status).toBe(503); // no PWA built in this test, but past the host check
    const wrongOrigin = await fetch(`http://127.0.0.1:${port}/`, { headers: { Host: DNS, Origin: `http://${DNS}:${port}` } });
    expect(wrongOrigin.status).toBe(403);

    // Pairing offers the HTTPS URL, never a LAN address.
    const pc = await o.call<{ addresses: string[] }>("pair.begin");
    expect(pc.addresses).toEqual([`https://${DNS}`]);

    const remoteDevice = await TestClient.open(url, { Host: DNS, Origin: `https://${DNS}` });
    clients.push(remoteDevice);
    await remoteDevice.call("auth.hello", {
      token: server.access.getOwnerToken(),
      client: { name: "Phone", kind: "phone", capabilities: [] },
    });

    const stopped = await o.call<RemoteStatus>("remote.serve.stop");
    expect(stopped.serve).toEqual({ active: false });
    expect((await readState()).config.TCP).toEqual({});
    expect(existsSync(join(home, "remote.json"))).toBe(false);
    // Connections made through the served name are dropped, and the name is refused again.
    expect((await remoteDevice.closed).code).toBe(4403);
    const after = await fetch(`http://127.0.0.1:${port}/`, { headers: { Host: DNS } });
    expect(after.status).toBe(403);
    const pc2 = await o.call<{ addresses: string[] }>("pair.begin");
    expect(pc2.addresses).toEqual([`ws://127.0.0.1:${port}`]);
  });

  test("never clobbers someone else's config on 443", async () => {
    const theirs = {
      Foreground: {
        sess1: {
          TCP: { "443": { HTTPS: true } },
          Web: { [`${DNS}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:8091" } } } },
        },
      },
    };
    await writeState({ config: theirs });
    const o = await owner();
    const status = await o.call<RemoteStatus>("remote.serve.start");
    expect(status.serve.url).toBe(`https://${DNS}:4443`);
    await o.call("remote.serve.stop");
    const state = await readState();
    expect(state.config.Foreground).toEqual(theirs.Foreground);
    expect(state.calls.filter((c) => c.includes("off"))).toEqual([["serve", "--https=4443", "off"]]);
  });

  test("if the port was taken over after we set it up, stop leaves it alone", async () => {
    const o = await owner();
    await o.call("remote.serve.start");
    const state = await readState();
    (state.config.Web as Record<string, unknown>)[`${DNS}:443`] = {
      Handlers: { "/": { Proxy: "http://127.0.0.1:9999" } },
    };
    await writeFile(statePath, JSON.stringify(state));
    await o.call("remote.serve.stop");
    const after = await readState();
    expect(after.calls.some((c) => c.includes("off"))).toBe(false);
    expect((after.config.Web as Record<string, unknown>)[`${DNS}:443`]).toBeDefined();
    expect(existsSync(join(home, "remote.json"))).toBe(false);
  });

  test("a failed serve leaves nothing recorded", async () => {
    await writeState({ failServe: true });
    const o = await owner();
    await expect(o.call("remote.serve.start")).rejects.toThrow("Tailscale couldn't start serving teacode.");
    expect(existsSync(join(home, "remote.json"))).toBe(false);
    expect((await o.call<RemoteStatus>("remote.status")).serve.active).toBe(false);
  });

  test("blocked by HTTPS certificates: the problem line is the error", async () => {
    await writeState({ status: readyStatus({ caps: [], certDomains: null }) });
    const o = await owner();
    const status = await o.call<RemoteStatus>("remote.status");
    expect(status.tailscale.problem).toBe("Turn on HTTPS certificates in the Tailscale admin console.");
    await expect(o.call("remote.serve.start")).rejects.toThrow("Turn on HTTPS certificates");
  });

  test("stale config from a previous daemon is removed at startup, someone else's is not", async () => {
    await server.stop();
    const oldTarget = "http://127.0.0.1:4789";
    await writeState({
      config: {
        TCP: { "443": { HTTPS: true }, "8443": { HTTPS: true } },
        Web: {
          [`${DNS}:443`]: { Handlers: { "/": { Proxy: oldTarget } } },
          // Our recorded funnel port now points somewhere else: not ours any more.
          [`${DNS}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:1234" } } },
        },
        AllowFunnel: { [`${DNS}:8443`]: true },
      },
    });
    await mkdir(home, { recursive: true });
    await writeFile(
      join(home, "remote.json"),
      JSON.stringify({
        serve: { kind: "serve", dnsName: DNS, httpsPort: 443, target: oldTarget, createdAt: "2026-01-01T00:00:00Z" },
        share: {
          kind: "funnel",
          dnsName: DNS,
          httpsPort: 8443,
          target: "http://127.0.0.1:5555",
          sessionId: "s1",
          createdAt: "2026-01-01T00:00:00Z",
        },
      }),
    );
    startServer();
    for (let i = 0; i < 100 && existsSync(join(home, "remote.json")); i++) await sleep(50);
    expect(existsSync(join(home, "remote.json"))).toBe(false);
    const state = await readState();
    expect(state.calls.filter((c) => c.includes("off"))).toEqual([["serve", "--https=443", "off"]]);
    expect((state.config.Web as Record<string, unknown>)[`${DNS}:8443`]).toBeDefined();
  });

  test("daemon shutdown removes what it configured", async () => {
    const o = await owner();
    await o.call("remote.serve.start");
    o.close();
    await server.stop();
    expect((await readState()).config.TCP).toEqual({});
    expect(existsSync(join(home, "remote.json"))).toBe(false);
    startServer(); // for afterEach
  });
});

describe("/ts-share", () => {
  async function shareSetup() {
    const o = await owner();
    const shared = await o.call<{ id: string }>("session.create", { title: "Shared" });
    const other = await o.call<{ id: string }>("session.create", { title: "Other" });
    const status = await o.call<RemoteStatus>("remote.share.start", { sessionId: shared.id });
    const state = await readState();
    const funnelCall = state.calls.find((c) => c[0] === "funnel" && c[1] === "--bg")!;
    const gatewayTarget = funnelCall[3]!;
    const gatewayPort = Number(new URL(gatewayTarget).port);
    return { o, shared, other, status, gatewayPort, gatewayWs: `ws://127.0.0.1:${gatewayPort}/ws` };
  }

  test("funnels 8443 to a separate loopback gateway", async () => {
    const { status, gatewayPort } = await shareSetup();
    expect(status.share).toMatchObject({ active: true, url: `https://${DNS}:8443` });
    expect(gatewayPort).not.toBe(port);
    const recorded = JSON.parse(await readFile(join(home, "remote.json"), "utf8"));
    expect(recorded.share).toMatchObject({ kind: "funnel", httpsPort: 8443, target: `http://127.0.0.1:${gatewayPort}` });
  });

  test("the gateway accepts only invites to the shared session", async () => {
    const { o, shared, other, gatewayWs } = await shareSetup();
    // Owner token: refused and closed.
    const asOwner = await TestClient.open(gatewayWs);
    clients.push(asOwner);
    expect(
      await rpcErrorCode(
        asOwner.call("auth.hello", { token: server.access.getOwnerToken(), client: { name: "x", kind: "browser", capabilities: [] } }),
      ),
    ).toBe(RpcErrorCodes.unauthenticated);
    expect((await asOwner.closed).code).toBe(4401);

    // Paired device token: refused.
    const { device, token: deviceToken } = server.access.addDevice("Phone", "phone");
    expect(device.id).toBeTruthy();
    const asDevice = await TestClient.open(gatewayWs);
    clients.push(asDevice);
    expect(
      await rpcErrorCode(asDevice.call("auth.hello", { token: deviceToken, client: { name: "x", kind: "phone", capabilities: [] } })),
    ).toBe(RpcErrorCodes.unauthenticated);

    // Invite to another session: refused.
    const { token: otherInvite } = await o.call<{ token: string }>("invite.create", { sessionId: other.id, level: "drive" });
    const asOtherGuest = await TestClient.open(gatewayWs);
    clients.push(asOtherGuest);
    expect(
      await rpcErrorCode(
        asOtherGuest.call("auth.hello", { token: otherInvite, client: { name: "x", kind: "browser", capabilities: [] } }),
      ),
    ).toBe(RpcErrorCodes.unauthenticated);

    // Invite to the shared session: in, with the usual guest rules.
    const { token } = await o.call<{ token: string }>("invite.create", { sessionId: shared.id, level: "chat" });
    const g = await connectTo(gatewayWs, token);
    const list = await g.call<Array<{ id: string }>>("session.list");
    expect(list.map((s) => s.id)).toEqual([shared.id]);
    expect(await rpcErrorCode(g.call("session.get", { id: other.id }))).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("pair.begin"))).toBe(RpcErrorCodes.forbidden);
    // Events: only the shared session, never owner-only events.
    await o.call("remote.serve.start");
    await o.waitForEvent((e) => e.type === "remote.updated" && e.status.serve.active);
    await o.call("session.create", { title: "Third" });
    await sleep(100);
    expect(g.events.some((e) => e.type === "remote.updated" || e.type === "invites.updated")).toBe(false);
    expect(g.events.every((e) => !("sessionId" in e) || e.sessionId === shared.id)).toBe(true);
  });

  test("no pairing, no /api, no /health on the gateway", async () => {
    const { o, gatewayPort, gatewayWs } = await shareSetup();
    await o.call("pair.begin");
    const pairer = await TestClient.open(gatewayWs);
    clients.push(pairer);
    expect(
      await rpcErrorCode(pairer.call("auth.pair", { code: "0000-0000", device: { name: "x", kind: "phone" } })),
    ).toBe(RpcErrorCodes.forbidden);
    expect((await pairer.closed).code).toBe(4401);

    const base = `http://127.0.0.1:${gatewayPort}`;
    const api = await fetch(`${base}/api/notify`, {
      method: "POST",
      headers: { Authorization: `Bearer ${server.agentToken}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(api.status).toBe(404);
    expect((await fetch(`${base}/health`)).status).toBe(404);
    expect((await fetch(`${base}/anything/else`)).status).toBe(404);
  });

  test("gateway accepts the funnel name and origin, and nothing foreign", async () => {
    const { gatewayPort } = await shareSetup();
    const base = `http://127.0.0.1:${gatewayPort}`;
    expect((await fetch(`${base}/`, { headers: { Host: `${DNS}:8443`, Origin: `https://${DNS}:8443` } })).status).toBe(503);
    expect((await fetch(`${base}/`, { headers: { Host: "evil.example" } })).status).toBe(403);
    expect((await fetch(`${base}/`, { headers: { Host: DNS, Origin: `https://${DNS}` } })).status).toBe(403);
    // The daemon itself doesn't accept the name just because a session is shared.
    expect((await fetch(`http://127.0.0.1:${port}/`, { headers: { Host: DNS } })).status).toBe(403);
  });

  test("stop closes guests, removes the funnel and the gateway", async () => {
    const { o, shared, gatewayPort, gatewayWs } = await shareSetup();
    const { token } = await o.call<{ token: string }>("invite.create", { sessionId: shared.id, level: "view" });
    const g = await connectTo(gatewayWs, token);
    const status = await o.call<RemoteStatus>("remote.share.stop");
    expect(status.share).toEqual({ active: false });
    expect((await g.closed).code).toBe(4403);
    const state = await readState();
    expect(state.calls).toContainEqual(["funnel", "--https=8443", "off"]);
    expect(state.config.AllowFunnel).toEqual({});
    expect(existsSync(join(home, "remote.json"))).toBe(false);
    await expect(fetch(`http://127.0.0.1:${gatewayPort}/`)).rejects.toThrow();
    // Invites are untouched.
    expect((await o.call<unknown[]>("invite.list")).length).toBe(1);
  });

  test("deleting the shared session stops sharing", async () => {
    const { o, shared } = await shareSetup();
    await o.call("session.delete", { id: shared.id });
    const status = await o.call<RemoteStatus>("remote.status");
    expect(status.share.active).toBe(false);
    expect((await readState()).config.AllowFunnel).toEqual({});
  });

  test("uses 10000 when 8443 is taken, and requires Funnel", async () => {
    await writeState({
      config: {
        TCP: { "8443": { HTTPS: true } },
        Web: { [`${DNS}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:1" } } } },
      },
    });
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", {});
    const status = await o.call<RemoteStatus>("remote.share.start", { sessionId: s.id });
    expect(status.share.url).toBe(`https://${DNS}:10000`);
    await o.call("remote.share.stop");
    expect((await readState()).config.TCP).toEqual({ "8443": { HTTPS: true } });

    await writeState({ status: readyStatus({ caps: ["https"] }) });
    await expect(o.call("remote.share.start", { sessionId: s.id })).rejects.toThrow("Allow Funnel");
  });

  test("serve and share together use different ports", async () => {
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", {});
    const served = await o.call<RemoteStatus>("remote.serve.start");
    const shared = await o.call<RemoteStatus>("remote.share.start", { sessionId: s.id });
    expect(served.serve.url).toBe(`https://${DNS}`);
    expect(shared.share.url).toBe(`https://${DNS}:8443`);
    expect(shared.serve.active).toBe(true);
  });
});
