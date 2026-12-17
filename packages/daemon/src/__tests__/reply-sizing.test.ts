// teacode sizes the reply budget of requests to OpenAI-compatible `/v1` servers itself
// (models/reply-sizing.ts), as OpenCode's model-request.ts does, instead of pi-ai's fixed
// 4,096-token margin, which takes half of an 8k window.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { createModels, type Context } from "@earendil-works/pi-ai";
import type { ModelInfo } from "@teacode/protocol";
import { autoCompactPolicy, openCodeThreshold } from "../context/auto-compact.ts";
import { fitTranscript, summarizeEntries } from "../context/compaction.ts";
import { isContextOverflowError } from "../context/context-overflow.ts";
import { SessionCompactor } from "../engine/compactor.ts";
import { OpenAICompatDiscovery, outputLimitFor } from "../models/openai-compat.ts";
import { localReplyBudget, minReplyTokens, PiAiProviderAdapter, replyBudget } from "../models/pi-provider.ts";
import { ModelRegistry } from "../models/registry.ts";
import { fitReply, localOutputLimit, maxTokensFor, replyFloor, summaryPromptChars } from "../models/reply-sizing.ts";
import type { CanonicalMessage, StreamChunk } from "../models/types.ts";
import type { SessionLogEntry } from "../storage/session-store.ts";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-sizing-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("the formula", () => {
  test("output limit (OpenCode's): the server's, else 32k, at most 256k, whatever the window", () => {
    expect(localOutputLimit()).toBe(32_000);
    expect(localOutputLimit(0)).toBe(32_000);
    expect(localOutputLimit(8_000)).toBe(8_000);
    // A server that advertises the whole 8k window keeps it: the prompt's room trims it per request.
    expect(localOutputLimit(8_184)).toBe(8_184);
    expect(localOutputLimit(1_000_000)).toBe(256_000);
    // Ollama keeps its own budget.
    expect(outputLimitFor("ollama", 8_192)).toBe(maxTokensFor(8_192));
    expect(outputLimitFor("llamacpp", 8_192)).toBe(32_000);
    expect(outputLimitFor("custom", 8_192, 8_184)).toBe(8_184);
  });

  test("floor: 1,024, a quarter of a tiny window", () => {
    expect(replyFloor(8_192)).toBe(1_024);
    expect(replyFloor(131_072)).toBe(1_024);
    expect(replyFloor(2_048)).toBe(512);
  });

  test("room = floor(0.99 × window) − measured − ceil(1.15 × estimated)", () => {
    // 8k: 8,110 usable.
    expect(fitReply({ window: 8_192, outputLimit: 4_096, measured: 5_000, estimated: 0 })).toEqual({ maxTokens: 3_110, room: 3_110, floor: 1_024 });
    expect(fitReply({ window: 8_192, outputLimit: 4_096, measured: 0, estimated: 1_000 })).toEqual({ maxTokens: 4_096, room: 6_960, floor: 1_024 });
    // 32k: 32,440 usable.
    expect(fitReply({ window: 32_768, outputLimit: 16_384, measured: 20_000, estimated: 2_000 }).maxTokens).toBe(32_440 - 20_000 - 2_300);
    // 128k: 129,761 usable, the 32k limit caps.
    expect(fitReply({ window: 131_072, outputLimit: 32_000, measured: 60_000, estimated: 10_000 }).maxTokens).toBe(32_000);
    // A server that advertises less than the floor lowers the floor with it.
    expect(fitReply({ window: 8_192, outputLimit: 512, measured: 0, estimated: 10 }).floor).toBe(512);
  });

  test("auto-compact on a /v1 server follows OpenCode's reserve: max(15%, 8k from a 32k window), whatever the output limit", () => {
    const local = (contextWindow: number, provider = "llamacpp", maxOutputTokens?: number) =>
      autoCompactPolicy({ provider, id: "q", contextWindow, maxOutputTokens: maxOutputTokens ?? localOutputLimit(contextWindow) }).threshold;
    // 8k: 15% = 1,228 reserved, no 8k floor under 32,000: 85%.
    expect(local(8_192)).toBe(8_192 - 1_228);
    // 32k: the 8k reserve wins over 15% (4,915).
    expect(local(32_768)).toBe(32_768 - 8_000);
    // 128k: 15% = 19,660 beats 8k.
    expect(local(131_072)).toBe(131_072 - 19_660);
    // Just under 32,000 the 8k floor does not apply, at 32,000 it does.
    expect(openCodeThreshold(31_999)).toBe(31_999 - 4_799);
    expect(openCodeThreshold(32_000)).toBe(24_000);
    // The output limit (advertised or capped) does not move it.
    expect(local(8_192, "vllm", 8_184)).toBe(local(8_192, "vllm", 512));
    expect(local(8_192, "lmstudio")).toBe(local(8_192));
    // An owner's endpoint (no telltale name) is told apart by the registry's flag.
    const custom = { provider: "strata", id: "q", contextWindow: 8_192, maxOutputTokens: 4_096 };
    expect(autoCompactPolicy(custom, undefined, { openCodeReserve: true }).threshold).toBe(8_192 - 1_228);
    expect(autoCompactPolicy(custom).threshold).not.toBe(8_192 - 1_228);
    // The provider's reported window wins, as for any model.
    expect(autoCompactPolicy(custom, 32_768, { openCodeReserve: true }).threshold).toBe(24_768);
    // Remote rows of a built-in /v1 server follow the same rule.
    expect(local(8_192, "remote:dev-box:vllm")).toBe(8_192 - 1_228);
  });

  test("Ollama and cloud models keep their thresholds", () => {
    const ollama = (contextWindow: number) =>
      autoCompactPolicy({ provider: "ollama", id: "q", contextWindow, maxOutputTokens: maxTokensFor(contextWindow) }).threshold;
    expect(ollama(8_192)).toBe(8_192 - 2_048 - 819);
    expect(ollama(32_768)).toBe(32_768 - 8_192 - 3_276);
    expect(ollama(131_072)).toBe(98_304);
    expect(autoCompactPolicy({ provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 }).threshold).toBe(167_000);
  });

  test("the compaction summary request still fits on every window, whatever the threshold", () => {
    for (const window of [8_192, 32_768, 131_072]) {
      const threshold = openCodeThreshold(window);
      // What the transcript may hold: as many characters as summaryPromptChars lets through.
      const promptTokens = Math.ceil(summaryPromptChars(window, localOutputLimit(window)) / 3.5);
      const fit = fitReply({ window, outputLimit: localOutputLimit(window), measured: 0, estimated: promptTokens });
      expect(fit.room).toBeGreaterThanOrEqual(fit.floor);
      // The summary gets the reply summaryPromptChars reserved (a quarter, up to 8k), give or take rounding.
      expect(fit.maxTokens).toBeGreaterThanOrEqual(Math.min(8_192, Math.floor(window / 4)) - 4);
      // The folded context at the threshold is trimmed to this size, so the request is bounded by the
      // window, not by where the threshold sits (on 8k the trim bites, from 32k up it hardly does).
      expect(threshold).toBeLessThan(window - replyFloor(window));
    }
  });
});

type Row = Record<string, unknown>;

/**
 * A llama-server / vLLM / Strata stand-in: /v1/models (one row), optional /props, and a
 * streamed /v1/chat/completions that records each body. `usage: false` streams no usage.
 */
function fakeServer(spec: { row: Row; props?: Row; usage?: boolean; reject?: { status: number; body: unknown } }) {
  const bodies: Array<Record<string, unknown>> = [];
  const server: Server<undefined> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") return Response.json({ object: "list", data: [{ object: "model", ...spec.row }] });
      if (url.pathname === "/props" && spec.props) return Response.json(spec.props);
      if (url.pathname === "/v1/chat/completions") {
        bodies.push((await req.json()) as Record<string, unknown>);
        if (spec.reject) return Response.json(spec.reject.body, { status: spec.reject.status });
        const chunk = (delta: object, finish: string | null = null, extra: object = {}) =>
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: spec.row.id, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
        return new Response(
          [
            chunk({ role: "assistant", content: "Done." }),
            chunk({}, "stop", spec.usage === false ? {} : { usage: { prompt_tokens: 100, completion_tokens: 2, total_tokens: 102 } }),
            "data: [DONE]\n\n",
          ].join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, bodies };
}

/** llama-server's own answers: /v1/models lists the trained context, /props the one it runs with. */
const llamaServer = (nCtx: number, vision = false) => ({
  row: { id: "qwen", meta: { n_ctx_train: 262_144 } },
  props: { chat_template: "{{ messages }}", modalities: { vision }, default_generation_settings: { n_ctx: nCtx } },
});

describe("requests to /v1 servers", () => {
  const servers: Server<undefined>[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
  });

  async function connect(spec: Parameters<typeof fakeServer>[0]) {
    const fake = fakeServer(spec);
    servers.push(fake.server);
    const pi = new PiAiProviderAdapter(createModels());
    const discovery = new OpenAICompatDiscovery(pi.models, { probeLocal: false, timeoutMs: 1_000 });
    const registry = new ModelRegistry({ enableAgyProbe: false, enableNativeProviders: false, piAdapter: pi, openAICompat: discovery });
    await registry.detect();
    await registry.setOpenAICompatEndpoints([{ id: "local", name: "local", baseUrl: `http://127.0.0.1:${fake.server.port}/v1` }]);
    const model = registry.list().find((m) => m.provider === "local")!;
    expect(model).toBeDefined();
    const ask = async (messages: CanonicalMessage[], systemPrompt = "s") => {
      const chunks: StreamChunk[] = [];
      for await (const c of registry.stream({ model, systemPrompt, messages, tools: [], reasoning: "none" })) chunks.push(c);
      return chunks;
    };
    return { registry, model, pi, discovery, bodies: fake.bodies, ask };
  }

  /** The conversation so far measured at `measured` tokens by this model, then `after` characters of tool output. */
  const measuredChat = (model: ModelInfo, measured: number, after: number): CanonicalMessage[] => [
    { role: "user", content: "read the log" },
    {
      role: "assistant",
      content: "",
      toolCalls: [{ id: "c1", name: "bash", arguments: { command: "cat log" } }],
      usage: { model: `${model.provider}/${model.id}`, input: measured - 40, output: 40, cacheRead: 0, cacheWrite: 0 },
    },
    { role: "toolResult", toolCallId: "c1", toolName: "bash", content: "x".repeat(after) },
  ];

  const errorOf = (chunks: StreamChunk[]) => (chunks.find((c) => c.type === "error") as { message: string } | undefined)?.message;

  test("8k window: a 5k prompt still gets ~2.9k reply tokens where pi-ai's margin refuses it", async () => {
    const { model, pi, bodies, ask } = await connect(llamaServer(8_192));
    expect(model.contextWindow).toBe(8_192);
    expect(model.maxOutputTokens).toBe(32_000);
    const messages = measuredChat(model, 5_000, 600);
    const chunks = await ask(messages);
    expect(errorOf(chunks)).toBeUndefined();
    // 8,110 − 5,000 − ceil(1.15 × ceil(600 / 3.5)) = 8,110 − 5,000 − 198.
    expect(bodies[0]!.max_tokens).toBe(2_912);
    // pi-ai's clamp on the same prompt: 8,192 − 5,172 − 4,096 < 1, so it was refused before.
    const piModel = pi.models.getModel("local", model.id)!;
    const now = Date.now();
    const usage = { input: 4_960, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 5_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const context: Context = {
      systemPrompt: "s",
      tools: [],
      messages: [
        { role: "user", content: "read the log", timestamp: now },
        { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "cat log" } }], api: piModel.api, provider: "local", model: model.id, usage, stopReason: "toolUse", timestamp: now },
        { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "x".repeat(600) }], isError: false, timestamp: now },
      ],
    };
    expect(replyBudget(piModel, context).maxTokens).toBeLessThan(minReplyTokens(piModel));
    expect(localReplyBudget(piModel, context)).toMatchObject({ maxTokens: 2_912, promptTokens: 5_172 });
  });

  test("8k window, fresh chat: no half-window cap, the 32k fallback is fitted to the room", async () => {
    const { bodies, ask } = await connect(llamaServer(8_192));
    await ask([{ role: "user", content: "hi" }]);
    // 8,110 − ceil(1.15 × (system "s" + "hi")): the room, not 4,096.
    expect(bodies[0]!.max_tokens).toBe(8_110 - Math.ceil(1.15 * (Math.ceil(1 / 3.5) + Math.ceil(2 / 3.5))));
  });

  test("32k and 128k windows", async () => {
    const small = await connect(llamaServer(32_768));
    await small.ask(measuredChat(small.model, 20_000, 3_500));
    // 32,440 − 20,000 − ceil(1.15 × 1,000).
    expect(small.bodies[0]!.max_tokens).toBe(32_440 - 20_000 - 1_150);

    const big = await connect(llamaServer(131_072));
    expect(big.model.maxOutputTokens).toBe(32_000);
    await big.ask(measuredChat(big.model, 90_000, 3_500));
    expect(big.bodies[0]!.max_tokens).toBe(32_000);
    await big.ask(measuredChat(big.model, 110_000, 3_500));
    expect(big.bodies[1]!.max_tokens).toBe(129_761 - 110_000 - 1_150);
  });

  test("a reply's reasoning isn't counted in the next prompt: the server never gets it back", async () => {
    const { model, bodies, ask } = await connect(llamaServer(32_768));
    // Session 0d69ea6e: a 10,460-token prompt, 19,168 output tokens of which ~16k reasoning.
    const messages: CanonicalMessage[] = [
      { role: "user", content: "add sqlite" },
      {
        role: "assistant",
        content: "",
        thinking: "r".repeat(60_000),
        toolCalls: [{ id: "c1", name: "bash", arguments: { command: "x".repeat(3_465) } }],
        usage: { model: `${model.provider}/${model.id}`, input: 10_460, output: 19_168, cacheRead: 0, cacheWrite: 0, reasoning: 16_000 },
      },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", content: "x".repeat(35) },
    ];
    const chunks = await ask(messages);
    expect(errorOf(chunks)).toBeUndefined();
    expect(JSON.stringify(bodies[0]!.messages)).not.toContain("rrrr");
    // 32,440 − (10,460 + 3,168) − ceil(1.15 × 10): the reasoning leaves the room it never took.
    expect(bodies[0]!.max_tokens).toBe(32_440 - 13_628 - Math.ceil(1.15 * 10));
  });

  test("a prompt near the limit: just above the floor it is sent, just below it is refused as too long", async () => {
    const { model, bodies, ask } = await connect(llamaServer(8_192));
    await ask(measuredChat(model, 6_900, 35));
    // 8,110 − 6,900 − ceil(1.15 × 10) = 1,198.
    expect(bodies[0]!.max_tokens).toBe(1_198);

    const refused = await ask(measuredChat(model, 7_100, 35));
    const message = errorOf(refused)!;
    expect(isContextOverflowError(message)).toBe(true);
    expect(message).toContain("8,192-token window");
    expect(message).toContain("at least 1,024 needed");
    expect(bodies.length).toBe(1);
  });

  test("an owner's endpoint compacts by OpenCode's reserve; a prompt at that threshold is still sent", async () => {
    const { registry, model, bodies, ask } = await connect(llamaServer(8_192));
    expect(registry.openAICompat!.sizesReplies("local")).toBe(true);
    const compactor = new SessionCompactor({
      store: { loadMeta: async () => ({}), readLog: async () => [] } as never,
      registry,
      emit: () => {},
    });
    const usage = (await compactor.usage("s", model))!;
    expect(usage.autoCompactAt).toBe(8_192 - 1_228);
    // Same endpoint at 32k and 128k.
    const mid = await connect(llamaServer(32_768));
    expect((await new SessionCompactor({ store: { loadMeta: async () => ({}), readLog: async () => [] } as never, registry: mid.registry, emit: () => {} }).usage("s", mid.model))!.autoCompactAt).toBe(24_768);
    const big = await connect(llamaServer(131_072));
    expect((await new SessionCompactor({ store: { loadMeta: async () => ({}), readLog: async () => [] } as never, registry: big.registry, emit: () => {} }).usage("s", big.model))!.autoCompactAt).toBe(111_412);
    // At the 8k threshold the next reply still gets room above the floor: 8,110 − 6,964 − 12.
    await ask(measuredChat(model, 6_964, 35));
    expect(bodies[0]!.max_tokens).toBe(8_110 - 6_964 - Math.ceil(1.15 * 10));
    // A step that grows past it is refused as too long, which the engine compacts for (overflow-retry.test.ts).
    expect(isContextOverflowError(errorOf(await ask(measuredChat(model, 6_964, 300))))).toBe(false);
    expect(isContextOverflowError(errorOf(await ask(measuredChat(model, 6_964, 2_000))))).toBe(true);
  });

  test("images: each unmeasured one is estimated and padded", async () => {
    const png = join(root, "shot.png");
    await writeFile(png, PNG_1PX);
    const { model, bodies, ask } = await connect(llamaServer(8_192, true));
    expect(model.inputModalities).toContain("image");
    const withImages = (n: number): CanonicalMessage[] => {
      const messages: CanonicalMessage[] = [{ role: "user", content: "what do these show?" }];
      for (let i = 0; i < n; i++) {
        messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "bash", arguments: { command: `tc read ${i}.png` } }] });
        messages.push({ role: "toolResult", toolCallId: `c${i}`, toolName: "bash", content: `${i}.png`, media: [{ kind: "image", path: png, mimeType: "image/png" }] });
      }
      return messages;
    };
    await ask(withImages(3));
    expect(bodies.length).toBe(1);
    expect(JSON.stringify(bodies[0]!.messages).match(/"type":"image_url"/g)?.length).toBe(3);
    const sent = bodies[0]!.max_tokens as number;
    // Three images at ~1,371 tokens each, padded: about 4.8k of the 8.1k.
    expect(sent).toBeGreaterThan(3_000);
    expect(sent).toBeLessThan(3_400);
    // Five do not leave the floor: refused, nothing sent.
    expect(isContextOverflowError(errorOf(await ask(withImages(5))))).toBe(true);
    expect(bodies.length).toBe(1);
    // Measured by the server after the fifth, they cost what it counted.
    const measured = withImages(5);
    const last = measured.findLast((m) => m.role === "assistant")!;
    if (last.role === "assistant") last.usage = { model: `local/${model.id}`, input: 2_000, output: 30, cacheRead: 0, cacheWrite: 0 };
    expect(errorOf(await ask(measured))).toBeUndefined();
    expect(bodies[1]!.max_tokens).toBeGreaterThan(4_000 - 1);
  });

  test("missing usage: a server that reports none is sized from the estimate alone", async () => {
    const { bodies, ask } = await connect({ ...llamaServer(8_192), usage: false });
    const chunks = await ask([{ role: "user", content: "hi" }]);
    expect(chunks.find((c) => c.type === "done")).toBeDefined();
    // The rebuilt reply carries no usage: the whole prompt is estimated and padded.
    const messages: CanonicalMessage[] = [
      { role: "user", content: "x".repeat(14_000) },
      { role: "assistant", content: "ok" },
      { role: "user", content: "and now?" },
    ];
    await ask(messages);
    // System prompt, the 14k characters, "ok", "and now?", at 3.5 characters a token, padded 15%.
    const est = Math.ceil(1.15 * (Math.ceil(1 / 3.5) + Math.ceil(14_000 / 3.5) + Math.ceil(2 / 3.5) + Math.ceil(8 / 3.5)));
    expect(bodies[1]!.max_tokens).toBe(8_110 - est);
  });

  test("Strata-style /v1/models limits: limit.context, limit.output and meta.n_ctx are read and respected", async () => {
    const strata = await connect({
      row: { id: "qwen4", limit: { context: 16_384, output: 3_000 }, meta: { n_ctx: 16_384, n_ctx_train: 262_144 } },
    });
    expect(strata.model.contextWindow).toBe(16_384);
    expect(strata.model.maxOutputTokens).toBe(3_000);
    await strata.ask([{ role: "user", content: "hi" }]);
    expect(strata.bodies[0]!.max_tokens).toBe(3_000);

    // Strata's default output cap is the whole room (ctx − 8): the advertised limit wins, and each
    // request is trimmed to what its prompt leaves.
    const open = await connect({ row: { id: "qwen4", limit: { context: 8_192, output: 8_192 }, meta: { n_ctx: 8_192 } } });
    expect(open.model.maxOutputTokens).toBe(8_192);
    await open.ask([{ role: "user", content: "hi" }]);
    expect(open.bodies[0]!.max_tokens).toBe(8_110 - Math.ceil(1.15 * (Math.ceil(1 / 3.5) + Math.ceil(2 / 3.5))));
    await open.ask(measuredChat(open.model, 5_000, 600));
    expect(open.bodies[1]!.max_tokens).toBe(2_912);
    // The same endpoint through llama-swap's meta.llamaswap.max_output_tokens.
    const swap = await connect({ row: { id: "qwen4", meta: { n_ctx: 8_192, llamaswap: { max_output_tokens: 8_192 } } } });
    expect(swap.model.maxOutputTokens).toBe(8_192);

    // meta.n_ctx alone (no limit) is the window it runs with, not the trained one.
    const meta = await connect({ row: { id: "qwen4", meta: { n_ctx: 8_192, n_ctx_train: 262_144 } } });
    expect(meta.model.contextWindow).toBe(8_192);
  });

  test("vLLM's 400 for a prompt that does not fit is read as an overflow the engine compacts for", async () => {
    // vllm/renderers/params.py and vllm/entrypoints/serve/utils/api_utils.py (main, 2026-12).
    for (const message of [
      "This model's maximum context length is 8192 tokens. However, your prompt contains 9000 input tokens, which exceeds this limit even without any output tokens. Please reduce the length of the input prompt.",
      "Input length (9000) exceeds model's maximum context length (8192).",
      // Older vLLM, before it clamped max_tokens itself.
      "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens (5000 in the messages, 4000 in the completion). Please reduce the length of the messages or completion.",
    ]) {
      const vllm = await connect({
        row: { id: "qwen", max_model_len: 8_192 },
        reject: { status: 400, body: { error: { message, type: "BadRequestError", param: "input_tokens", code: 400 } } },
      });
      const err = errorOf(await vllm.ask([{ role: "user", content: "hi" }]));
      expect(err).toBeDefined();
      expect(isContextOverflowError(err)).toBe(true);
    }
  });

  test("compaction on an 8k window: the summary request is trimmed to fit and sized like any other", async () => {
    const { registry, model, bodies } = await connect(llamaServer(8_192));
    const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    const entries: SessionLogEntry[] = [];
    for (let i = 0; i < 40; i++) {
      entries.push({ id: `u${i}`, parentId: null, timestamp: at(2 * i), type: "user", text: `request ${i}: ${"detail ".repeat(150)}` } as SessionLogEntry);
      entries.push({ id: `a${i}`, parentId: `u${i}`, timestamp: at(2 * i + 1), type: "assistant", agent: "L", model: "local/qwen", text: `answer ${i}: ${"words ".repeat(150)}` } as SessionLogEntry);
    }
    const summary = await summarizeEntries(entries, model, registry);
    expect(summary).toBe("Done.");
    expect(bodies.length).toBe(1);
    const sent = JSON.stringify(bodies[0]!.messages);
    expect(sent).toContain("left out to fit the context window");
    // The start and the latest request both survive the cut.
    expect(sent).toContain("request 0:");
    expect(sent).toContain("answer 39:");
    expect(bodies[0]!.max_tokens as number).toBeGreaterThanOrEqual(2_000);
  });

  test("fitTranscript keeps the first third and the last two thirds", () => {
    const text = "a".repeat(1_000) + "b".repeat(1_000) + "c".repeat(1_000);
    const cut = fitTranscript(text, 600);
    expect(cut.length).toBeLessThanOrEqual(600);
    expect(cut.startsWith("a")).toBe(true);
    expect(cut.endsWith("c")).toBe(true);
    expect(fitTranscript("short", 600)).toBe("short");
    expect(summaryPromptChars(8_192, 4_096)).toBe(Math.floor(Math.floor((8_110 - 2_048) / 1.15) * 3.5));
  });

  test("cloud models keep pi-ai's own clamp and floor", () => {
    expect(minReplyTokens({ contextWindow: 200_000, maxTokens: 64_000 })).toBe(4_096);
  });

  test("Ollama keeps its own path: not sized here", async () => {
    const fake = fakeServer({ row: { id: "qwen3:8b", created: 1 } });
    servers.push(fake.server);
    const pi = new PiAiProviderAdapter(createModels());
    const discovery = new OpenAICompatDiscovery(pi.models, {
      timeoutMs: 1_000,
      localServers: [{ providerId: "ollama", label: "Ollama", alias: "Ollama", kind: "ollama", baseUrl: `http://127.0.0.1:${fake.server.port}/v1` }],
    });
    await discovery.refresh();
    expect(discovery.providerIds()).toEqual(["ollama"]);
    expect(discovery.sizesReplies("ollama")).toBe(false);
    expect(pi.models.getModel("ollama", "qwen3:8b")!.maxTokens).toBe(maxTokensFor(pi.models.getModel("ollama", "qwen3:8b")!.contextWindow));
  });
});
