import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CompactionInfo, ContextUsage, DaemonEvent, ModelInfo, SessionDetail } from "@teacode/protocol";
import { SessionStore, type SessionLogEntry } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { autoCompactPolicy } from "../context/auto-compact.ts";
import { planCompaction } from "../context/compaction.ts";
import { activeContext, compactionInfos } from "../context/active-context.ts";
import { buildMessagesFromLog } from "../context/prompt-builder.ts";
import { computeContextUsage } from "../context/context-usage.ts";
import { ClaudeCodeAdapter } from "../models/native/claude-code.ts";
import { NativeSessionBindings } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import { getProviderSpec } from "../providers/catalog.ts";

const model = (over: Partial<ModelInfo>): ModelInfo => ({
  id: "m",
  provider: "p",
  transport: "pi-ai",
  displayName: "M",
  agentAlias: "M",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
  ...over,
});

describe("auto-compact threshold per model", () => {
  test("default leaves room for one reply and a buffer (Claude Code's rule)", () => {
    expect(autoCompactPolicy(model({ provider: "anthropic", id: "claude-sonnet-4-5" })).threshold).toBe(200_000 - 20_000 - 13_000);
    expect(autoCompactPolicy(model({ maxOutputTokens: 8_192 })).threshold).toBe(200_000 - 8_192 - 13_000);
    // Small windows: never below half the window.
    expect(autoCompactPolicy(model({ contextWindow: 8_000 })).threshold).toBe(8_000 - 2_000 - 800);
    expect(autoCompactPolicy(model({ contextWindow: 4_096, maxOutputTokens: 4_096 })).threshold).toBe(4_096 - 1_024 - 409);
  });

  test("table rows: GPT-5 family at 90%, 1M windows capped, local models at 75%", () => {
    expect(autoCompactPolicy(model({ provider: "openai", id: "gpt-5.1-codex", contextWindow: 272_000 })).threshold).toBe(244_800);
    expect(autoCompactPolicy(model({ provider: "google", id: "gemini-2.5-pro", contextWindow: 1_000_000 })).threshold).toBe(400_000);
    expect(autoCompactPolicy(model({ provider: "ollama", id: "qwen3:8b", contextWindow: 32_768 })).threshold).toBe(24_576);
  });

  test("a local model's threshold also leaves a full reply and the buffer (small windows)", () => {
    const ollama = (contextWindow: number, maxOutputTokens: number) =>
      autoCompactPolicy(model({ provider: "ollama", id: "qwen3:8b", contextWindow, maxOutputTokens })).threshold;
    // 16k window, 4k reply: 75% (12288) would leave no margin for the next tool result.
    expect(ollama(16_384, 4_096)).toBe(16_384 - 4_096 - 1_638);
    expect(ollama(32_768, 8_192)).toBe(32_768 - 8_192 - 3_276);
    // Big windows keep the 75% rule; the threshold never drops under half the window.
    expect(ollama(131_072, 16_384)).toBe(98_304);
    expect(ollama(2_048, 1_024)).toBe(1_024);
  });

  test("remote models use the remote model's window and rule", () => {
    const remote = model({ provider: "remote:dev-box:ollama", id: "qwen3:8b", contextWindow: 16_384, transport: "remote", runsOn: "remote-stream" });
    expect(autoCompactPolicy(remote)).toMatchObject({ contextWindow: 16_384, threshold: 12_288 });
  });

  test("a window the provider reported wins over the catalogue's", () => {
    expect(autoCompactPolicy(model({ contextWindow: 200_000 }), 1_000_000).contextWindow).toBe(1_000_000);
  });
});

let seq = 0;
const entry = <T extends SessionLogEntry["type"]>(type: T, fields: Record<string, unknown>): SessionLogEntry =>
  ({ id: `e${++seq}`, parentId: null, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(), type, ...fields }) as SessionLogEntry;
const user = (text: string) => entry("user", { text, mentions: [] });
const reply = (text: string, usage?: { inputTokens: number }) =>
  entry("assistant", {
    agent: "M",
    model: "p/m",
    text,
    usage: usage ? { ...usage, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 } : undefined,
  });

describe("planner", () => {
  test("prefers the provider's measured size over the estimate", () => {
    const log = [user("a"), reply("b"), user("c"), reply("d"), user("e")];
    expect(planCompaction(log, 200_000, { threshold: 10_000 }).shouldCompact).toBe(false);
    const plan = planCompaction(log, 200_000, { threshold: 10_000, currentTokens: 12_000, keepRecentTokens: 3_000 });
    expect(plan.shouldCompact).toBe(true);
    expect(plan.estimatedTokens).toBe(12_000);
    expect(plan.entriesToCompact.length).toBeGreaterThan(1);
  });

  test("entries kept verbatim through a compaction stay in the prompt", () => {
    const log = [user("old 1"), reply("old 2"), user("kept question"), reply("kept answer")];
    log.push(entry("compaction", { summary: "SUMMARY", compactedUpToId: log[1]!.id, compactedCount: 2 }));
    log.push(user("after"));
    const active = activeContext(log);
    expect(active.summary?.summary).toBe("SUMMARY");
    const { messages } = buildMessagesFromLog(log);
    const text = messages.map((m) => m.content).join("\n");
    expect(text).toContain("<session_summary>\nSUMMARY");
    expect(text).toContain("kept question");
    expect(text).toContain("kept answer");
    expect(text).not.toContain("old 1");
  });

  test("a vendor compaction with no summary marks the transcript but keeps teacode's history", () => {
    const log = [user("one"), reply("two")];
    log.push(entry("compaction", { summary: "", compactedUpToId: log[1]!.id, compactedCount: 2, source: "vendor" }));
    expect(buildMessagesFromLog(log).messages.map((m) => m.content)).toEqual(["one", "two"]);
    expect(compactionInfos(log)).toHaveLength(1);
  });
});

describe("context breakdown scaling", () => {
  const m = model({ contextWindow: 200_000 });
  const tokensOf = (u: ContextUsage, k: string) => u.categories.find((c) => c.key === k)?.tokens ?? 0;
  const systemPrompt = "s".repeat(40_000); // 10k tokens
  const tools = [{ name: "bash", description: "d".repeat(7_960), parameters: {} }] as never; // ~2k tokens
  const base = () => {
    const u = entry("user", { text: "u".repeat(4_000), agentText: "u".repeat(4_000) + "k".repeat(2_000), mentions: [] }); // 1k user, 500 skills
    const r = reply("r".repeat(8_000)); // 2k replies
    return [u, r];
  };

  test("real usage above the estimate grows only the conversation, proportionally", () => {
    const log = base();
    const est = computeContextUsage({ sessionId: "s", entries: log, model: m, vendor: false, systemPrompt, tools });
    expect(est.source).toBe("estimate");
    const fixed = { system: tokensOf(est, "system"), tools: tokensOf(est, "tools"), skills: tokensOf(est, "skills") };
    expect(fixed.system).toBe(10_000);
    expect(fixed.skills).toBe(500);

    // The provider measures 6k more than the estimate.
    const measuredTotal = est.usedTokens + 6_000;
    (log[1] as { context?: unknown }).context = { tokens: measuredTotal };
    const real = computeContextUsage({ sessionId: "s", entries: log, model: m, vendor: false, systemPrompt, tools });
    expect(real.source).toBe("provider");
    expect(real.usedTokens).toBe(measuredTotal);
    // Fixed parts keep their measured size.
    expect(tokensOf(real, "system")).toBe(fixed.system);
    expect(tokensOf(real, "tools")).toBe(fixed.tools);
    expect(tokensOf(real, "skills")).toBe(fixed.skills);
    // User (1k) and replies (2k) take the 6k extra in proportion: 3k and 6k.
    expect(tokensOf(real, "user")).toBe(3_000);
    expect(tokensOf(real, "assistant")).toBe(6_000);
    const sum = real.categories.reduce((n, c) => n + c.tokens, 0);
    expect(Math.abs(sum - real.usedTokens)).toBeLessThanOrEqual(real.categories.length);
  });

  test("a measurement below the fixed parts scales everything down", () => {
    const log = base();
    (log[1] as { context?: unknown }).context = { tokens: 5_000 };
    const real = computeContextUsage({ sessionId: "s", entries: log, model: m, vendor: false, systemPrompt, tools });
    expect(real.usedTokens).toBe(5_000);
    expect(tokensOf(real, "system")).toBeLessThan(10_000);
    const sum = real.categories.reduce((n, c) => n + c.tokens, 0);
    expect(Math.abs(sum - 5_000)).toBeLessThanOrEqual(real.categories.length);
  });
});

/** Replays scripted replies; `compact` is offered when given (as a vendor agent would). */
class FakeAdapter implements ModelProviderAdapter {
  calls: StreamRequest[] = [];
  compactCalls: Array<string | undefined> = [];
  summaryCalls: StreamRequest[] = [];
  /** What summarisation requests get (they don't use the script). */
  summaryText = "## Summary\n- SUMMARY";
  constructor(
    private readonly script: Array<(req: StreamRequest) => StreamChunk[]>,
    private readonly compactChunks?: StreamChunk[],
  ) {
    if (compactChunks) {
      this.compact = async function* (this: FakeAdapter, _req: StreamRequest, instructions?: string) {
        this.compactCalls.push(instructions);
        yield* this.compactChunks!;
      };
    }
  }
  compact?: (req: StreamRequest, instructions?: string) => AsyncIterable<StreamChunk>;
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    if (req.systemPrompt.includes("context compaction")) {
      this.summaryCalls.push(req);
      yield { type: "text_delta", delta: this.summaryText };
      yield { type: "done", stopReason: "stop" };
      return;
    }
    this.calls.push(req);
    const next = this.script.shift();
    for (const c of next ? next(req) : [{ type: "text_delta" as const, delta: "ok" }]) yield c;
    yield { type: "done", stopReason: "stop" };
  }
}

const usageChunk = (inputTokens: number, outputTokens = 0): StreamChunk => ({
  type: "usage",
  cacheStats: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 },
});
const says = (text: string, usage?: StreamChunk) => () => [{ type: "text_delta" as const, delta: text }, ...(usage ? [usage] : [])];

describe("engine: compaction and context usage", () => {
  let root: string;
  let store: SessionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-compaction-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function setup(adapter: FakeAdapter, m: ModelInfo) {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[m.provider, adapter]]) });
    registry.registerModels([m]);
    const engine = new SessionEngine({ store, registry });
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));
    return { engine, events };
  }

  test("the breakdown matches the fake model's reported usage", async () => {
    const m = model({ provider: "fake", id: "small", agentAlias: "Fake", contextWindow: 100_000 });
    const adapter = new FakeAdapter([says("first answer", usageChunk(4_000, 200)), says("second answer", usageChunk(6_000, 300))]);
    const { engine, events } = setup(adapter, m);
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake hello there" });
    await engine.sendMessage({ sessionId: s.id, text: "and again" });

    const usage = (await engine.contextUsage(s.id))!;
    expect(usage.source).toBe("provider");
    expect(usage.usedTokens).toBe(6_300);
    expect(usage.contextWindow).toBe(100_000);
    expect(usage.autoCompactAt).toBe(autoCompactPolicy(m).threshold);
    const sum = usage.categories.reduce((n, c) => n + c.tokens, 0);
    expect(Math.abs(sum - usage.usedTokens)).toBeLessThanOrEqual(usage.categories.length);
    const keys = usage.categories.map((c) => c.key);
    expect(keys).toEqual(expect.arrayContaining(["system", "tools", "user", "assistant"]));
    // The fake total is far above the estimate: the conversation absorbs it and
    // the system prompt keeps its measured size instead of being stretched.
    const tokens = (k: string) => usage.categories.find((c) => c.key === k)?.tokens ?? 0;
    expect(tokens("system")).toBeLessThan(2_000);
    expect(tokens("user") + tokens("assistant")).toBeGreaterThan(tokens("system"));
    // Pushed after each turn.
    expect(events.some((e) => e.type === "context.updated" && e.usage.usedTokens === 6_300)).toBe(true);
    await engine.shutdown();
  });

  test("auto-compacts at the model's threshold, measured with real usage", async () => {
    // 20k window: threshold 20k − 5k reply − 2k buffer = 13k.
    const m = model({ provider: "fake", id: "tiny", agentAlias: "Fake", contextWindow: 20_000 });
    const adapter = new FakeAdapter([
      says("one", usageChunk(1_000)),
      says("two", usageChunk(15_000)),
      says("three"),
    ]);
    adapter.summaryText = "## Goals\n- AUTO SUMMARY";
    const { engine, events } = setup(adapter, m);
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake first" });
    await engine.sendMessage({ sessionId: s.id, text: "second" });
    expect(events.some((e) => e.type === "compaction.started")).toBe(false);
    await engine.sendMessage({ sessionId: s.id, text: "third" });

    const finished = events.find((e) => e.type === "compaction.finished");
    expect(finished?.type === "compaction.finished" && finished.compaction?.trigger).toBe("auto");
    const info = (finished as Extract<DaemonEvent, { type: "compaction.finished" }>).compaction!;
    expect(info.tokensBefore).toBeGreaterThanOrEqual(15_000);
    expect(info.tokensAfter!).toBeLessThan(info.tokensBefore!);
    expect(info.summary).toContain("AUTO SUMMARY");
    // The next model call starts from the summary and still has the new message.
    const last = adapter.calls[adapter.calls.length - 1]!;
    const prompt = last.messages.map((x) => x.content).join("\n");
    expect(prompt).toContain("<session_summary>");
    expect(prompt).toContain("third");
    expect(prompt).not.toContain("first");
    await engine.shutdown();
  });

  test("compaction.run over RPC passes the instructions, and the log entry round-trips", async () => {
    const m = model({ provider: "fake", id: "small", agentAlias: "Fake" });
    const adapter = new FakeAdapter([says("a"), says("b"), says("c")]);
    adapter.summaryText = "## Summary\nFOCUSED";
    const { engine } = setup(adapter, m);
    const server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0 });
    const { url } = server.start();
    const ws = new WebSocket(url);
    try {
      await new Promise<void>((r) => ws.addEventListener("open", () => r(), { once: true }));
      const events: DaemonEvent[] = [];
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === "event") events.push(msg.params as DaemonEvent);
      });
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
      await rpc("session.subscribe", { id: s.id });
      for (const text of ["@Fake one", "two", "three"]) await engine.sendMessage({ sessionId: s.id, text });

      const res = await rpc<{ compactedEntries: number; summary: string; compaction: CompactionInfo }>("compaction.run", {
        sessionId: s.id,
        instructions: "focus on the API design",
      });
      expect(res.compactedEntries).toBeGreaterThan(0);
      expect(res.summary).toContain("FOCUSED");
      const summaryPrompt = adapter.summaryCalls[0]!.messages[0]!.content;
      expect(summaryPrompt).toContain("Additional instructions: focus on the API design");

      // Round trip: the log entry, session.get, and the event all describe the same divider.
      const logged = (await store.readLog(s.id)).filter((e) => e.type === "compaction");
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ trigger: "manual", source: "teacode", instructions: "focus on the API design" });
      const detail = await rpc<SessionDetail>("session.get", { id: s.id });
      expect(detail.compactions).toHaveLength(1);
      expect(detail.compactions[0]).toMatchObject({
        id: res.compaction.id,
        trigger: "manual",
        compactedCount: res.compactedEntries,
        summary: res.summary,
        instructions: "focus on the API design",
      });
      expect(detail.compactions[0]!.tokensAfter!).toBeLessThan(detail.compactions[0]!.tokensBefore!);
      await Bun.sleep(50);
      expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["compaction.started", "compaction.finished", "context.updated"]));

      const usage = await rpc<ContextUsage>("context.usage", { sessionId: s.id });
      expect(usage.categories.some((c) => c.key === "summary")).toBe(true);
    } finally {
      ws.close();
      await server.stop();
      await engine.shutdown();
    }
  });

  test("vendor agents run their own compaction; the divider and summary are logged", async () => {
    const m = model({ provider: "fakecc", id: "default", agentAlias: "CC", displayName: "Claude Code", transport: "claude-code" });
    const adapter = new FakeAdapter(
      [says("hi", { type: "usage", cacheStats: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 }, contextTokens: 42_000, contextWindow: 200_000 })],
      [{ type: "compaction", trigger: "manual", preTokens: 42_000, summary: "Vendor summary" }, { type: "done" }],
    );
    const { engine } = setup(adapter, m);
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@CC hello" });
    const before = (await engine.contextUsage(s.id))!;
    expect(before).toMatchObject({ vendor: true, approximate: true, source: "provider", contextWindow: 200_000 });
    // The measured 42k, plus teacode's estimate of any note added after the reply.
    expect(before.usedTokens).toBeGreaterThanOrEqual(42_000);
    expect(before.usedTokens).toBeLessThan(42_500);
    expect(before.categories[0]).toMatchObject({ key: "other" });

    const res = await engine.compactSession(s.id, "keep the TODOs");
    expect(res.native).toBe(true);
    expect(adapter.compactCalls).toEqual(["keep the TODOs"]);
    expect(res.compaction).toMatchObject({ source: "vendor", agent: "Claude Code", trigger: "manual", tokensBefore: 42_000, summary: "Vendor summary" });
    await engine.shutdown();
  });
});

describe("Claude Code /compact passthrough (mock CLI)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "teacode-cc-compact-"));
  afterAll(async () => {
    for (let i = 0; ; i++) {
      try {
        rmSync(tmp, { recursive: true, force: true });
        return;
      } catch (err) {
        if (i >= 30) throw err;
        await Bun.sleep(100);
      }
    }
  });

  function mockClaudeBinary(): string {
    const fixture = resolve(import.meta.dir, "fixtures/mock-claude-code.ts");
    const exe = join(tmp, process.platform === "win32" ? "mock-claude.exe" : "mock-claude");
    const built = Bun.spawnSync([process.execPath, "build", "--compile", fixture, "--outfile", exe]);
    if (built.exitCode !== 0) throw new Error(built.stderr.toString());
    return exe;
  }

  test("sends `/compact <instructions>` through stream-json and reports the boundary", async () => {
    const bin = mockClaudeBinary();
    const prevConfig = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = join(tmp, "claude-config");
    const spec = getProviderSpec("claude-code")!;
    const adapter = new ClaudeCodeAdapter(spec, { binaryFor: () => bin }, new PermissionBroker(), new NativeSessionBindings(join(tmp, "bindings.json")));
    const req: StreamRequest = {
      sessionKey: "k",
      sessionId: "sess",
      model: model({ provider: "claude-code", id: "default", transport: "claude-code" }),
      systemPrompt: "",
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      reasoning: "none",
      cwd: tmp,
    };
    try {
      // Nothing to compact before the first turn.
      const early: StreamChunk[] = [];
      for await (const c of adapter.compact(req, "x")) early.push(c);
      expect(early[0]).toMatchObject({ type: "error" });

      const turn: StreamChunk[] = [];
      for await (const c of adapter.stream(req)) turn.push(c);
      expect(turn.find((c) => c.type === "usage")).toMatchObject({ contextTokens: 32_100, contextWindow: 200_000 });

      const chunks: StreamChunk[] = [];
      for await (const c of adapter.compact(req, "focus on the API design")) chunks.push(c);
      const compaction = chunks.find((c) => c.type === "compaction");
      expect(compaction).toMatchObject({ type: "compaction", trigger: "manual", preTokens: 48_000 });
      expect(compaction?.type === "compaction" && compaction.summary).toContain("Asked: /compact focus on the API design");
      expect(chunks[chunks.length - 1]).toMatchObject({ type: "done" });
    } finally {
      adapter.shutdown();
      if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevConfig;
    }
  }, 60_000);
});
