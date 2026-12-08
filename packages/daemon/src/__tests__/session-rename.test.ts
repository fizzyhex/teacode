import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type DaemonEvent, type ModelInfo, type SessionSummary } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { METHOD_RULES } from "../auth/authorization.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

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

/** Answers at once, unless `hold` is set: then the turn waits for `release()`. */
class QuickAdapter implements ModelProviderAdapter {
  hold = false;
  private gates: Array<() => void> = [];
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    if (this.hold) {
      await new Promise<void>((resolve) => {
        this.gates.push(resolve);
        req.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
  release(): void {
    for (const g of this.gates.splice(0)) g();
  }
}

let root: string;
let store: SessionStore;
let adapter: QuickAdapter;
let engine: SessionEngine;
let server: DaemonRpcServer;
let url: string;
let clients: TestClient[];

async function connect(token: string, opts?: { name: string; kind: "browser" }): Promise<TestClient> {
  const c = await TestClient.connect(url, token, opts);
  clients.push(c);
  return c;
}
const owner = () => connect(server.access.getOwnerToken());

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-rename-"));
  clients = [];
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  adapter = new QuickAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({ store, registry });
  server = new DaemonRpcServer(engine, {
    home: join(root, "home"),
    port: 0,
    hostname: "127.0.0.1",
    sweepIntervalMs: 60_000,
    pwa: null,
  });
  url = server.start().url;
});

afterEach(async () => {
  adapter.release();
  for (const c of clients) c.close();
  await server.stop();
  await engine.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function sendAndWait(o: TestClient, sessionId: string, text: string): Promise<void> {
  await o.call("session.subscribe", { id: sessionId });
  await o.call("chat.send", { sessionId, text });
  await o.waitForEvent((e) => e.type === "turn.finished" && e.sessionId === sessionId);
}

async function settled(sessionId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const all = await engine.listSessions();
    if (!all.find((s) => s.id === sessionId)?.activeTurn) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("session.rename", () => {
  test("is owner-only", () => {
    expect(METHOD_RULES["session.rename"]).toBeDefined();
    expect(METHOD_RULES["session.rename"]).toEqual(METHOD_RULES["session.delete"]);
  });

  test("renames, persists in the meta and broadcasts session.updated", async () => {
    const o = await owner();
    const other = await owner();
    const s = await o.call<SessionSummary>("session.create", { title: "Old" });
    const summary = await o.call<SessionSummary>("session.rename", { id: s.id, title: "  Release   plan " });
    expect(summary.title).toBe("Release plan");
    const ev = await other.waitForEvent<Extract<DaemonEvent, { type: "session.updated" }>>(
      (e) => e.type === "session.updated" && e.session.id === s.id && e.session.title === "Release plan",
    );
    expect(ev.session.title).toBe("Release plan");
    const meta = JSON.parse(await readFile(join(root, "chat", s.id, "meta.json"), "utf8"));
    expect(meta.title).toBe("Release plan");
    expect(meta.userTitle).toBe(true);
    expect((await o.call<SessionSummary>("session.get", { id: s.id })).title).toBe("Release plan");
  });

  test("a guest cannot rename, even their own session", async () => {
    const o = await owner();
    const s = await o.call<SessionSummary>("session.create", { title: "Shared" });
    const { token } = await o.call<{ token: string }>("invite.create", { sessionId: s.id, level: "drive" });
    const g = await connect(token, { name: "Sam", kind: "browser" });
    expect(await rpcErrorCode(g.call("session.rename", { id: s.id, title: "Hacked" }))).toBe(RpcErrorCodes.forbidden);
    expect((await store.loadMeta(s.id))?.title).toBe("Shared");
  });

  test("an unknown session is an error and a long title is refused", async () => {
    const o = await owner();
    await expect(o.call("session.rename", { id: "nope1234", title: "x" })).rejects.toBeDefined();
    const s = await o.call<SessionSummary>("session.create", {});
    await expect(o.call("session.rename", { id: s.id, title: "x".repeat(201) })).rejects.toBeDefined();
  });

  test("automatic titling never overwrites a user title", async () => {
    const o = await owner();
    const s = await o.call<SessionSummary>("session.create", {});
    await o.call("session.rename", { id: s.id, title: "New Session" });
    await sendAndWait(o, s.id, "fix the flaky login test");
    await settled(s.id);
    expect((await store.loadMeta(s.id))?.title).toBe("New Session");

    const t = await o.call<SessionSummary>("session.create", {});
    await o.call("session.rename", { id: t.id, title: "Mine" });
    await sendAndWait(o, t.id, "something else");
    await settled(t.id);
    expect((await store.loadMeta(t.id))?.title).toBe("Mine");
  });

  test("a session without a user title is still titled from its first message", async () => {
    const o = await owner();
    const s = await o.call<SessionSummary>("session.create", {});
    await sendAndWait(o, s.id, "fix the flaky login test");
    await settled(s.id);
    expect((await store.loadMeta(s.id))?.title).toBe("fix the flaky login test");
  });

  test("an empty title resets to automatic: from the first message, or New Session when there is none", async () => {
    const o = await owner();
    const fresh = await o.call<SessionSummary>("session.create", {});
    await o.call("session.rename", { id: fresh.id, title: "Named" });
    const cleared = await o.call<SessionSummary>("session.rename", { id: fresh.id, title: "   " });
    expect(cleared.title).toBe("New Session");
    expect((await store.loadMeta(fresh.id))?.userTitle).toBeUndefined();

    const s = await o.call<SessionSummary>("session.create", {});
    await sendAndWait(o, s.id, "fix the flaky login test");
    await settled(s.id);
    await o.call("session.rename", { id: s.id, title: "Mine" });
    const reset = await o.call<SessionSummary>("session.rename", { id: s.id, title: "" });
    expect(reset.title).toBe("fix the flaky login test");
    expect((await store.loadMeta(s.id))?.userTitle).toBeUndefined();
  });

  test("a rename during a running turn survives the turn's own meta saves", async () => {
    const o = await owner();
    const s = await o.call<SessionSummary>("session.create", {});
    adapter.hold = true;
    await o.call("session.subscribe", { id: s.id });
    await o.call("chat.send", { sessionId: s.id, text: "slow task" });
    await o.call("session.rename", { id: s.id, title: "Renamed mid-turn" });
    adapter.hold = false;
    adapter.release();
    await settled(s.id);
    expect((await store.loadMeta(s.id))?.title).toBe("Renamed mid-turn");
    const listed = await o.call<SessionSummary[]>("session.list");
    expect(listed.find((x) => x.id === s.id)?.title).toBe("Renamed mid-turn");
  });
});
