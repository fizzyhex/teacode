// `/clear` (context.clear). Default: the conversation starts over (its log is
// archived, the transcript empties, response files stay). `keep`: an empty
// boundary in the log, so the next turn starts with no conversation while the
// transcript stays. Both: vendor agents start a fresh native session, one-time
// notes re-arm, refused while a turn runs, undo (context.restore).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSection, CompactionInfo, ContextUsage, DaemonEvent, ModelInfo, SessionDetail } from "@teacode/protocol";
import { SessionStore, markTipSent, tipSentInWindow } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { activeContext, isContextBoundary } from "../context/active-context.ts";
import { buildMessagesFromLog } from "../context/prompt-builder.ts";
import { NativeSessionBindings, isSessionKeyOf } from "../models/native/common.ts";
import { getSessionChatDir } from "../storage/paths.ts";

const model = (over: Partial<ModelInfo>): ModelInfo => ({
  id: "m",
  provider: "fake",
  transport: "pi-ai",
  displayName: "Fake",
  agentAlias: "Fake",
  contextWindow: 100_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
  ...over,
});

const promptText = (req: StreamRequest) => req.messages.map((m) => m.content).join("\n");

/**
 * `/clear` once the turn has fully wound down: sendMessage resolves a moment
 * before the engine lets go of the session (a clear then is refused, as busy).
 */
async function clearWhenIdle(engine: SessionEngine, sessionId: string, subagentId?: string, keep = false) {
  for (let i = 0; ; i++) {
    try {
      return await engine.clearContext(sessionId, subagentId, keep);
    } catch (err) {
      if (i > 100 || !String(err).includes("Wait for the turn")) throw err;
      await Bun.sleep(20);
    }
  }
}

/** teacode-loop fake: answers "ok", optionally waiting on a gate first. */
class FakeAdapter implements ModelProviderAdapter {
  calls: StreamRequest[] = [];
  gate: Promise<void> | null = null;
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    if (this.gate) await this.gate;
    yield { type: "text_delta", delta: "ok" };
    yield {
      type: "usage",
      cacheStats: { inputTokens: 20_000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 },
    };
    yield { type: "done", stopReason: "stop" };
  }
}

/**
 * A vendor agent with its own conversation per session key (like Claude
 * Code's session id or a Codex thread): it resumes unless forgotten.
 */
class FakeVendor implements ModelProviderAdapter {
  private next = 0;
  readonly conversations = new Map<string, string>();
  turns: Array<{ conversation: string; fresh: boolean; prompt: string }> = [];
  forgotten: string[] = [];
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const key = `${req.sessionKey}:${req.role ?? "default"}`;
    let conversation = this.conversations.get(key);
    const fresh = !conversation;
    if (!conversation) {
      conversation = `conv-${++this.next}`;
      this.conversations.set(key, conversation);
    }
    this.turns.push({ conversation, fresh, prompt: promptText(req) });
    yield { type: "text_delta", delta: `reply in ${conversation}` };
    yield { type: "done", stopReason: "end_turn" };
  }
  forget(sessionKey: string): void {
    this.forgotten.push(sessionKey);
    for (const key of [...this.conversations.keys()]) {
      if (isSessionKeyOf(key, sessionKey)) this.conversations.delete(key);
    }
  }
}

describe("/clear keep: a context boundary, the transcript stays", () => {
  let root: string;
  let store: SessionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-clear-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function setup(adapter: ModelProviderAdapter, m: ModelInfo) {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[m.provider, adapter]]) });
    registry.registerModels([m]);
    const engine = new SessionEngine({ store, registry });
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));
    return { engine, events };
  }

  test("writes an empty boundary; the next turn sees only what follows; the ring drops", async () => {
    const adapter = new FakeAdapter();
    const { engine, events } = setup(adapter, model({}));
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake remember PINEAPPLE" });
    await engine.sendMessage({ sessionId: s.id, text: "and MANGO" });
    const before = (await engine.contextUsage(s.id))!;
    expect(before.usedTokens).toBeGreaterThanOrEqual(20_000);

    const res = await clearWhenIdle(engine, s.id, undefined, true);
    expect(res.compaction).toMatchObject({ kind: "clear", summary: "", trigger: "manual", compactedCount: 4 });

    const log = await store.readLog(s.id);
    const last = log[log.length - 1]!;
    expect(last).toMatchObject({ type: "compaction", kind: "clear", summary: "" });
    expect(isContextBoundary(last)).toBe(true);
    expect(activeContext(log)).toEqual({ summary: null, entries: [] });

    // The ring drops to the baseline: only standing context (system prompt, tools).
    const after = (await engine.contextUsage(s.id))!;
    expect(after.usedTokens).toBeLessThan(before.usedTokens);
    expect(after.source).toBe("estimate");
    const keys = after.categories.filter((c) => c.tokens > 0).map((c) => c.key);
    expect(keys).not.toContain("user");
    expect(keys).not.toContain("assistant");
    expect(keys).not.toContain("summary");
    expect(events.some((e) => e.type === "context.cleared" && e.compaction.id === last.id)).toBe(true);
    expect(events.some((e) => e.type === "context.updated" && e.usage.usedTokens === after.usedTokens)).toBe(true);

    await engine.sendMessage({ sessionId: s.id, text: "what fruit?" });
    const prompt = promptText(adapter.calls[adapter.calls.length - 1]!);
    expect(prompt).toContain("what fruit?");
    expect(prompt).not.toContain("PINEAPPLE");
    expect(prompt).not.toContain("MANGO");
    expect(prompt).not.toContain("session_summary");
    // The system prompt stays.
    expect(adapter.calls[adapter.calls.length - 1]!.systemPrompt).toBe(adapter.calls[0]!.systemPrompt);

    // The transcript keeps everything and shows the divider.
    const detail = (await engine.getSession(s.id))!;
    expect(detail.messages.map((m) => m.text)).toEqual(
      expect.arrayContaining(["@Fake remember PINEAPPLE", "and MANGO", "what fruit?"]),
    );
    expect(detail.compactions).toEqual([expect.objectContaining({ id: last.id, kind: "clear" })]);

    // A second clear right away has nothing to cut... after the new turn it does.
    expect((await clearWhenIdle(engine, s.id, undefined, true)).compaction).toBeDefined();
    const again = await clearWhenIdle(engine, s.id, undefined, true);
    expect(again.compaction).toBeUndefined();
    expect(again.note).toBe("The context is already clear.");
    await engine.shutdown();
  }, 30_000);

  test("a clear after a compaction drops the summary too", async () => {
    const log = [
      { id: "a", parentId: null, timestamp: "t1", type: "user", text: "old", mentions: [] },
      { id: "b", parentId: "a", timestamp: "t2", type: "compaction", summary: "SUMMARY", compactedUpToId: "a", compactedCount: 1 },
      { id: "c", parentId: "b", timestamp: "t3", type: "user", text: "kept", mentions: [] },
      { id: "d", parentId: "c", timestamp: "t4", type: "compaction", kind: "clear", summary: "", compactedUpToId: "c", compactedCount: 1 },
      { id: "e", parentId: "d", timestamp: "t5", type: "user", text: "new", mentions: [] },
    ] as never;
    const text = buildMessagesFromLog(log).messages.map((m) => m.content).join("\n");
    expect(text).toBe("new");
  });

  test("refused while a turn runs", async () => {
    const adapter = new FakeAdapter();
    let release!: () => void;
    adapter.gate = new Promise<void>((r) => (release = r));
    const { engine } = setup(adapter, model({}));
    const s = await engine.createSession({ cwd: root });
    const turn = engine.sendMessage({ sessionId: s.id, text: "@Fake slow one" });
    while (adapter.calls.length === 0) await Bun.sleep(5);
    await expect(engine.clearContext(s.id)).rejects.toThrow("Wait for the turn to finish (or stop it) before clearing.");
    release();
    await turn;
    expect((await clearWhenIdle(engine, s.id, undefined, true)).compaction).toBeDefined();
    await engine.shutdown();
  }, 30_000);

  test("a vendor agent starts a fresh native conversation after a clear", async () => {
    const vendor = new FakeVendor();
    const m = model({ provider: "fakecc", id: "default", agentAlias: "CC", displayName: "Claude Code", transport: "claude-code" });
    const { engine } = setup(vendor, m);
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@CC remember PINEAPPLE" });
    await engine.sendMessage({ sessionId: s.id, text: "second" });
    expect(vendor.turns.map((t) => [t.conversation, t.fresh])).toEqual([
      ["conv-1", true],
      ["conv-1", false],
    ]);

    await clearWhenIdle(engine, s.id, undefined, true);
    // Nothing is dropped until the next turn (so Undo can still keep it).
    expect(vendor.forgotten).toEqual([]);
    await engine.sendMessage({ sessionId: s.id, text: "third" });
    expect(vendor.forgotten).toEqual([s.id]);
    const third = vendor.turns[2]!;
    expect(third).toMatchObject({ conversation: "conv-2", fresh: true });
    expect(third.prompt).toContain("third");
    expect(third.prompt).not.toContain("PINEAPPLE");

    // Only once per clear: the next turn resumes the new conversation.
    await engine.sendMessage({ sessionId: s.id, text: "fourth" });
    expect(vendor.turns[3]).toMatchObject({ conversation: "conv-2", fresh: false });
    expect(vendor.forgotten).toEqual([s.id]);
    await engine.shutdown();
  }, 30_000);

  test("undo takes the boundary back while nothing has followed it", async () => {
    const vendor = new FakeVendor();
    const m = model({ provider: "fakecc", id: "default", agentAlias: "CC", displayName: "Claude Code", transport: "claude-code" });
    const { engine, events } = setup(vendor, m);
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@CC remember PINEAPPLE" });
    const { compaction } = await clearWhenIdle(engine, s.id, undefined, true);
    await engine.restoreContext(s.id, compaction!.id);
    expect((await store.readLog(s.id)).some((e) => e.type === "compaction")).toBe(false);
    expect(events.some((e) => e.type === "context.restored" && e.clearId === compaction!.id)).toBe(true);
    expect((await engine.getSession(s.id))!.compactions).toEqual([]);

    await engine.sendMessage({ sessionId: s.id, text: "what fruit?" });
    expect(vendor.forgotten).toEqual([]);
    expect(vendor.turns[1]).toMatchObject({ conversation: "conv-1", fresh: false });

    // Too late once the conversation moved on.
    const second = await clearWhenIdle(engine, s.id, undefined, true);
    await engine.sendMessage({ sessionId: s.id, text: "more" });
    await expect(engine.restoreContext(s.id, second.compaction!.id)).rejects.toThrow("Too late to undo");
    await engine.shutdown();
  }, 30_000);

  test("a subagent's context clears on its own; the main conversation keeps its", async () => {
    const adapter = new FakeAdapter();
    const { engine, events } = setup(adapter, model({}));
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake main message" });
    const subId = "sub1";
    await store.createSubagentDir(s.id, subId);
    await store.saveSubagentMeta({
      id: subId,
      sessionId: s.id,
      title: "Helper",
      model: "fake/m",
      prompt: "help",
      status: "completed",
      createdAt: new Date().toISOString(),
    });
    await store.appendLog(s.id, { type: "user", text: "sub task OLD", mentions: [] } as never, subId);
    await store.appendLog(s.id, { type: "assistant", agent: "Fake", model: "fake/m", text: "done" } as never, subId);

    const res = await clearWhenIdle(engine, s.id, subId, true);
    expect(res.compaction).toMatchObject({ kind: "clear" });
    expect(events.some((e) => e.type === "context.cleared" && e.subagentId === subId)).toBe(true);
    const subLog = await store.readLog(s.id, subId);
    expect(buildMessagesFromLog(subLog).messages).toEqual([]);
    expect(activeContext(await store.readLog(s.id)).entries.length).toBeGreaterThan(0);

    const detail = (await engine.getSession(s.id))!;
    expect(detail.compactions).toEqual([]);
    expect(detail.subagents.find((x) => x.id === subId)!.compactions).toEqual([
      expect.objectContaining({ id: res.compaction!.id, kind: "clear" }),
    ]);
    await engine.shutdown();
  }, 30_000);

  test("per-context-window notes re-arm after a clear", async () => {
    const adapter = new FakeAdapter();
    const { engine } = setup(adapter, model({}));
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake hi" });
    // Macros and the skills index: injected once per context window.
    await store.appendLog(s.id, { type: "user", text: "x", mentions: [], injectedMacros: ["__skills_index__"] } as never);
    expect((await store.getInjectedMacrosSinceCompaction(s.id)).has("__skills_index__")).toBe(true);
    // The response-file tips.
    await store.claimResponseWriteTip(s.id); // (the reply may already have)
    expect(await store.claimResponseWriteTip(s.id)).toBeNull();
    const meta = (await store.loadMeta(s.id))!;
    markTipSent(meta, "responseEditTipSent", await store.contextWindowId(s.id));
    markTipSent(meta, "checkboxTipSent", await store.contextWindowId(s.id));
    await store.saveMeta(meta);
    expect(await store.hasResponseEditTipBeenSent(s.id)).toBe(true);

    await clearWhenIdle(engine, s.id, undefined, true);

    expect((await store.getInjectedMacrosSinceCompaction(s.id)).size).toBe(0);
    expect(await store.claimResponseWriteTip(s.id)).not.toBeNull();
    expect(await store.hasResponseEditTipBeenSent(s.id)).toBe(false);
    const after = (await store.loadMeta(s.id))!;
    expect(tipSentInWindow(after, "checkboxTipSent", await store.contextWindowId(s.id))).toBe(false);
    await engine.shutdown();
  }, 30_000);

  test("tips from before tipWindows count as sent in the first window only", () => {
    expect(tipSentInWindow({ checkboxTipSent: true }, "checkboxTipSent", "")).toBe(true);
    expect(tipSentInWindow({ checkboxTipSent: true }, "checkboxTipSent", "c1")).toBe(false);
    const meta: { checkboxTipSent?: boolean; tipWindows?: Record<string, string> } = {};
    markTipSent(meta, "checkboxTipSent", "c1");
    expect(tipSentInWindow(meta, "checkboxTipSent", "c1")).toBe(true);
    expect(tipSentInWindow(meta, "checkboxTipSent", "c2")).toBe(false);
  });

  test("bindings: forgetting a session key leaves its subagents' and other sessions' alone", async () => {
    const b = new NativeSessionBindings(join(root, "bindings.json"));
    for (const key of ["s1:default", "s1:researcher", "s1:sub1:default", "s10:default"]) {
      b.set(key, { providerId: "claude-code", vendorSessionId: key });
    }
    b.deleteSession("s1");
    expect(b.get("s1:default", "claude-code")).toBeUndefined();
    expect(b.get("s1:researcher", "claude-code")).toBeUndefined();
    expect(b.get("s1:sub1:default", "claude-code")).toBeDefined();
    expect(b.get("s10:default", "claude-code")).toBeDefined();
  });

  test("over RPC: context.clear and context.restore, with the drive rule of /compact", async () => {
    const adapter = new FakeAdapter();
    const { engine } = setup(adapter, model({}));
    const server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0 });
    const { url } = server.start();
    const ws = new WebSocket(url);
    try {
      await new Promise<void>((r) => ws.addEventListener("open", () => r(), { once: true }));
      const rpc = <T,>(method: string, params: Record<string, unknown> = {}) =>
        new Promise<T>((res, rej) => {
          const id = Math.floor(Math.random() * 1e9);
          const on = (ev: MessageEvent) => {
            const msg = JSON.parse(String(ev.data));
            if (msg.id !== id) return;
            ws.removeEventListener("message", on);
            if (msg.error) rej(new Error(msg.error.message));
            else res(msg.result as T);
          };
          ws.addEventListener("message", on);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        });
      await rpc("auth.hello", { token: server.access.getOwnerToken(), client: { name: "t", kind: "desktop", capabilities: [] } });
      const s = await engine.createSession({ cwd: root });
      await engine.sendMessage({ sessionId: s.id, text: "@Fake one" });
      const res = await rpc<{ compaction: CompactionInfo }>("context.clear", { sessionId: s.id, keep: true });
      expect(res.compaction.kind).toBe("clear");
      const detail = await rpc<SessionDetail>("session.get", { id: s.id });
      expect(detail.compactions.map((c) => c.kind)).toEqual(["clear"]);
      const usage = await rpc<ContextUsage>("context.usage", { sessionId: s.id });
      expect(usage.categories.find((c) => c.key === "user")?.tokens ?? 0).toBe(0);
      await rpc("context.restore", { sessionId: s.id, clearId: res.compaction.id });
      expect((await rpc<SessionDetail>("session.get", { id: s.id })).compactions).toEqual([]);
    } finally {
      ws.close();
      await server.stop();
      await engine.shutdown();
    }
  }, 30_000);
});

describe("/clear (default): the conversation starts over, archived", () => {
  let root: string;
  let store: SessionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-clear-full-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function setup(adapter: ModelProviderAdapter, m: ModelInfo) {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[m.provider, adapter]]) });
    registry.registerModels([m]);
    const engine = new SessionEngine({ store, registry });
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));
    return { engine, events };
  }

  async function addSubagent(sessionId: string, id: string) {
    await store.createSubagentDir(sessionId, id);
    await store.saveSubagentMeta({
      id,
      sessionId,
      title: "Helper",
      model: "fake/m",
      prompt: "help",
      status: "completed",
      createdAt: new Date().toISOString(),
    });
    await store.appendLog(sessionId, { type: "user", text: `${id} task OLD`, mentions: [] } as never, id);
    await store.appendLog(sessionId, { type: "assistant", agent: "Fake", model: "fake/m", text: "done" } as never, id);
  }

  test("clears the transcript and the context, archives the log, keeps the response files", async () => {
    const adapter = new FakeAdapter();
    const { engine, events } = setup(adapter, model({}));
    const s = await engine.createSession({ cwd: root, title: "Kept title" });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake remember PINEAPPLE" });
    await engine.sendMessage({ sessionId: s.id, text: "and MANGO" });
    await addSubagent(s.id, "sub1");
    const before = (await engine.getSession(s.id))!;
    expect(before.messages.length).toBe(2);
    expect(before.sections.length).toBeGreaterThan(0);
    const sectionFiles = before.sections.map((x) => x.path);

    const res = await clearWhenIdle(engine, s.id);
    expect(res.archiveId).toBeDefined();
    expect(res.compaction).toBeUndefined();
    expect(events.some((e) => e.type === "session.cleared" && e.archiveId === res.archiveId && !e.subagentId)).toBe(true);

    const after = (await engine.getSession(s.id))!;
    expect(after).toMatchObject({ id: s.id, title: "Kept title", cwd: before.cwd });
    expect(after.messages).toEqual([]);
    expect(after.sections).toEqual([]);
    expect(after.tools).toEqual([]);
    expect(after.turns).toEqual([]);
    expect(after.compactions).toEqual([]);
    expect(after.subagents).toEqual([]);
    expect(await store.readLog(s.id)).toEqual([]);
    // Nothing is deleted: the files stay, the log and the subagent are archived.
    for (const f of sectionFiles) expect(existsSync(f)).toBe(true);
    const adir = join(getSessionChatDir(store.paths, s.id), "archive", res.archiveId!);
    expect(readFileSync(join(adir, "session.jsonl"), "utf8")).toContain("PINEAPPLE");
    expect(existsSync(join(adir, "sub-sub1", "session.jsonl"))).toBe(true);
    // The ring is at the baseline.
    const usage = (await engine.contextUsage(s.id))!;
    expect(usage.categories.filter((c) => c.tokens > 0).map((c) => c.key).sort()).toEqual(["system", "tools"]);

    await engine.sendMessage({ sessionId: s.id, text: "what fruit?" });
    const prompt = promptText(adapter.calls[adapter.calls.length - 1]!);
    expect(prompt).toContain("what fruit?");
    expect(prompt).not.toContain("PINEAPPLE");
    // New replies don't overwrite the old response files.
    const fresh = (await engine.getSession(s.id))!;
    expect(fresh.messages.map((m) => m.text)).toEqual(["what fruit?"]);
    expect(fresh.sections.every((x) => !sectionFiles.includes(x.path))).toBe(true);
    await engine.shutdown();
  }, 30_000);

  test("undo restores the archived conversation while nothing has followed it", async () => {
    const adapter = new FakeAdapter();
    const { engine, events } = setup(adapter, model({}));
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake remember PINEAPPLE" });
    await addSubagent(s.id, "sub1");
    const before = (await engine.getSession(s.id))!;
    const { archiveId } = await clearWhenIdle(engine, s.id);
    await engine.restoreContext(s.id, archiveId!);
    expect(events.some((e) => e.type === "session.cleared" && e.restored === true)).toBe(true);
    const back = (await engine.getSession(s.id))!;
    expect(back.messages.map((m) => m.text)).toEqual(before.messages.map((m) => m.text));
    expect(back.sections.map((x) => x.id)).toEqual(before.sections.map((x) => x.id));
    expect(back.subagents.map((x) => x.id)).toEqual(["sub1"]);
    expect(existsSync(join(getSessionChatDir(store.paths, s.id), "archive", archiveId!))).toBe(false);

    // Too late once something new was said.
    const second = await clearWhenIdle(engine, s.id);
    await engine.sendMessage({ sessionId: s.id, text: "@Fake new topic" });
    await expect(engine.restoreContext(s.id, second.archiveId!)).rejects.toThrow("Too late to undo");
    await engine.shutdown();
  }, 30_000);

  test("a vendor agent starts a fresh native conversation at once", async () => {
    const vendor = new FakeVendor();
    const m = model({ provider: "fakecc", id: "default", agentAlias: "CC", displayName: "Claude Code", transport: "claude-code" });
    const { engine } = setup(vendor, m);
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@CC remember PINEAPPLE" });
    await clearWhenIdle(engine, s.id);
    expect(vendor.forgotten).toEqual([s.id]);
    await engine.sendMessage({ sessionId: s.id, text: "@CC what fruit?" });
    expect(vendor.turns[1]).toMatchObject({ conversation: "conv-2", fresh: true });
    expect(vendor.turns[1]!.prompt).not.toContain("PINEAPPLE");
    await engine.shutdown();
  }, 30_000);

  // The file watcher announces a reply's last write a moment later, which can be after the clear.
  test("a late notice of a cleared reply's file doesn't bring it back", async () => {
    const { engine, events } = setup(new FakeAdapter(), model({}));
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake remember PINEAPPLE" });
    const old = (await engine.getSession(s.id))!.sections[0]!;
    const cleared = await clearWhenIdle(engine, s.id);

    const internals = engine as unknown as {
      emit(e: DaemonEvent): void;
      watcher: { onSectionChanged(sessionId: string, section: ChatSection): void };
    };
    // One that lands while the session is read, after its files were.
    const read = store.getSessionDetail.bind(store);
    let landing: ChatSection[] = [];
    store.getSessionDetail = async (...args) => {
      const detail = await read(...args);
      for (const section of landing) internals.emit({ type: "section.updated", sessionId: s.id, section });
      return detail;
    };
    const fresh: ChatSection = { ...old, id: "fresh-reply", content: "new" };
    landing = [old, fresh];
    expect((await engine.getSession(s.id))!.sections.map((x) => x.id)).toEqual(["fresh-reply"]);
    landing = [];

    // And one the watcher announces to the apps that have the session open.
    const announced = async () => {
      events.length = 0;
      internals.watcher.onSectionChanged(s.id, old);
      internals.watcher.onSectionChanged(s.id, fresh);
      const ids = () => events.flatMap((e) => (e.type === "section.updated" ? [e.section.id] : []));
      for (let i = 0; i < 200 && !ids().includes("fresh-reply"); i++) await Bun.sleep(10);
      await Bun.sleep(100);
      return ids().sort();
    };
    expect(await announced()).toEqual(["fresh-reply"]);

    // Undone, the reply is part of the conversation again.
    await engine.restoreContext(s.id, cleared.archiveId!);
    expect(await announced()).toEqual([old.id, "fresh-reply"].sort());
    await engine.shutdown();
  }, 30_000);

  test("on a subagent's tab it clears that subagent's conversation only", async () => {
    const adapter = new FakeAdapter();
    const { engine, events } = setup(adapter, model({}));
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake main message" });
    await addSubagent(s.id, "sub1");
    const res = await clearWhenIdle(engine, s.id, "sub1");
    expect(events.some((e) => e.type === "session.cleared" && e.subagentId === "sub1")).toBe(true);
    const detail = (await engine.getSession(s.id))!;
    expect(detail.messages.map((m) => m.text)).toEqual(["@Fake main message"]);
    const sub = detail.subagents.find((x) => x.id === "sub1")!;
    expect(sub.messages).toEqual([]);
    expect(existsSync(join(getSessionChatDir(store.paths, s.id, "sub1"), "archive", res.archiveId!, "session.jsonl"))).toBe(true);
    await engine.restoreContext(s.id, res.archiveId!, "sub1");
    expect((await engine.getSession(s.id))!.subagents.find((x) => x.id === "sub1")!.messages.length).toBe(1);
    await engine.shutdown();
  }, 30_000);

  test("refused while a turn runs; one-time tips re-arm; nothing to clear says so", async () => {
    const adapter = new FakeAdapter();
    let release!: () => void;
    adapter.gate = new Promise<void>((r) => (release = r));
    const { engine } = setup(adapter, model({}));
    const s = await engine.createSession({ cwd: root });
    expect((await engine.clearContext(s.id)).note).toBe("The conversation is already clear.");
    const turn = engine.sendMessage({ sessionId: s.id, text: "@Fake slow one" });
    while (adapter.calls.length === 0) await Bun.sleep(5);
    await expect(engine.clearContext(s.id)).rejects.toThrow("Wait for the turn to finish (or stop it) before clearing.");
    release();
    await turn;
    const meta = (await store.loadMeta(s.id))!;
    markTipSent(meta, "checkboxTipSent", await store.contextWindowId(s.id));
    await store.saveMeta(meta);
    await store.appendLog(s.id, { type: "user", text: "x", mentions: [], injectedMacros: ["__skills_index__"] } as never);
    await clearWhenIdle(engine, s.id);
    const after = (await store.loadMeta(s.id))!;
    expect(tipSentInWindow(after, "checkboxTipSent", await store.contextWindowId(s.id))).toBe(false);
    expect((await store.getInjectedMacrosSinceCompaction(s.id)).size).toBe(0);
    await engine.shutdown();
  }, 30_000);
});
