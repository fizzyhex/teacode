// What the daemon does for a sandboxed session outside its sandbox (S2):
// per-session agent tokens, files the daemon opens by path, the browser's
// URLs, delegation targets, and which endpoints an agent token opens. The
// sandbox's worker is faked (commands run as plain bash, see sandbox-core).

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import type { AskCallback, SandboxBackend } from "../sandbox/backend.ts";
import type { WorkerTransport } from "../sandbox/host.ts";
import { classifySandboxUrl, isBlockedAddress, pathInRoots, vetHost, type HostResolver } from "../sandbox/limits.ts";
import { executeWebFetch } from "../tools/web-tools.ts";
import { canRunSandboxed } from "../sandbox/models.ts";
import type { DaemonToWorker, WorkerPolicy, WorkerToDaemon } from "../sandbox/protocol.ts";
import type { NetworkAsk } from "../sandbox/types.ts";
import { SandboxWorkerCore } from "../sandbox/worker-core.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore } from "../storage/session-store.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

setDefaultTimeout(30_000);

class FakeBackend implements SandboxBackend {
  wrapped: { command: string; env: Record<string, string> }[] = [];
  private shell = "bash";
  async initialize(policy: WorkerPolicy, _ask: AskCallback): Promise<void> {
    this.shell = policy.shell;
  }
  async wrap(command: string, opts: { cwd: string; env: Record<string, string> }) {
    this.wrapped.push({ command, env: opts.env });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("TEACODE_")) env[k] = v;
    return { argv: [this.shell, "-c", command], env: { ...env, ...opts.env, PATH: process.env.PATH ?? "" } };
  }
  async reset(): Promise<void> {}
}

function inProcessTransport(backend: SandboxBackend): WorkerTransport {
  const msgCbs: ((m: WorkerToDaemon) => void)[] = [];
  const exitCbs: ((r: string) => void)[] = [];
  const core = new SandboxWorkerCore(backend, (m) => queueMicrotask(() => msgCbs.forEach((cb) => cb(m))));
  let closed = false;
  return {
    send: (m: DaemonToWorker) => queueMicrotask(() => !closed && core.handle(m)),
    onMessage: (cb) => void msgCbs.push(cb),
    onExit: (cb) => void exitCbs.push(cb),
    close: () => {
      if (closed) return;
      closed = true;
      void core.shutdown();
      exitCbs.forEach((cb) => cb("closed"));
    },
  };
}

class QuietAdapter implements ModelProviderAdapter {
  async *stream(_req: StreamRequest): AsyncIterable<StreamChunk> {
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
}

const base = { contextWindow: 200_000, supportsPromptCache: false, supportsReasoning: false, defaultReasoning: "none" as const };
const LOOP: ModelInfo = { ...base, transport: "pi-ai", id: "loop", provider: "fakeloop", displayName: "Loop", agentAlias: "Loop" };
const VENDOR: ModelInfo = { ...base, transport: "acp", id: "sonnet", provider: "fakevendor", displayName: "Vendor Sonnet", agentAlias: "Vendor" };

let root: string;
let engine: SessionEngine;
let server: DaemonRpcServer;
let http: string;
let wsUrl: string;
let backend: FakeBackend;
const asks: NetworkAsk[] = [];
let boxed: string;
let plain: string;
let proj: string;
let outside: string;

const post = (token: string, path: string, body: Record<string, unknown>) =>
  fetch(`${http}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

/**
 * The token a session's agent shell acts with. A sandboxed shell holds only a
 * sentinel for it (srt's proxy swaps the real one in on the way to the daemon,
 * which these tests skip): checked here, then the session's real token.
 */
async function shellToken(sessionId: string): Promise<string> {
  const out = await engine.runBashFromMcp({ sessionId, command: 'echo "tok=$TEACODE_DAEMON_TOKEN"', title: "env" });
  const seen = /tok=(\S*)/.exec(out.outputForAgent)?.[1] ?? "";
  if (!(await engine.sandbox.isSandboxed(sessionId))) return seen;
  expect(seen).toMatch(/^tcsentinel_[0-9a-f]{40}$/);
  return engine.agentTokens.issue(sessionId, { sandboxed: true });
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "teacode-sbx-limits-"));
  backend = new FakeBackend();
  const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }, { sessionsRoot: () => join(root, "sessions") });
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[LOOP.provider, new QuietAdapter()], [VENDOR.provider, new QuietAdapter()]]) });
  registry.registerModels([LOOP, VENDOR]);
  engine = new SessionEngine({
    store,
    registry,
    sandbox: {
      availability: async () => ({ ok: true }),
      transport: () => inProcessTransport(backend),
      stage: async () => ({ srtWin: process.platform === "win32" ? "C:\\fake\\srt-win.exe" : null, runtime: { binDir: join(root, "bin"), uv: null } }),
      forgetRoots: async () => {},
      python: null,
      tools: null,
      root: join(root, "sbx-root"),
      dbPath: join(root, "home", "sandbox.db"),
      home: join(root, "home"),
      log: () => {},
    },
  });
  engine.sandbox.setNetworkAsker(async (ask) => {
    asks.push(ask);
    return "deny";
  });
  server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", pwa: null, tailscale: null });
  const started = server.start();
  http = `http://127.0.0.1:${started.port}`;
  wsUrl = `ws://127.0.0.1:${started.port}/ws`;

  proj = join(root, "proj");
  outside = join(root, "outside");
  mkdirSync(proj, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "secret.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(proj, "mine.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  boxed = (await engine.createSession({ cwd: proj })).id;
  await engine.sandbox.setSandboxed(boxed, true);
  plain = (await engine.createSession({ cwd: root })).id;
});

afterAll(async () => {
  await server?.stop();
  await engine?.shutdown();
  rmSync(root, { recursive: true, force: true });
});

describe("per-session agent tokens", () => {
  test("a sandboxed shell gets its session's flagged token, never the daemon's agent token", async () => {
    const token = await shellToken(boxed);
    expect(token).toMatch(/^tcs_/);
    expect(token).not.toBe(server.agentToken);
    expect(engine.agentTokens.resolve(token)).toEqual({ sessionId: boxed, sandboxed: true });
    // Nothing the sandbox was handed carries the daemon's agent or owner token.
    const handed = backend.wrapped.flatMap((w) => Object.values(w.env)).join("\n");
    expect(handed).not.toContain(server.agentToken);
    expect(handed).not.toContain(server.access.getOwnerToken());
    // An unsandboxed shell: a token of its own session, unflagged.
    const other = await shellToken(plain);
    expect(engine.agentTokens.resolve(other)).toEqual({ sessionId: plain, sandboxed: false });
  });

  test("a session token acts for its own session only; a subagent of it is fine", async () => {
    const token = await shellToken(boxed);
    const cross = await post(token, "/api/notify", { sessionId: plain, message: "hi from elsewhere" });
    expect(cross.status).toBe(403);
    expect(((await cross.json()) as { error: string }).error).toMatch(/another session/);
    expect((await post(token, "/api/notify", { sessionId: boxed, message: "mine" })).status).toBe(200);
    // No sessionId: the token's session.
    expect((await post(token, "/api/shell/list", {})).status).toBe(200);
    expect((await post(token, "/api/shell/list", { subagentId: "abc123" })).status).toBe(200);
    // The memory API too.
    expect((await post(token, "/api/memory", { sessionId: plain, args: ["list"] })).status).toBe(403);
  });

  test("the daemon's agent token can't act for a sandboxed session; an unsandboxed one keeps working", async () => {
    expect((await post(server.agentToken, "/api/shell/list", { sessionId: boxed })).status).toBe(403);
    expect((await post(server.agentToken, "/api/shell/list", { sessionId: plain })).status).toBe(200);
  });

  test("agent tokens open no WebSocket session, /media or /files", async () => {
    const token = await shellToken(boxed);
    for (const t of [token, server.agentToken]) {
      const c = await TestClient.open(wsUrl);
      expect(await rpcErrorCode(c.call("auth.hello", { token: t, client: { name: "X", kind: "desktop", capabilities: [] } }))).toBe(
        RpcErrorCodes.unauthenticated,
      );
      const media = await fetch(`${http}/media/${boxed}/media/x.png`, { headers: { authorization: `Bearer ${t}` } });
      expect(media.status).toBe(401);
      const file = await fetch(`${http}/files/${boxed}/${"0".repeat(32)}`, { headers: { authorization: `Bearer ${t}` } });
      expect(file.status).toBe(401);
    }
  });

  test("deleting the session revokes its tokens", async () => {
    const gone = (await engine.createSession({ cwd: root })).id;
    const token = await shellToken(gone);
    expect((await post(token, "/api/shell/list", {})).status).toBe(200);
    await engine.deleteSession(gone);
    expect((await post(token, "/api/shell/list", {})).status).toBe(401);
  });
});

describe("files the daemon opens for a sandboxed session", () => {
  test("media outside the session's folders is refused, inside is fine", async () => {
    const token = await shellToken(boxed);
    const event = (mediaPath: string) => ({ tool: "read", title: "read", status: "completed", mediaPath, mediaKind: "image", mimeType: "image/png" });
    const out = await post(token, "/api/tool-event", event(join(outside, "secret.png")));
    expect(out.status).toBe(403);
    expect(((await out.json()) as { error: string }).error).toMatch(/outside this sandboxed session's folders/);
    expect((await post(token, "/api/tool-event", event(join(proj, "mine.png")))).status).toBe(200);
    // An unsandboxed session is unchanged.
    const plainToken = await shellToken(plain);
    expect((await post(plainToken, "/api/tool-event", event(join(outside, "secret.png")))).status).toBe(200);
  });

  test("a symlink or junction inside the folder that points out is refused", async () => {
    const link = join(proj, "escape");
    symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const token = await shellToken(boxed);
    const res = await post(token, "/api/tool-event", {
      tool: "read",
      title: "read",
      status: "completed",
      mediaPath: join(link, "secret.png"),
      mediaKind: "image",
      mimeType: "image/png",
    });
    expect(res.status).toBe(403);
    expect(pathInRoots(join(link, "secret.png"), [proj])).toBe(false);
    expect(pathInRoots(join(proj, "new", "file.txt"), [proj])).toBe(true);
  });

  test("tc tab open and the built-in read check keep to the folders", async () => {
    const token = await shellToken(boxed);
    const res = (await (await post(token, "/api/tab", { action: "open", path: join(outside, "secret.png") })).json()) as { ok: boolean; output: string };
    expect(res.ok).toBe(false);
    expect(res.output).toMatch(/outside this sandboxed session's folders/);
    const focus = (await (await post(token, "/api/tab", { action: "focus", tabId: `${plain}:chat` })).json()) as { ok: boolean; output: string };
    expect(focus.ok).toBe(false);
    expect(await engine.sandboxPathRefusal(boxed, join(outside, "secret.png"))).toMatch(/outside/);
    expect(await engine.sandboxPathRefusal(plain, join(outside, "secret.png"))).toBeNull();
  });

  test("MCP servers and teacode memory are off", async () => {
    const token = await shellToken(boxed);
    const tools = (await (await post(token, "/api/mcp/tools", {})).json()) as { tools: unknown[] };
    expect(tools.tools).toEqual([]);
    const call = (await (await post(token, "/api/mcp/call", { name: "x__y", arguments: {} })).json()) as { isError: boolean };
    expect(call.isError).toBe(true);
    // Memory is the owner's, outside the sandbox: refused by the token and by the session.
    const memory = (await (await post(token, "/api/memory", { args: ["list"] })).json()) as { ok: boolean; isError?: boolean; output: string };
    expect(memory.ok).toBe(false);
    expect(memory.isError).toBe(true);
    expect(memory.output).toMatch(/not available in a sandboxed session/);
    const direct = await engine.runMemoryCommand({ sessionId: boxed, args: ["save", "x"], stdin: null });
    expect(direct.ok).toBe(false);
    expect(direct.output).toMatch(/not available in a sandboxed session/);
    expect(engine.memoryBarredFor({ lab: true })).toMatch(/prose lab/);
    expect(engine.memoryBarredFor({})).toBeNull();
  });
});

describe("the browser in a sandboxed session", () => {
  test("file://, chrome:// and other pages are refused; only http(s) and about:blank pass the first check", () => {
    for (const url of ["file:///C:/Users/x/secret.txt", "chrome://settings", "devtools://devtools", "view-source:https://a.com", "about:config", "javascript:alert(1)"]) {
      expect(classifySandboxUrl(url, { allowBlank: true }).ok).toBe(false);
    }
    expect(classifySandboxUrl("about:blank", { allowBlank: true })).toEqual({ ok: true, blank: true });
    expect(classifySandboxUrl("http://127.0.0.1:4789/", { allowBlank: true }).ok).toBe(false);
    expect(classifySandboxUrl("https://example.com/a", { allowBlank: true })).toEqual({ ok: true, host: "example.com", port: 443 });
  });

  test("tc browser is off in a sandboxed session, whatever the action", async () => {
    const token = await shellToken(boxed);
    asks.length = 0;
    for (const body of [
      { action: "new", params: { url: "https://pypi.org/" } },
      { action: "page", params: { url: "https://unknown.example/x" } },
      { action: "snapshot" },
    ]) {
      const res = (await (await post(token, "/api/browser", body)).json()) as { ok: boolean; output: string };
      expect(res.ok).toBe(false);
      expect(res.output).toMatch(/browser isn't available in a sandboxed session; use web fetch instead/);
    }
    expect(asks).toEqual([]);
  });

  test("the policy web fetches use: default allowlist open, others asked, unsandboxed sessions untouched", async () => {
    asks.length = 0;
    engine.sandboxResolver = fakeResolver({ "pypi.org": ["151.101.0.223"], "other.example": ["93.184.216.34"] });
    expect(await engine.sandboxUrlRefusal(boxed, "https://pypi.org/simple/", { allowBlank: false })).toBeNull();
    expect(await engine.sandboxUrlRefusal(boxed, "about:blank", { allowBlank: false })).toMatch(/about: pages/);
    expect(await engine.sandboxUrlRefusal(boxed, "https://other.example/", { allowBlank: false })).toMatch(/denied/);
    expect(asks.map((a) => a.host)).toEqual(["other.example"]);
    expect(await engine.sandboxUrlRefusal(plain, "file:///etc/passwd", { allowBlank: false })).toBeNull();
  });
});

/** A resolver that knows only `table` (no real DNS in tests). */
function fakeResolver(table: Record<string, string[]>, seen: string[] = []): HostResolver {
  return async (host) => {
    seen.push(host);
    const addrs = table[host];
    if (!addrs) throw new Error(`ENOTFOUND ${host}`);
    return addrs.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
}

describe("web fetch: no private addresses, pinned connections (M5)", () => {
  test("loopback, private, link-local, CGNAT, ULA, multicast and their IPv6 forms are blocked; public ones aren't", () => {
    for (const a of ["127.0.0.1", "10.0.0.5", "172.16.3.4", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd12::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "[::ffff:7f00:1]", "::ffff:a9fe:a9fe", "::7f00:1", "64:ff9b::a00:1", "2002:c0a8:101::1"]) {
      expect([a, isBlockedAddress(a)]).toEqual([a, true]);
    }
    for (const a of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect([a, isBlockedAddress(a)]).toEqual([a, false]);
    }
    for (const url of ["http://[::ffff:7f00:1]/", "http://0x7f000001/", "http://2130706433/", "http://169.254.169.254/latest/meta-data", "https://10.1.2.3/", "http://[fd00::1]:8080/"]) {
      expect([url, classifySandboxUrl(url, { allowBlank: false }).ok]).toEqual([url, false]);
    }
  });

  test("a name is refused when ANY of its addresses is private; else the first address is the one to pin", async () => {
    const resolve = fakeResolver({
      "mixed.test": ["93.184.216.34", "127.0.0.1"],
      "mapped.test": ["::ffff:7f00:1"],
      "meta.test": ["169.254.169.254"],
      "fine.test": ["93.184.216.34", "2606:2800:220:1::1"],
    });
    expect((await vetHost("mixed.test", resolve)).ok).toBe(false);
    expect((await vetHost("mapped.test", resolve)).ok).toBe(false);
    expect((await vetHost("meta.test", resolve)).ok).toBe(false);
    expect((await vetHost("nowhere.test", resolve)).ok).toBe(false);
    expect(await vetHost("fine.test", resolve)).toEqual({ ok: true, address: "93.184.216.34", family: 4 });
  });

  test("the engine refuses a name that resolves privately before anyone is asked", async () => {
    asks.length = 0;
    engine.sandboxResolver = fakeResolver({ "intranet.example": ["10.0.0.5"] });
    expect(await engine.sandboxUrlRefusal(boxed, "https://intranet.example/", { allowBlank: false })).toMatch(/private network/);
    expect(asks).toEqual([]);
  });

  test("each hop connects to its vetted address with the name as Host; a redirect to a private name is refused", async () => {
    let port = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req: Request): Response {
        const u = new URL(req.url);
        if (u.pathname === "/hop") return new Response(null, { status: 302, headers: { location: "/end" } });
        if (u.pathname === "/away") return new Response(null, { status: 302, headers: { location: `http://rebind.test:${port}/end` } });
        return new Response(`host=${req.headers.get("host")} path=${u.pathname}`);
      },
    });
    port = server.port!;
    try {
      const pinned: string[] = [];
      // "pinned.test" exists in no DNS: reaching the server proves the connection went to the pinned address.
      const pin = async (host: string) => {
        pinned.push(host);
        return host === "pinned.test" ? { ok: true as const, address: "127.0.0.1", family: 4 as const } : vetHost(host, fakeResolver({ "rebind.test": ["127.0.0.1"] }));
      };
      const ok = await executeWebFetch({ url: `http://pinned.test:${server.port}/hop`, pin });
      expect(ok.output).toBe(`host=pinned.test:${server.port} path=/end`);
      expect(pinned).toEqual(["pinned.test", "pinned.test"]);
      const away = await executeWebFetch({ url: `http://pinned.test:${server.port}/away`, pin }).catch((e: Error) => e);
      expect(String(away)).toMatch(/Redirected to http:\/\/rebind\.test.*private network/);
    } finally {
      server.stop(true);
    }
  });
});

describe("delegation from a sandboxed session", () => {
  test("canRunSandboxed: the built-in loop yes, ACP agents and remote sessions no", () => {
    expect(canRunSandboxed(LOOP)).toBe(true);
    expect(canRunSandboxed(VENDOR)).toBe(false);
    expect(canRunSandboxed({ ...LOOP, runsOn: "remote-session" })).toBe(false);
  });

  test("tc delegate to a model that can't run sandboxed is refused", async () => {
    const token = await shellToken(boxed);
    const res = (await (await post(token, "/api/delegate", { prompt: "do it", model: `${VENDOR.provider}/${VENDOR.id}` })).json()) as {
      content: string;
      isError?: boolean;
    };
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/can't work in a sandboxed session/);
  });
});
