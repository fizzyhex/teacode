// Session 8b7df391 (Strata, 32k window, vision): after ~15 images read with `tc read`,
// pi-ai estimated the prompt from characters plus ~1,371 tokens per image (the rebuilt
// replies carried no usage) at 28k while the server counted 11.4k. max_tokens fell to
// 4,036 and then 1, the model's 1-token `<tool_call>` was saved as the answer, twice.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { createModels } from "@earendil-works/pi-ai";
import type { ModelInfo } from "@teacode/protocol";
import { isContextOverflowError } from "../context/context-overflow.ts";
import { buildMessagesFromLog } from "../context/prompt-builder.ts";
import { isDegenerateReply } from "../engine/degenerate-reply.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { OpenAICompatDiscovery } from "../models/openai-compat.ts";
import { minReplyTokens, PiAiProviderAdapter } from "../models/pi-provider.ts";
import { ModelRegistry } from "../models/registry.ts";
import { toWireRequest } from "../mesh/remote-models.ts";
import type { CanonicalMessage, ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionStore, type SessionLogEntry } from "../storage/session-store.ts";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-budget-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("rebuilt replies carry the usage the server reported", () => {
  const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
  const stats = (input: number, cacheRead = 0) => ({ inputTokens: input, outputTokens: 40, cacheReadTokens: cacheRead, cacheWriteTokens: 0, cacheHitRate: 0 });

  test("each reply gets its own measurement and the model that made it", () => {
    const entries = [
      { id: "u1", parentId: null, timestamp: at(1), type: "user", text: "look at the chart" },
      { id: "a1", parentId: "u1", timestamp: at(2), type: "assistant", agent: "Strata", model: "strata/q", text: "", toolCalls: [{ id: "c1", name: "bash", arguments: { command: "tc read a.png" } }], usage: stats(900, 8_000) },
      { id: "t1", parentId: "a1", timestamp: at(3), type: "tool_result", toolCallId: "c1", toolName: "bash", content: "a.png" },
      { id: "a2", parentId: "t1", timestamp: at(4), type: "assistant", agent: "Claude", model: "claude-code/opus", text: "vendor", context: { tokens: 50_000 }, usage: stats(1) },
    ] as unknown as SessionLogEntry[];
    const { messages } = buildMessagesFromLog(entries);
    const replies = messages.filter((m): m is Extract<CanonicalMessage, { role: "assistant" }> => m.role === "assistant");
    expect(replies[0]!.usage).toEqual({ model: "strata/q", input: 900, output: 40, cacheRead: 8_000, cacheWrite: 0 });
    // A vendor agent reports its own context size, not a prompt: no usage to carry.
    expect(replies[1]!.usage).toBeUndefined();
  });

  test("to a linked device, a measurement of the same model goes under the name the peer knows it by", async () => {
    const remote = { provider: "remote:dev1:strata", id: "q" } as ModelInfo;
    const usage = { input: 100, output: 5, cacheRead: 900, cacheWrite: 0 };
    const wire = await toWireRequest(
      {
        model: remote,
        systemPrompt: "s",
        tools: [],
        reasoning: "none",
        messages: [
          { role: "user", content: "q" },
          { role: "assistant", content: "a", usage: { model: "remote:dev1:strata/q", ...usage } },
          { role: "assistant", content: "b", usage: { model: "anthropic/claude", ...usage } },
        ],
      },
      "strata",
    );
    expect(wire.messages[1]).toMatchObject({ usage: { model: "strata/q", ...usage } });
    expect(wire.messages[2]).not.toHaveProperty("usage");
  });

  test("replies kept through a compaction lose their (older, larger) measurement", () => {
    const entries = [
      { id: "u1", parentId: null, timestamp: at(1), type: "user", text: "q" },
      { id: "a1", parentId: "u1", timestamp: at(2), type: "assistant", agent: "S", model: "strata/q", text: "kept", usage: stats(20_000) },
      { id: "k", parentId: "a1", timestamp: at(3), type: "compaction", summary: "s", compactedUpToId: "u1", compactedCount: 1, trigger: "auto", source: "teacode" },
      { id: "u2", parentId: "k", timestamp: at(4), type: "user", text: "next" },
      { id: "a2", parentId: "u2", timestamp: at(5), type: "assistant", agent: "S", model: "strata/q", text: "new", usage: stats(3_000) },
    ] as unknown as SessionLogEntry[];
    const replies = buildMessagesFromLog(entries).messages.filter((m) => m.role === "assistant");
    expect(replies.map((m) => m.content)).toEqual(["kept", "new"]);
    expect(replies.map((m) => (m.role === "assistant" ? m.usage?.input : -1))).toEqual([undefined, 3_000]);
  });
});

/** A Strata-like server: 32k window, vision; records what each chat request asked for. */
function strataServer(reply: { content: string; finish: "stop" | "length" } = { content: "Done.", finish: "stop" }) {
  const bodies: Array<Record<string, unknown>> = [];
  const server: Server<undefined> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: [{ id: "qwen4", object: "model", max_model_len: 32_768, architecture: { input_modalities: ["text", "image"] } }],
        });
      }
      if (url.pathname === "/v1/chat/completions") {
        bodies.push((await req.json()) as Record<string, unknown>);
        const chunk = (delta: object, finish: string | null = null, extra: object = {}) =>
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "qwen4", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
        return new Response(
          [
            chunk({ role: "assistant", content: reply.content }),
            chunk({}, reply.finish, { usage: { prompt_tokens: 11_400, completion_tokens: 1, total_tokens: 11_401 } }),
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

describe("the reply budget in an image-heavy chat", () => {
  const servers: Server<undefined>[] = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true);
  });

  async function strata(reply?: Parameters<typeof strataServer>[0]) {
    const fake = strataServer(reply);
    servers.push(fake.server);
    const pi = new PiAiProviderAdapter(createModels());
    const discovery = new OpenAICompatDiscovery(pi.models, { probeLocal: false, timeoutMs: 1_000 });
    const registry = new ModelRegistry({ enableAgyProbe: false, enableNativeProviders: false, piAdapter: pi, openAICompat: discovery });
    await registry.detect();
    await registry.setOpenAICompatEndpoints([{ id: "strata", name: "strata", baseUrl: `http://127.0.0.1:${fake.server.port}/v1` }]);
    const model = registry.list().find((m) => m.provider === "strata")!;
    return { registry, model, bodies: fake.bodies };
  }

  /** `images` rounds of `tc read <png>`, each answered by a reply the server measured at `measured` (or not at all). */
  async function imageChat(images: number, measuredBy: string | null): Promise<CanonicalMessage[]> {
    const png = join(root, "shot.png");
    await writeFile(png, PNG_1PX);
    const messages: CanonicalMessage[] = [{ role: "user", content: "What do these charts show?" }];
    for (let i = 0; i < images; i++) {
      messages.push({
        role: "assistant",
        content: "",
        toolCalls: [{ id: `c${i}`, name: "bash", arguments: { command: `tc read chart${i}.png` } }],
        ...(measuredBy ? { usage: { model: measuredBy, input: 300, output: 30, cacheRead: 600 + i * 700, cacheWrite: 0 } } : {}),
      });
      messages.push({ role: "toolResult", toolCallId: `c${i}`, toolName: "bash", content: `chart${i}.png`, media: [{ kind: "image", path: png, mimeType: "image/png" }] });
    }
    return messages;
  }

  async function streamOnce(registry: ModelRegistry, model: ModelInfo, messages: CanonicalMessage[]) {
    const chunks: StreamChunk[] = [];
    for await (const c of registry.stream({ model, systemPrompt: "s", messages, tools: [], reasoning: "none" })) chunks.push(c);
    return chunks;
  }

  test("with the server's usage carried, 20 images still leave the model most of the window", async () => {
    const { registry, model, bodies } = await strata();
    const chunks = await streamOnce(registry, model, await imageChat(20, `strata/${model.id}`));
    expect(chunks.some((c) => c.type === "error")).toBe(false);
    expect(bodies.length).toBe(1);
    // The 32k fallback limit, trimmed to the room the measured prompt leaves (not the 4,036 or 1 of the bug).
    expect(model.maxOutputTokens).toBe(32_000);
    expect(bodies[0]!.max_tokens).toBeGreaterThan(16_000);
    expect(bodies[0]!.max_tokens).toBeLessThanOrEqual(model.maxOutputTokens!);
  });

  test("measured by another model, the estimate falls back to characters and images; a tiny budget is refused as too long", async () => {
    const { registry, model, bodies } = await strata();
    const chunks = await streamOnce(registry, model, await imageChat(20, "other/model"));
    const err = chunks.find((c) => c.type === "error");
    expect(err).toBeDefined();
    const message = (err as { message: string }).message;
    // The engine reads this as a prompt that didn't fit: it compacts and asks again.
    expect(isContextOverflowError(message)).toBe(true);
    expect(message).toContain("32,768-token window");
    // Nothing was sent: no 1-token request.
    expect(bodies.length).toBe(0);
  });

  test("a reply cut at the limit reaches the engine as stopReason length", async () => {
    const { registry, model } = await strata({ content: "<tool_call>", finish: "length" });
    const chunks = await streamOnce(registry, model, [{ role: "user", content: "hi" }]);
    expect(chunks.at(-1)).toEqual({ type: "done", stopReason: "length" });
  });

  test("the floor: a few thousand tokens, an eighth of a small window, never above the model's own limit", () => {
    expect(minReplyTokens({ contextWindow: 32_768, maxTokens: 8_192 })).toBe(4_096);
    expect(minReplyTokens({ contextWindow: 200_000, maxTokens: 64_000 })).toBe(4_096);
    expect(minReplyTokens({ contextWindow: 8_192, maxTokens: 2_048 })).toBe(1_024);
    expect(minReplyTokens({ contextWindow: 4_096, maxTokens: 1_024 })).toBe(1_024);
    expect(minReplyTokens({ contextWindow: 4_096, maxTokens: 512 })).toBe(512);
  });
});

describe("degenerate replies", () => {
  const cut = { stopReason: "length", toolCalls: 0, writes: 0 };
  test("cut at the limit with nothing usable", () => {
    for (const text of ["", "<tool_call>", "  <tool_call>\n<function=bash>\n<parameter=command>\npython3 -c 'from PIL import", '{"name": "bash", "arguments": {"comm', "Let me check"]) {
      expect(isDegenerateReply({ ...cut, text })).toBe(true);
    }
    // A long answer that ends mid-way into a tool call it never closed.
    expect(isDegenerateReply({ ...cut, text: `${"The chart shows throughput by batch size. ".repeat(4)}\n<tool_call>\n{"name": "bash"` })).toBe(true);
    // A tool call cut mid-argument must not run.
    expect(isDegenerateReply({ ...cut, text: "", toolCalls: 1 })).toBe(true);
  });
  test("kept: a finished reply, or a long one that ran out mid-prose, or a long write", () => {
    expect(isDegenerateReply({ ...cut, stopReason: "stop", text: "<tool_call>" })).toBe(false);
    expect(isDegenerateReply({ ...cut, stopReason: "toolUse", text: "", toolCalls: 1 })).toBe(false);
    expect(isDegenerateReply({ ...cut, text: "The chart compares throughput across batch sizes; the largest gain is at 32, where".repeat(2) })).toBe(false);
    expect(isDegenerateReply({ ...cut, text: "", writes: 1, toolCalls: 0 })).toBe(false);
  });
});

describe("the engine never keeps a degenerate reply", () => {
  let store: SessionStore;
  let engine: SessionEngine | undefined;
  beforeEach(() => {
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  });
  afterEach(async () => {
    await engine?.shutdown();
    engine = undefined;
  });

  const model: ModelInfo = {
    id: "q",
    provider: "strata",
    transport: "pi-ai",
    displayName: "Strata Qwen",
    agentAlias: "Strata",
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsReasoning: false,
    defaultReasoning: "none",
    supportsPromptCache: true,
  };

  /** Two tool steps, then `cutOff` replies of `<tool_call>` cut at the limit, then a real answer. */
  class CutOffAdapter implements ModelProviderAdapter {
    readonly calls: StreamRequest[] = [];
    summaries = 0;
    private steps = 0;
    private cut = 0;
    constructor(private readonly cutOff: number, private readonly kind: "marker" | "toolCall" = "marker") {}
    async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
      this.calls.push(req);
      if (req.tools.length === 0) {
        this.summaries++;
        yield { type: "text_delta", delta: "## Summary\n- read the charts" };
        yield { type: "done", stopReason: "stop" };
        return;
      }
      const step = this.steps++;
      if (step < 2) {
        yield { type: "tool_call_done", id: `c${step}`, name: "bash", arguments: { command: "echo hi", title: "Step" } };
        yield { type: "done", stopReason: "toolUse" };
      } else if (this.cut < this.cutOff) {
        this.cut++;
        if (this.kind === "marker") yield { type: "text_delta", delta: "<tool_call>" };
        else yield { type: "tool_call_done", id: `cut${this.cut}`, name: "bash", arguments: { command: "echo SHOULD-NOT-RUN > " } };
        yield { type: "done", stopReason: "length" };
      } else {
        yield { type: "text_delta", delta: "The chart shows throughput by batch size." };
        yield { type: "done", stopReason: "stop" };
      }
    }
  }

  async function run(adapter: ModelProviderAdapter) {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[model.provider, adapter]]), openAICompat: null });
    registry.registerModels([model]);
    engine = new SessionEngine({ store, registry });
    const events: Array<{ type: string; sectionId?: string }> = [];
    engine.onEvent((e) => events.push(e as { type: string; sectionId?: string }));
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Strata what do the charts show?" });
    return { log: await store.readLog(s.id), events, sessionId: s.id };
  }
  const turnErrors = (log: SessionLogEntry[]) => log.flatMap((e) => (e.type === "turn" && e.error ? [e.error] : []));
  const saidToolCall = (log: SessionLogEntry[]) => log.some((e) => e.type === "assistant" && e.text.includes("<tool_call>"));

  test("a 1-token `<tool_call>` is dropped, the conversation folded and the step asked again", async () => {
    const adapter = new CutOffAdapter(1);
    const { log, events, sessionId } = await run(adapter);
    expect(turnErrors(log)).toEqual([]);
    expect(adapter.summaries).toBe(1);
    expect(log.filter((e) => e.type === "compaction").length).toBe(1);
    expect(saidToolCall(log)).toBe(false);
    const last = log.filter((e) => e.type === "assistant").at(-1);
    expect(last && last.type === "assistant" && last.text).toBe("The chart shows throughput by batch size.");
    // Clients were told to take back what they showed of it, and no section holds it.
    const dropped = events.filter((e) => e.type === "section.dropped");
    expect(dropped.length).toBe(1);
    const detail = await engine!.getSession(sessionId);
    expect(detail?.sections.some((s) => s.content.includes("<tool_call>"))).toBe(false);
    expect(detail?.sections.some((s) => s.id === dropped[0]!.sectionId)).toBe(false);
  });

  test("still cut after folding and one short re-prompt: the turn ends with a clear error, nothing saved", async () => {
    const adapter = new CutOffAdapter(10);
    const { log } = await run(adapter);
    expect(saidToolCall(log)).toBe(false);
    const errors = turnErrors(log);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("ran out of room for its reply");
    // Folded once, then re-prompted once, then the error: three cut attempts.
    expect(adapter.summaries).toBe(1);
    expect(log.some((e) => e.type === "note" && e.note.includes("cut off at the token limit"))).toBe(true);
  });

  test("a tool call cut at the limit is never run", async () => {
    const adapter = new CutOffAdapter(1, "toolCall");
    const { log } = await run(adapter);
    expect(turnErrors(log)).toEqual([]);
    expect(log.some((e) => e.type === "tool_result" && e.toolCallId.startsWith("cut"))).toBe(false);
    expect(log.some((e) => e.type === "assistant" && e.toolCalls?.some((c) => c.id.startsWith("cut")))).toBe(false);
  });
});
