import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import type { Server } from "bun";
import {
  OpenAICompatDiscovery,
  displayNameForModelId,
  listServerModels,
  normalizeBaseUrl,
  type OpenAICompatSource,
} from "../models/openai-compat.ts";
import { PiAiProviderAdapter } from "../models/pi-provider.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { StreamChunk } from "../models/types.ts";

const HF_ID = "hf.co/mradermacher/Qwen3.5-9B-heretic-GGUF:Q4_K_M";

interface Seen {
  path: string;
  auth: string | null;
  body?: Record<string, unknown>;
}

/** A fake Ollama: /v1/models, /api/show and a streamed /v1/chat/completions. */
function fakeServer(opts: { requireKey?: string } = {}) {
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
          model_info: { "qwen35.context_length": 262_144 },
        });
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
    expect(qwen.contextWindow).toBe(32_768); // capped: Ollama's runtime context is smaller than the trained one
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
      supportsPromptCache: false,
      contextWindow: 32_768,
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

    const sent = fake.seen.find((s) => s.path === "/v1/chat/completions")!;
    expect(sent.body?.model).toBe(HF_ID);
    expect(sent.body?.stream).toBe(true);
    expect(sent.body).not.toHaveProperty("reasoning_effort");
    expect(sent.body).not.toHaveProperty("max_completion_tokens");
    const messages = sent.body?.messages as { role: string }[];
    expect(messages[0]!.role).toBe("system");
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
    await registry.setOpenAICompatEndpoints([{ name: "box", baseUrl: `http://127.0.0.1:${fake.server.port}` }]);
    await updated;
    const box = registry.list().filter((m) => m.provider === "box");
    expect(box.length).toBe(2);
    expect(box[0]!.agentAlias).toBe("Box");

    await registry.setOpenAICompatEndpoints([]);
    expect(registry.list().some((m) => m.provider === "box")).toBe(false);
  });
});
