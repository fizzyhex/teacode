/**
 * teacode Mesh phase 2: discovery, linking, federated sessions and remote
 * models, with two (or three) in-process daemons. Each has scratch home, chat
 * and tmp dirs, port 0, and a fake `tailscale` CLI. The tailnet `serve`
 * listener is real (opened through /ts-serve on the fake CLI); the peer
 * connector stands in for tailscaled: it points a daemon's tailnet URL at
 * that loopback listener and adds the Host and Tailscale-User-Login headers
 * tailscaled would set.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  RpcErrorCodes,
  type AskInfo,
  type DaemonSettingsInfo,
  type DeviceDependenciesInfo,
  type DaemonEvent,
  type DaemonIdentity,
  type McpServerInfo,
  type ModelInfo,
  type PeerInfo,
  type SessionDetail,
  type SessionSummary,
} from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { encodePng, FaviconService } from "../tools/favicons.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { daemonIdentity } from "../mesh/device-identity.ts";
import type { PeerConnector } from "../mesh/peer-link.ts";
import { matchSshAlias, parseSshConfig, parseTailnet } from "../mesh/peer-discovery.ts";
import { parseRemoteProvider, toRemoteRows } from "../mesh/remote-models.ts";
import { fileRefId } from "@teacode/protocol/file-links";
import { fakeTailnetState, type FakeNode } from "./fixtures/tailnet.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";

setDefaultTimeout(30_000);

const FAKE_CLI = join(import.meta.dir, "fixtures", "fake-tailscale.ts");
const MCP_FIXTURE = join(import.meta.dir, "fixtures", "mcp-fixture-server.ts");
const USERS = { "1": "me@github", "2": "someone-else@github" };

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

/** Answers with a fixed text; "slow" streams until aborted. Records what it was asked. */
function makeAdapter(reply: string) {
  const requests: StreamRequest[] = [];
  const mediaSeen: string[] = [];
  const adapter: ModelProviderAdapter = {
    async *stream(req): AsyncIterable<StreamChunk> {
      requests.push(req);
      const last = req.messages.at(-1);
      if (last?.role === "user") for (const m of last.media ?? []) mediaSeen.push(m.path);
      if (last?.role === "user" && last.content.includes("slow")) {
        for (let i = 0; i < 500; i++) {
          if (req.signal?.aborted) return;
          yield { type: "text_delta", delta: `tick${i} ` };
          await sleep(10);
        }
      }
      if (last?.role === "user" && last.content.includes("fail")) {
        yield { type: "error", message: "undefined is not an object (evaluating 'instrumentCache.get')" };
        return;
      }
      yield { type: "text_delta", delta: reply };
      yield { type: "done", stopReason: "stop" };
    },
  };
  return { adapter, requests, mediaSeen };
}

interface Daemon {
  name: string;
  id: string;
  dns: string;
  root: string;
  home: string;
  statePath: string;
  registry: ModelRegistry;
  engine: SessionEngine;
  server: DaemonRpcServer;
  url: string;
  owner: TestClient;
  requests: StreamRequest[];
  mediaSeen: string[];
  stopped: boolean;
}

/** Served tailnet name -> the loopback port `tailscale serve` points at. */
const servePorts = new Map<string, number>();
const daemons: Daemon[] = [];
const extraClients: TestClient[] = [];

/** What tailscaled does for a node owned by `login`: reach a served name, with its user header. */
function connectorFor(login: string): PeerConnector {
  return (url) => {
    const host = new URL(url).hostname;
    const port = servePorts.get(host);
    if (!port) throw new Error(`Nothing is served at ${host}`);
    return { wsUrl: `ws://127.0.0.1:${port}/ws`, headers: { Host: host, "Tailscale-User-Login": login } };
  };
}

async function makeDaemon(
  name: string,
  opts: {
    userId?: number;
    serve?: "command" | "setting" | false;
    peers?: FakeNode[];
    /** A live MCP hub (scratch home, user and codex folders), instead of the inert test default. */
    mcp?: boolean;
    /** The models of its own (default: MODEL). */
    models?: ModelInfo[];
    /** Where this daemon's lazy session folders go (default: the shared scratch root). */
    sessionsRoot?: string;
    /** The name it reports for itself (its OS host name); default `name`, which is also its tailnet name. */
    deviceName?: string;
    mesh?: ConstructorParameters<typeof DaemonRpcServer>[1] extends infer O
      ? O extends { mesh?: infer M }
        ? M
        : never
      : never;
  } = {},
): Promise<Daemon> {
  const userId = opts.userId ?? 1;
  const login = USERS[String(userId) as keyof typeof USERS];
  const root = await mkdtemp(join(tmpdir(), `teacode-fed-${name}-`));
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  // Both daemons run on this one host: give each its own device id and name.
  await writeFile(
    join(home, "device.json"),
    JSON.stringify({ id: `dev-${name}`, name: opts.deviceName ?? name, createdAt: new Date().toISOString() }),
  );
  const dns = `${name}.tail1234.ts.net`;
  const statePath = join(root, "tailscale-state.json");
  await writeFile(
    statePath,
    JSON.stringify(fakeTailnetState({ dnsName: dns, hostName: name, userId, users: USERS, peers: opts.peers })),
  );
  const { adapter, requests, mediaSeen } = makeAdapter(`hello from ${name}`);
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
  registry.registerModels(opts.models ?? [MODEL]);
  const engine = withEnv(
    opts.mcp
      ? {
          TEACODE_MCP_IN_TESTS: "1",
          TEACODE_HOME: home,
          HOME: join(root, "user"),
          USERPROFILE: join(root, "user"),
          CODEX_HOME: join(root, "user", ".codex"),
        }
      : {},
    () =>
      new SessionEngine({
        store: new SessionStore(
          { chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") },
          opts.sessionsRoot ? { sessionsRoot: () => opts.sessionsRoot! } : {},
        ),
        registry,
        // Each daemon keeps its own favicons (both run in this one process).
        favicons: new FaviconService({ dir: join(home, "favicons"), resolve: async () => [{ address: "93.184.216.34", family: 4 }] }),
      }),
  );
  const server = new DaemonRpcServer(engine, {
    home,
    port: 0,
    hostname: "127.0.0.1",
    pwa: null,
    sweepIntervalMs: 60_000,
    tailscale: [process.execPath, FAKE_CLI, statePath],
    mesh: { connector: connectorFor(login), discoveryIntervalMs: 0, minBackoffMs: 50, ...opts.mesh },
  });
  const { url } = server.start();
  const owner = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
  const d: Daemon = {
    name,
    id: `dev-${name}`,
    dns,
    root,
    home,
    statePath,
    registry,
    engine,
    server,
    url,
    owner,
    requests,
    mediaSeen,
    stopped: false,
  };
  daemons.push(d);
  if (opts.serve === "command") {
    await owner.call("remote.serve.start");
  } else if (opts.serve === "setting") {
    // "Available to my devices" turns /ts-serve on.
    await owner.call("settings.set", { availableToDevices: true });
    await owner.waitForEvent((e) => e.type === "remote.updated" && e.status.serve.active);
  }
  if (opts.serve) {
    const state = JSON.parse(await readFile(statePath, "utf8")) as { calls: string[][] };
    const call = state.calls.findLast((c) => c[0] === "serve" && c[1] === "--bg")!;
    servePorts.set(dns, Number(new URL(call[3]!).port));
  }
  return d;
}

/** Run `fn` with these env vars set, then put them back. */
function withEnv<T>(vars: Record<string, string>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function stopDaemon(d: Daemon): Promise<void> {
  if (d.stopped) return;
  d.stopped = true;
  servePorts.delete(d.dns);
  d.owner.close();
  await d.server.stop();
  await d.engine.shutdown();
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error("Timed out waiting for a condition");
}

function daemonDevices(d: Daemon) {
  return d.server.access.listDevices().filter((x) => x.kind === "daemon");
}

async function linkedPair(
  betaOpts: { mcp?: boolean; sessionsRoot?: string; models?: ModelInfo[] } = {},
  alphaOpts: { sessionsRoot?: string } = {},
): Promise<[Daemon, Daemon]> {
  const a = await makeDaemon("alpha", { serve: "command", ...alphaOpts });
  // Beta calls itself by its Windows host name; it's "beta" on the tailnet, and here.
  const b = await makeDaemon("beta", { serve: "setting", deviceName: "XRSimPC", ...betaOpts });
  const info = await a.owner.call<PeerInfo>("peer.link", { dnsName: b.dns });
  expect(info.state).toBe("linked");
  // Beta links back once it has recorded alpha.
  await waitFor(async () =>
    (await b.owner.call<PeerInfo[]>("peers.list")).some((p) => p.deviceId === a.id && p.state === "linked"),
  );
  await waitFor(() => b.server.mesh.linkFor(a.id)?.isOpen === true);
  return [a, b];
}

// Scratch env for anything that falls back to it (never the real ~/.teacode or ~/.chat).
const savedEnv: Record<string, string | undefined> = {};
let envRoot: string;
beforeAll(async () => {
  envRoot = await mkdtemp(join(tmpdir(), "teacode-fed-env-"));
  for (const [k, sub] of [
    ["TEACODE_HOME", "home"],
    ["TEACODE_CHAT_DIR", "chat"],
    ["TEACODE_TMP_DIR", "tmp"],
  ] as const) {
    savedEnv[k] = process.env[k];
    process.env[k] = join(envRoot, sub);
  }
});

afterAll(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await rm(envRoot, { recursive: true, force: true }).catch(() => {});
});

afterEach(async () => {
  for (const c of extraClients.splice(0)) c.close();
  for (const d of daemons.splice(0)) {
    await stopDaemon(d);
    await rm(d.root, { recursive: true, force: true }).catch(() => {});
  }
  servePorts.clear();
});

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

describe("discovery", () => {
  test("tailnet parsing reads Self, the User map and the Peer map", () => {
    const state = fakeTailnetState({
      dnsName: "me.tail1234.ts.net",
      hostName: "me",
      userId: 1,
      users: USERS,
      peers: [
        { ID: "n1", HostName: "box", DNSName: "box.tail1234.ts.net", OS: "linux", Online: true, UserID: 2, TailscaleIPs: ["100.64.0.9"] },
      ],
    });
    const status = {
      ...state.status,
      User: { "1": { LoginName: "me@github" }, "2": { LoginName: "someone-else@github" } },
      Peer: { "nodekey:x": state.peers[0] },
    };
    const tailnet = parseTailnet(JSON.stringify(status));
    expect(tailnet.running).toBe(true);
    expect(tailnet.self).toMatchObject({ dnsName: "me.tail1234.ts.net", userId: "1", user: "me@github", online: true });
    expect(tailnet.peers).toEqual([
      {
        nodeId: "n1",
        hostName: "box",
        dnsName: "box.tail1234.ts.net",
        os: "linux",
        online: true,
        userId: "2",
        user: "someone-else@github",
        ips: ["100.64.0.9"],
      },
    ]);
    expect(parseTailnet("not json")).toEqual({ running: false, self: null, peers: [] });
  });

  test("ssh config aliases match by HostName or IP; wildcards are ignored", () => {
    const aliases = parseSshConfig(
      "# mine\nHost coi-sim\n  HostName 100.117.100.83\n  User me\n\nHost box other\nHost *\n  ForwardAgent no\nHost=lab\n  HostName=lab.tail1234.ts.net\n",
    );
    expect(aliases).toEqual([
      { alias: "coi-sim", hostName: "100.117.100.83" },
      { alias: "box" },
      { alias: "other" },
      { alias: "lab", hostName: "lab.tail1234.ts.net" },
    ]);
    const node = (dns: string, ips: string[]) => ({ nodeId: "n", hostName: dns.split(".")[0]!, dnsName: dns, online: true, ips });
    expect(matchSshAlias(node("coi-sim-x.tail1234.ts.net", ["100.117.100.83"]), aliases)?.alias).toBe("coi-sim");
    expect(matchSshAlias(node("lab.tail1234.ts.net", []), aliases)?.alias).toBe("lab");
    expect(matchSshAlias(node("box.tail1234.ts.net", []), aliases)?.alias).toBe("box");
    expect(matchSshAlias(node("nope.tail1234.ts.net", ["100.64.0.5"]), aliases)).toBeUndefined();
  });

  test("peers.discover: teacode peers are linkable, SSH-only ones installable", async () => {
    const betaIdentity: DaemonIdentity = {
      teacode: true,
      version: "0.1.0",
      protocol: 2,
      deviceId: "dev-beta",
      deviceName: "beta",
      os: "linux",
      capabilities: ["mesh", "model-stream"],
    };
    const probed: string[] = [];
    const g = await makeDaemon("gamma", {
      peers: [
        { ID: "n1", HostName: "beta", DNSName: "beta.tail1234.ts.net", OS: "linux", Online: true, UserID: 1, TailscaleIPs: ["100.64.0.2"] },
        { ID: "n2", HostName: "COI-SIM", DNSName: "coi-sim.tail1234.ts.net", OS: "windows", Online: true, UserID: 1, TailscaleIPs: ["100.117.100.83", "fd7a:115c:a1e0::1"] },
        { ID: "n3", HostName: "printer", DNSName: "printer.tail1234.ts.net", Online: true, UserID: 2, TailscaleIPs: ["100.64.0.3"] },
        { ID: "n4", HostName: "old", DNSName: "old.tail1234.ts.net", Online: false, UserID: 1, TailscaleIPs: ["100.64.0.4"] },
        { ID: "n5", HostName: "ancient", DNSName: "ancient.tail1234.ts.net", Online: true, UserID: 2, TailscaleIPs: ["100.64.0.5"] },
      ],
      mesh: {
        probes: {
          async health(url) {
            probed.push(url);
            if (url === "https://beta.tail1234.ts.net:4443") return betaIdentity;
            if (url === "https://ancient.tail1234.ts.net") {
              return { teacode: true, version: "0.0.9", protocol: 1, deviceId: "", deviceName: "", os: "", capabilities: [] };
            }
            return null;
          },
          async tcp(host, port) {
            return host === "100.117.100.83" && port === 22;
          },
          sshConfig: () => "Host coi-sim\n  HostName 100.117.100.83\nHost *\n  User me\n",
        },
      },
    });
    const peers = await g.owner.call<PeerInfo[]>("peers.discover");
    expect(peers.map((p) => p.deviceId).sort()).toEqual(["dev-beta", "ts-n2", "ts-n5"]);

    const beta = peers.find((p) => p.deviceId === "dev-beta")!;
    expect(beta).toMatchObject({
      name: "beta",
      state: "linkable",
      sameUser: true,
      teacode: { version: "0.1.0", protocol: 2, url: "https://beta.tail1234.ts.net:4443" },
      tailscale: { dnsName: "beta.tail1234.ts.net", online: true, user: "me@github" },
    });
    const coi = peers.find((p) => p.deviceId === "ts-n2")!;
    expect(coi).toMatchObject({
      name: "coi-sim",
      state: "installable",
      teacode: null,
      ssh: { alias: "coi-sim", host: "coi-sim", installable: true },
      sameUser: true,
    });
    expect(peers.find((p) => p.deviceId === "ts-n5")).toMatchObject({ state: "incompatible", sameUser: false });
    // Offline peers aren't probed.
    expect(probed.some((u) => u.includes("old."))).toBe(false);
    await g.owner.waitForEvent((e) => e.type === "peers.updated");
    expect((await g.owner.call<PeerInfo[]>("peers.list")).length).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Linking
// ---------------------------------------------------------------------------

describe("linking", () => {
  test("same Tailscale user: one call links both ways, with device records on each side", async () => {
    const [a, b] = await linkedPair();
    const fromA = (await a.owner.call<PeerInfo[]>("peers.list")).find((p) => p.deviceId === b.id)!;
    // Called by its tailnet name here; the host name it reports is secondary.
    expect(fromA).toMatchObject({ name: "beta", hostName: "XRSimPC", state: "linked", teacode: { url: `https://${b.dns}` } });
    expect(fromA.teacode?.capabilities).toEqual(expect.arrayContaining(["mesh", "model-stream"]));
    expect(typeof fromA.rttMs).toBe("number");
    await a.owner.waitForEvent((e) => e.type === "peers.updated");

    // Each side made a revocable "daemon" device for the other.
    expect(daemonDevices(a).map((d) => d.name)).toEqual(["beta"]);
    expect(daemonDevices(b).map((d) => d.name)).toEqual(["alpha"]);
    const devices = await a.owner.call<{ name: string; kind: string; online: boolean }[]>("devices.list");
    expect(devices.find((d) => d.name === "beta")).toMatchObject({ kind: "daemon", online: true });

    // peers.json keeps the token, privately.
    const stored = JSON.parse(await readFile(join(a.home, "peers.json"), "utf8"));
    expect(stored.peers[0]).toMatchObject({ deviceId: b.id, url: `https://${b.dns}` });
    expect(typeof stored.peers[0].token).toBe("string");
    if (process.platform !== "win32") expect(statSync(join(a.home, "peers.json")).mode & 0o777).toBe(0o600);
  });

  test("another Tailscale user needs a pairing code shown on the device", async () => {
    const a = await makeDaemon("alpha", { serve: "command", userId: 1 });
    const b = await makeDaemon("beta", { serve: "command", userId: 2 });
    expect(await rpcErrorCode(a.owner.call("peer.link", { dnsName: b.dns }))).toBe(RpcErrorCodes.forbidden);
    // Nothing is left behind by the failed attempt.
    expect(daemonDevices(a)).toHaveLength(0);
    expect(daemonDevices(b)).toHaveLength(0);
    expect(await rpcErrorCode(a.owner.call("peer.link", { dnsName: b.dns, code: "AAAA-BBBB" }))).toBe(
      RpcErrorCodes.forbidden,
    );

    const { code } = await b.owner.call<{ code: string }>("pair.begin");
    const info = await a.owner.call<PeerInfo>("peer.link", { dnsName: b.dns, code });
    expect(info).toMatchObject({ deviceId: b.id, state: "linked" });
    await waitFor(() => b.server.mesh.linkFor(a.id)?.isOpen === true);
    // The code is single use.
    expect(await rpcErrorCode(a.owner.call("peer.link", { dnsName: b.dns, code }))).toBe(RpcErrorCodes.forbidden);
  });

  test("auth.peerLink is refused on the daemon's own listener, whatever headers it carries", async () => {
    const b = await makeDaemon("beta");
    const raw = await TestClient.open(b.url, { "Tailscale-User-Login": "me@github" });
    extraClients.push(raw);
    const identity: DaemonIdentity = {
      teacode: true,
      version: "0.1.0",
      protocol: 2,
      deviceId: "dev-evil",
      deviceName: "evil",
      os: "linux",
      capabilities: ["mesh"],
    };
    expect(await rpcErrorCode(raw.call("auth.peerLink", { identity }))).toBe(RpcErrorCodes.forbidden);
    expect(daemonDevices(b)).toHaveLength(0);
  });

  test("peer.unlink forgets the peer on both sides and revokes both device records", async () => {
    const [a, b] = await linkedPair();
    await waitFor(() => a.registry.list().some((m) => m.provider === `remote:${b.id}:mock`));
    expect(await a.owner.call("peer.unlink", { deviceId: b.id })).toEqual({ ok: true });
    expect(await a.owner.call<PeerInfo[]>("peers.list")).toEqual([]);
    expect(daemonDevices(a)).toHaveLength(0);
    expect(a.registry.list().some((m) => m.transport === "remote")).toBe(false);
    await waitFor(async () => (await b.owner.call<PeerInfo[]>("peers.list")).length === 0 && daemonDevices(b).length === 0);
    expect(await rpcErrorCode(a.owner.call("session.get", { id: `@${b.id}/abc` }))).toBe(-32000);
    expect(await rpcErrorCode(a.owner.call("peer.unlink", { deviceId: b.id }))).toBe(-32000);
  });

  test("revoking a linked daemon in /devices unlinks it", async () => {
    const [a, b] = await linkedPair();
    const record = daemonDevices(a)[0]!;
    await a.owner.call("devices.revoke", { id: record.id });
    await waitFor(async () => (await a.owner.call<PeerInfo[]>("peers.list")).length === 0);
    await waitFor(async () => (await b.owner.call<PeerInfo[]>("peers.list")).length === 0);
  });
});

// ---------------------------------------------------------------------------
// Federated sessions
// ---------------------------------------------------------------------------

describe("federated sessions", () => {
  test("list, chat, events, create and delete on a linked device; offline from the cache", async () => {
    const [a, b] = await linkedPair();
    const onBeta = await b.owner.call<SessionSummary>("session.create", { title: "On beta", cwd: b.root });
    const ref = `@${b.id}/${onBeta.id}`;

    const local = await a.owner.call<SessionSummary[]>("session.list", {});
    expect(local.some((s) => s.id === ref)).toBe(false);
    const all = await a.owner.call<SessionSummary[]>("session.list", { includePeers: true });
    const row = all.find((s) => s.id === ref)!;
    expect(row).toMatchObject({ title: "On beta", device: { id: b.id, name: "beta" } });
    expect(row.offline).toBeUndefined();
    // Beta lists alpha's sessions the same way, never its own back.
    const fromB = await b.owner.call<SessionSummary[]>("session.list", { includePeers: true });
    expect(fromB.some((s) => s.id.startsWith(`@${b.id}/`))).toBe(false);

    await a.owner.call("session.subscribe", { id: ref });
    await a.owner.call("chat.send", { sessionId: ref, text: "hi beta", mentions: [{ agent: "Claude" }] });
    const finished = await a.owner.waitForEvent<Extract<DaemonEvent, { type: "turn.finished" }>>(
      (e) => e.type === "turn.finished" && e.sessionId === ref,
      10_000,
    );
    expect(finished.error).toBeUndefined();
    await a.owner.waitForEvent((e) => e.type === "session.updated" && e.session.id === ref && e.session.device?.id === b.id);
    // Nothing un-namespaced from beta leaks into alpha's stream.
    expect(a.owner.events.some((e) => "sessionId" in e && e.sessionId === onBeta.id)).toBe(false);

    const detail = await a.owner.call<SessionDetail>("session.get", { id: ref });
    expect(detail.id).toBe(ref);
    expect(detail.device).toEqual({ id: b.id, name: "beta" });
    expect(detail.sections.map((s) => s.content).join("\n")).toContain("hello from beta");
    // It ran on beta, with beta's model.
    expect(b.requests.length).toBe(1);
    expect(a.requests.length).toBe(0);

    const created = await a.owner.call<SessionSummary>("session.create", { device: b.id, title: "Made from alpha" });
    expect(created.id).toMatch(new RegExp(`^@${b.id}/[A-Za-z0-9_-]+$`));
    expect(created.device?.id).toBe(b.id);
    expect((await b.owner.call<SessionSummary[]>("session.list")).some((s) => s.title === "Made from alpha")).toBe(true);
    await a.owner.call("session.delete", { id: created.id });
    expect((await b.owner.call<SessionSummary[]>("session.list")).some((s) => s.title === "Made from alpha")).toBe(false);

    // Beta goes away: its sessions stay listed from the last answer, marked offline.
    await a.owner.call("session.list", { includePeers: true });
    await stopDaemon(b);
    await waitFor(async () =>
      (await a.owner.call<PeerInfo[]>("peers.list")).some((p) => p.deviceId === b.id && p.state === "offline"),
    );
    const offline = await a.owner.call<SessionSummary[]>("session.list", { includePeers: true });
    expect(offline.find((s) => s.id === ref)).toMatchObject({ offline: true, device: { id: b.id } });
    expect(await rpcErrorCode(a.owner.call("session.get", { id: ref }))).toBe(-32000);
  });

  test("session.rename on a linked device's session is proxied, and the new title is re-emitted namespaced", async () => {
    const [a, b] = await linkedPair();
    const onBeta = await b.owner.call<SessionSummary>("session.create", { title: "Before", cwd: b.root });
    const ref = `@${b.id}/${onBeta.id}`;
    await a.owner.call("session.list", { includePeers: true });
    const res = await a.owner.call<SessionSummary>("session.rename", { id: ref, title: "After" });
    expect(res.id).toBe(ref);
    expect(res.title).toBe("After");
    await a.owner.waitForEvent((e) => e.type === "session.updated" && e.session.id === ref && e.session.title === "After");
    expect((await b.owner.call<SessionSummary>("session.get", { id: onBeta.id })).title).toBe("After");
  });

  test("a session deleted on a linked device is re-emitted with its namespaced id", async () => {
    const [a, b] = await linkedPair();
    const onBeta = await b.owner.call<SessionSummary>("session.create", { title: "Short lived", cwd: b.root });
    const ref = `@${b.id}/${onBeta.id}`;
    const before = await a.owner.call<SessionSummary[]>("session.list", { includePeers: true });
    expect(before.some((s) => s.id === ref)).toBe(true);

    await b.owner.call("session.delete", { id: onBeta.id });
    const ev = await a.owner.waitForEvent<Extract<DaemonEvent, { type: "session.deleted" }>>(
      (e) => e.type === "session.deleted" && e.sessionId === ref,
    );
    expect(ev.sessionId).toBe(ref);
    // Never the peer's plain id, and the cached peer list drops it without asking beta again.
    expect(a.owner.events.some((e) => e.type === "session.deleted" && e.sessionId === onBeta.id)).toBe(false);
    await stopDaemon(b);
    await waitFor(async () =>
      (await a.owner.call<PeerInfo[]>("peers.list")).some((p) => p.deviceId === b.id && p.state === "offline"),
    );
    const after = await a.owner.call<SessionSummary[]>("session.list", { includePeers: true });
    expect(after.some((s) => s.id === ref)).toBe(false);
  });

  test("guests never reach a linked device's sessions", async () => {
    const [a, b] = await linkedPair();
    const onBeta = await b.owner.call<SessionSummary>("session.create", {});
    const mine = await a.owner.call<SessionSummary>("session.create", {});
    const { token } = await a.owner.call<{ token: string }>("invite.create", { sessionId: mine.id, level: "drive" });
    const g = await TestClient.connect(a.url, token, { name: "Sam", kind: "browser" });
    extraClients.push(g);
    expect(await rpcErrorCode(g.call("session.get", { id: `@${b.id}/${onBeta.id}` }))).toBe(RpcErrorCodes.forbidden);
    const list = await g.call<SessionSummary[]>("session.list", { includePeers: true });
    expect(list.map((s) => s.id)).toEqual([mine.id]);
    expect(await rpcErrorCode(g.call("peers.list"))).toBe(RpcErrorCodes.forbidden);
  });
});

describe("lazy session folder through a peer", () => {
  // Driven as the PWA does: `session.create { device }` with no folder, `session.get` on opening it, then
  // `chat.send` by the namespaced session id with no `cwd`.
  test("a session created on a peer shows its pending folder, and the first message makes it there", async () => {
    const aRoot = await mkdtemp(join(tmpdir(), "teacode-lazy-a-"));
    const bRoot = await mkdtemp(join(tmpdir(), "teacode-lazy-b-"));
    try {
      const [a, b] = await linkedPair({ sessionsRoot: bRoot }, { sessionsRoot: aRoot });
      const created = await a.owner.call<SessionSummary>("session.create", { device: b.id });
      expect(created.device?.id).toBe(b.id);
      expect(created.cwd).toBeUndefined();
      expect(created.pendingCwd).toBeTruthy();
      expect(created.pendingCwd).toContain(created.id.split("/")[1]!.slice(0, 4));
      const listed = (await a.owner.call<SessionSummary[]>("session.list", { includePeers: true })).find((s) => s.id === created.id);
      expect(listed?.pendingCwd).toBe(created.pendingCwd);
      const plainId = created.id.split("/")[1]!;
      // Opened from the list: the detail carries it too, and nothing is made yet.
      const opened = await a.owner.call<SessionSummary>("session.get", { id: created.id });
      expect(opened.pendingCwd).toBe(created.pendingCwd);
      expect(opened.cwd).toBeUndefined();
      expect(await readdirSafe(bRoot)).toHaveLength(0);

      // The first message, sent to alpha with no folder as the PWA does.
      await a.owner.call("chat.send", { sessionId: created.id, text: "Find the tennis ball", mentions: [] });
      await a.owner.waitForEvent((e) => e.type === "session.updated" && e.session.id === created.id && !!e.session.cwd);
      const dirs = await readdirSafe(bRoot);
      expect(dirs).toHaveLength(1);
      expect(dirs[0]).toContain("find-tennis-ball");
      expect(dirs[0]).toContain(plainId);
      expect(await readdirSafe(aRoot)).toHaveLength(0);

      const onBeta = await b.owner.call<SessionSummary>("session.get", { id: plainId });
      expect(onBeta.cwd).toContain(dirs[0]!);
      expect(onBeta.pendingCwd).toBeUndefined();
      const viaAlpha = await a.owner.call<SessionSummary>("session.get", { id: created.id });
      expect(viaAlpha.cwd).toBe(onBeta.cwd);
      expect(viaAlpha.pendingCwd).toBeUndefined();
    } finally {
      await rm(aRoot, { recursive: true, force: true });
      await rm(bRoot, { recursive: true, force: true });
    }
  });

  test("a local session is unchanged: its folder is made on this device", async () => {
    const aRoot = await mkdtemp(join(tmpdir(), "teacode-lazy-a-"));
    const bRoot = await mkdtemp(join(tmpdir(), "teacode-lazy-b-"));
    try {
      const [a, b] = await linkedPair({ sessionsRoot: bRoot }, { sessionsRoot: aRoot });
      const created = await a.owner.call<SessionSummary>("session.create", {});
      expect(created.pendingCwd).toBeTruthy();
      await a.owner.call("chat.send", { sessionId: created.id, text: "Find the tennis ball", mentions: [] });
      await a.owner.waitForEvent((e) => e.type === "session.updated" && e.session.id === created.id && !!e.session.cwd);
      const dirs = await readdirSafe(aRoot);
      expect(dirs).toHaveLength(1);
      expect(dirs[0]).toContain("find-tennis-ball");
      expect(await readdirSafe(bRoot)).toHaveLength(0);
      expect(b.server.mesh.linkFor(a.id)?.isOpen).toBe(true);
    } finally {
      await rm(aRoot, { recursive: true, force: true });
      await rm(bRoot, { recursive: true, force: true });
    }
  });
});

async function readdirSafe(dir: string): Promise<string[]> {
  return readdir(dir).catch(() => []);
}

// ---------------------------------------------------------------------------
// Remote models
// ---------------------------------------------------------------------------

describe("remote models", () => {
  test("rows: API models stream, vendor agents open sessions there, nothing transitive", () => {
    const rows = toRemoteRows(
      [
        MODEL,
        { ...MODEL, id: "sonnet", provider: "claude-code", transport: "claude-code" },
        { ...MODEL, id: "gpt", provider: "codex", transport: "codex-app-server", placeholder: true },
        { ...MODEL, id: "far", provider: "remote:dev-x:mock", transport: "remote", device: { id: "dev-x", name: "x" } },
      ],
      { id: "dev-beta", name: "beta" },
    );
    expect(rows.map((r) => [r.provider, r.id, r.runsOn])).toEqual([
      ["remote:dev-beta:mock", "claude-test", "remote-stream"],
      ["remote:dev-beta:claude-code", "sonnet", "remote-session"],
    ]);
    expect(rows.every((r) => r.transport === "remote" && r.device?.name === "beta")).toBe(true);
    expect(parseRemoteProvider("remote:dev-beta:openai:compat")).toEqual({ deviceId: "dev-beta", provider: "openai:compat" });
    expect(parseRemoteProvider("mock")).toBeNull();
  });

  test("a linked device's API model runs a local turn, streamed through the peer", async () => {
    const [a, b] = await linkedPair();
    await waitFor(() => a.registry.list().some((m) => m.provider === `remote:${b.id}:mock`));
    const row = a.registry.list().find((m) => m.provider === `remote:${b.id}:mock`)!;
    expect(row).toMatchObject({ transport: "remote", runsOn: "remote-stream", device: { id: b.id, name: "beta" } });
    const listed = await a.owner.call<ModelInfo[]>("models.list");
    expect(listed.some((m) => m.provider === row.provider)).toBe(true);

    // `@model@device` picks the peer's; a plain mention prefers this device's own.
    expect(a.registry.resolveMention({ agent: "claude-test@beta" })?.model.provider).toBe(row.provider);
    expect(a.registry.resolveMention({ agent: "Claude", model: `claude-test@${b.id}` })?.model.provider).toBe(row.provider);
    expect(a.registry.resolveMention({ agent: "Claude" })?.model.provider).toBe("mock");
    expect(a.registry.resolveMention({ agent: "claude-test@nowhere" })).toBeNull();
    // Beta lists alpha's models, but never its own back through alpha.
    await waitFor(() => b.registry.list().some((m) => m.provider === `remote:${a.id}:mock`));
    expect(b.registry.list().some((m) => m.provider.startsWith(`remote:${a.id}:remote:`))).toBe(false);

    const s = await a.owner.call<SessionSummary>("session.create", { cwd: a.root });
    await a.owner.call("session.subscribe", { id: s.id });
    await a.owner.call("chat.send", {
      sessionId: s.id,
      text: "use beta",
      mentions: [{ agent: "Claude", provider: row.provider, model: "claude-test" }],
    });
    const finished = await a.owner.waitForEvent<Extract<DaemonEvent, { type: "turn.finished" }>>(
      (e) => e.type === "turn.finished" && e.sessionId === s.id,
      10_000,
    );
    expect(finished.error).toBeUndefined();
    const detail = await a.owner.call<SessionDetail>("session.get", { id: s.id });
    expect(detail.sections.map((x) => x.content).join("\n")).toContain("hello from beta");
    // The session (and its tools) stayed here: beta only ran the model call, with alpha's tools offered.
    expect(a.requests.length).toBe(0);
    expect(b.requests.length).toBe(1);
    expect(b.requests[0]!.tools.length).toBeGreaterThan(0);
    expect((await b.owner.call<SessionSummary[]>("session.list")).length).toBe(0);
  });

  test("a peer's stream error fails the turn visibly, and the transcript keeps it", async () => {
    const [a, b] = await linkedPair();
    await waitFor(() => a.registry.list().some((m) => m.provider === `remote:${b.id}:mock`));
    const row = a.registry.list().find((m) => m.provider === `remote:${b.id}:mock`)!;
    const s = await a.owner.call<SessionSummary>("session.create", { cwd: a.root });
    await a.owner.call("session.subscribe", { id: s.id });
    await a.owner.call("chat.send", {
      sessionId: s.id,
      text: "please fail",
      mentions: [{ agent: "Claude", provider: row.provider, model: "claude-test" }],
    });
    const finished = await a.owner.waitForEvent<Extract<DaemonEvent, { type: "turn.finished" }>>(
      (e) => e.type === "turn.finished" && e.sessionId === s.id,
      10_000,
    );
    expect(finished.error).toContain("instrumentCache");
    // Reopened later (another client, a restart), the turn still says why it failed.
    const detail = await a.owner.call<SessionDetail>("session.get", { id: s.id });
    expect(detail.turns.at(-1)?.error).toContain("instrumentCache");
  });

  test("a linked device's model with adapters: the strength chosen here reaches that device's server", async () => {
    const [a, b] = await linkedPair({ models: [{ ...MODEL, adapters: [{ name: "Open", label: "Open" }] }] });
    await waitFor(() => a.registry.list().some((m) => m.provider === `remote:${b.id}:mock`));
    const row = a.registry.list().find((m) => m.provider === `remote:${b.id}:mock`)!;
    expect(row.adapters).toEqual([{ name: "Open", label: "Open" }]);
    const s = await a.owner.call<SessionSummary>("session.create", { cwd: a.root });
    const turn = async (text: string) => {
      a.owner.events.length = 0;
      await a.owner.call("chat.send", { sessionId: s.id, text, mentions: [{ agent: "Claude", provider: row.provider, model: "claude-test" }] });
      await a.owner.waitForEvent((e) => e.type === "turn.finished" && e.sessionId === s.id, 10_000);
    };
    await a.owner.call("session.subscribe", { id: s.id });
    await turn("one");
    await a.owner.call("session.setAdapters", { sessionId: s.id, provider: row.provider, model: "claude-test", adapters: { Open: 0.5 } });
    await turn("two");
    // The beta side turns them into its server's ids (off when none is said).
    expect(b.requests.map((r) => r.adapters)).toEqual([undefined, { Open: 0.5 }]);
  });

  test("model.stream: chunks go to the caller only, media arrive as files, cancel stops it", async () => {
    const b = await makeDaemon("beta");
    const c = await TestClient.connect(b.url, b.server.access.getOwnerToken(), { name: "alpha", kind: "daemon" });
    extraClients.push(c);
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    expect(
      await c.call("model.stream", {
        requestId: "r1",
        request: {
          model: { provider: "mock", id: "claude-test" },
          systemPrompt: "",
          messages: [{ role: "user", content: "slow please", media: [{ kind: "image", mimeType: "image/png", base64: png, name: "x.png" }] }],
          reasoning: "none",
        },
      }),
    ).toEqual({ accepted: true });
    await c.waitForEvent((e) => e.type === "model.chunk" && e.requestId === "r1" && e.chunk.type === "text_delta");
    expect(b.mediaSeen).toHaveLength(1);
    expect(await readFile(b.mediaSeen[0]!)).toEqual(Buffer.from("89504e470d0a1a0a", "hex"));

    expect(await c.call("model.stream.cancel", { requestId: "r1" })).toEqual({ ok: true });
    const end = await c.waitForEvent<Extract<DaemonEvent, { type: "model.chunk" }>>(
      (e) => e.type === "model.chunk" && e.requestId === "r1" && (e.chunk.type === "done" || e.chunk.type === "error"),
    );
    expect(end.chunk).toEqual({ type: "done", stopReason: "aborted" });
    await waitFor(() => !existsSync(b.mediaSeen[0]!));
    expect(b.owner.events.some((e) => e.type === "model.chunk")).toBe(false);
    expect(await c.call("model.stream.cancel", { requestId: "r1" })).toEqual({ ok: false });

    // A whole call, and a model that isn't here.
    await c.call("model.stream", {
      requestId: "r2",
      request: { model: { provider: "mock", id: "claude-test" }, systemPrompt: "", messages: [{ role: "user", content: "hi" }], reasoning: "none" },
    });
    const done = await c.waitForEvent<Extract<DaemonEvent, { type: "model.chunk" }>>(
      (e) => e.type === "model.chunk" && e.requestId === "r2" && e.chunk.type === "done",
    );
    expect(done.chunk.type).toBe("done");
    const text = c.events
      .filter((e): e is Extract<DaemonEvent, { type: "model.chunk" }> => e.type === "model.chunk" && e.requestId === "r2")
      .map((e) => (e.chunk.type === "text_delta" ? e.chunk.delta : ""))
      .join("");
    expect(text).toBe("hello from beta");
    expect(
      await rpcErrorCode(
        c.call("model.stream", {
          requestId: "r3",
          request: { model: { provider: "mock", id: "nope" }, systemPrompt: "", messages: [], reasoning: "none" },
        }),
      ),
    ).toBe(-32000);
  });

  test("stopping a turn on a remote model cancels the stream on the peer", async () => {
    const [a, b] = await linkedPair();
    await waitFor(() => a.registry.list().some((m) => m.provider === `remote:${b.id}:mock`));
    const s = await a.owner.call<SessionSummary>("session.create", { cwd: a.root });
    await a.owner.call("chat.send", {
      sessionId: s.id,
      text: "slow one",
      mentions: [{ agent: "Claude", provider: `remote:${b.id}:mock`, model: "claude-test" }],
    });
    await waitFor(() => b.requests.length === 1);
    await sleep(50);
    await a.owner.call("chat.stop", { sessionId: s.id });
    await a.owner.waitForEvent((e) => e.type === "turn.finished" && e.sessionId === s.id, 10_000);
    await waitFor(() => b.requests[0]!.signal?.aborted === true);
  });
});

// ---------------------------------------------------------------------------
// Serving, SSH-install links and device records
// ---------------------------------------------------------------------------

describe("serving and install links", () => {
  test('turning "Available to my devices" off stops serving on the tailnet', async () => {
    const d = await makeDaemon("delta", { serve: "setting" });
    expect(d.server.remote.serveUrl).toBe(`https://${d.dns}`);
    await d.owner.call("settings.set", { availableToDevices: false });
    await d.owner.waitForEvent((e) => e.type === "remote.updated" && !e.status.serve.active);
    expect(d.server.remote.serveUrl).toBeUndefined();
    const state = JSON.parse(await readFile(d.statePath, "utf8")) as { calls: string[][] };
    expect(state.calls.some((c) => c[0] === "serve" && c.includes("off"))).toBe(true);
  });

  test("after an SSH install the new daemon links back; older records for us there are replaced", async () => {
    const a = await makeDaemon("alpha", { serve: "command" });
    const b = await makeDaemon("beta", { serve: "setting" });
    // An earlier install's record (untagged), another peer's, and what `mint-device --peer-id` makes now.
    b.server.access.addDevice("alpha", "daemon");
    b.server.access.addDevice("other", "daemon", { peerDeviceId: "dev-other" });
    const minted = b.server.access.addDevice("alpha", "daemon", { peerDeviceId: a.id });
    const note = await a.server.mesh.completeInstall({
      url: `https://${b.dns}`,
      token: minted.token,
      identity: daemonIdentity(b.server.device),
      dnsName: b.dns,
      sshAlias: "beta-box",
    });
    expect(note).toBeUndefined();
    // Installed through the ssh alias "beta-box": that's its name here, through the link-back too.
    expect((await a.owner.call<PeerInfo[]>("peers.list")).find((p) => p.deviceId === b.id)?.name).toBe("beta-box");
    await waitFor(() => a.server.mesh.linkFor(b.id)?.isOpen === true);
    await waitFor(() => b.server.mesh.linkFor(a.id)?.isOpen === true);
    await waitFor(() => daemonDevices(b).filter((x) => x.name === "alpha").length === 1);
    expect(daemonDevices(b).map((x) => x.name).sort()).toEqual(["alpha", "other"]);
    expect(daemonDevices(a)).toHaveLength(1);
    expect(b.server.mesh.store.get(a.id)?.url).toBe(`https://${a.dns}`);
  });

  test("a device still named after its OS host takes its tailnet name", async () => {
    const d = await makeDaemon("delta", { deviceName: hostname() });
    await waitFor(() => d.server.device.name === "delta");
    expect(JSON.parse(await readFile(join(d.home, "device.json"), "utf8")).name).toBe("delta");
    expect((await fetch(`${d.url.replace(/^ws/, "http").replace(/\/ws$/, "")}/health`).then((r) => r.json())).deviceName).toBe("delta");
    // A name the owner chose stays.
    const e = await makeDaemon("epsilon", { deviceName: "My Desk" });
    expect(await e.server.mesh.adoptTailnetName()).toBe(false);
    expect(e.server.device.name).toBe("My Desk");
  });

  test("an install from a device that isn't served says so, and links one way", async () => {
    const g = await makeDaemon("gamma");
    const b = await makeDaemon("beta", { serve: "setting" });
    const minted = b.server.access.addDevice("gamma", "daemon", { peerDeviceId: g.id });
    const note = await g.server.mesh.completeInstall({
      url: `https://${b.dns}`,
      token: minted.token,
      identity: daemonIdentity(b.server.device),
      dnsName: b.dns,
    });
    expect(note).toContain('"Available to my devices"');
    await waitFor(() => g.server.mesh.linkFor(b.id)?.isOpen === true);
    expect(b.server.mesh.store.get(g.id)).toBeUndefined();
  });

  test("re-linking a device leaves one device record for it on each side", async () => {
    const [a, b] = await linkedPair();
    // Forget it here only (as if peers.json were lost), then link again.
    a.server.mesh.store.remove(b.id);
    a.server.mesh.linkFor(b.id)?.stop();
    await a.owner.call<PeerInfo>("peer.link", { dnsName: b.dns });
    await waitFor(() => b.server.mesh.linkFor(a.id)?.isOpen === true);
    expect(daemonDevices(a)).toHaveLength(1);
    expect(daemonDevices(b)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// MCP across devices
// ---------------------------------------------------------------------------

describe("macros on a linked device", () => {
  test("macros.list for a peer session lists what that device offers it", async () => {
    const [a, b] = await linkedPair();
    const session = await b.engine.createSession({});
    const here = await a.owner.call<unknown[]>("macros.list", { sessionId: `@${b.id}/${session.id}`, cwd: "/not/there" });
    expect(here).toEqual(await b.owner.call<unknown[]>("macros.list", { sessionId: session.id }));
    expect(await rpcErrorCode(a.owner.call("macros.list", { sessionId: "@dev-nowhere/abc" }))).toBe(-32000);
  });
});

describe("path chips on a linked device", () => {
  test("files.stat for a peer session is answered by that device, from its disk", async () => {
    const [a, b] = await linkedPair();
    await writeFile(join(b.root, "notes.txt"), "on beta");
    const session = await b.owner.call<SessionSummary>("session.create", { cwd: b.root });
    const files = ["notes.txt", "gone.txt"].map((path) => ({ label: path, path }));
    await b.owner.call("chat.send", { sessionId: session.id, text: "see these", files, mentions: [] });
    const ref = `@${b.id}/${session.id}`;
    type Stat = { cwd: string | null; entries: { path: string; exists: boolean; absolutePath?: string }[] };
    let r: Stat | null = null;
    await waitFor(async () => {
      r = await a.owner.call<Stat>("files.stat", { sessionId: ref, paths: ["notes.txt", "gone.txt", "unnamed.txt"] });
      return r.entries[0]!.exists;
    });
    expect(r!.cwd).toBe(b.root);
    expect(r!.entries.map((e) => [e.path, e.exists])).toEqual([
      ["notes.txt", true],
      ["gone.txt", false],
      ["unnamed.txt", false],
    ]);
    expect(r!.entries[0]!.absolutePath).toBe(join(b.root, "notes.txt"));
    // Alpha's own disk has no such session: a plain id is still alpha's.
    expect(await rpcErrorCode(a.owner.call("files.stat", { sessionId: session.id, paths: ["notes.txt"] }))).toBe(-32000);
    expect(await rpcErrorCode(a.owner.call("files.stat", { sessionId: "@dev-nowhere/abc", paths: [] }))).toBe(-32000);
  });

  test("/files for a peer session is answered by that device, so its pictures show here", async () => {
    // A Discord-made sandboxed session on coi-sim embeds `![fish](./fish.svg)`; the desktop
    // and the phone app on another device ask their own daemon, which only knew its own disk.
    const [a, b] = await linkedPair();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4"/></svg>';
    await writeFile(join(b.root, "fish.svg"), svg);
    const session = await b.owner.call<SessionSummary>("session.create", { cwd: b.root });
    // The transcript names the picture by a path relative to the session's folder.
    const files = [{ label: "fish.svg", path: "./fish.svg" }];
    await b.owner.call("chat.send", { sessionId: session.id, text: "see this", files, mentions: [] });
    const ref = fileRefId("./fish.svg");
    const ns = `@${b.id}/${session.id}`;
    const ownerToken = a.server.access.getOwnerToken();
    const httpOf = (d: Daemon) => d.url.replace(/^ws/, "http").replace(/\/ws$/, "");
    const get = (path: string, token = ownerToken, method = "GET", d = a) =>
      fetch(`${httpOf(d)}${path}`, { method, headers: { Authorization: `Bearer ${token}` } });

    // Beta serves it itself; alpha had answered a plain 404 for the namespaced id.
    await waitFor(async () => (await get(`/files/${session.id}/${ref}`, b.server.access.getOwnerToken(), "GET", b)).ok);

    // Through alpha, by the namespaced id, URL-encoded (the PWA) or as written.
    for (const id of [encodeURIComponent(ns), ns]) {
      const res = await get(`/files/${id}/${ref}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(svg);
      const head = await get(`/files/${id}/${ref}`, ownerToken, "HEAD");
      expect(head.status).toBe(200);
    }
    // A file the transcript doesn't name: beta's refusal, passed on with its reason.
    const missing = await get(`/files/${encodeURIComponent(ns)}/${fileRefId("./other.svg")}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ reason: "missing" });
    // No token: sign in. A guest of a local session never reaches a peer's files.
    expect((await get(`/files/${encodeURIComponent(ns)}/${ref}`, "")).status).toBe(401);
    const mine = await a.owner.call<SessionSummary>("session.create", {});
    const { token: guest } = await a.owner.call<{ token: string }>("invite.create", { sessionId: mine.id, level: "drive" });
    expect((await get(`/files/${encodeURIComponent(ns)}/${ref}`, guest)).status).toBe(404);
    // An unlinked device: unreachable.
    const gone = await get(`/files/${encodeURIComponent(`@dev-nowhere/${session.id}`)}/${ref}`);
    expect(gone.status).toBe(502);
    expect(await gone.json()).toEqual({ reason: "unreachable" });
  });

  test("/media for a peer session is answered by that device, so pictures sent with a message show here", async () => {
    const [a, b] = await linkedPair();
    const session = await b.owner.call<SessionSummary>("session.create", { cwd: b.root });
    const png = encodePng(2, 2, new Uint8Array(16).fill(200));
    const attachments = [{ name: "image #1", kind: "image", mimeType: "image/png", base64: Buffer.from(png).toString("base64") }];
    await b.owner.call("chat.send", { sessionId: session.id, text: "[image #1]", attachments, mentions: [] });
    let sent: { path: string } | undefined;
    await waitFor(async () => {
      const d = await a.owner.call<SessionDetail>("session.get", { id: `@${b.id}/${session.id}` });
      return !!(sent = d.messages[0]?.attachments?.[0]);
    });
    const file = basename(sent!.path);
    const ns = `@${b.id}/${session.id}`;
    const ownerToken = a.server.access.getOwnerToken();
    const get = (path: string, token = ownerToken, method = "GET") =>
      fetch(`${a.url.replace(/^ws/, "http").replace(/\/ws$/, "")}${path}`, { method, headers: { Authorization: `Bearer ${token}` } });

    for (const id of [encodeURIComponent(ns), ns]) {
      const res = await get(`/media/${id}/media/${file}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("image/png");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array(png));
      expect((await get(`/media/${id}/media/${file}`, ownerToken, "HEAD")).status).toBe(200);
    }
    // Media only: never the session's own records, nor a way out of its folder.
    for (const path of ["meta.json", "session.jsonl", "..%2F..%2Fx.png", "media/%2e%2e/x.png", "media/other.png"]) {
      expect((await get(`/media/${encodeURIComponent(ns)}/${path}`)).status).toBe(404);
    }
    // The owner alone, signed in; an unlinked device can't be reached.
    const mine = await a.owner.call<SessionSummary>("session.create", {});
    const { token: guest } = await a.owner.call<{ token: string }>("invite.create", { sessionId: mine.id, level: "drive" });
    expect((await get(`/media/${encodeURIComponent(ns)}/media/${file}`, guest)).status).toBe(404);
    expect((await get(`/media/${encodeURIComponent(ns)}/media/${file}`, "")).status).toBe(401);
    expect((await get(`/media/${encodeURIComponent(`@dev-nowhere/${session.id}`)}/media/${file}`)).status).toBe(502);
  });
});

describe("favicons on a linked device", () => {
  test("a peer session's chip icon comes from that device's daemon, owner only; a copy is kept here", async () => {
    const [a, b] = await linkedPair();
    // Beta opened the site, so it has the icon (a dark one on a transparent background).
    const w = 16;
    const rgba = new Uint8Array(w * w * 4);
    for (let i = 0; i < w * w; i++) if (i % w > 3 && i % w < 12) rgba.set([20, 20, 24, 255], i * 4);
    const png = encodePng(w, w, rgba);
    await b.engine.favicons.fromPeer("github.com", async () => png);
    const ownerToken = a.server.access.getOwnerToken();
    const httpOf = (d: Daemon) => d.url.replace(/^ws/, "http").replace(/\/ws$/, "");
    const get = (path: string, token = ownerToken) => fetch(`${httpOf(a)}${path}`, { headers: { Authorization: `Bearer ${token}` } });

    // Alpha never opened it: its own route has nothing.
    expect((await get("/favicon/github.com")).status).toBe(404);
    const viaPeer = `/favicon/${encodeURIComponent(`@${b.id}/github.com`)}`;
    const res = await get(viaPeer);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Teacode-Icon-Backing")).toBe("light");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(png);
    // A copy is kept here: alpha's own route serves it now, and with beta gone too.
    expect((await get("/favicon/github.com")).status).toBe(200);
    await stopDaemon(b);
    expect((await get(viaPeer)).status).toBe(200);
    // Owner only: a guest of a local session never reaches a linked device; no token: sign in.
    const mine = await a.owner.call<SessionSummary>("session.create", {});
    const { token: guest } = await a.owner.call<{ token: string }>("invite.create", { sessionId: mine.id, level: "drive" });
    expect((await get(`/favicon/${encodeURIComponent(`@${b.id}/other.example`)}`, guest)).status).toBe(404);
    expect((await get(viaPeer, "")).status).toBe(401);
    // An unlinked device: none. A malformed one: not found.
    expect((await get(`/favicon/${encodeURIComponent("@dev-nowhere/other.example")}`)).status).toBe(404);
    expect((await get(`/favicon/${encodeURIComponent("@bad/id/x")}`)).status).toBe(404);
  });
});

describe("MCP servers on a linked device", () => {
  test("listed, called through the hub, toggled and restarted from here; never echoed back", async () => {
    const [a, b] = await linkedPair({ mcp: true });
    const added = await b.owner.call<McpServerInfo>("mcp.add", {
      name: "fixture",
      transport: "stdio",
      command: process.execPath,
      args: ["run", MCP_FIXTURE],
    });
    const remoteReady = async () =>
      (await a.owner.call<McpServerInfo[]>("mcp.list")).find((s) => s.id === added.id && s.device.id === b.id);
    await waitFor(async () => (await remoteReady())?.status === "ready", 20_000);
    const seen = (await remoteReady())!;
    expect(seen.tools.map((t) => t.name).sort()).toEqual(["add", "echo"]);
    // Only beta's own servers come over; beta doesn't get its own back through alpha.
    expect((await a.owner.call<McpServerInfo[]>("mcp.list")).every((s) => s.device.id === b.id)).toBe(true);
    expect(await b.owner.call<McpServerInfo[]>("mcp.list")).toHaveLength(1);

    // Agents here get it, and the call runs on beta.
    const tool = (await a.engine.mcp.agentTools()).find((t) => t.device === b.id && t.tool === "add")!;
    expect(tool.name).toBe("mcp__fixture_beta__add");
    const sum = await a.engine.mcp.callAgentTool(undefined, tool.name, { a: 2, b: 3 });
    expect(sum.structuredContent).toEqual({ sum: 5 });

    // Toggle and restart on beta from alpha.
    const off = await a.owner.call<McpServerInfo>("mcp.setEnabled", { serverId: added.id, device: b.id, enabled: false });
    expect(off).toMatchObject({ enabled: false, status: "disabled" });
    expect((await b.owner.call<McpServerInfo[]>("mcp.list"))[0]?.enabled).toBe(false);
    expect((await a.engine.mcp.agentTools()).some((t) => t.device === b.id)).toBe(false);
    await a.owner.call("mcp.setEnabled", { serverId: added.id, device: b.id, enabled: true });
    const restarted = await a.owner.call<McpServerInfo>("mcp.restart", { serverId: added.id, device: b.id });
    expect(restarted).toMatchObject({ id: added.id, enabled: true });
    expect(restarted.device.id).toBe(b.id);

    // Beta goes away: its servers leave alpha's list.
    await stopDaemon(b);
    await waitFor(async () => (await a.owner.call<McpServerInfo[]>("mcp.list")).length === 0);
  }, 60_000);
});

describe("asks on a linked device", () => {
  test("listed, evented and answered from here, through the link", async () => {
    const [a, b] = await linkedPair();
    const session = await b.engine.createSession({});
    const ref = `@${b.id}/${session.id}`;
    await a.owner.call("session.subscribe", { id: ref });
    const ask = await b.engine.asks.create({
      sessionId: session.id,
      background: true,
      questions: [
        {
          question: "Ship it?",
          header: "Ship",
          multiSelect: false,
          options: [
            { label: "Yes", description: "Now" },
            { label: "No", description: "Later" },
          ],
        },
      ],
    });
    const created = await a.owner.waitForEvent<Extract<DaemonEvent, { type: "ask.created" }>>(
      (e) => e.type === "ask.created" && e.sessionId === ref,
    );
    expect(created.ask.sessionId).toBe(ref);
    const listed = await a.owner.call<AskInfo[]>("ask.list", { sessionId: ref });
    expect(listed.map((x) => [x.id, x.sessionId])).toEqual([[ask.id, ref]]);
    await a.owner.call("ask.answer", { sessionId: ref, askId: ask.id, answers: { "Ship it?": ["Yes"] } });
    expect((await b.engine.asks.get(session.id, ask.id))?.status).toBe("answered");
    await a.owner.waitForEvent((e) => e.type === "ask.answered" && e.sessionId === ref);
  });
});

describe("settings on a linked device", () => {
  test("peer.settings.get reads the device's settings through the link, secrets only as has-flags", async () => {
    const [a, b] = await linkedPair();
    await b.owner.call("settings.set", {
      memory: true,
      magicImages: { enabled: true, clientId: "id-on-beta", clientSecret: "secret-on-beta" },
      endpoints: [{ name: "gpu", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-on-beta" }],
    });
    const info = await a.owner.call<DaemonSettingsInfo>("peer.settings.get", { deviceId: b.id });
    expect(info.memory).toBe(true);
    expect(info.magicImages).toMatchObject({ enabled: true, hasKey: true });
    expect(info.endpoints).toEqual([expect.objectContaining({ name: "gpu", hasApiKey: true })]);
    // A folder over there means nothing here, and nothing secret came across.
    expect(info.memoryDir).toBeUndefined();
    const wire = JSON.stringify(info);
    for (const secret of ["secret-on-beta", "id-on-beta", "sk-on-beta"]) expect(wire).not.toContain(secret);
  });

  test("peer.settings.set changes switches and choices there, and the device tells its own clients", async () => {
    const [a, b] = await linkedPair();
    const seen = b.owner.waitForEvent((e) => e.type === "settings.updated" && e.settings.memory === true);
    const info = await a.owner.call<DaemonSettingsInfo>("peer.settings.set", {
      deviceId: b.id,
      patch: {
        memory: true,
        webSearch: { backend: "searxng", searxngUrl: "http://127.0.0.1:8888" },
        magicImages: { enabled: true, licence: "cc0", hideSensitive: false },
        openSearchResults: false,
      },
    });
    expect(info).toMatchObject({
      memory: true,
      webSearch: { backend: "searxng", searxngUrl: "http://127.0.0.1:8888" },
      magicImages: { enabled: true, licence: "cc0", hideSensitive: false },
      openSearchResults: false,
    });
    await seen;
    const onBeta = await b.owner.call<DaemonSettingsInfo>("settings.get");
    expect(onBeta).toMatchObject({ memory: true, magicImages: { enabled: true, licence: "cc0" } });
    // Only beta changed.
    expect((await a.owner.call<DaemonSettingsInfo>("settings.get")).memory).toBeFalsy();
  });

  test("keys, model servers and reachability can't be sent over the mesh", async () => {
    const [a, b] = await linkedPair();
    for (const patch of [
      { magicImages: { clientId: "x", clientSecret: "y" } },
      { availableToDevices: false },
      { endpoints: [{ name: "gpu", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk" }] },
      { appIcon: { form: "leaf" } },
    ]) {
      expect(await rpcErrorCode(a.owner.call("peer.settings.set", { deviceId: b.id, patch }))).toBe(-32602);
    }
    const onBeta = await b.owner.call<DaemonSettingsInfo>("settings.get");
    expect(onBeta.magicImages?.hasKey ?? false).toBe(false);
    expect(onBeta.availableToDevices).toBe(true);
    expect(onBeta.endpoints).toEqual([]);
  });

  test("a linked daemon calling settings.set directly may change only what peer.settings.set allows", async () => {
    const [, b] = await linkedPair();
    // Another daemon's owner-device record on beta, as a link signs in with.
    const { token } = b.server.access.addDevice("gamma", "daemon");
    const peer = await TestClient.connect(b.url, token, { name: "gamma", kind: "daemon" });
    extraClients.push(peer);
    expect(
      await rpcErrorCode(peer.call("settings.set", { magicImages: { clientId: "x", clientSecret: "y" } })),
    ).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(peer.call("settings.set", { availableToDevices: false }))).toBe(RpcErrorCodes.forbidden);
    expect(
      await rpcErrorCode(peer.call("settings.set", { endpoints: [{ name: "x", baseUrl: "http://127.0.0.1:9/v1" }] })),
    ).toBe(RpcErrorCodes.forbidden);
    expect((await peer.call<DaemonSettingsInfo>("settings.set", { memory: true })).memory).toBe(true);
    const onBeta = await b.owner.call<DaemonSettingsInfo>("settings.get");
    expect(onBeta).toMatchObject({ availableToDevices: true, endpoints: [] });
    expect(onBeta.magicImages?.hasKey ?? false).toBe(false);
    // The owner's own devices still change everything.
    await b.owner.call("settings.set", { magicImages: { clientId: "x", clientSecret: "y" } });
    expect((await b.owner.call<DaemonSettingsInfo>("settings.get")).magicImages?.hasKey).toBe(true);
  });

  test("peer.dependencies reads a device's optional tools and installs only its voice downloads", async () => {
    const [a, b] = await linkedPair();
    const deps = await a.owner.call<DeviceDependenciesInfo>("peer.dependencies.status", { deviceId: b.id });
    expect(deps.voice?.state).toBe("off");
    const removed = await a.owner.call<{ ok: boolean }>("peer.dependencies.install", { deviceId: b.id, target: "voice-remove" });
    expect(removed.ok).toBe(true);
    // System installers stay with the device: refused by the schema here…
    for (const target of ["git", "uv", "agent-browser", "sandbox-toolchain"]) {
      expect(await rpcErrorCode(a.owner.call("peer.dependencies.install", { deviceId: b.id, target }))).toBe(-32602);
    }
    // …and by the device itself, for a linked daemon calling it directly.
    const { token } = b.server.access.addDevice("gamma", "daemon");
    const peer = await TestClient.connect(b.url, token, { name: "gamma", kind: "daemon" });
    extraClients.push(peer);
    expect(await rpcErrorCode(peer.call("dependencies.install", { target: "git" }))).toBe(RpcErrorCodes.forbidden);
    expect((await peer.call<{ ok: boolean }>("dependencies.install", { target: "voice-remove" })).ok).toBe(true);
  });

  test("owner only; an unlinked or offline device says so", async () => {
    const [a, b] = await linkedPair();
    const mine = await a.owner.call<SessionSummary>("session.create", {});
    const { token } = await a.owner.call<{ token: string }>("invite.create", { sessionId: mine.id, level: "drive" });
    const g = await TestClient.connect(a.url, token, { name: "Sam", kind: "browser" });
    extraClients.push(g);
    expect(await rpcErrorCode(g.call("peer.settings.get", { deviceId: b.id }))).toBe(RpcErrorCodes.forbidden);
    expect(
      await rpcErrorCode(g.call("peer.settings.set", { deviceId: b.id, patch: { memory: true } })),
    ).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(g.call("peer.dependencies.status", { deviceId: b.id }))).toBe(RpcErrorCodes.forbidden);
    expect(
      await rpcErrorCode(g.call("peer.dependencies.install", { deviceId: b.id, target: "voice" })),
    ).toBe(RpcErrorCodes.forbidden);
    expect(await rpcErrorCode(a.owner.call("peer.settings.get", { deviceId: "dev-nowhere" }))).toBe(-32000);
    await stopDaemon(b);
    await waitFor(() => a.server.mesh.linkFor(b.id)?.isOpen !== true);
    expect(await rpcErrorCode(a.owner.call("peer.settings.get", { deviceId: b.id }))).toBe(-32000);
  });
});
