/**
 * Claude's thinking goes back signed, as Claude Code sends it: the signature
 * (and redacted_thinking's data) is kept with the thinking in the session log
 * and resent unchanged; thinking with no signature (older logs, a stopped
 * stream) is dropped, never sent as text. The context fill counts only what
 * goes back.
 *
 * Anthropic: "Pass every `thinking` block back to the API complete and
 * unmodified, alongside the `tool_use` block it accompanied"; redacted_thinking
 * goes back unchanged; outside tool use, prior turns' thinking may be omitted
 * (platform.claude.com/docs/en/build-with-claude/thinking).
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { streamSimple as anthropicStreamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import type { ModelInfo } from "@teacode/protocol";
import { estimateEntryTokens, resentOutputTokens, thinkingResent } from "../context/compaction.ts";
import { computeContextUsage } from "../context/context-usage.ts";
import { buildMessagesFromLog } from "../context/prompt-builder.ts";
import { storedThinkingBlocks } from "../context/signed-thinking.ts";
import { toWireRequest } from "../mesh/remote-models.ts";
import { PiAiProviderAdapter, replaysThinking, signedThinkingOf, thinkingToSend } from "../models/pi-provider.ts";
import type { CanonicalMessage, StreamChunk } from "../models/types.ts";
import type { SessionLogEntry } from "../storage/session-store.ts";

type Assistant = Extract<SessionLogEntry, { type: "assistant" }>;
type AssistantMsg = Extract<CanonicalMessage, { role: "assistant" }>;

const at = (n: number) => new Date(Date.UTC(2026, 11, 9, 7, 0, n)).toISOString();

describe("the signature from the stream", () => {
  test("a finished reply's thinking blocks, signed or redacted, in order", () => {
    const content: AssistantMessage["content"] = [
      { type: "thinking", thinking: "Let me check.", thinkingSignature: "sig-1" },
      { type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: "ENCRYPTED", redacted: true },
      { type: "text", text: "Done." },
    ];
    expect(signedThinkingOf(content)).toEqual([{ thinking: "Let me check.", signature: "sig-1" }, { signature: "ENCRYPTED", redacted: true }]);
    // Unsigned (other providers, a stopped stream): nothing to keep.
    expect(signedThinkingOf([{ type: "thinking", thinking: "hm" }])).toEqual([]);
    expect(signedThinkingOf([{ type: "thinking", thinking: "hm", thinkingSignature: "" }])).toEqual([]);
    expect(signedThinkingOf([{ type: "text", text: "hi" }])).toEqual([]);
  });

  test("the log keeps a lone block's signature without repeating the thinking", () => {
    expect(storedThinkingBlocks([{ thinking: "abc", signature: "s" }], "abc")).toEqual([{ signature: "s" }]);
    const two = [{ thinking: "a", signature: "s1" }, { signature: "R", redacted: true }];
    expect(storedThinkingBlocks(two, "a")).toEqual(two);
    expect(storedThinkingBlocks(undefined, "abc")).toBeUndefined();
    expect(storedThinkingBlocks([{ thinking: "abc", signature: "" }], "abc")).toBeUndefined();
  });
});

test("a /v1 server's reasoning field name (pi-ai's thinkingSignature there) is not kept as a signature", async () => {
  const model = { id: "q", name: "q", api: "openai-completions", provider: "smokelocal", input: ["text"], contextWindow: 32_768, maxTokens: 4_096 };
  const done = {
    type: "done",
    reason: "stop",
    message: { content: [{ type: "thinking", thinking: "hm", thinkingSignature: "reasoning_content" }, { type: "text", text: "hi" }], usage: { input: 1, output: 1 } },
  };
  const adapter = new PiAiProviderAdapter({
    getModel: () => model,
    streamSimple: () => (async function* () {
      yield done;
    })(),
  } as never);
  const chunks: StreamChunk[] = [];
  for await (const c of adapter.stream({ model: { id: "q", provider: "smokelocal" } as ModelInfo, systemPrompt: "", messages: [{ role: "user", content: "x" }], tools: [], reasoning: "low" })) chunks.push(c);
  expect(chunks.some((c) => c.type === "thinking_blocks")).toBe(false);
  expect(chunks.some((c) => c.type === "done")).toBe(true);
});

describe("what goes back", () => {
  const anthropic = { provider: "anthropic" } as Pick<Model<Api>, "provider">;
  const msg = (over: Partial<AssistantMsg>): AssistantMsg => ({ role: "assistant", content: "", thinking: "I should list files.", model: "anthropic/claude-opus-4-5", ...over });

  test("signed thinking goes back signed, with its own text", () => {
    expect(thinkingToSend(msg({ thinkingBlocks: [{ signature: "sig" }] }), anthropic, "signed")).toEqual([
      { type: "thinking", thinking: "I should list files.", thinkingSignature: "sig" },
    ]);
    expect(thinkingToSend(msg({ thinkingBlocks: [{ signature: "R", redacted: true }] }), anthropic, "signed")).toEqual([
      { type: "thinking", thinking: "", thinkingSignature: "R", redacted: true },
    ]);
  });

  test("across Claude models of the same provider it still goes back (the API drops what a model can't read)", () => {
    expect(thinkingToSend(msg({ model: "anthropic/claude-sonnet-4-6", thinkingBlocks: [{ signature: "sig" }] }), anthropic, "signed")).toHaveLength(1);
  });

  test("unsigned thinking (an older log, a stopped stream) and other providers' signatures are dropped", () => {
    expect(thinkingToSend(msg({}), anthropic, "signed")).toEqual([]);
    expect(thinkingToSend(msg({ model: "amazon-bedrock/us.anthropic.claude-opus-4-5", thinkingBlocks: [{ signature: "sig" }] }), anthropic, "signed")).toEqual([]);
    expect(thinkingToSend(msg({ model: undefined, thinkingBlocks: [{ signature: "sig" }] }), anthropic, "signed")).toEqual([]);
  });

  test("APIs that take unsigned thinking get it; APIs that drop thinking get none", () => {
    const google = { provider: "google" };
    expect(thinkingToSend(msg({ model: "google/gemini-3-pro" }), google, true)).toEqual([{ type: "thinking", thinking: "I should list files." }]);
    expect(thinkingToSend(msg({ thinkingBlocks: [{ signature: "sig" }] }), anthropic, false)).toEqual([]);
  });

  test("which APIs check signatures", () => {
    expect(replaysThinking({ api: "anthropic-messages", compat: undefined } as never)).toBe("signed");
    expect(replaysThinking({ api: "bedrock-converse-stream", id: "us.anthropic.claude-sonnet-4-6", compat: undefined } as never)).toBe("signed");
    expect(replaysThinking({ api: "bedrock-converse-stream", id: "qwen.qwen3-32b", compat: undefined } as never)).toBe(true);
    expect(replaysThinking({ api: "bedrock-converse-stream", id: "us.anthropic.claude-sonnet-4-6", compat: { supportsReasoningReplay: false } } as never)).toBe(false);
  });
});

describe("the context fill counts only thinking that goes back", () => {
  const usage = { inputTokens: 1_000, outputTokens: 900, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0, reasoningTokens: 800 };
  const reply = (signed: boolean): Assistant => ({
    id: "a",
    parentId: null,
    timestamp: at(1),
    type: "assistant",
    agent: "Claude",
    model: "anthropic/claude-opus-4-5",
    text: "ok",
    thinking: "t".repeat(3_200),
    ...(signed ? { thinkingBlocks: [{ signature: "sig" }] } : {}),
    usage,
  });

  test("signed thinking counts on Anthropic; unsigned doesn't", () => {
    expect(thinkingResent(reply(true), "signed")).toBe(true);
    expect(thinkingResent(reply(false), "signed")).toBe(false);
    expect(resentOutputTokens(reply(true), "signed")).toBe(900);
    expect(resentOutputTokens(reply(false), "signed")).toBe(100);
    expect(estimateEntryTokens(reply(true), "signed")).toBe(Math.ceil(3_202 / 4) + 12);
    expect(estimateEntryTokens(reply(false), "signed")).toBe(1 + 12);
  });

  test("redacted blocks' data counts too", () => {
    const r = { ...reply(true), thinking: undefined, thinkingBlocks: [{ signature: "x".repeat(400), redacted: true }] } as Assistant;
    expect(estimateEntryTokens(r, "signed")).toBe(Math.ceil(402 / 4) + 12);
  });

  test("context usage shows a Thinking row only for signed thinking", () => {
    const m = { id: "claude-opus-4-5", provider: "anthropic", displayName: "Opus", contextWindow: 200_000 } as ModelInfo;
    const user = { id: "u", parentId: null, timestamp: at(0), type: "user", text: "hi" } as SessionLogEntry;
    const signed = computeContextUsage({ sessionId: "s", entries: [user, reply(true)], model: m, vendor: false, resendsThinking: "signed" });
    const unsigned = computeContextUsage({ sessionId: "s", entries: [user, reply(false)], model: m, vendor: false, resendsThinking: "signed" });
    expect(signed.categories.some((c) => c.key === "thinking")).toBe(true);
    expect(unsigned.categories.some((c) => c.key === "thinking")).toBe(false);
    expect(signed.usedTokens - unsigned.usedTokens).toBe(800);
  });
});

describe("through the mesh", () => {
  test("a peer gets the signed blocks for its own model, under its name; for another model, none", async () => {
    const messages: CanonicalMessage[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "ok", thinking: "t", thinkingBlocks: [{ signature: "sig" }], model: "remote:pc:anthropic/claude-opus-4-5" },
      { role: "assistant", content: "ok", thinking: "t", thinkingBlocks: [{ signature: "sig2" }], model: "anthropic/claude-opus-4-5" },
    ];
    const model = { id: "claude-opus-4-5", provider: "remote:pc:anthropic" } as ModelInfo;
    const wire = await toWireRequest({ model, systemPrompt: "", messages, tools: [], reasoning: "high" }, "anthropic");
    expect(wire.messages[1]).toMatchObject({ thinkingBlocks: [{ signature: "sig" }], model: "anthropic/claude-opus-4-5" });
    expect(wire.messages[2]).not.toHaveProperty("thinkingBlocks");
  });
});

// ---------------------------------------------------------------------------
// A round trip through pi-ai's Anthropic adapter against a stand-in server.
// ---------------------------------------------------------------------------

let server: Server<unknown> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

/** An Anthropic Messages server that records each request and answers with `events`. */
function anthropicServer(replies: Array<Array<Record<string, unknown>>>) {
  const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      bodies.push((await req.json()) as never);
      const events = replies[Math.min(bodies.length - 1, replies.length - 1)]!;
      const sse = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, bodies };
}

const message = (blocks: Array<Record<string, unknown>>, deltas: Array<Record<string, unknown>[]>, stop: string) => [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-opus-4-5", content: [], stop_reason: null, usage: { input_tokens: 50, output_tokens: 1 } } },
  ...blocks.flatMap((b, i) => [
    { type: "content_block_start", index: i, content_block: b },
    ...deltas[i]!.map((d) => ({ type: "content_block_delta", index: i, delta: d })),
    { type: "content_block_stop", index: i },
  ]),
  { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 40 } },
  { type: "message_stop" },
];

function adapterFor(url: string) {
  const model = {
    id: "claude-opus-4-5",
    name: "Claude Opus 4.5",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: url,
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 32_000,
  } as unknown as Model<"anthropic-messages">;
  const models = {
    getModel: () => model,
    streamSimple: (m: Model<"anthropic-messages">, context: never, options: Record<string, unknown>) =>
      anthropicStreamSimple(m, context, { ...options, apiKey: "sk-ant-test", cacheRetention: "none" } as never),
  };
  return new PiAiProviderAdapter(models as never);
}

const MODEL = { id: "claude-opus-4-5", provider: "anthropic", transport: "pi-ai", displayName: "Opus", agentAlias: "Claude", contextWindow: 200_000 } as ModelInfo;

async function run(adapter: PiAiProviderAdapter, messages: CanonicalMessage[]): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const c of adapter.stream({ model: MODEL, systemPrompt: "sys", messages, tools: [{ name: "bash", description: "run", parameters: { type: "object", properties: {} } }], reasoning: "high" })) out.push(c);
  return out;
}

describe("a tool loop with Claude, end to end", () => {
  test("the signed thinking is logged and goes back unchanged before its tool call; unsigned thinking never goes back as text", async () => {
    const { url, bodies } = anthropicServer([
      message(
        [
          { type: "thinking", thinking: "", signature: "" },
          { type: "tool_use", id: "toolu_1", name: "bash", input: {} },
        ],
        [
          [
            { type: "thinking_delta", thinking: "I should list the files." },
            { type: "signature_delta", signature: "EqQBCkYIBhgCKkB-signed" },
          ],
          [{ type: "input_json_delta", partial_json: '{"command":"ls"}' }],
        ],
        "tool_use",
      ),
      message([{ type: "text", text: "" }], [[{ type: "text_delta", text: "Two files." }]], "end_turn"),
    ]);
    const adapter = adapterFor(url);

    const first = await run(adapter, [{ role: "user", content: "What's here?" }]);
    expect(first.find((c) => c.type === "error")).toBeUndefined();
    const blocks = first.find((c) => c.type === "thinking_blocks");
    expect(blocks).toEqual({ type: "thinking_blocks", blocks: [{ thinking: "I should list the files.", signature: "EqQBCkYIBhgCKkB-signed" }] });

    // As the engine logs the reply, then the tool's result.
    const thinking = first.filter((c) => c.type === "thinking_delta").map((c) => (c as { delta: string }).delta).join("");
    const log: SessionLogEntry[] = [
      { id: "u0", parentId: null, timestamp: at(0), type: "user", text: "Earlier question." } as SessionLogEntry,
      // An older reply from before signatures were kept.
      { id: "a0", parentId: null, timestamp: at(1), type: "assistant", agent: "Claude", model: "anthropic/claude-opus-4-5", text: "Earlier answer.", thinking: "OLD UNSIGNED THINKING" },
      { id: "u1", parentId: null, timestamp: at(2), type: "user", text: "What's here?" } as SessionLogEntry,
      {
        id: "a1",
        parentId: null,
        timestamp: at(3),
        type: "assistant",
        agent: "Claude",
        model: "anthropic/claude-opus-4-5",
        text: "",
        thinking,
        thinkingBlocks: storedThinkingBlocks((blocks as Extract<StreamChunk, { type: "thinking_blocks" }>).blocks, thinking),
        toolCalls: [{ id: "toolu_1", name: "bash", arguments: { command: "ls" } }],
      },
      { id: "r1", parentId: null, timestamp: at(4), type: "tool_result", toolCallId: "toolu_1", toolName: "bash", content: "a.txt\nb.txt" },
    ];
    expect((log[3] as Assistant).thinkingBlocks).toEqual([{ signature: "EqQBCkYIBhgCKkB-signed" }]);

    const second = await run(adapter, buildMessagesFromLog(log).messages);
    expect(second.find((c) => c.type === "error")).toBeUndefined();
    const sent = bodies[1]!.messages;
    const assistants = sent.filter((m) => m.role === "assistant");
    // The old unsigned thinking: dropped, not sent as text.
    expect(JSON.stringify(sent)).not.toContain("OLD UNSIGNED THINKING");
    expect(assistants[0]!.content).toEqual([{ type: "text", text: "Earlier answer." }]);
    // The signed block, unchanged, ahead of its tool call.
    expect(assistants[1]!.content).toEqual([
      { type: "thinking", thinking: "I should list the files.", signature: "EqQBCkYIBhgCKkB-signed" },
      { type: "tool_use", id: "toolu_1", name: "bash", input: { command: "ls" } },
    ]);
  });

  test("redacted_thinking is kept and goes back as redacted_thinking with its data", async () => {
    const { url, bodies } = anthropicServer([
      message(
        [
          { type: "redacted_thinking", data: "EmwKAhgBEgy3va3pzix/LafPsn4a" },
          { type: "text", text: "" },
        ],
        [[], [{ type: "text_delta", text: "Hello." }]],
        "end_turn",
      ),
    ]);
    const adapter = adapterFor(url);
    const first = await run(adapter, [{ role: "user", content: "hi" }]);
    const blocks = (first.find((c) => c.type === "thinking_blocks") as { blocks: never[] } | undefined)?.blocks;
    expect(blocks).toEqual([{ signature: "EmwKAhgBEgy3va3pzix/LafPsn4a", redacted: true }] as never);
    await run(adapter, [
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello.", thinkingBlocks: storedThinkingBlocks(blocks, ""), model: "anthropic/claude-opus-4-5" },
      { role: "user", content: "again" },
    ]);
    expect(bodies[1]!.messages[1]!.content).toEqual([
      { type: "redacted_thinking", data: "EmwKAhgBEgy3va3pzix/LafPsn4a" },
      { type: "text", text: "Hello." },
    ]);
  });
});
