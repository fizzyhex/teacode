// A client that opens a session mid-reply gets the reply as far as it is, and
// the section.deltas that follow continue it: no word twice, none missing.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSection, DaemonEvent, ModelInfo, SessionDetail } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest, VendorEvent } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { TestClient, sleep } from "./support/rpc-client.ts";

const MODEL: ModelInfo = {
  id: "writer",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Writer",
  agentAlias: "Writer",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

/** Chunks fed by hand, to the main conversation's turns (`main`) or its subagent's (`sub`): each step waits for them. */
class HandFed implements ModelProviderAdapter {
  private readonly queues: Record<"main" | "sub", StreamChunk[]> = { main: [], sub: [] };
  private vendor: ((e: VendorEvent) => void) | null = null;
  onVendorEvent(listener: (e: VendorEvent) => void): () => void {
    this.vendor = listener;
    return () => (this.vendor = null);
  }
  fromVendor(e: VendorEvent): void {
    this.vendor?.(e);
  }
  feed(to: "main" | "sub", ...chunks: StreamChunk[]): void {
    this.queues[to].push(...chunks);
  }
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    while (!req.signal?.aborted) {
      const chunk = this.queues[req.subagentId ? "sub" : "main"].shift();
      if (!chunk) {
        await sleep(1);
        continue;
      }
      if (chunk.type === "error") throw new Error(chunk.message);
      yield chunk;
      if (chunk.type === "done") return;
    }
  }
}

const say = (delta: string): StreamChunk => ({ type: "text_delta", delta });
const done: StreamChunk = { type: "done", stopReason: "stop" };

let root: string;
let model: HandFed;
let engine: SessionEngine;
let events: DaemonEvent[];
let sessionId: string;
let server: DaemonRpcServer | null = null;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-open-replies-"));
  model = new HandFed();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", model]]) });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({ store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }), registry });
  events = [];
  engine.onEvent((e) => events.push(e));
  sessionId = (await engine.createSession({ cwd: root })).id;
});

afterEach(async () => {
  await server?.stop();
  server = null;
  await engine.shutdown();
  await sleep(20);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(2);
  }
}
const streamed = (from = 0) => events.slice(from).flatMap((e) => (e.type === "section.delta" ? [e.delta] : [])).join("");
const mid = async () => (await engine.getSession(sessionId, { openReplies: true }))!;

/** What a client shows of `sections` after `later` (as the phone app's reducer does it). */
function follow(sections: ChatSection[], later: DaemonEvent[]): ChatSection[] {
  const out = sections.map((s) => ({ ...s }));
  for (const e of later) {
    if (e.type === "section.delta") {
      const there = out.find((s) => s.id === e.sectionId);
      if (there) there.content += e.delta;
      else out.push({ id: e.sectionId, path: "", displayPath: e.displayPath, content: e.delta, pinned: false, createdAt: "", updatedAt: "" });
    }
  }
  return out;
}

describe("opening a session mid-reply", () => {
  test("the main conversation: its reply so far, which the later deltas complete exactly", async () => {
    const turn = engine.sendMessage({ sessionId, text: "@Writer go" });
    model.feed("main", say("\nOnce "), say("upon "));
    await until(() => streamed() === "\nOnce upon ", "the first words");

    const from = events.length;
    const detail = await mid();
    const [reply] = detail.sections;
    const first = events.find((e) => e.type === "section.delta")!;
    if (first.type !== "section.delta") throw new Error("no delta");
    expect(detail.sections.length).toBe(1);
    expect(reply).toMatchObject({ content: "\nOnce upon ", id: first.sectionId, displayPath: first.displayPath, author: first.author, createdAt: first.createdAt, streaming: true });
    // Whoever doesn't ask gets replies once they have landed.
    expect((await engine.getSession(sessionId))!.sections).toEqual([]);
    expect((await engine.resumeSession(sessionId))!.sections).toEqual([]);

    model.feed("main", say("a time"), say("."), done);
    await turn;
    expect(follow(detail.sections, events.slice(from)).map((s) => s.content)).toEqual(["\nOnce upon a time."]);
    const landed = await mid();
    expect(landed.sections.map((s) => [s.id, s.path, s.content, s.streaming])).toEqual([[reply!.id, reply!.path, "\nOnce upon a time.", undefined]]);
    expect(engine.liveReplies.size).toBe(0);
  });

  test("a reply written with the write tool", async () => {
    const turn = engine.sendMessage({ sessionId, text: "@Writer go" });
    model.feed("main", { type: "tool_call_start", id: "w", name: "write" }, { type: "tool_call_delta", id: "w", name: "write", partialArgs: '{"content":"A list' });
    await until(() => streamed() === "A list", "the first words");
    const from = events.length;
    const detail = await mid();
    const first = events.find((e) => e.type === "section.delta");
    expect(detail.sections.map((s) => [s.content, s.createdAt])).toEqual([["A list", first?.type === "section.delta" ? first.createdAt! : ""]]);
    model.feed("main", { type: "tool_call_delta", id: "w", name: "write", partialArgs: ' of teas"}' }, { type: "tool_call_done", id: "w", name: "write", arguments: { content: "A list of teas" } }, { type: "done", stopReason: "toolUse" }, done, done);
    await turn;
    expect(follow(detail.sections, events.slice(from)).map((s) => s.content)).toEqual(["A list of teas"]);
    expect(engine.liveReplies.size).toBe(0);
  });

  test("a subagent's reply is in that subagent, not in the main conversation", async () => {
    const work = engine.delegateSubagent({ sessionId, prompt: "look", model: "mock/writer" });
    model.feed("sub", say("Found "));
    await until(() => streamed() === "Found ", "the first words");
    const from = events.length;
    const detail = await mid();
    expect(detail.sections).toEqual([]);
    expect(detail.subagents.map((s) => s.sections.map((x) => [x.content, x.subagentId]))).toEqual([[["Found ", detail.subagents[0]!.id]]]);
    model.feed("sub", say("it"), done);
    await work;
    expect(follow(detail.subagents[0]!.sections, events.slice(from)).map((s) => s.content)).toEqual(["Found it"]);
    expect(engine.liveReplies.size).toBe(0);
  });

  for (const status of ["completed", "failed", "stopped"] as const) {
    test(`a vendor agent's own subagent, ${status}`, async () => {
      const agent = { sessionId, agentId: "toolu_a" };
      model.fromVendor({ type: "agent_started", ...agent, sessionKey: sessionId, model: MODEL, taskId: "t1", title: "Look", prompt: "look", background: false });
      model.fromVendor({ type: "agent_output", ...agent, chunk: say("Half ") });
      await until(() => streamed() === "Half ", "the first words");
      const from = events.length;
      const detail = await mid();
      expect(detail.subagents.map((s) => s.sections.map((x) => [x.content, x.streaming]))).toEqual([[["Half ", true]]]);
      model.fromVendor({ type: "agent_output", ...agent, chunk: say("way") });
      model.fromVendor({ type: "agent_finished", ...agent, status });
      await until(() => events.some((e) => e.type === "subagent.finished"), "its end");
      expect(follow(detail.subagents[0]!.sections, events.slice(from)).map((s) => s.content)).toEqual(["Half way"]);
      expect((await mid()).subagents[0]!.sections.map((s) => [s.content, s.streaming])).toEqual([["Half way", undefined]]);
      expect(engine.liveReplies.size).toBe(0);
    });
  }

  test("a stopped turn and a failed one leave nothing registered, and keep what was said", async () => {
    let turn = engine.sendMessage({ sessionId, text: "@Writer go" });
    model.feed("main", say("Stopped he"));
    await until(() => streamed() === "Stopped he", "the first words");
    expect(engine.liveReplies.size).toBe(1);
    engine.stopSession(sessionId);
    await turn;
    expect(engine.liveReplies.size).toBe(0);

    turn = engine.sendMessage({ sessionId, text: "@Writer again" });
    model.feed("main", say("Failed he"), { type: "error", message: "the model went away" });
    await turn.catch(() => {});
    expect(engine.liveReplies.size).toBe(0);
    expect((await mid()).sections.map((s) => [s.content, s.streaming])).toEqual([["Stopped he", undefined], ["Failed he", undefined]]);
  });

  test("a reply that lands while the files are being read is in the detail", async () => {
    const turn = engine.sendMessage({ sessionId, text: "@Writer go" });
    model.feed("main", say("All of it"));
    await until(() => streamed() === "All of it", "the words");
    // Held after the files were read, until the reply has landed.
    const list = engine.asks.list.bind(engine.asks);
    engine.asks.list = async (id) => {
      model.feed("main", done);
      await turn;
      return list(id);
    };
    expect((await mid()).sections.map((s) => [s.content, s.streaming])).toEqual([["All of it", undefined]]);
  });

  test("over the wire, opened again and again while words pour out: always exactly what was sent so far", async () => {
    server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0 });
    const { url } = server.start();
    const client = await TestClient.connect(url, server.access.getOwnerToken());
    await client.call("session.subscribe", { id: sessionId });
    const words = Array.from({ length: 3_000 }, (_, i) => `w${i} `);
    const whole = words.join("");
    const turn = engine.sendMessage({ sessionId, text: "@Writer go" });
    // In bursts, as a model's stream arrives.
    const pour = (async () => {
      for (let i = 0; i < words.length; i += 7) {
        model.feed("main", ...words.slice(i, i + 7).map(say));
        if (i % 21 === 0) await sleep(5);
      }
      model.feed("main", done);
    })();
    let opened = 0;
    let midReply = 0;
    while (!client.events.some((e) => e.type === "turn.finished")) {
      const detail = await client.call<SessionDetail>("session.get", { id: sessionId, previews: true, openReplies: true });
      // The answer resolves before the next message is handled: what came before it is in it, what follows isn't.
      const at = client.events.length;
      const before = client.events.flatMap((e) => (e.type === "section.delta" ? [e.delta] : [])).join("");
      const text = detail.sections[0]?.content ?? "";
      if (before) expect(text).toBe(before);
      opened++;
      if (text && text.length < whole.length) midReply++;
      await sleep(5);
      const now = client.events.flatMap((e) => (e.type === "section.delta" ? [e.delta] : [])).join("");
      if (text) expect(follow(detail.sections, client.events.slice(at))[0]!.content).toBe(now);
    }
    await Promise.all([pour, turn]);
    expect(opened).toBeGreaterThan(5);
    expect(midReply).toBeGreaterThan(5);
    expect((await mid()).sections.map((s) => s.content.trim())).toEqual([whole.trim()]);
    client.close();
  }, 30_000);
});
