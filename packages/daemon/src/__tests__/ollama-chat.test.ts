// Ollama models stream through Ollama's native /api/chat (models/ollama-chat.ts):
// the request carries the real window, refuses to truncate and sends `think` as the
// model takes it; the answer maps onto pi-ai's events, so the rest of teacode sees
// no difference from any other model.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import type { ReasoningLevel } from "@teacode/protocol";
import { OpenAICompatDiscovery } from "../models/openai-compat.ts";
import { ollamaRootUrl } from "../models/ollama-chat.ts";
import { PiAiProviderAdapter } from "../models/pi-provider.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { CanonicalMessage, StreamChunk } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { SessionStore } from "../storage/session-store.ts";
import { fakeOllama, PROMPT_TOO_LONG, type ChatBody, type FakeOllamaModel, type Script } from "./fixtures/fake-ollama.ts";

const QWEN = "qwen3.8:27b"; // a renderer model: /api/show lists its thinking values
const JINJA = "hf.co/unsloth/Qwen3.8-27B-GGUF:Q4_K_M"; // imported GGUF: Jinja template, no thinking metadata
const LLAVA = "llava:7b";
const PLAIN = "llama3.1:8b";

const QWEN_TEMPLATE = `{%- set effort = reasoning_effort|default('xhigh') -%}
{%- if effort not in ('xhigh', 'medium', 'low') -%}
{{ raise_exception("Supported types are xhigh (default), medium, and low.") }}
{%- endif -%}
{%- if enable_thinking is defined and not enable_thinking -%}<think></think>{%- endif -%}`;

const MODELS: FakeOllamaModel[] = [
  {
    id: QWEN,
    capabilities: ["completion", "tools", "thinking"],
    parameters: "num_ctx 16384",
    thinking: { values: [false, "low", "medium", "xhigh"], default: "medium" },
  },
  { id: JINJA, capabilities: ["completion", "tools", "thinking"], parameters: "num_ctx 32768", template: QWEN_TEMPLATE },
  { id: LLAVA, capabilities: ["completion", "vision"], contextLength: 4_096 },
  { id: PLAIN, capabilities: ["completion", "tools"], parameters: "num_ctx 8192" },
];

let fake: ReturnType<typeof fakeOllama>;
const savedEnv = process.env.OLLAMA_CONTEXT_LENGTH;

beforeEach(() => {
  delete process.env.OLLAMA_CONTEXT_LENGTH;
});
afterEach(() => {
  fake?.server.stop(true);
  if (savedEnv === undefined) delete process.env.OLLAMA_CONTEXT_LENGTH;
  else process.env.OLLAMA_CONTEXT_LENGTH = savedEnv;
});

async function setup(respond?: (body: ChatBody, n: number) => Script, extra: Partial<Parameters<typeof fakeOllama>[0]> = {}) {
  fake = fakeOllama({ models: MODELS, respond, ...extra });
  const pi = new PiAiProviderAdapter(createModels());
  const discovery = new OpenAICompatDiscovery(pi.models, { localServers: [fake.source()], timeoutMs: 2_000 });
  const registry = new ModelRegistry({ enableAgyProbe: false, enableNativeProviders: false, piAdapter: pi, openAICompat: discovery });
  await registry.detect();
  return { registry, discovery };
}

async function run(
  registry: ModelRegistry,
  id: string,
  opts: { messages?: CanonicalMessage[]; reasoning?: ReasoningLevel; tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }> } = {},
) {
  const model = registry.list().find((m) => m.id === id)!;
  const chunks: StreamChunk[] = [];
  for await (const c of registry.stream({
    model,
    systemPrompt: "You are terse.",
    messages: opts.messages ?? [{ role: "user", content: "hi" }],
    tools: opts.tools ?? [],
    reasoning: opts.reasoning ?? model.defaultReasoning,
  })) {
    chunks.push(c);
  }
  return chunks;
}

const text = (chunks: StreamChunk[], type: "text_delta" | "thinking_delta" = "text_delta") =>
  chunks.filter((c) => c.type === type).map((c) => (c as { delta: string }).delta).join("");

describe("the request", () => {
  test("goes to /api/chat at the server root with num_ctx, truncate and shift off", async () => {
    const { registry } = await setup();
    expect(ollamaRootUrl("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434");
    expect(ollamaRootUrl("http://h:11434/v1/")).toBe("http://h:11434");
    const chunks = await run(registry, PLAIN, {
      tools: [{ name: "bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } } } }],
    });
    expect(text(chunks)).toBe("Hello there");
    expect(fake.paths).not.toContain("/v1/chat/completions");
    const sent = fake.chats.at(-1)!.body;
    expect(sent).toMatchObject({ model: PLAIN, stream: true, truncate: false, shift: false });
    expect(sent.options).toMatchObject({ num_ctx: 8_192, num_predict: 2_048 });
    expect(sent).not.toHaveProperty("think"); // not a thinking model
    expect(sent.messages).toEqual([
      { role: "system", content: "You are terse." },
      { role: "user", content: "hi" },
    ]);
    expect(sent.tools).toEqual([
      {
        type: "function",
        function: { name: "bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } } } },
      },
    ]);
  });

  test("a model without num_ctx sends none: the window teacode budgets for is the one it is loaded with", async () => {
    const { registry } = await setup(undefined, { loaded: [{ name: LLAVA, context_length: 2_048 }] });
    const llava = registry.list().find((m) => m.id === LLAVA)!;
    expect(llava.contextWindow).toBe(2_048);
    await run(registry, LLAVA);
    expect(fake.chats.at(-1)!.body.options).not.toHaveProperty("num_ctx");
    expect(fake.chats.at(-1)!.numCtx).toBe(2_048);
  });

  test("think is exactly a value the model accepts, per effort", async () => {
    const { registry } = await setup();
    const rows = new Map(registry.list().filter((m) => m.provider === "ollama").map((m) => [m.id, m]));
    // Listed thinking values, and Ollama's default.
    expect(rows.get(QWEN)).toMatchObject({
      supportsReasoning: true,
      defaultReasoning: "medium",
      supportedReasoningLevels: ["none", "low", "medium", "xhigh"],
    });
    // No metadata: the template's low/medium (names Ollama lets through), its own default xhigh (as true), and off.
    expect(rows.get(JINJA)).toMatchObject({
      defaultReasoning: "xhigh",
      supportedReasoningLevels: ["none", "low", "medium", "xhigh"],
    });

    const sentThink = async (id: string, reasoning: ReasoningLevel) => {
      const chunks = await run(registry, id, { reasoning });
      expect(chunks.some((c) => c.type === "error")).toBe(false);
      const seen = fake.chats.at(-1)!;
      expect(seen.status).toBe(200);
      return "think" in seen.body ? seen.body.think : "(absent)";
    };
    expect(await sentThink(QWEN, "xhigh")).toBe("xhigh");
    expect(await sentThink(QWEN, "low")).toBe("low");
    expect(await sentThink(QWEN, "medium")).toBe("medium");
    expect(await sentThink(QWEN, "none")).toBe(false);
    // `high` isn't a level of this model: pi-ai clamps it to the next one it has.
    expect(await sentThink(QWEN, "high")).toBe("xhigh");

    expect(await sentThink(JINJA, "xhigh")).toBe(true); // never "xhigh": Ollama refuses it without metadata
    expect(await sentThink(JINJA, "medium")).toBe("medium");
    expect(await sentThink(JINJA, "low")).toBe("low");
    expect(await sentThink(JINJA, "none")).toBe(false);
    expect(fake.chats.every((c) => c.status === 200)).toBe(true);

    expect(await sentThink(PLAIN, "medium")).toBe("(absent)");
  });

  test("images go as base64 on the message; prior thinking and tool calls go back as Ollama shapes them", async () => {
    const { registry } = await setup();
    const dir = await mkdtemp(join(tmpdir(), "teacode-ollama-img-"));
    try {
      // A 1x1 PNG.
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const path = join(dir, "dot.png");
      await writeFile(path, png);
      await run(registry, LLAVA, {
        messages: [
          { role: "user", content: "look" },
          { role: "assistant", content: "", thinking: "I should look.", toolCalls: [{ id: "call_1", name: "read", arguments: { path } }] },
          { role: "toolResult", toolCallId: "call_1", toolName: "read", content: "an image", media: [{ kind: "image", path, mimeType: "image/png" }] },
        ] as CanonicalMessage[],
      });
      const sent = fake.chats.at(-1)!.body.messages;
      expect(sent[1]).toEqual({ role: "user", content: "look" });
      expect(sent[2]).toEqual({
        role: "assistant",
        content: "",
        thinking: "I should look.",
        tool_calls: [{ id: "call_1", function: { index: 0, name: "read", arguments: { path } } }],
      });
      expect(sent[3]).toMatchObject({ role: "tool", content: "an image", tool_name: "read", tool_call_id: "call_1" });
      expect(sent[3]!.images).toHaveLength(1);
      expect(Buffer.from(sent[3]!.images![0]!, "base64").subarray(1, 4).toString()).toBe("PNG");
      expect(sent[3]!.images![0]).not.toStartWith("data:");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the answer", () => {
  test("thinking, text and usage map onto teacode's stream", async () => {
    const { registry } = await setup(() => ({
      thinking: ["Let me ", "think."],
      content: ["The answer", " is 4."],
      cached: 3,
    }));
    const chunks = await run(registry, QWEN, { reasoning: "low" });
    expect(text(chunks, "thinking_delta")).toBe("Let me think.");
    expect(text(chunks)).toBe("The answer is 4.");
    const usage = chunks.find((c) => c.type === "usage") as Extract<StreamChunk, { type: "usage" }>;
    const prompt = fake.chats.at(-1)!.promptTokens;
    // prompt_eval_count is the whole prompt; the cached part is reported as a cache read.
    expect(usage.cacheStats).toMatchObject({ inputTokens: prompt - 3, cacheReadTokens: 3, cacheWriteTokens: 0, outputTokens: 4 });
    expect(chunks.at(-1)).toEqual({ type: "done", stopReason: "stop" });
    // The thinking came first, as its own block.
    expect(chunks.findIndex((c) => c.type === "thinking_delta")).toBeLessThan(chunks.findIndex((c) => c.type === "text_delta"));
  });

  test("tool calls arrive whole; one without an id gets one", async () => {
    const { registry } = await setup(() => ({
      content: ["Checking."],
      toolCalls: [
        { name: "bash", arguments: { command: "ls", title: "List" } },
        { name: "bash", arguments: { command: "pwd" }, id: null },
      ],
    }));
    const chunks = await run(registry, PLAIN);
    const done = chunks.filter((c) => c.type === "tool_call_done") as Array<Extract<StreamChunk, { type: "tool_call_done" }>>;
    expect(done.map((c) => c.arguments)).toEqual([{ command: "ls", title: "List" }, { command: "pwd" }]);
    expect(done[0]!.id).toBe("call_00000001");
    expect(done[1]!.id).toMatch(/^call_/);
    expect(done[1]!.id).not.toBe(done[0]!.id);
    expect(chunks.filter((c) => c.type === "tool_call_start").map((c) => (c as { name: string }).name)).toEqual(["bash", "bash"]);
    expect(chunks.at(-1)).toEqual({ type: "done", stopReason: "toolUse" });
  });

  test("done_reason length is a length stop", async () => {
    const { registry } = await setup(() => ({ content: ["cut"], doneReason: "length" }));
    expect((await run(registry, PLAIN)).at(-1)).toEqual({ type: "done", stopReason: "length" });
  });

  test("errors: before the stream (status + JSON) and in it (an error line)", async () => {
    const { registry } = await setup((_, n) => (n === 0 ? { content: ["par"], midStreamError: "an error was encountered while running the model" } : {}));
    const mid = await run(registry, PLAIN);
    expect(text(mid)).toBe("par");
    expect(mid.at(-1)).toEqual({ type: "error", message: "Ollama error: an error was encountered while running the model" });

    // A prompt past the window: Ollama's 400, which teacode reads as an overflow.
    const long = await run(registry, PLAIN, { messages: [{ role: "user", content: "x".repeat(40_000) }] });
    expect(long.at(-1)).toEqual({ type: "error", message: `Ollama error (400): ${PROMPT_TOO_LONG}` });
  });

  test("without truncate:false the same prompt would have been cut silently (what /v1 did)", async () => {
    // The fake's own behaviour, checked so the tests above mean something.
    fake = fakeOllama({ models: MODELS });
    const res = await fetch(`http://127.0.0.1:${fake.server.port}/api/chat`, {
      method: "POST",
      body: JSON.stringify({
        model: PLAIN,
        messages: [
          { role: "user", content: "x".repeat(40_000) },
          { role: "assistant", content: "ok" },
          { role: "user", content: "and now?" },
        ],
        options: { num_ctx: 8_192 },
      }),
    });
    expect(res.status).toBe(200);
    expect(fake.chats[0]!.kept.map((m) => m.content)).toEqual(["ok", "and now?"]);
  });
});

const AUTO = "auto:8b"; // no num_ctx in its Modelfile: Ollama picks the context
const AUTO_MODELS: FakeOllamaModel[] = [...MODELS, { id: AUTO, capabilities: ["completion", "tools"] }];

async function until(done: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("a model whose Modelfile sets no num_ctx (Ollama chooses)", () => {
  const rowOf = (registry: ModelRegistry, id = AUTO) => registry.list().find((m) => m.id === id)!;
  const updates = (registry: ModelRegistry) => {
    const seen: number[] = [];
    registry.onEvent((e) => {
      if (e.type === "models.updated") seen.push(e.models.find((m) => m.id === AUTO)?.contextWindow ?? 0);
    });
    return seen;
  };

  test("no num_ctx is sent, the window is guessed small until Ollama's own is read from /api/ps after the first answer", async () => {
    const { registry } = await setup(undefined, { models: AUTO_MODELS, defaultNumCtx: 32_768 });
    const seen = updates(registry);
    // Not loaded: teacode budgets for Ollama's smallest default.
    expect(rowOf(registry).contextWindow).toBe(4_096);
    expect(rowOf(registry).maxOutputTokens).toBe(1_024);

    expect(text(await run(registry, AUTO))).toBe("Hello there");
    const sent = fake.chats.at(-1)!;
    expect(sent.body.options).not.toHaveProperty("num_ctx");
    // Until the window is known the reply isn't capped by a guess either.
    expect(sent.body.options).not.toHaveProperty("num_predict");
    expect(sent.body).toMatchObject({ truncate: false, shift: false });
    expect(sent.numCtx).toBe(32_768); // what Ollama chose

    await until(() => rowOf(registry).contextWindow === 32_768);
    expect(rowOf(registry).maxOutputTokens).toBe(8_192);
    expect(seen).toEqual([32_768]); // models.updated, once

    // The next request carries the learned reply budget, still no num_ctx.
    await run(registry, AUTO);
    expect(fake.chats.at(-1)!.body.options).toMatchObject({ num_predict: 8_192 });
    expect(fake.chats.at(-1)!.body.options).not.toHaveProperty("num_ctx");
    expect(seen).toEqual([32_768]);
  });

  test("before a request the model is loaded once, so the first prompt is budgeted with the real window", async () => {
    const { registry } = await setup(undefined, { models: AUTO_MODELS, defaultNumCtx: 32_768 });
    const seen = updates(registry);
    const model = await registry.withRuntimeContext(rowOf(registry));
    expect(fake.generates).toEqual([{ model: AUTO, prompt: "", stream: false }]);
    expect(model.contextWindow).toBe(32_768);
    expect(seen).toEqual([32_768]);
    // Asked again a moment later: nothing more to read or load.
    const calls = fake.paths.length;
    expect((await registry.withRuntimeContext(rowOf(registry))).contextWindow).toBe(32_768);
    expect(fake.paths.length).toBe(calls);
    // The request then runs on that loaded context.
    await run(registry, AUTO);
    expect(fake.chats.at(-1)!.numCtx).toBe(32_768);
    expect(fake.generates.length).toBe(1);
  });

  test("an already loaded model is read from /api/ps without loading it again", async () => {
    const { registry } = await setup(undefined, {
      models: AUTO_MODELS,
      defaultNumCtx: 32_768,
      loaded: [{ name: AUTO, context_length: 16_384 }],
    });
    expect(rowOf(registry).contextWindow).toBe(16_384); // already known at discovery
    await registry.withRuntimeContext(rowOf(registry));
    expect(fake.generates).toEqual([]);
  });

  test("a model that can't be loaded ahead stays at the guess and still learns from its first request", async () => {
    const { registry } = await setup(undefined, { models: AUTO_MODELS, defaultNumCtx: 16_384, failLoad: true });
    const model = await registry.withRuntimeContext(rowOf(registry));
    expect(model.contextWindow).toBe(4_096);
    expect(fake.generates.length).toBe(1);
    await registry.withRuntimeContext(rowOf(registry)); // not tried again at once
    expect(fake.generates.length).toBe(1);
    await run(registry, AUTO);
    await until(() => rowOf(registry).contextWindow === 16_384);
  });

  test("a reload with another size is picked up after the next answer, and an unload keeps the last size", async () => {
    const { registry, discovery } = await setup(undefined, { models: AUTO_MODELS, defaultNumCtx: 32_768 });
    const seen = updates(registry);
    await run(registry, AUTO);
    await until(() => rowOf(registry).contextWindow === 32_768);

    // Unloaded (keep_alive): the row keeps the size it last ran with, a re-probe doesn't reset it to the guess.
    fake.unload(AUTO);
    await discovery.refresh();
    expect(rowOf(registry).contextWindow).toBe(32_768);

    // Loaded again, now with less memory: the server picks 8k, and the answer's /api/ps says so.
    fake.setDefaultNumCtx(8_192);
    await run(registry, AUTO);
    expect(fake.chats.at(-1)!.numCtx).toBe(8_192);
    await until(() => rowOf(registry).contextWindow === 8_192);
    expect(rowOf(registry).maxOutputTokens).toBe(2_048);
    expect(seen).toEqual([32_768, 8_192]);
  });

  test("/api/ps is not read again within a few seconds before a request", async () => {
    const { registry } = await setup(undefined, { models: AUTO_MODELS, defaultNumCtx: 32_768 });
    await registry.withRuntimeContext(rowOf(registry));
    const reads = () => fake.paths.filter((p) => p === "/api/ps").length;
    const before = reads();
    for (let i = 0; i < 5; i++) await registry.withRuntimeContext(rowOf(registry));
    expect(reads()).toBe(before);
  });

  test("a model with num_ctx in its Modelfile is unchanged: sent every time, no /api/ps, no load", async () => {
    const { registry } = await setup(undefined, { models: AUTO_MODELS, defaultNumCtx: 32_768 });
    const plain = rowOf(registry, PLAIN);
    expect(plain.contextWindow).toBe(8_192);
    const before = fake.paths.length;
    expect(await registry.withRuntimeContext(plain)).toBe(plain);
    await run(registry, PLAIN);
    expect(fake.chats.at(-1)!.body.options).toMatchObject({ num_ctx: 8_192, num_predict: 2_048 });
    expect(fake.paths.slice(before)).toEqual(["/api/chat"]);
    expect(fake.generates).toEqual([]);
    expect(rowOf(registry, PLAIN).contextWindow).toBe(8_192);
  });

  test("an Ollama before 0.13 keeps pinning the window teacode picked", async () => {
    const { registry } = await setup(undefined, { models: AUTO_MODELS, defaultNumCtx: 32_768, version: "0.12.9" });
    await run(registry, AUTO);
    expect(fake.chats.at(-1)!.body.options).toMatchObject({ num_ctx: 4_096 });
    expect(rowOf(registry).contextWindow).toBe(4_096);
    expect(fake.generates).toEqual([]);
  });
});

describe("overflow and the engine", () => {
  let root: string;
  let engine: SessionEngine | undefined;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-ollama-native-"));
  });
  afterEach(async () => {
    await engine?.shutdown();
    engine = undefined;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  /** Two tool steps, then a step that doesn't fit until the conversation was folded. Summaries always fit. */
  function respond(body: ChatBody): Script {
    if (!body.tools?.length) return { content: ["## Summary\n- the user asked for a long task"] };
    const folded = body.messages.some((m) => m.content.includes("<session_summary>"));
    if (folded) return { content: ["Recovered."] };
    const toolTurns = body.messages.filter((m) => m.role === "tool").length;
    return { toolCalls: [{ name: "bash", arguments: { command: `echo step${toolTurns}`, title: "Step" } }] };
  }
  const overflow = (body: ChatBody) =>
    Boolean(body.tools?.length) &&
    body.messages.filter((m) => m.role === "tool").length >= 2 &&
    !body.messages.some((m) => m.content.includes("<session_summary>"));

  test("the same when the model's window was never pinned and could not be learned ahead", async () => {
    // Ollama chose 8k; teacode guessed 4k (the load ahead failed), so nothing here can fit more than the guess either.
    const models = [{ id: AUTO, capabilities: ["completion", "tools"] }];
    const { registry } = await setup(respond, { overflow, models, defaultNumCtx: 8_192, failLoad: true });
    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    engine = new SessionEngine({ store, registry });
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Ollama do the long task" });
    const log = await store.readLog(s.id);

    expect(log.flatMap((e) => (e.type === "turn" && e.error ? [e.error] : []))).toEqual([]);
    expect(log.filter((e) => e.type === "compaction").length).toBe(1);
    const last = log.filter((e) => e.type === "assistant").at(-1);
    expect(last && last.type === "assistant" && last.text).toBe("Recovered.");
    expect(fake.chats.filter((c) => c.status === 400).length).toBe(1);
    for (const c of fake.chats) {
      expect(c.body).toMatchObject({ truncate: false, shift: false });
      expect(c.body.options).not.toHaveProperty("num_ctx");
    }
    // What Ollama loaded was read back, so the budget follows it from here on.
    expect(registry.list().find((m) => m.id === AUTO)!.contextWindow).toBe(8_192);
  });

  test("Ollama refusing an over-long prompt folds the conversation and the step runs again", async () => {
    const { registry } = await setup(respond, { overflow, models: MODELS.filter((m) => m.id === PLAIN) });
    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    engine = new SessionEngine({ store, registry });
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Ollama do the long task" });
    const log = await store.readLog(s.id);

    expect(log.flatMap((e) => (e.type === "turn" && e.error ? [e.error] : []))).toEqual([]);
    expect(log.filter((e) => e.type === "compaction").length).toBe(1);
    const last = log.filter((e) => e.type === "assistant").at(-1);
    expect(last && last.type === "assistant" && last.text).toBe("Recovered.");

    const refused = fake.chats.filter((c) => c.status === 400);
    expect(refused.length).toBe(1);
    // Every request asked Ollama to refuse rather than cut, at the model's own window.
    for (const c of fake.chats) {
      expect(c.body).toMatchObject({ truncate: false, shift: false });
      expect(c.body.options?.num_ctx).toBe(8_192);
    }
    // The step after the fold starts from the summary.
    const retried = fake.chats.filter((c) => c.body.tools?.length).at(-1)!;
    expect(retried.status).toBe(200);
    expect(retried.body.messages.some((m) => m.role === "user" && m.content.includes("<session_summary>"))).toBe(true);
  });
});
