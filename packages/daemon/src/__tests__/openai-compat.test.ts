import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import type { Server } from "bun";
import {
  OpenAICompatDiscovery,
  adapterFromPath,
  displayNameForModelId,
  listServerModels,
  normalizeBaseUrl,
  OLLAMA_DEFAULT_NUM_CTX,
  maxTokensFor,
  ollamaReasoning,
  ollamaRuntimeContext,
  parseEffortTemplate,
  parseNumCtx,
  parseThinkingInfo,
  ollamaTruncatesSilently,
  templateReasoning,
  type OpenAICompatSource,
} from "../models/openai-compat.ts";
import { CONTEXT_CHECK_TTL_MS, CONTEXT_LOAD_RETRY_MS, OllamaContextTracker } from "../models/ollama-context.ts";
import { PiAiProviderAdapter } from "../models/pi-provider.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { StreamChunk } from "../models/types.ts";
import type { AdapterScales, ModelInfo, OpenAICompatEndpoint } from "@teacode/protocol";

const HF_ID = "hf.co/mradermacher/Qwen3.5-9B-heretic-GGUF:Q4_K_M";

interface Seen {
  path: string;
  auth: string | null;
  body?: Record<string, unknown>;
}

/** One model of a fake Ollama with explicit /api/show data. */
interface FakeShow {
  id: string;
  capabilities: string[];
  template?: string;
  /** The Modelfile `parameters` text of /api/show. */
  parameters?: string;
}

/** A fake Ollama: /v1/models, /api/show and a streamed /v1/chat/completions. */
function fakeServer(opts: { requireKey?: string; shows?: FakeShow[]; loaded?: Array<{ name: string; context_length?: number }> } = {}) {
  const seen: Seen[] = [];
  const server: Server<undefined> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : undefined;
      seen.push({ path: url.pathname, auth, body });
      if (opts.requireKey && auth !== `Bearer ${opts.requireKey}`) return new Response("no", { status: 401 });
      if (url.pathname === "/api/ps") return Response.json({ models: opts.loaded ?? [] });
      if (opts.shows && url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: opts.shows.map((m) => ({ id: m.id, object: "model", created: 1_700_000_000, owned_by: "library" })),
        });
      }
      if (opts.shows && url.pathname === "/api/show") {
        const m = opts.shows.find((x) => x.id === body?.model);
        if (!m) return new Response("no such model", { status: 404 });
        return Response.json({
          capabilities: m.capabilities,
          template: m.template,
          parameters: m.parameters,
          model_info: { "qwen35.context_length": 262_144 },
        });
      }
      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: [
            { id: HF_ID, object: "model", owned_by: "library" },
            { id: "llava:7b", object: "model", owned_by: "library" },
            { id: "nomic-embed-text:latest", object: "model", owned_by: "library" },
          ],
        });
      }
      if (url.pathname === "/api/show") {
        const model = String(body?.model);
        if (model.includes("embed")) return Response.json({ capabilities: ["embedding"], model_info: {} });
        return Response.json({
          capabilities: model.startsWith("llava") ? ["completion", "vision"] : ["completion", "tools"],
          // The Modelfile of the Qwen model pins a smaller runtime context than it was trained for.
          parameters: model === HF_ID ? "temperature                    0.7\nnum_ctx                        16384" : undefined,
          model_info: { "qwen35.context_length": 262_144 },
        });
      }
      if (url.pathname === "/api/version") return Response.json({ version: "0.40.21" });
      if (url.pathname === "/api/chat") {
        // Ollama's native chat: NDJSON lines, the last one `done` with the metrics.
        const line = (message: Record<string, unknown>, done = false, extra: object = {}) =>
          `${JSON.stringify({ model: body?.model, created_at: new Date().toISOString(), message: { role: "assistant", content: "", ...message }, done, ...extra })}\n`;
        const ndjson = [
          line({ content: "Hello" }),
          line({ content: " from the peer" }),
          line({}, true, { done_reason: "stop", prompt_eval_count: 12, eval_count: 4 }),
        ].join("");
        return new Response(ndjson, { headers: { "content-type": "application/x-ndjson" } });
      }
      if (url.pathname === "/v1/chat/completions") {
        const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: object = {}) =>
          `data: ${JSON.stringify({
            id: "c1",
            object: "chat.completion.chunk",
            created: 0,
            model: body?.model,
            choices: [{ index: 0, delta, finish_reason: finish }],
            ...extra,
          })}\n\n`;
        const sse = [
          chunk({ role: "assistant", content: "Hello" }),
          chunk({ content: " from the peer" }),
          chunk({}, "stop", { usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } }),
          "data: [DONE]\n\n",
        ].join("");
        return new Response(sse, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const source = (kind: OpenAICompatSource["kind"] = "ollama", apiKey?: string): OpenAICompatSource => ({
    providerId: kind === "custom" ? "box" : kind,
    label: kind === "custom" ? "box" : "Ollama",
    alias: kind === "custom" ? "Box" : "Ollama",
    kind,
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    apiKey,
  });
  return { server, seen, source };
}

let fake: ReturnType<typeof fakeServer>;

beforeEach(() => {
  fake = fakeServer();
});

afterEach(() => {
  fake.server.stop(true);
});

describe("helpers", () => {
  test("display names for Hugging Face / Ollama ids", () => {
    expect(displayNameForModelId(HF_ID)).toBe("Qwen3.5-9B-heretic:Q4_K_M");
    expect(displayNameForModelId("llama3.1:latest")).toBe("llama3.1");
    expect(displayNameForModelId("Qwen/Qwen3-32B")).toBe("Qwen3-32B");
  });

  test("base URLs end in /v1", () => {
    expect(normalizeBaseUrl("http://h:8000")).toBe("http://h:8000/v1");
    expect(normalizeBaseUrl("http://h:8000/v1/")).toBe("http://h:8000/v1");
    expect(normalizeBaseUrl("http://h:8000/v1/chat/completions")).toBe("http://h:8000/v1");
  });
});

describe("probing", () => {
  test("lists chat models, drops embeddings, reads Ollama's context and vision", async () => {
    const models = await listServerModels(fake.source());
    expect(models?.map((m) => m.id)).toEqual([HF_ID, "llava:7b"]);
    const qwen = models!.find((m) => m.id === HF_ID)!;
    expect(qwen.contextWindow).toBe(16_384); // the Modelfile's num_ctx, not the trained 262144
    expect(qwen.maxTokens).toBe(4_096);
    expect(qwen.input).toEqual(["text"]);
    expect(models!.find((m) => m.id === "llava:7b")!.input).toEqual(["text", "image"]);
  });

  test("a closed port is null, quickly", async () => {
    const started = Date.now();
    const closed = { ...fake.source(), baseUrl: "http://127.0.0.1:9/v1" };
    expect(await listServerModels(closed, { timeoutMs: 500 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  test("endpoint keys are sent as a bearer token", async () => {
    fake.server.stop(true);
    fake = fakeServer({ requireKey: "sk-test" });
    expect(await listServerModels(fake.source("custom"))).toBeNull();
    const models = await listServerModels(fake.source("custom", "sk-test"));
    // No /api/show for custom endpoints: embeddings are dropped by name.
    expect(models?.map((m) => m.id)).toEqual([HF_ID, "llava:7b"]);
  });
});

describe("registry integration", () => {
  function registryWith(sources: OpenAICompatSource[]) {
    const pi = new PiAiProviderAdapter(createModels());
    const discovery = new OpenAICompatDiscovery(pi.models, { localServers: sources, timeoutMs: 1_000 });
    const registry = new ModelRegistry({
      enableAgyProbe: false,
      enableNativeProviders: false,
      piAdapter: pi,
      openAICompat: discovery,
    });
    return { registry, discovery };
  }

  test("detected models list, resolve by mention and stream through pi-ai", async () => {
    const { registry } = registryWith([fake.source(), { ...fake.source("vllm"), baseUrl: "http://127.0.0.1:9/v1" }]);
    await registry.detect();
    const rows = registry.list().filter((m) => m.provider === "ollama");
    expect(rows.map((m) => m.id).sort()).toEqual([HF_ID, "llava:7b"].sort());
    expect(registry.list().some((m) => m.provider === "vllm")).toBe(false);
    const qwen = rows.find((m) => m.id === HF_ID)!;
    expect(qwen).toMatchObject({
      transport: "pi-ai",
      agentAlias: "Ollama",
      displayName: "Qwen3.5-9B-heretic:Q4_K_M",
      supportsReasoning: false,
      // Ollama keeps the prompt prefix cached by itself.
      supportsPromptCache: true,
      contextWindow: 16_384,
    });
    expect(qwen.description).toContain("Ollama at 127.0.0.1:");

    // Ids with slashes and colons resolve exactly, by provider + model and by model alone.
    expect(registry.resolveMention({ agent: "Ollama", provider: "ollama", model: HF_ID })?.model.id).toBe(HF_ID);
    expect(registry.resolveMention({ agent: "Ollama", model: HF_ID })?.model.id).toBe(HF_ID);
    expect(registry.resolveMention({ agent: "Ollama" })?.model.provider).toBe("ollama");
    expect(registry.resolveMention({ agent: "qwen3.5" })?.model.id).toBe(HF_ID);

    const chunks: StreamChunk[] = [];
    for await (const c of registry.stream({
      model: qwen,
      systemPrompt: "You are terse.",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      reasoning: "none",
    })) {
      chunks.push(c);
    }
    const text = chunks.filter((c) => c.type === "text_delta").map((c) => (c as { delta: string }).delta).join("");
    expect(text).toBe("Hello from the peer");
    expect(chunks.at(-1)).toMatchObject({ type: "done" });
    expect(chunks.some((c) => c.type === "error")).toBe(false);

    // Ollama's own chat API, not /v1: the window it runs with travels with the request.
    expect(fake.seen.some((s) => s.path === "/v1/chat/completions")).toBe(false);
    const sent = fake.seen.find((s) => s.path === "/api/chat")!;
    expect(sent.body?.model).toBe(HF_ID);
    expect(sent.body?.stream).toBe(true);
    expect(sent.body).toMatchObject({ truncate: false, shift: false, options: { num_ctx: 16_384 } });
    expect(sent.body).not.toHaveProperty("think");
    const messages = sent.body?.messages as { role: string }[];
    expect(messages[0]!.role).toBe("system");
  });

  test("other servers still stream through /v1/chat/completions", async () => {
    const { registry } = registryWith([fake.source("vllm")]);
    await registry.detect();
    const model = registry.list().find((m) => m.provider === "vllm")!;
    const chunks: StreamChunk[] = [];
    for await (const c of registry.stream({ model, systemPrompt: "s", messages: [{ role: "user", content: "hi" }], tools: [], reasoning: "none" })) {
      chunks.push(c);
    }
    expect(chunks.filter((c) => c.type === "text_delta").map((c) => (c as { delta: string }).delta).join("")).toBe("Hello from the peer");
    expect(fake.seen.some((s) => s.path === "/v1/chat/completions")).toBe(true);
    expect(fake.seen.some((s) => s.path === "/api/chat" || s.path === "/api/version")).toBe(false);
    expect(model.supportsPromptCache).toBe(false);
  });

  test("endpoints from settings register and go away again", async () => {
    const { registry } = registryWith([]);
    await registry.detect();
    expect(registry.list().some((m) => m.provider === "box")).toBe(false);

    const updated = new Promise<void>((resolve) =>
      registry.onEvent((e) => {
        if (e.type === "models.updated") resolve();
      }),
    );
    await registry.setOpenAICompatEndpoints([{ id: "box", name: "box", baseUrl: `http://127.0.0.1:${fake.server.port}` }]);
    await updated;
    const box = registry.list().filter((m) => m.provider === "box");
    expect(box.length).toBe(2);
    expect(box[0]!.agentAlias).toBe("Box");

    // Renaming only changes what people see: same provider id, new alias and description.
    const renamed = new Promise<void>((resolve) =>
      registry.onEvent((e) => {
        if (e.type === "models.updated") resolve();
      }),
    );
    await registry.setOpenAICompatEndpoints([{ id: "box", name: "GPU box", baseUrl: `http://127.0.0.1:${fake.server.port}` }]);
    await renamed;
    const again = registry.list().filter((m) => m.provider === "box");
    expect(again.length).toBe(2);
    expect(again[0]!.agentAlias).toBe("GPUBox");
    expect(again[0]!.description).toStartWith("GPU box at ");

    await registry.setOpenAICompatEndpoints([]);
    expect(registry.list().some((m) => m.provider === "box")).toBe(false);
  });
});

const QWEN_TEMPLATE = `{%- set effort = reasoning_effort|default('xhigh') -%}
{%- if effort not in ('xhigh', 'medium', 'low') -%}
{{ raise_exception("Supported types are xhigh (default), medium, and low.") }}
{%- endif -%}
{%- if enable_thinking is defined and not enable_thinking -%}<think></think>{%- endif -%}`;

describe("reasoning effort from the chat template", () => {
  test("reads the default and the accepted values", () => {
    expect(parseEffortTemplate("no variable here")).toBeNull();
    expect(parseEffortTemplate(QWEN_TEMPLATE)).toEqual({ accepted: ["low", "medium", "xhigh"], defaultLevel: "xhigh" });
    // List brackets, double quotes and spaced pipes.
    expect(
      parseEffortTemplate(`{% set e = reasoning_effort | default("high") %}{% if e not in ["low", "high"] %}x{% endif %}`),
    ).toEqual({ accepted: ["low", "high"], defaultLevel: "high" });
    // Only the error text names the values.
    expect(
      parseEffortTemplate(`{% if reasoning_effort %}{{ raise_exception('Supported values are: low, medium and high.') }}{% endif %}`),
    ).toEqual({ accepted: ["low", "medium", "high"], defaultLevel: undefined });
    // Uses the variable without saying what it allows: what Ollama understands, plus its default.
    expect(parseEffortTemplate(`{{ reasoning_effort|default('xhigh') }}`)).toEqual({
      accepted: ["low", "medium", "high", "xhigh"],
      defaultLevel: "xhigh",
    });
  });

  test("levels per model, and the `think` each one sends", () => {
    const thinking = ["completion", "thinking"];
    expect(ollamaReasoning({ capabilities: ["completion", "tools"], template: QWEN_TEMPLATE })).toBeUndefined();
    // No thinking metadata: Ollama passes only low/medium/high (and booleans) to the template; `true`
    // leaves reasoning_effort unset, so the template's own default (xhigh); `false` turns enable_thinking off.
    expect(ollamaReasoning({ capabilities: thinking, template: QWEN_TEMPLATE })).toEqual({
      levels: ["none", "low", "medium", "xhigh"],
      defaultLevel: "xhigh",
      think: { none: false, low: "low", medium: "medium", xhigh: true },
    });
    // No enable_thinking: no `none`. No template default: medium.
    expect(
      ollamaReasoning({ capabilities: thinking, template: `{% if reasoning_effort not in ('low', 'medium', 'high') %}x{% endif %}` }),
    ).toEqual({ levels: ["low", "medium", "high"], defaultLevel: "medium", think: { low: "low", medium: "medium", high: "high" } });
    expect(ollamaReasoning({ capabilities: thinking, template: "{{ .Think }}" }, "gpt-oss:20b")).toEqual({
      levels: ["low", "medium", "high"],
      defaultLevel: "medium",
      think: { low: "low", medium: "medium", high: "high" },
    });
    expect(ollamaReasoning({ capabilities: thinking, template: "<think>" }, "qwen3:8b")).toEqual({
      levels: ["none", "medium"],
      defaultLevel: "medium",
      think: { none: false, medium: true },
    });
    expect(ollamaReasoning({ capabilities: thinking })).toMatchObject({ levels: ["none", "medium"] });
  });

  test("thinking metadata from /api/show wins, sent exactly as listed", () => {
    const thinking = ["completion", "thinking"];
    const qwen38 = { values: [false, "low", "medium", "xhigh"], default: "medium" };
    expect(ollamaReasoning({ capabilities: thinking, template: QWEN_TEMPLATE, thinking: qwen38 })).toEqual({
      levels: ["none", "low", "medium", "xhigh"],
      defaultLevel: "medium",
      think: { none: false, low: "low", medium: "medium", xhigh: "xhigh" },
    });
    // On/off, default on.
    expect(ollamaReasoning({ capabilities: thinking, thinking: { values: [false, true], default: true } })).toEqual({
      levels: ["none", "medium"],
      defaultLevel: "medium",
      think: { none: false, medium: true },
    });
    // Always thinks; `max` stands in for xhigh, `minimal` for low.
    expect(ollamaReasoning({ capabilities: thinking, thinking: { values: ["minimal", "medium", "max"], default: "max" } })).toEqual({
      levels: ["low", "medium", "xhigh"],
      defaultLevel: "xhigh",
      think: { low: "minimal", medium: "medium", xhigh: "max" },
    });
    // `values: [false]`: it can't think after all.
    expect(ollamaReasoning({ capabilities: thinking, thinking: { values: [false], default: false } })).toBeUndefined();
    // Invalid metadata (Ollama's own Valid()) is ignored.
    expect(parseThinkingInfo({ values: ["low", "low"], default: "low" })).toBeUndefined();
    expect(parseThinkingInfo({ values: ["low"], default: "high" })).toBeUndefined();
    expect(parseThinkingInfo({ values: [1], default: 1 })).toBeUndefined();
    expect(parseThinkingInfo({ values: ["low", true], default: true })).toEqual({ values: ["low", true], default: true });
  });
});

type Effort = Parameters<ModelRegistry["stream"]>[0]["reasoning"];

describe("reasoning effort requests", () => {
  const QWEN = "qwen3.8:27b-heretic";
  const PLAIN = "qwen3:8b";
  const PLAIN_CHAT = "llama3.1:8b";
  const shows: FakeShow[] = [
    { id: QWEN, capabilities: ["completion", "tools", "thinking", "vision"], template: QWEN_TEMPLATE },
    { id: PLAIN, capabilities: ["completion", "thinking"], template: "<think>" },
    { id: PLAIN_CHAT, capabilities: ["completion", "tools"], template: "{{ .Prompt }}" },
  ];

  function setup(list: FakeShow[] = shows) {
    fake.server.stop(true);
    fake = fakeServer({ shows: list });
    const pi = new PiAiProviderAdapter(createModels());
    const discovery = new OpenAICompatDiscovery(pi.models, { localServers: [fake.source()], timeoutMs: 1_000 });
    const registry = new ModelRegistry({
      enableAgyProbe: false,
      enableNativeProviders: false,
      piAdapter: pi,
      openAICompat: discovery,
    });
    return { registry, discovery };
  }

  /** The `think` a turn at this level puts on the wire (undefined: the field is absent). */
  async function sentThink(registry: ModelRegistry, id: string, reasoning: Effort) {
    const model = registry.list().find((m) => m.id === id)!;
    fake.seen.length = 0;
    const chunks: StreamChunk[] = [];
    for await (const c of registry.stream({
      model,
      systemPrompt: "s",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      reasoning,
    })) {
      chunks.push(c);
    }
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    const body = fake.seen.find((s) => s.path === "/api/chat")!.body!;
    return "think" in body ? body.think : undefined;
  }

  test("thinking models list the levels their template takes", async () => {
    const { registry } = setup();
    await registry.detect();
    const rows = new Map(registry.list().filter((m) => m.provider === "ollama").map((m) => [m.id, m]));
    expect(rows.get(QWEN)).toMatchObject({
      supportsReasoning: true,
      defaultReasoning: "xhigh",
      supportedReasoningLevels: ["none", "low", "medium", "xhigh"],
    });
    expect(rows.get(PLAIN)).toMatchObject({
      supportsReasoning: true,
      defaultReasoning: "medium",
      supportedReasoningLevels: ["none", "medium"],
    });
    expect(rows.get(PLAIN_CHAT)).toMatchObject({ supportsReasoning: false, defaultReasoning: "none" });
    expect(rows.get(PLAIN_CHAT)!.supportedReasoningLevels ?? []).toEqual([]);
  });

  test("a chosen effort is sent as a think value the model takes", async () => {
    const { registry } = setup();
    await registry.detect();
    expect(await sentThink(registry, QWEN, "medium")).toBe("medium");
    expect(await sentThink(registry, QWEN, "low")).toBe("low");
    expect(await sentThink(registry, QWEN, "none")).toBe(false);
    // The template's default: thinking on with no named level, so the template picks xhigh itself.
    expect(await sentThink(registry, QWEN, "xhigh")).toBe(true);

    // `high` is not a level of this template (it would raise inside it): a mention asking for it gets the default.
    const resolved = registry.resolveMention({ agent: "Ollama", model: QWEN, reasoning: "high" })!;
    expect(resolved.reasoning).toBe("xhigh");
    expect(await sentThink(registry, QWEN, resolved.reasoning)).toBe(true);
    // A stray `high` that reaches the stream anyway is clamped by pi-ai to the next level the template has.
    expect(await sentThink(registry, QWEN, "high")).toBe(true);

    // On/off models: "medium" is on, none turns thinking off.
    expect(await sentThink(registry, PLAIN, "medium")).toBe(true);
    expect(await sentThink(registry, PLAIN, "none")).toBe(false);
    // Not a thinking model: never a think.
    expect(await sentThink(registry, PLAIN_CHAT, "medium")).toBeUndefined();
    expect(await sentThink(registry, PLAIN_CHAT, "none")).toBeUndefined();
  });

  test("/api/show runs once per model revision and a failure only costs the levels", async () => {
    const { registry } = setup();
    await registry.detect();
    const shown = () => fake.seen.filter((s) => s.path === "/api/show").length;
    expect(shown()).toBe(shows.length);
    await registry.refreshOpenAICompat();
    expect(shown()).toBe(shows.length); // cached by model revision

    // A model whose /api/show fails is still listed, as a plain model (and asked again next time).
    fake.server.stop(true);
    const broken = fakeServer({ shows: [{ id: "ghost:1b", capabilities: ["thinking"] }, ...shows] });
    const originalFetch = globalThis.fetch;
    const rows = await listServerModels(broken.source(), {
      timeoutMs: 1_000,
      fetch: ((url: string | URL | Request, init?: RequestInit) =>
        String(url).endsWith("/api/show") && String(init?.body).includes("ghost")
          ? Promise.reject(new Error("timeout"))
          : originalFetch(url, init)) as typeof fetch,
    });
    broken.server.stop(true);
    expect(rows?.map((m) => m.id)).toContain("ghost:1b");
    expect(rows!.find((m) => m.id === "ghost:1b")!.reasoning).toBeUndefined();
    expect(rows!.find((m) => m.id === QWEN)!.reasoning?.defaultLevel).toBe("xhigh");
  });
});

describe("Ollama runtime context", () => {
  const mk = (id: string, parameters?: string): FakeShow => ({ id, capabilities: ["completion"], parameters });
  // A developer's own OLLAMA_CONTEXT_LENGTH must not leak into these.
  const savedEnv = process.env.OLLAMA_CONTEXT_LENGTH;
  beforeEach(() => {
    delete process.env.OLLAMA_CONTEXT_LENGTH;
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.OLLAMA_CONTEXT_LENGTH;
    else process.env.OLLAMA_CONTEXT_LENGTH = savedEnv;
  });

  test("parseNumCtx reads the Modelfile parameter", () => {
    expect(parseNumCtx("num_ctx                        16384")).toBe(16_384);
    expect(parseNumCtx('stop   "<|im_end|>"\ntemperature  0.7\nnum_ctx  8192\ntop_k 20')).toBe(8_192);
    expect(parseNumCtx("temperature 0.7")).toBeUndefined();
    expect(parseNumCtx("num_ctx_other 5")).toBeUndefined();
    expect(parseNumCtx(undefined)).toBeUndefined();
  });

  test("order: num_ctx, loaded context, server default, Ollama default; never above the trained context", () => {
    expect(ollamaRuntimeContext({ contextLength: 262_144, numCtx: 16_384 }, 8_192, 32_768)).toBe(16_384);
    expect(ollamaRuntimeContext({ contextLength: 262_144 }, 8_192, 32_768)).toBe(8_192);
    expect(ollamaRuntimeContext({ contextLength: 262_144 }, undefined, 32_768)).toBe(32_768);
    expect(ollamaRuntimeContext({ contextLength: 262_144 })).toBe(OLLAMA_DEFAULT_NUM_CTX);
    expect(ollamaRuntimeContext(null)).toBe(OLLAMA_DEFAULT_NUM_CTX);
    expect(ollamaRuntimeContext({ contextLength: 2_048 }, undefined, 32_768)).toBe(2_048);
    expect(ollamaRuntimeContext({ contextLength: 40_960, numCtx: 131_072 })).toBe(40_960);
  });

  test("only an Ollama before 0.13 (no truncate/shift on /api/chat) cuts a prompt silently", () => {
    expect(ollamaTruncatesSilently("0.12.11")).toBe(true);
    expect(ollamaTruncatesSilently("0.6.8")).toBe(true);
    expect(ollamaTruncatesSilently("0.13.0")).toBe(false);
    expect(ollamaTruncatesSilently("0.40.21")).toBe(false);
    expect(ollamaTruncatesSilently("1.0.0")).toBe(false);
    expect(ollamaTruncatesSilently("0.0.0")).toBe(false); // a build from source: unknown, taken as current
    expect(ollamaTruncatesSilently(undefined)).toBe(false);
    expect(ollamaTruncatesSilently("dev")).toBe(false);
  });

  test("reply budget is a quarter of the window, at most half of a tiny one", () => {
    expect(maxTokensFor(16_384)).toBe(4_096);
    expect(maxTokensFor(131_072)).toBe(16_384);
    expect(maxTokensFor(4_096)).toBe(1_024);
    expect(maxTokensFor(1_024)).toBe(512);
  });

  test("a model with num_ctx lists it; one without falls back to /api/ps, then the default", async () => {
    fake.server.stop(true);
    fake = fakeServer({
      shows: [mk("pinned:8b", "num_ctx 16384"), mk("loaded:8b"), mk("cold:8b")],
      loaded: [
        { name: "loaded:8b", context_length: 32_768 },
        // A loaded model that pins its own context keeps it; /api/ps is not consulted for it.
        { name: "pinned:8b", context_length: 65_536 },
      ],
    });
    const rows = await listServerModels(fake.source(), { timeoutMs: 1_000 });
    const window = (id: string) => rows!.find((m) => m.id === id)!.contextWindow;
    expect(window("pinned:8b")).toBe(16_384);
    expect(window("loaded:8b")).toBe(32_768);
    expect(window("cold:8b")).toBe(OLLAMA_DEFAULT_NUM_CTX);
    expect(rows!.find((m) => m.id === "cold:8b")!.maxTokens).toBe(1_024);
    // One /api/ps for all the models that needed it.
    expect(fake.seen.filter((s) => s.path === "/api/ps").length).toBe(1);
  });

  test("no model needs /api/ps when every model pins num_ctx", async () => {
    fake.server.stop(true);
    fake = fakeServer({ shows: [mk("a:1b", "num_ctx 8192"), mk("b:1b", "num_ctx 16384")] });
    await listServerModels(fake.source(), { timeoutMs: 1_000 });
    expect(fake.seen.some((s) => s.path === "/api/ps")).toBe(false);
  });

  test("OLLAMA_CONTEXT_LENGTH counts for a server on this machine", async () => {
    fake.server.stop(true);
    fake = fakeServer({ shows: [mk("cold:8b")] });
    process.env.OLLAMA_CONTEXT_LENGTH = "24576";
    const rows = await listServerModels(fake.source(), { timeoutMs: 1_000 });
    expect(rows![0]!.contextWindow).toBe(24_576);
  });
});

describe("Ollama's own context for a model without num_ctx", () => {
  const mk = (id: string, parameters?: string): FakeShow => ({ id, capabilities: ["completion"], parameters });
  const savedEnv = process.env.OLLAMA_CONTEXT_LENGTH;
  beforeEach(() => {
    delete process.env.OLLAMA_CONTEXT_LENGTH;
  });
  afterEach(() => {
    if (savedEnv === undefined) delete process.env.OLLAMA_CONTEXT_LENGTH;
    else process.env.OLLAMA_CONTEXT_LENGTH = savedEnv;
  });

  test("rows say where their window comes from", async () => {
    fake.server.stop(true);
    fake = fakeServer({
      shows: [mk("pinned:8b", "num_ctx 16384"), mk("loaded:8b"), mk("cold:8b")],
      loaded: [{ name: "loaded:8b", context_length: 32_768 }],
    });
    const rows = await listServerModels(fake.source(), { timeoutMs: 1_000 });
    const row = (id: string) => rows!.find((m) => m.id === id)!;
    expect(row("pinned:8b")).toMatchObject({ contextBasis: "modelfile", trainedContext: 262_144 });
    expect(row("loaded:8b")).toMatchObject({ contextBasis: "loaded", contextWindow: 32_768 });
    expect(row("cold:8b")).toMatchObject({ contextBasis: "assumed", contextWindow: OLLAMA_DEFAULT_NUM_CTX });
  });

  describe("the tracker", () => {
    const source = { providerId: "ollama", baseUrl: "http://x/v1" };
    function tracker(state: { ps: number | undefined; pins?: boolean } = { ps: undefined }) {
      const clock = { t: 1_000_000 };
      const calls: string[] = [];
      const t = new OllamaContextTracker({
        now: () => clock.t,
        loadedContext: async () => {
          calls.push("ps");
          return state.ps;
        },
        load: async () => {
          calls.push("load");
          state.ps ??= 32_768; // loading makes Ollama pick
        },
      });
      const changes: number[] = [];
      t.onChange((c) => changes.push(c.contextWindow));
      return { t, clock, calls, changes, state };
    }
    const row = (id: string, basis: "modelfile" | "loaded" | "assumed", contextWindow: number, trained?: number) => ({
      id,
      basis,
      contextWindow,
      trained,
    });

    test("a Modelfile context is pinned and never read back", async () => {
      const { t, calls } = tracker();
      t.adopt(source, [row("a", "modelfile", 8_192)]);
      expect(t.contextFor("ollama", "a")).toEqual({ pin: true, known: true });
      expect(t.tracks("ollama", "a")).toBe(false);
      await t.refresh("ollama", "a", { force: true, load: true });
      expect(calls).toEqual([]);
    });

    test("a guess is not pinned, and loading plus /api/ps replaces it", async () => {
      const { t, calls, changes } = tracker();
      t.adopt(source, [row("a", "assumed", 4_096)]);
      expect(t.contextFor("ollama", "a")).toEqual({ pin: false, known: false });
      await t.refresh("ollama", "a", { load: true });
      expect(calls).toEqual(["ps", "load", "ps"]);
      expect(t.windowOf("ollama", "a")).toBe(32_768);
      expect(t.contextFor("ollama", "a")).toEqual({ pin: false, known: true });
      expect(changes).toEqual([32_768]);
    });

    test("without asking to load, only /api/ps is read", async () => {
      const { t, calls } = tracker();
      t.adopt(source, [row("a", "assumed", 4_096)]);
      await t.refresh("ollama", "a", { force: true });
      expect(calls).toEqual(["ps"]);
      expect(t.windowOf("ollama", "a")).toBe(4_096);
    });

    test("reads are cached for a few seconds; a request that just ended forces one", async () => {
      const { t, clock, calls, state, changes } = tracker({ ps: 16_384 });
      t.adopt(source, [row("a", "assumed", 4_096)]);
      await t.refresh("ollama", "a");
      await t.refresh("ollama", "a");
      expect(calls).toEqual(["ps"]);
      clock.t += CONTEXT_CHECK_TTL_MS - 1;
      await t.refresh("ollama", "a");
      expect(calls).toEqual(["ps"]);
      clock.t += 2;
      await t.refresh("ollama", "a");
      expect(calls).toEqual(["ps", "ps"]);
      state.ps = 8_192; // reloaded smaller
      await t.refresh("ollama", "a");
      expect(t.windowOf("ollama", "a")).toBe(16_384); // still cached
      await t.refresh("ollama", "a", { force: true });
      expect(t.windowOf("ollama", "a")).toBe(8_192);
      expect(changes).toEqual([16_384, 8_192]);
    });

    test("concurrent reads share one", async () => {
      const { t, calls } = tracker({ ps: 16_384 });
      t.adopt(source, [row("a", "assumed", 4_096)]);
      await Promise.all([t.refresh("ollama", "a"), t.refresh("ollama", "a"), t.refresh("ollama", "a")]);
      expect(calls).toEqual(["ps"]);
    });

    test("a model that does not show up is loaded again only after a while; cloud models never", async () => {
      const clock = { t: 1_000_000 };
      const calls: string[] = [];
      // Loading doesn't make the model appear in /api/ps.
      const t = new OllamaContextTracker({
        now: () => clock.t,
        loadedContext: async () => undefined,
        load: async () => void calls.push("load"),
      });
      t.adopt(source, [row("a", "assumed", 4_096), row("big:cloud", "assumed", 4_096)]);
      await t.refresh("ollama", "a", { load: true });
      await t.refresh("ollama", "a", { load: true, force: true });
      expect(calls).toEqual(["load"]);
      clock.t += CONTEXT_LOAD_RETRY_MS;
      await t.refresh("ollama", "a", { load: true });
      expect(calls).toEqual(["load", "load"]);
      await t.refresh("ollama", "big:cloud", { load: true, force: true });
      expect(calls).toEqual(["load", "load"]);
      expect(t.windowOf("ollama", "a")).toBe(4_096);
    });

    test("a size learned from /api/ps outlives a re-probe that only has the guess, and a new size replaces it", async () => {
      const { t } = tracker({ ps: 32_768 });
      t.adopt(source, [row("a", "assumed", 4_096)]);
      await t.refresh("ollama", "a", { force: true });
      expect(t.adopt(source, [row("a", "assumed", 4_096)]).get("a")).toBe(32_768);
      expect(t.adopt(source, [row("a", "loaded", 8_192)]).get("a")).toBe(8_192);
      // The model's Modelfile gained a num_ctx: now pinned.
      expect(t.adopt(source, [row("a", "modelfile", 2_048)]).get("a")).toBe(2_048);
      expect(t.tracks("ollama", "a")).toBe(false);
    });

    test("never above what the model was trained for; pinAll pins the lot", async () => {
      const { t } = tracker({ ps: 262_144 });
      t.adopt(source, [row("a", "assumed", 4_096, 40_960)]);
      await t.refresh("ollama", "a", { force: true });
      expect(t.windowOf("ollama", "a")).toBe(40_960);
      t.adopt(source, [row("a", "assumed", 4_096)], true);
      expect(t.contextFor("ollama", "a")).toEqual({ pin: true, known: true });
    });

    test("models that went away are forgotten", () => {
      const { t } = tracker();
      t.adopt(source, [row("a", "assumed", 4_096), row("b", "assumed", 4_096)]);
      t.adopt(source, [row("a", "assumed", 4_096)]);
      expect(t.windowOf("ollama", "b")).toBeUndefined();
      t.forget("ollama");
      expect(t.windowOf("ollama", "a")).toBeUndefined();
    });
  });

  test("discovery follows what Ollama loads: the model row, the pi-ai model and a change event", async () => {
    fake.server.stop(true);
    const loaded: Array<{ name: string; context_length?: number }> = [];
    fake = fakeServer({ shows: [mk("auto:8b"), mk("pinned:8b", "num_ctx 16384")], loaded });
    const pi = new PiAiProviderAdapter(createModels());
    const discovery = new OpenAICompatDiscovery(pi.models, { localServers: [fake.source()], timeoutMs: 1_000 });
    const changes: Array<{ modelId: string; contextWindow: number; maxTokens: number }> = [];
    discovery.onContextChange((c) => changes.push({ modelId: c.modelId, contextWindow: c.contextWindow, maxTokens: c.maxTokens }));
    await discovery.refresh();
    const piWindow = (id: string) => pi.models.getModel("ollama", id)!.contextWindow;
    expect(piWindow("auto:8b")).toBe(OLLAMA_DEFAULT_NUM_CTX);
    expect(discovery.choosesContext("ollama", "auto:8b")).toBe(true);
    expect(discovery.choosesContext("ollama", "pinned:8b")).toBe(false);

    // The model gets loaded (by a request) with the context Ollama picked.
    loaded.push({ name: "auto:8b", context_length: 65_536 }, { name: "pinned:8b", context_length: 4_096 });
    await discovery.refreshContext("ollama", "auto:8b", { force: true });
    await discovery.refreshContext("ollama", "pinned:8b", { force: true }); // never read
    expect(piWindow("auto:8b")).toBe(65_536);
    expect(pi.models.getModel("ollama", "auto:8b")!.maxTokens).toBe(16_384);
    expect(piWindow("pinned:8b")).toBe(16_384);
    expect(changes).toEqual([{ modelId: "auto:8b", contextWindow: 65_536, maxTokens: 16_384 }]);

    // A full re-probe sees the same.
    await discovery.refresh();
    expect(piWindow("auto:8b")).toBe(65_536);
    expect(fake.seen.filter((s) => s.path === "/api/generate").length).toBe(0);
  });
});

/** The thinking switches of Qwen4-35B-A3B's chat template, as llama.cpp and Strata serve it on /props. */
const QWEN4_TEMPLATE = `{%- set enable_thinking = enable_thinking | default(none) -%}
{%- set reasoning_effort = reasoning_effort | default(none) -%}
{%- if reasoning_effort is not none and reasoning_effort not in ('xhigh', 'high', 'low', 'off') -%}
    {{- raise_exception('Unexpected reasoning effort ' ~ reasoning_effort ~ '. Supported efforts are xhigh, high, low and off.') -}}
{%- endif -%}`;

describe("llama.cpp-style servers (/props)", () => {
  interface PropsServer {
    /** The /v1/models row beside the id. */
    row: Record<string, unknown>;
    /** The /props answer; undefined: 404. */
    props?: Record<string, unknown>;
    /** The /lora-adapters answer; undefined: 404. */
    lora?: unknown;
  }

  /** A llama-server / Strata: /v1/models, /props and a streamed /v1/chat/completions. */
  function propsServer(id: string, spec: PropsServer) {
    const seen: Seen[] = [];
    const server: Server<undefined> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : undefined;
        seen.push({ path: url.pathname + url.search, auth: req.headers.get("authorization"), body });
        if (url.pathname === "/v1/models") return Response.json({ object: "list", data: [{ id, object: "model", ...spec.row }] });
        if (url.pathname === "/props" && spec.props) return Response.json(spec.props);
        if (url.pathname === "/lora-adapters" && spec.lora) return Response.json(spec.lora);
        if (url.pathname === "/v1/chat/completions") {
          const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: object = {}) =>
            `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: id, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
          return new Response(
            [
              chunk({ role: "assistant", reasoning_content: "Thinking." }),
              chunk({ content: "Done." }),
              chunk({}, "stop", { usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23, prompt_tokens_details: { cached_tokens: 16 } } }),
              "data: [DONE]\n\n",
            ].join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    return { server, seen };
  }

  const servers: Array<{ stop(force?: boolean): void }> = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
  });

  async function registryFor(id: string, spec: PropsServer, endpoint: Partial<OpenAICompatEndpoint> = {}) {
    const fakeProps = propsServer(id, spec);
    servers.push(fakeProps.server);
    const pi = new PiAiProviderAdapter(createModels());
    const discovery = new OpenAICompatDiscovery(pi.models, { probeLocal: false, timeoutMs: 1_000 });
    const registry = new ModelRegistry({ enableAgyProbe: false, enableNativeProviders: false, piAdapter: pi, openAICompat: discovery });
    await registry.detect();
    await registry.setOpenAICompatEndpoints([{ id: "strata", name: "strata", baseUrl: `http://127.0.0.1:${fakeProps.server.port}/v1`, ...endpoint }]);
    const model = registry.list().find((m) => m.provider === "strata" && m.id === id)!;
    return { registry, model, seen: fakeProps.seen };
  }

  async function sentBody(registry: ModelRegistry, model: ModelInfo, seen: Seen[], reasoning: Effort, adapters?: AdapterScales) {
    seen.length = 0;
    const chunks: StreamChunk[] = [];
    for await (const c of registry.stream({ model, systemPrompt: "s", messages: [{ role: "user", content: "hi" }], tools: [], reasoning, adapters })) {
      chunks.push(c);
    }
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    return { body: seen.find((s) => s.path === "/v1/chat/completions")!.body!, chunks };
  }

  const STRATA_ID = "Qwen4-35B-A3B-abliterated-UD-IQ4_XS";
  const strata: PropsServer = {
    row: {
      owned_by: "strata",
      max_model_len: 32_768,
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    },
    props: {
      default_generation_settings: { n_ctx: 32_768, params: {} },
      chat_template: QWEN4_TEMPLATE,
      modalities: { vision: true },
    },
  };

  test("Strata: window, vision, the template's efforts and the prompt cache", async () => {
    const { model, seen } = await registryFor(STRATA_ID, strata);
    expect(model).toMatchObject({
      contextWindow: 32_768,
      supportsReasoning: true,
      defaultReasoning: "high",
      supportedReasoningLevels: ["none", "low", "high", "xhigh"],
      supportsPromptCache: true,
    });
    expect(model.inputModalities).toContain("image");
    expect(seen.some((s) => s.path === `/props?model=${STRATA_ID}`)).toBe(true);
  });

  test("an effort reaches the template as chat_template_kwargs; off sends no level", async () => {
    const { registry, model, seen } = await registryFor(STRATA_ID, strata);
    const high = await sentBody(registry, model, seen, "high");
    expect(high.body.chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: "high" });
    expect(high.body).not.toHaveProperty("reasoning_effort");
    expect(high.chunks.filter((c) => c.type === "thinking_delta").length).toBeGreaterThan(0);
    expect((await sentBody(registry, model, seen, "xhigh")).body.chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: "xhigh" });
    expect((await sentBody(registry, model, seen, "low")).body.chat_template_kwargs).toEqual({ enable_thinking: true, reasoning_effort: "low" });
    expect((await sentBody(registry, model, seen, "none")).body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  test("llama-server: /props has the running window under the trained one, an on/off template", async () => {
    const { registry, model, seen } = await registryFor("qwen3-8b", {
      row: { owned_by: "llamacpp", meta: { n_ctx_train: 262_144 } },
      props: {
        default_generation_settings: { n_ctx: 16_384 },
        chat_template: "{%- if enable_thinking is defined and enable_thinking is false %}<think>\n\n</think>{% endif %}",
        modalities: { vision: false },
      },
    });
    expect(model).toMatchObject({ contextWindow: 16_384, supportedReasoningLevels: ["none", "medium"], defaultReasoning: "medium" });
    expect(model.inputModalities).not.toContain("image");
    expect((await sentBody(registry, model, seen, "medium")).body.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect((await sentBody(registry, model, seen, "none")).body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  test("a template without thinking switches, or no /props at all, stays a plain model", async () => {
    const plain = await registryFor("llama-3.1-8b", {
      row: { owned_by: "llamacpp" },
      props: { chat_template: "{{ messages }}", default_generation_settings: { n_ctx: 8_192 } },
    });
    expect(plain.model).toMatchObject({ contextWindow: 8_192, supportsReasoning: false, supportsPromptCache: true });
    expect((await sentBody(plain.registry, plain.model, plain.seen, "none")).body).not.toHaveProperty("chat_template_kwargs");

    const bare = await registryFor("some-model", { row: { owned_by: "vllm", max_model_len: 65_536 } });
    expect(bare.model).toMatchObject({ contextWindow: 65_536, supportsReasoning: false, supportsPromptCache: false });
    expect(bare.model.inputModalities).not.toContain("image");
  });

  const nano: PropsServer = {
    row: { max_model_len: 131_072, architecture: { input_modalities: ["text", "image"] } },
    // It keeps its chat template to itself.
    props: { default_generation_settings: { n_ctx: 131_072 }, modalities: { vision: true } },
    lora: [{ id: 0, path: "C:\\models\\Muse-Glimmer-1.5-30B-OpenUncensored.gguf", scale: 1 }],
  };

  test("the server's adapters: listed, off unless asked for, and always said", async () => {
    const { registry, model, seen } = await registryFor("nano", nano);
    const name = "Muse-Glimmer-1.5-30B-OpenUncensored";
    expect(model.adapters).toEqual([{ name, label: "OpenUncensored" }]);
    // The server would apply its startup strength to a request without the field.
    expect((await sentBody(registry, model, seen, "none")).body.lora).toEqual([]);
    expect((await sentBody(registry, model, seen, "none", { [name]: 0.5 })).body.lora).toEqual([{ id: 0, scale: 0.5 }]);
    expect((await sentBody(registry, model, seen, "none", { [name]: 0 })).body.lora).toEqual([]);
    expect((await sentBody(registry, model, seen, "none", { other: 1 })).body.lora).toEqual([]);
    const plain = await registryFor(STRATA_ID, strata);
    expect(plain.model.adapters).toBeUndefined();
    expect((await sentBody(plain.registry, plain.model, plain.seen, "none", { [name]: 1 })).body).not.toHaveProperty("lora");
  });

  test("efforts the owner names, for a server that doesn't publish its template", async () => {
    const { registry, model, seen } = await registryFor("nano", nano, { reasoningEfforts: ["high", "low", "max"] });
    expect(model).toMatchObject({ supportsReasoning: true, defaultReasoning: "high", supportedReasoningLevels: ["low", "high", "xhigh"] });
    expect(JSON.stringify((await sentBody(registry, model, seen, "xhigh")).body)).toContain('"reasoning_effort":"max"');
    expect(JSON.stringify((await sentBody(registry, model, seen, "low")).body)).toContain('"reasoning_effort":"low"');
  });

  test("Seppia served directly: image input, the window and prompt reuse come from its own row", async () => {
    const seppia: PropsServer = {
      row: { owned_by: "seppia", state: "ready", max_model_len: 32_768, input_modalities: ["text", "image"] },
    };
    const { registry, model, seen } = await registryFor("nemochonk-nano-uncensored", seppia, { reasoningEfforts: ["high", "low", "max"] });
    expect(model).toMatchObject({ contextWindow: 32_768, supportsPromptCache: true, supportsReasoning: true, defaultReasoning: "high" });
    expect(model.inputModalities).toContain("image");
    expect(model.adapters).toBeUndefined();
    const { body } = await sentBody(registry, model, seen, "xhigh");
    expect(JSON.stringify(body)).toContain('"reasoning_effort":"max"');
    expect(body).not.toHaveProperty("lora");
    const text = await registryFor("text-only", { row: { owned_by: "seppia", max_model_len: 32_768, input_modalities: ["text"] } });
    expect(text.model.inputModalities).not.toContain("image");
  });

  test("adapterFromPath", () => {
    expect(adapterFromPath("/m/Some-95B-A7B-Terse_Style-lora.gguf")).toEqual({ name: "Some-95B-A7B-Terse_Style-lora", label: "Terse Style" });
    expect(adapterFromPath("style.gguf")).toEqual({ name: "style", label: "style" });
  });

  test("templateReasoning", () => {
    expect(templateReasoning("{{ messages }}")).toBeUndefined();
    expect(templateReasoning(QWEN4_TEMPLATE)?.reasoning).toMatchObject({ levels: ["none", "low", "high", "xhigh"], defaultLevel: "high" });
    // The template's own default wins.
    expect(templateReasoning(QWEN_TEMPLATE)?.reasoning.defaultLevel).toBe("xhigh");
  });
});
