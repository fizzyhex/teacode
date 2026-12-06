import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type DaemonEvent, type ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, SteerRequest, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";

const PI_MODEL: ModelInfo = {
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

const NATIVE_MODEL: ModelInfo = {
  ...PI_MODEL,
  id: "codex-test",
  provider: "mockcodex",
  transport: "codex-app-server",
  displayName: "Codex Test",
  agentAlias: "Codex",
};

/**
 * Each stream call waits until released (or aborted), then plays `plan(callIndex)`.
 * Tracks how many loops run at once.
 */
class GatedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  readonly steered: string[] = [];
  active = 0;
  maxActive = 0;
  acceptSteer = false;
  private readonly gates: Array<() => void> = [];
  private readonly callWaiters: Array<{ n: number; resolve: () => void }> = [];

  constructor(private readonly plan: (index: number) => StreamChunk[] = () => [
    { type: "text_delta", delta: "ok" },
    { type: "done", stopReason: "stop" },
  ]) {}

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const index = this.calls.length;
    this.calls.push(req);
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      for (const w of [...this.callWaiters]) {
        if (this.calls.length >= w.n) {
          this.callWaiters.splice(this.callWaiters.indexOf(w), 1);
          w.resolve();
        }
      }
      await new Promise<void>((resolve) => {
        this.gates.push(resolve);
        req.signal?.addEventListener(
          "abort",
          () => {
            // An aborted call no longer waits: drop its gate so release() reaches the live one.
            const i = this.gates.indexOf(resolve);
            if (i >= 0) this.gates.splice(i, 1);
            resolve();
          },
          { once: true },
        );
      });
      if (req.signal?.aborted) return;
      for (const chunk of this.plan(index)) yield chunk;
    } finally {
      this.active--;
    }
  }

  async steer(req: SteerRequest): Promise<boolean> {
    if (!this.acceptSteer) return false;
    this.steered.push(req.text);
    return true;
  }

  /** Let the oldest waiting call continue. */
  release(): void {
    this.gates.shift()?.();
  }

  waitForCall(n: number): Promise<void> {
    if (this.calls.length >= n) return Promise.resolve();
    return new Promise((resolve) => this.callWaiters.push({ n, resolve }));
  }
}

/** The last user message the model saw, minus any daemon notes merged in front of it. */
function lastUserText(req: StreamRequest | undefined): string {
  const msgs = req?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "user") return m.content.replace(/<note>[\s\S]*?<\/note>\s*/g, "").trim();
  }
  return "";
}

let root: string;
let store: SessionStore;
let adapter: GatedAdapter;
let engine: SessionEngine;
let events: DaemonEvent[];
let sessionId: string;

function makeEngine(a: GatedAdapter, models: ModelInfo[] = [PI_MODEL]): SessionEngine {
  const registry = new ModelRegistry({
    enableAgyProbe: false,
    customAdapters: new Map(models.map((m) => [m.provider, a] as const)),
  });
  registry.registerModels(models);
  return new SessionEngine({ store, registry });
}

async function setup(plan?: (index: number) => StreamChunk[], models?: ModelInfo[]) {
  adapter = new GatedAdapter(plan);
  engine = makeEngine(adapter, models);
  // Each engine gets its own list, so a previous test's engine can't leak events in.
  const own: DaemonEvent[] = [];
  events = own;
  engine.onEvent((e) => own.push(e));
  sessionId = (await engine.createSession({ cwd: root })).id;
}

async function turnsFinished(n: number, timeoutMs = 5_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (events.filter((e) => e.type === "turn.finished" && !e.subagentId && e.sessionId === sessionId).length < n) {
    if (Date.now() > until) throw new Error(`Expected ${n} finished turns`);
    await sleep(5);
  }
}

async function userEntries() {
  return (await store.readLog(sessionId)).filter((e) => e.type === "user");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-queue-"));
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
});

afterEach(async () => {
  await engine?.shutdown();
  await rm(root, { recursive: true, force: true });
});

describe("chat queue", () => {
  test("a send during a turn is queued, never run concurrently, and drains in order", async () => {
    await setup();
    const a = await engine.submitChat({ sessionId, text: "A" });
    expect(a.result).toEqual({ accepted: true });
    await adapter.waitForCall(1);

    const b = await engine.submitChat({ sessionId, text: "B" });
    const c = await engine.submitChat({ sessionId, text: "C" });
    expect(b.result.queued).toMatchObject({ text: "B", mode: "queue", author: { id: "owner", kind: "owner" } });
    expect(c.result.queued?.text).toBe("C");
    const queued = events.filter((e) => e.type === "queue.updated");
    expect(queued.at(-1)).toMatchObject({ type: "queue.updated", sessionId, queue: { paused: false } });
    expect((await engine.getSession(sessionId))?.queues[0]?.items.map((i) => i.text)).toEqual(["B", "C"]);

    adapter.release();
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("B");
    adapter.release();
    await adapter.waitForCall(3);
    expect(lastUserText(adapter.calls[2])).toBe("C");
    adapter.release();
    await turnsFinished(3);

    expect(adapter.maxActive).toBe(1);
    expect((await userEntries()).map((e) => e.type === "user" && e.text)).toEqual(["A", "B", "C"]);
    const msgs = events.filter((e): e is Extract<DaemonEvent, { type: "user.message" }> => e.type === "user.message");
    expect(msgs.every((m) => m.message.author?.id === "owner")).toBe(true);
    expect((await engine.getSession(sessionId))?.queues).toEqual([]);
  });

  test("two sends at the same instant start one turn and queue the other", async () => {
    await setup();
    const [x, y] = await Promise.all([
      engine.submitChat({ sessionId, text: "X" }),
      engine.submitChat({ sessionId, text: "Y" }),
    ]);
    expect([x.result.queued, y.result.queued].filter(Boolean)).toHaveLength(1);
    await adapter.waitForCall(1);
    await sleep(20);
    expect(adapter.calls).toHaveLength(1);
    adapter.release();
    await adapter.waitForCall(2);
    adapter.release();
    await turnsFinished(2);
    expect(adapter.maxActive).toBe(1);
  });

  test("a steer joins the running turn at its next step, marked steered", async () => {
    // Step 1 calls the write tool, so the loop takes a second step.
    await setup((i) =>
      i === 0
        ? [
            { type: "tool_call_done", id: "w1", name: "write", arguments: { content: "Working on it" } },
            { type: "done", stopReason: "toolUse" },
          ]
        : [{ type: "text_delta", delta: "done" }, { type: "done", stopReason: "stop" }],
    );
    await engine.submitChat({ sessionId, text: "Build it" });
    await adapter.waitForCall(1);
    const s = await engine.submitChat({ sessionId, text: "Use tabs, not spaces", mode: "steer" });
    expect(s.result.queued?.mode).toBe("steer");

    adapter.release();
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toContain("Use tabs, not spaces");
    adapter.release();
    await turnsFinished(1);

    // One turn, two user messages, the second steered.
    expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    const users = await userEntries();
    expect(users.map((u) => u.type === "user" && u.steered)).toEqual([undefined, true]);
    const steeredEvent = events.find(
      (e): e is Extract<DaemonEvent, { type: "user.message" }> => e.type === "user.message" && Boolean(e.message.steered),
    );
    expect(steeredEvent?.message.text).toBe("Use tabs, not spaces");
    expect((await engine.getSession(sessionId))?.messages.map((m) => m.steered)).toEqual([undefined, true]);
  });

  test("steers left when the turn ends run next, merged, ahead of queued items", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    await engine.submitChat({ sessionId, text: "Q1" });
    await engine.submitChat({ sessionId, text: "S1", mode: "steer" });
    await engine.submitChat({ sessionId, text: "S2", mode: "steer" });

    adapter.release();
    await adapter.waitForCall(2);
    const merged = lastUserText(adapter.calls[1]);
    expect(merged).toContain("S1");
    expect(merged).toContain("S2");
    expect(merged).not.toContain("Q1");
    adapter.release();
    await adapter.waitForCall(3);
    expect(lastUserText(adapter.calls[2])).toBe("Q1");
    adapter.release();
    await turnsFinished(3);
  });

  test("stop pauses a non-empty queue; resume runs it", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    await engine.submitChat({ sessionId, text: "B" });

    expect(engine.stopChat(sessionId)).toBe(true);
    await turnsFinished(1);
    await sleep(30);
    expect(adapter.calls).toHaveLength(1);
    const detail = await engine.getSession(sessionId);
    expect(detail?.queues).toEqual([expect.objectContaining({ paused: true })]);

    await engine.resumeQueue(sessionId);
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("B");
    adapter.release();
    await turnsFinished(2);
  });

  test("stop with an empty queue doesn't pause", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    engine.stopChat(sessionId);
    await turnsFinished(1);
    expect((await engine.getSession(sessionId))?.queues).toEqual([]);
    const next = await engine.submitChat({ sessionId, text: "B" });
    expect(next.result.queued).toBeUndefined();
    await adapter.waitForCall(2);
    adapter.release();
    await turnsFinished(2);
  });

  test("a send while paused goes to the end of the queue and resumes it", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    await engine.submitChat({ sessionId, text: "B" });
    engine.stopChat(sessionId);
    await turnsFinished(1);

    const c = await engine.submitChat({ sessionId, text: "C" });
    expect(c.result.queued?.text).toBe("C");
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("B");
    adapter.release();
    await adapter.waitForCall(3);
    expect(lastUserText(adapter.calls[2])).toBe("C");
    adapter.release();
    await turnsFinished(3);
  });

  test("queued items can be edited, moved and removed", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    const b = (await engine.submitChat({ sessionId, text: "B" })).result.queued!;
    const c = (await engine.submitChat({ sessionId, text: "C" })).result.queued!;
    const d = (await engine.submitChat({ sessionId, text: "D" })).result.queued!;

    await engine.moveQueueItem({ sessionId, itemId: d.id, index: 0 });
    const edited = await engine.updateQueueItem({ sessionId, itemId: c.id, text: "C edited" });
    expect(edited.text).toBe("C edited");
    await engine.removeQueueItem({ sessionId, itemId: b.id });
    expect((await engine.getSession(sessionId))?.queues[0]?.items.map((i) => i.text)).toEqual(["D", "C edited"]);
    await expect(engine.removeQueueItem({ sessionId, itemId: b.id })).rejects.toThrow(
      "That message has already been sent or removed.",
    );

    adapter.release();
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("D");
    // D is running now: it can no longer be edited, so it can't run twice.
    await expect(engine.updateQueueItem({ sessionId, itemId: d.id, text: "again" })).rejects.toThrow();
    adapter.release();
    await adapter.waitForCall(3);
    expect(lastUserText(adapter.calls[2])).toBe("C edited");
    adapter.release();
    await turnsFinished(3);
    expect(adapter.calls).toHaveLength(3);
  });

  test("queues persist with their full payload and come back paused after a restart", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    await engine.submitChat({
      sessionId,
      text: "B with a file",
      files: [{ label: "plan.md", path: join(root, "plan.md") }],
      attachments: [{ name: "pic.png", kind: "image", mimeType: "image/png", base64: "iVBORw0KGgo=" }],
    });
    await engine.queues.flush(sessionId);
    const onDisk = JSON.parse(await readFile(join(root, "chat", sessionId, "queue.json"), "utf8"));
    expect(onDisk.queues[0].items[0].payload.attachments[0].base64).toBe("iVBORw0KGgo=");

    // A second daemon process over the same storage.
    const adapter2 = new GatedAdapter();
    const engine2 = makeEngine(adapter2);
    try {
      const detail = await engine2.getSession(sessionId);
      expect(detail?.queues).toEqual([
        expect.objectContaining({
          paused: true,
          items: [expect.objectContaining({ text: "B with a file", attachmentCount: 1, fileCount: 1 })],
        }),
      ]);
      await sleep(30);
      expect(adapter2.calls).toHaveLength(0);

      await engine2.resumeQueue(sessionId);
      await adapter2.waitForCall(1);
      expect(lastUserText(adapter2.calls[0])).toContain("B with a file");
      adapter2.release();
    } finally {
      engine.stopChat(sessionId);
      await sleep(20);
      await engine2.shutdown();
    }
  });

  test("vendor transports that support it take steers mid-turn", async () => {
    await setup(undefined, [NATIVE_MODEL]);
    adapter.acceptSteer = true;
    await engine.submitChat({ sessionId, text: "@Codex start" });
    await adapter.waitForCall(1);
    const s = await engine.submitChat({ sessionId, text: "also check the tests", mode: "steer" });
    expect(s.result).toEqual({ accepted: true });
    expect(adapter.steered).toEqual(["also check the tests"]);
    const users = await userEntries();
    expect(users.at(-1)).toMatchObject({ text: "also check the tests", steered: true });
    adapter.release();
    await turnsFinished(1);
    await sleep(20);
    expect(adapter.calls).toHaveLength(1);
  });

  test("vendor transports that can't steer fall back to running the steer next", async () => {
    await setup(undefined, [NATIVE_MODEL]);
    await engine.submitChat({ sessionId, text: "@Codex start" });
    await adapter.waitForCall(1);
    const s = await engine.submitChat({ sessionId, text: "steer me", mode: "steer" });
    expect(s.result.queued?.mode).toBe("steer");
    adapter.release();
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toContain("steer me");
    adapter.release();
    await turnsFinished(2);
  });
});

describe("queue access over RPC", () => {
  test("chat guests manage only their own items; drive guests manage all", async () => {
    await setup();
    const server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
    const { url } = server.start();
    const clients: TestClient[] = [];
    try {
      const owner = await TestClient.connect(url, server.access.getOwnerToken());
      clients.push(owner);
      const { invite, token } = await owner.call<{ invite: { id: string }; token: string }>("invite.create", {
        sessionId,
        level: "chat",
      });
      const guest = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
      clients.push(guest);

      await owner.call("chat.send", { sessionId, text: "A" });
      await adapter.waitForCall(1);
      const mine = await guest.call<{ queued: { id: string; author: { kind: string; name: string } } }>("chat.send", {
        sessionId,
        text: "guest item",
      });
      expect(mine.queued.author).toMatchObject({ kind: "guest", name: "Sam" });
      const theirs = await owner.call<{ queued: { id: string } }>("chat.send", { sessionId, text: "owner item" });
      await guest.waitForEvent((e) => e.type === "queue.updated");

      await guest.call("queue.update", { sessionId, itemId: mine.queued.id, text: "guest item, edited", mode: "steer" });
      await guest.call("queue.move", { sessionId, itemId: mine.queued.id, index: 1 });
      expect(await rpcErrorCode(guest.call("queue.update", { sessionId, itemId: theirs.queued.id, text: "x" }))).toBe(
        RpcErrorCodes.forbidden,
      );
      expect(await rpcErrorCode(guest.call("queue.remove", { sessionId, itemId: theirs.queued.id }))).toBe(
        RpcErrorCodes.forbidden,
      );
      expect(await rpcErrorCode(guest.call("queue.resume", { sessionId }))).toBe(RpcErrorCodes.forbidden);

      await owner.call("invite.update", { id: invite.id, level: "drive" });
      await guest.waitForEvent((e) => e.type === "access.changed");
      expect(await guest.call("queue.remove", { sessionId, itemId: theirs.queued.id })).toEqual({ ok: true });
      expect(await guest.call("chat.stop", { sessionId })).toEqual({ stopped: true });
      await turnsFinished(1);
      expect((await guest.call<{ queues: Array<{ paused: boolean }> }>("session.get", { id: sessionId })).queues).toEqual([
        expect.objectContaining({ paused: true }),
      ]);
      expect(await guest.call("queue.resume", { sessionId })).toEqual({ ok: true });
      await adapter.waitForCall(2);
      expect(lastUserText(adapter.calls[1])).toBe("guest item, edited");
      adapter.release();
      await turnsFinished(2);
    } finally {
      for (const c of clients) c.close();
      await server.stop();
    }
  });
});
