// A provider that says the prompt didn't fit (Ollama truncating at its own,
// smaller num_ctx, then failing in the chat template) gets one compact-and-retry
// instead of ending the turn.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import type { DaemonEvent, ModelInfo } from "@teacode/protocol";
import { OpenAICompatDiscovery } from "../models/openai-compat.ts";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { estimatePromptTokens, isContextOverflowError, promptWasTruncated, withPlainUserTurn } from "../context/context-overflow.ts";

const model: ModelInfo = {
  id: "m",
  provider: "fake",
  transport: "pi-ai",
  displayName: "Fake",
  agentAlias: "Fake",
  contextWindow: 100_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

const OLLAMA_ERROR =
  "500: {\"error\":{\"message\":\"Jinja Exception: No user query found in messages.\",\"type\":\"api_error\"}}";

/** Two tool steps, then `failures` overflow errors in a row, then a normal reply. Summaries (no tools) always work. */
class OverflowingAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  summaries = 0;
  private steps = 0;
  private failed = 0;
  constructor(private readonly failures: number, private readonly message = OLLAMA_ERROR) {}
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    if (req.tools.length === 0) {
      this.summaries++;
      yield { type: "text_delta", delta: "## Summary\n- the user asked for a long task" };
      yield { type: "done", stopReason: "stop" };
      return;
    }
    const step = this.steps++;
    if (step < 2) {
      yield { type: "tool_call_done", id: `c${step}`, name: "bash", arguments: { command: "echo hi", title: "Step" } };
      yield { type: "done", stopReason: "toolUse" };
    } else if (this.failed < this.failures) {
      this.failed++;
      yield { type: "error", message: this.message };
    } else {
      yield { type: "text_delta", delta: "Recovered." };
      yield { type: "done", stopReason: "stop" };
    }
  }
}

describe("provider errors that mean the prompt didn't fit", () => {
  test("recognised", () => {
    for (const m of [
      OLLAMA_ERROR,
      "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens",
      "Error code: 400 - {'code': 'context_length_exceeded'}",
      "prompt is too long: 215000 tokens > 200000 maximum",
      "Input length and `max_tokens` exceed context limit: 7000 + 4096 > 8192",
      "request exceeds the available context size",
      // Ollama /api/chat with truncate:false, shift:false (llm/llama_server.go promptTooLongMessage).
      "Ollama error (400): the prompt is longer than the context length currently available to the model; shorten the prompt, adjust the context length in settings, or use a model with a longer context length",
      // Older Ollama, as pi-ai lists it.
      "prompt too long; exceeded max context length by 100 tokens",
    ]) {
      expect(isContextOverflowError(m)).toBe(true);
    }
    for (const m of ["401: invalid api key", "429 rate limit reached", "connection refused", "", undefined]) {
      expect(isContextOverflowError(m)).toBe(false);
    }
  });
});

describe("compact and retry on a context overflow", () => {
  let root: string;
  let store: SessionStore;
  let engine: SessionEngine | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-overflow-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  });
  afterEach(async () => {
    await engine?.shutdown();
    engine = undefined;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  /** An Ollama discovery that found a server of this version (only its version matters here). */
  async function ollamaAt(version: string): Promise<OpenAICompatDiscovery> {
    const fetchStub = (async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/api/version") return Response.json({ version });
      if (path === "/v1/models") return Response.json({ data: [{ id: "m", object: "model" }] });
      if (path === "/api/show") return Response.json({ capabilities: ["completion"], model_info: {} });
      return Response.json({ models: [] });
    }) as typeof fetch;
    const discovery = new OpenAICompatDiscovery(createModels(), {
      localServers: [{ providerId: "ollama", label: "Ollama", alias: "Ollama", kind: "ollama", baseUrl: "http://127.0.0.1:1/v1" }],
      fetch: fetchStub,
    });
    await discovery.refresh();
    return discovery;
  }

  async function run(adapter: ModelProviderAdapter, m: ModelInfo = model, openAICompat: OpenAICompatDiscovery | null = null) {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[m.provider, adapter]]), openAICompat });
    registry.registerModels([m]);
    engine = new SessionEngine({ store, registry });
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: `@${m.agentAlias} do the long task` });
    return store.readLog(s.id);
  }
  const turnErrors = (log: Awaited<ReturnType<typeof run>>) =>
    log.flatMap((e) => (e.type === "turn" && e.error ? [e.error] : []));

  test("the turn compacts once and carries on", async () => {
    const adapter = new OverflowingAdapter(1);
    const log = await run(adapter);
    expect(turnErrors(log)).toEqual([]);
    expect(adapter.summaries).toBe(1);
    expect(log.filter((e) => e.type === "compaction").length).toBe(1);
    const last = log.filter((e) => e.type === "assistant").at(-1);
    expect(last && last.type === "assistant" && last.text).toBe("Recovered.");
    // The failed step left nothing in the log: no empty assistant entry before the compaction.
    const at = log.findIndex((e) => e.type === "compaction");
    const before = log.slice(0, at).filter((e) => e.type === "assistant");
    expect(before.every((e) => e.type === "assistant" && (e.toolCalls?.length ?? 0) > 0)).toBe(true);
  });

  test("only once per turn: a second overflow ends the turn with the error", async () => {
    const adapter = new OverflowingAdapter(5);
    const log = await run(adapter);
    expect(adapter.summaries).toBe(1);
    expect(turnErrors(log)).toEqual([OLLAMA_ERROR]);
  });

  test("an unrelated error is not retried", async () => {
    const adapter = new OverflowingAdapter(1, "401: invalid api key");
    const log = await run(adapter);
    expect(adapter.summaries).toBe(0);
    expect(log.some((e) => e.type === "compaction")).toBe(false);
    expect(turnErrors(log)).toEqual(["401: invalid api key"]);
  });

  // Ollama with an 800-token window: the system prompt and tools alone (about 1000) are bigger, so every
  // step "sent more than fits". What it reports back decides whether it was cut.
  const small: ModelInfo = { ...model, provider: "ollama", agentAlias: "Ollama", contextWindow: 800 };

  /** Two tool steps, then `third` as the third call, then an honest reply. Reported prompt sizes are `cut` tokens, then `honest`. */
  class SilentlyCutAdapter implements ModelProviderAdapter {
    readonly calls: StreamRequest[] = [];
    summaries = 0;
    private steps = 0;
    constructor(private readonly third: "text" | "empty", private readonly cut = 200) {}
    private usage(prompt: number): StreamChunk {
      return { type: "usage", cacheStats: { inputTokens: prompt, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 } };
    }
    async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
      this.calls.push(req);
      if (req.tools.length === 0) {
        this.summaries++;
        yield { type: "text_delta", delta: "## Summary\n- the user asked for a long task" };
        yield { type: "done", stopReason: "stop" };
        return;
      }
      const step = this.steps++;
      if (step < 2) {
        yield { type: "tool_call_done", id: `c${step}`, name: "bash", arguments: { command: "echo hi", title: "Step" } };
        yield this.usage(this.cut);
        yield { type: "done", stopReason: "toolUse" };
      } else if (step === 2) {
        if (this.third === "text") yield { type: "text_delta", delta: "Answer from a cut prompt." };
        yield this.usage(this.cut);
        yield { type: "done", stopReason: "stop" };
      } else {
        yield { type: "text_delta", delta: "Recovered." };
        yield this.usage(1_000_000);
        yield { type: "done", stopReason: "stop" };
      }
    }
  }

  test("a prompt an old Ollama silently cut: the step is folded and asked again", async () => {
    const adapter = new SilentlyCutAdapter("empty");
    const log = await run(adapter, small, await ollamaAt("0.12.11"));
    expect(turnErrors(log)).toEqual([]);
    expect(adapter.summaries).toBe(1);
    expect(log.filter((e) => e.type === "compaction").length).toBe(1);
    const last = log.filter((e) => e.type === "assistant").at(-1);
    expect(last && last.type === "assistant" && last.text).toBe("Recovered.");
    // The request after the compaction starts with the summary as a plain user message.
    const retried = adapter.calls.filter((c) => c.tools.length > 0).at(-1)!;
    expect(retried.messages[0]).toMatchObject({ role: "user" });
    expect(retried.messages[0]!.content).toContain("<session_summary>");
  });

  test("a reply already given from a cut prompt is kept; the next step runs on the folded context", async () => {
    const adapter = new SilentlyCutAdapter("text");
    const log = await run(adapter, small, await ollamaAt("0.12.11"));
    expect(turnErrors(log)).toEqual([]);
    expect(adapter.summaries).toBe(1);
    expect(log.filter((e) => e.type === "compaction").length).toBe(1);
    expect(log.some((e) => e.type === "assistant" && e.text === "Answer from a cut prompt.")).toBe(true);
  });

  test("a model that isn't Ollama is never taken for truncation", async () => {
    const other = new SilentlyCutAdapter("text");
    const log = await run(other, { ...small, provider: "vllm", agentAlias: "Vllm" }, await ollamaAt("0.12.11"));
    expect(other.summaries).toBe(0);
    expect(log.some((e) => e.type === "compaction")).toBe(false);
  });

  test("a current Ollama refuses instead of cutting, so a small reported prompt is taken at its word", async () => {
    const current = new SilentlyCutAdapter("text");
    const log = await run(current, small, await ollamaAt("0.40.21"));
    expect(current.summaries).toBe(0);
    expect(log.some((e) => e.type === "compaction")).toBe(false);
  });
});

describe("a subagent's own context", () => {
  let root: string;
  let store: SessionStore;
  let engine: SessionEngine;
  let events: DaemonEvent[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-sub-overflow-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    events = [];
  });
  afterEach(async () => {
    await engine.shutdown();
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  async function delegate(adapter: ModelProviderAdapter, type?: string) {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["fake", adapter]]), openAICompat: null });
    registry.registerModels([model]);
    engine = new SessionEngine({ store, registry });
    engine.onEvent((e) => events.push(e));
    const s = await engine.createSession({ cwd: root });
    const res = await engine.delegateSubagent({ sessionId: s.id, prompt: "do the long task", model: "fake/m", ...(type ? { type } : {}) });
    return { sessionId: s.id, res, log: await store.readLog(s.id, res.subagentId) };
  }
  /** Nothing about the subagent's compaction may reach the main conversation. */
  async function expectMainUntouched(sessionId: string) {
    expect((await store.readLog(sessionId)).some((e) => e.type === "compaction")).toBe(false);
    expect(events.some((e) => e.type === "compaction.started" || e.type === "compaction.finished")).toBe(false);
  }

  test("a prompt that didn't fit: its log is folded and the turn carries on", async () => {
    const adapter = new OverflowingAdapter(1);
    const { sessionId, res, log } = await delegate(adapter);
    expect(res).toMatchObject({ content: "Recovered." });
    expect(res.isError).toBeFalsy();
    expect(adapter.summaries).toBe(1);
    expect(log.filter((e) => e.type === "compaction").length).toBe(1);
    expect(log.some((e) => e.type === "turn" && e.error)).toBe(false);
    // The retried request holds the summary in place of what it folded.
    expect(adapter.calls.filter((c) => c.tools.length > 0).at(-1)!.messages[0]!.content).toContain("<session_summary>");
    await expectMainUntouched(sessionId);
    // Its own transcript gets the divider, live and when loaded.
    const cleared = events.filter((e) => e.type === "context.cleared");
    expect(cleared).toMatchObject([{ subagentId: res.subagentId, compaction: { trigger: "auto", source: "teacode" } }]);
    const sub = (await engine.getSession(sessionId))!.subagents.find((x) => x.id === res.subagentId)!;
    expect(sub.compactions.length).toBe(1);
  });

  /** A long run of tool calls, each adding `grow` tokens, that refuses a prompt over the window as pi-provider does. */
  class GrowingAdapter implements ModelProviderAdapter {
    summaries = 0;
    largest = 0;
    private size = 0;
    private steps = 0;
    constructor(private readonly total: number, private readonly grow: number) {}
    async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
      if (req.tools.length === 0) {
        this.summaries++;
        this.size = 5_000;
        yield { type: "text_delta", delta: "## Summary\n- a long task, half done" };
        yield { type: "done", stopReason: "stop" };
        return;
      }
      this.size += this.grow;
      if (this.size > model.contextWindow) {
        yield { type: "error", message: `The prompt is too long for Fake's 100,000-token window: about ${this.size} tokens leave only 0 for the reply (at least 1,024 needed).` };
        return;
      }
      this.largest = Math.max(this.largest, this.size);
      const step = this.steps++;
      if (step < this.total) yield { type: "tool_call_done", id: `c${step}`, name: "bash", arguments: { command: "echo hi", title: "Step" } };
      else yield { type: "text_delta", delta: "All done." };
      yield { type: "usage", cacheStats: { inputTokens: this.size, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 } };
      yield { type: "done", stopReason: step < this.total ? "toolUse" : "stop" };
    }
  }

  for (const type of [undefined, "researcher"]) {
    test(`a long ${type ?? "default"} run is folded at the model's threshold, as often as it needs`, async () => {
      // Fifteen steps of 15k tokens through a 100k window: more than twice what it holds.
      const adapter = new GrowingAdapter(15, 15_000);
      const { sessionId, res, log } = await delegate(adapter, type);
      expect(res).toMatchObject({ content: "All done." });
      expect(res.isError).toBeFalsy();
      expect(adapter.summaries).toBeGreaterThanOrEqual(2);
      expect(log.filter((e) => e.type === "compaction").length).toBe(adapter.summaries);
      expect(log.some((e) => e.type === "turn" && e.error)).toBe(false);
      await expectMainUntouched(sessionId);
    });
  }

  test("a turn that ends on an error is reported to the parent as failed, until a later one goes well", async () => {
    // Two tool steps, then this error twice: the first turn's end, and the follow-up's.
    const adapter = new OverflowingAdapter(2, "401: invalid api key");
    const { sessionId, res } = await delegate(adapter);
    const to = res.subagentId!;
    expect(res.isError).toBe(true);
    expect(res.content).toStartWith("Subagent failed: 401: invalid api key");
    expect(res.content).toContain(`tc delegate --to ${to}`);
    expect((await store.loadSubagentMeta(sessionId, to))!.status).toBe("failed");
    expect(events.find((e) => e.type === "subagent.finished")).toMatchObject({ error: "401: invalid api key" });

    const again = await engine.messageSubagent({ sessionId, to, prompt: "carry on" });
    expect(again.isError).toBe(true);
    expect((await store.loadSubagentMeta(sessionId, to))!.status).toBe("failed");

    const fine = await engine.messageSubagent({ sessionId, to, prompt: "carry on" });
    expect(fine).toEqual({ content: "Recovered.", subagentId: to });
    expect((await store.loadSubagentMeta(sessionId, to))!.status).toBe("completed");
  });
});

describe("prompt size checks", () => {
  test("estimate, truncation and the plain user turn", () => {
    const req = { systemPrompt: "s".repeat(400), messages: [{ content: "m".repeat(400) }], tools: [] as unknown[] };
    expect(estimatePromptTokens(req)).toBe(Math.ceil((400 + 400 + 2) / 4));
    expect(estimatePromptTokens({ ...req, messages: [{ content: "", media: [{ kind: "image" }] }] })).toBe(100 + 1 + 1_600);
    // Sent more than the window and got far less back: cut. Honest, or it fit: not.
    expect(promptWasTruncated(20_000, 15_900, 16_384)).toBe(true);
    expect(promptWasTruncated(20_000, 19_000, 16_384)).toBe(false);
    expect(promptWasTruncated(12_000, 3_000, 16_384)).toBe(false);
    expect(promptWasTruncated(20_000, 0, 16_384)).toBe(false);

    const tools = [{ role: "assistant", content: "x" }, { role: "toolResult", content: "y" }];
    expect(withPlainUserTurn(tools)[0]).toEqual({ role: "user", content: "Continue." });
    expect(withPlainUserTurn(tools).length).toBe(3);
    const ok = [{ role: "user", content: "task" }, ...tools];
    expect(withPlainUserTurn(ok)).toBe(ok);
  });
});
