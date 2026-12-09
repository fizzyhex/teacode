/**
 * Compaction accuracy:
 *  - a reply's thinking fills the context only on transports that send it back
 *    (coi-sim session 0d69ea6e: one xhigh reply with ~16k reasoning tokens made a
 *    10.5k prompt count as 29.8k and compacted at half the real fill);
 *  - teacode's own notes (the response-file tip and the like) stay out of the
 *    compaction summary (session 2ad251a6: the summary kept "responses are saved
 *    to response-NNNNN.md" and the model then wrote those files itself).
 */
import { describe, expect, test } from "bun:test";
import type { ModelInfo } from "@teacode/protocol";
import { reasoningTokensOf, resentOutputTokens, estimateEntryTokens, planCompaction, serializeForSummary, summarizeEntries } from "../context/compaction.ts";
import { computeContextUsage, currentContextSize } from "../context/context-usage.ts";
import { buildMessagesFromLog } from "../context/prompt-builder.ts";
import {
  browserHelpNote,
  checkboxTipNote,
  delegateHelpNote,
  formatNote,
  longToolResultNote,
  responseEditedTipNote,
  responseWrittenTipNote,
  sectionPinnedNote,
  shellYieldNote,
  stepLimitNote,
  stripHarnessNotes,
  tabHelpNote,
  thinkingOnlyNote,
  tuneablesHelpNote,
  userCheckboxToggledNote,
} from "../context/system-prompt.ts";
import { cutOffNote } from "../engine/degenerate-reply.ts";
import { SessionCompactor } from "../engine/compactor.ts";
import { replaysThinking } from "../models/pi-provider.ts";
import type { ModelRegistry } from "../models/registry.ts";
import type { SessionLogEntry } from "../storage/session-store.ts";

const at = (n: number) => new Date(Date.UTC(2026, 11, 9, 5, 0, n)).toISOString();

type Assistant = Extract<SessionLogEntry, { type: "assistant" }>;

const assistant = (id: string, over: Partial<Assistant>): Assistant => ({
  id,
  parentId: null,
  timestamp: at(0),
  type: "assistant",
  agent: "Strata",
  model: "local/qwen",
  text: "",
  ...over,
});

/**
 * Session 0d69ea6e's turn 2 in miniature: a 10,460-token prompt answered with
 * 19,168 output tokens, 63,573 characters of them thinking and 11,162 the
 * reply (198 of text, the rest five tool calls), then the five results.
 */
function bigThinkingTurn(reasoningTokens?: number): SessionLogEntry[] {
  const calls = Array.from({ length: 5 }, (_, i) => ({
    id: `c${i}`,
    name: "bash",
    arguments: { command: `cat > f${i}.py <<'EOF'\n${"x".repeat(2_150)}\nEOF` },
  }));
  return [
    { id: "u1", parentId: null, timestamp: at(0), type: "user", text: "Add SQLite storage." } as SessionLogEntry,
    assistant("a1", {
      timestamp: at(1),
      text: "t".repeat(198),
      thinking: "r".repeat(63_573),
      toolCalls: calls,
      usage: {
        inputTokens: 10_460,
        outputTokens: 19_168,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheHitRate: 0,
        ...(reasoningTokens ? { reasoningTokens } : {}),
      },
    }),
    ...calls.map(
      (c, i) =>
        ({ id: `r${i}`, parentId: "a1", timestamp: at(2 + i), type: "tool_result", toolCallId: c.id, toolName: "bash", content: "x".repeat(200) }) as SessionLogEntry,
    ),
  ];
}

describe("thinking in the context fill", () => {
  test("which APIs get earlier thinking back (pi-ai 1.8, as teacode hands it over)", () => {
    // Anthropic and Claude on Bedrock check signatures: only signed thinking goes back.
    expect(replaysThinking({ api: "anthropic-messages", compat: undefined } as never)).toBe("signed");
    expect(replaysThinking({ api: "anthropic-messages", compat: { allowEmptySignature: true } } as never)).toBe(true);
    expect(replaysThinking({ api: "bedrock-converse-stream", id: "us.anthropic.claude-opus-4-5", compat: undefined } as never)).toBe("signed");
    expect(replaysThinking({ api: "google-generative-ai", compat: undefined } as never)).toBe(true);
    expect(replaysThinking({ api: "bedrock-converse-stream", compat: undefined } as never)).toBe(true);
    expect(replaysThinking({ api: "bedrock-converse-stream", compat: { supportsReasoningReplay: false } } as never)).toBe(false);
    expect(replaysThinking({ api: "openai-responses", compat: undefined } as never)).toBe(false);
    expect(replaysThinking({ api: "openai-codex-responses", compat: undefined } as never)).toBe(false);
    // `/v1` servers (Strata, llama-server, vLLM): no reasoning field to replay unsigned thinking in.
    expect(replaysThinking({ api: "openai-completions", compat: undefined } as never)).toBe(false);
    expect(replaysThinking({ api: "openai-completions", compat: { requiresThinkingAsText: true } } as never)).toBe(true);
  });

  test("reasoning tokens: the provider's figure, else the output split by characters", () => {
    const [, measured] = bigThinkingTurn(16_000);
    expect(reasoningTokensOf(measured as Assistant)).toBe(16_000);
    const [, split] = bigThinkingTurn();
    // 19,168 × 63,573 / (63,573 + 11,162)
    const r = reasoningTokensOf(split as Assistant);
    expect(r).toBeGreaterThan(16_200);
    expect(r).toBeLessThan(16_400);
    expect(resentOutputTokens(split as Assistant, false)).toBe(19_168 - r);
    expect(resentOutputTokens(split as Assistant, true)).toBe(19_168);
    // No thinking, nothing reported: all of the output is reply.
    expect(reasoningTokensOf(assistant("x", { text: "hi", usage: { inputTokens: 5, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 } }))).toBe(0);
    // A reported figure never exceeds the output.
    expect(reasoningTokensOf(assistant("y", { usage: { inputTokens: 5, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0, reasoningTokens: 50 } }))).toBe(9);
  });

  test("the 0d69ea6e reply on a /v1 server: about 13.4k, not 29.7k", () => {
    const entries = bigThinkingTurn();
    const resent = currentContextSize(entries, false, true).tokens;
    const dropped = currentContextSize(entries, false, false).tokens;
    expect(resent).toBeGreaterThan(29_600);
    // The prompt, the reply's text and tool calls (~2.9k), the five results.
    expect(dropped).toBeGreaterThan(13_000);
    expect(dropped).toBeLessThan(14_000);
    // Under the 32k window's threshold (24.8k): no compaction.
    expect(dropped).toBeLessThan(24_768);
  });

  test("estimates leave dropped thinking out too (after a compaction, or with nothing measured)", () => {
    const reply = assistant("a", { text: "done", thinking: "r".repeat(40_000) });
    expect(estimateEntryTokens(reply, true)).toBe(Math.ceil(40_004 / 4) + 12);
    expect(estimateEntryTokens(reply, false)).toBe(1 + 12);
    const entries: SessionLogEntry[] = [{ id: "u", parentId: null, timestamp: at(0), type: "user", text: "hi" } as SessionLogEntry, reply];
    expect(currentContextSize(entries, false, false)).toMatchObject({ source: "estimate", tokens: 13 + 13 });
  });

  test("the planner measures with the same rule", () => {
    const entries = [...bigThinkingTurn(), ...bigThinkingTurn().map((e) => ({ ...e, id: `${e.id}b` }) as SessionLogEntry)];
    const resent = planCompaction(entries, 32_768, { threshold: 24_768, resendsThinking: true });
    const dropped = planCompaction(entries, 32_768, { threshold: 24_768, resendsThinking: false });
    expect(resent.estimatedTokens).toBeGreaterThan(dropped.estimatedTokens + 30_000);
  });

  test("context usage: no Thinking row where thinking isn't resent", () => {
    const entries = bigThinkingTurn();
    const m: ModelInfo = {
      id: "qwen",
      provider: "local",
      transport: "pi-ai",
      displayName: "Strata",
      agentAlias: "Strata",
      contextWindow: 32_768,
      supportsReasoning: true,
      defaultReasoning: "high",
      supportsPromptCache: true,
    };
    const dropped = computeContextUsage({ sessionId: "s", entries, model: m, vendor: false, resendsThinking: false, openCodeReserve: true });
    expect(dropped.categories.some((c) => c.key === "thinking")).toBe(false);
    expect(dropped.usedTokens).toBeLessThan(dropped.autoCompactAt!);
    const resent = computeContextUsage({ sessionId: "s", entries, model: m, vendor: false, openCodeReserve: true });
    expect(resent.categories.some((c) => c.key === "thinking")).toBe(true);
    expect(resent.usedTokens).toBeGreaterThan(resent.autoCompactAt!);
  });

  test("the compactor asks the registry per model", async () => {
    const entries = bigThinkingTurn();
    const m = { id: "qwen", provider: "local", transport: "pi-ai", displayName: "S", agentAlias: "S", contextWindow: 32_768, supportsReasoning: true, defaultReasoning: "high", supportsPromptCache: true } as ModelInfo;
    const compactor = (resends: boolean) =>
      new SessionCompactor({
        store: { loadMeta: async () => ({}), readLog: async () => entries } as never,
        registry: { resendsThinking: () => resends, openAICompat: null } as unknown as ModelRegistry,
        emit: () => {},
      });
    const dropped = (await compactor(false).usage("s", m))!;
    const resent = (await compactor(true).usage("s", m))!;
    expect(dropped.usedTokens).toBeLessThan(14_000);
    expect(resent.usedTokens).toBeGreaterThan(29_000);
  });

  test("the measured usage handed to the transport carries the reasoning share", () => {
    const { messages } = buildMessagesFromLog(bigThinkingTurn(16_000));
    const reply = messages.find((m) => m.role === "assistant");
    expect(reply?.role === "assistant" && reply.usage).toMatchObject({ input: 10_460, output: 19_168, reasoning: 16_000 });
  });
});

describe("harness notes stay out of compaction summaries", () => {
  const tips = [
    responseWrittenTipNote("~/.chat/2ad251a6/response-00001.md"),
    responseWrittenTipNote(),
    responseEditedTipNote("response-00001.md", "~/.chat/s/response-00001.md"),
    checkboxTipNote("~/.chat/s/todo.md"),
    thinkingOnlyNote(),
    cutOffNote(),
    stepLimitNote(80),
    delegateHelpNote(),
    tabHelpNote(),
    tuneablesHelpNote(),
    formatNote("Available skills (run `tc skill <name>` to load full instructions when relevant):\n- a: b"),
    formatNote("MCP servers the user has turned on (for reference: use one only when the task calls for it).\n- x"),
  ];

  test("every tip and help note is stripped", () => {
    for (const tip of tips) expect(stripHarnessNotes(`before\n\n${tip}\n\nafter`)).toBe("before\n\nafter");
    for (const tip of tips) expect(stripHarnessNotes(tip)).toBe("");
  });

  test("notes about the task are kept", () => {
    const kept = [
      sectionPinnedNote("~/.chat/s/plan.md"),
      userCheckboxToggledNote("~/.chat/s/todo.md", "ship it", true),
      longToolResultNote("~/.tmp/s/sh-1.log"),
      shellYieldNote("sh-1"),
    ];
    for (const note of kept) expect(stripHarnessNotes(note)).toBe(note);
  });

  test("the browser help keeps its linked-tab line", () => {
    const note = browserHelpNote('Linked browser tab s:browser:1: "Docs" (https://example.com)');
    expect(stripHarnessNotes(note)).toBe(formatNote('Linked browser tab s:browser:1: "Docs" (https://example.com)'));
    expect(stripHarnessNotes(browserHelpNote())).toBe("");
  });

  test("the summarizer never sees the response-file tip, in a note or a tool result", async () => {
    const entries: SessionLogEntry[] = [
      { id: "u1", parentId: null, timestamp: at(0), type: "user", text: "Summarize excerpt 1. COBALT-LANTERN-17." } as SessionLogEntry,
      assistant("a1", { timestamp: at(1), text: "- bullet one" }),
      { id: "n1", parentId: "a1", timestamp: at(2), type: "note", note: responseWrittenTipNote("~/.chat/2ad251a6/response-00001.md") },
      { id: "u2", parentId: "n1", timestamp: at(3), type: "user", text: "Now excerpt 2." } as SessionLogEntry,
      assistant("a2", { timestamp: at(4), toolCalls: [{ id: "c1", name: "bash", arguments: { command: "tc write" } }] }),
      {
        id: "r1",
        parentId: "a2",
        timestamp: at(5),
        type: "tool_result",
        toolCallId: "c1",
        toolName: "bash",
        content: `Wrote section.\n\n${checkboxTipNote("~/.chat/s/todo.md")}\n\n${responseWrittenTipNote()}`,
      },
    ];
    const text = serializeForSummary(entries);
    expect(text).toContain("COBALT-LANTERN-17");
    expect(text).toContain("Wrote section.");
    expect(text).not.toContain("[NOTE]");
    expect(text).not.toContain("response-0000");
    expect(text).not.toContain("You can edit");

    let prompt = "";
    const registry = {
      async *stream(req: { messages: Array<{ content: string }> }) {
        prompt = req.messages[0]!.content;
        yield { type: "text_delta", delta: "Summary." };
      },
    } as unknown as ModelRegistry;
    const model = { id: "q", provider: "local", contextWindow: 32_768 } as ModelInfo;
    expect(await summarizeEntries(entries, model, registry)).toBe("Summary.");
    expect(prompt).toContain("Now excerpt 2.");
    expect(prompt).not.toContain("Response saved");
  });
});
