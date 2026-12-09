/**
 * Compaction thrash on a small window (coi-sim session c17193b2, 32k window:
 * 26 compactions in 28 minutes):
 *  - tool output is capped by lines as well as characters, scaled to the
 *    window, and repeated lines fold (one 30,561-character result of 10,010
 *    lines of `0\r\n` cost ~20k real tokens against a 7.6k estimate);
 *  - the estimate after a compaction isn't low: dense output is counted
 *    line by line, the kept part is scaled by how far the last measurement
 *    ran over the estimate, and a huge newest tool result is shortened;
 *  - a compaction right after one that freed almost nothing trims harder
 *    instead of looping.
 */
import { describe, expect, test } from "bun:test";
import type { ModelInfo } from "@teacode/protocol";
import { activeContext } from "../context/active-context.ts";
import { autoCompactPolicy } from "../context/auto-compact.ts";
import { estimateEntryTokens, planCompaction } from "../context/compaction.ts";
import { currentContextSize, measuredOverEstimate } from "../context/context-usage.ts";
import { buildMessagesFromLog, buildToolDefinitions } from "../context/prompt-builder.ts";
import { longToolResultNote } from "../context/system-prompt.ts";
import {
  DEFAULT_OUTPUT_LIMITS,
  estimateTextTokens,
  foldRepeatedLines,
  limitsForTokens,
  toolOutputLimits,
  trimOutput,
} from "../context/tool-output.ts";
import { freedAlmostNothing, SessionCompactor } from "../engine/compactor.ts";
import type { ModelRegistry } from "../models/registry.ts";
import type { SessionLogEntry } from "../storage/session-store.ts";
import { formatOutputForAgent } from "../tools/shell.ts";

const T0 = Date.UTC(2026, 11, 9, 5, 40, 0);
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const LOG = "~/.tmp/c17193b2/sh-74b84081.log";

describe("tool output limits", () => {
  test("scaled to the window: about a tenth of it in chars, window / 128 lines", () => {
    expect(toolOutputLimits()).toEqual(DEFAULT_OUTPUT_LIMITS);
    expect(toolOutputLimits(8_192)).toEqual({ maxChars: 4_000, maxLines: 100 });
    expect(toolOutputLimits(32_768)).toEqual({ maxChars: 13_107, maxLines: 256 });
    expect(toolOutputLimits(131_072)).toEqual({ maxChars: 30_000, maxLines: 1_024 });
    expect(toolOutputLimits(1_000_000)).toEqual({ maxChars: 30_000, maxLines: 2_000 });
    // Within the window's share even when every line is dense (about two tokens each).
    for (const w of [8_192, 32_768, 131_072]) {
      const l = toolOutputLimits(w);
      expect(Math.max(l.maxChars / 4, l.maxLines * 2)).toBeLessThan(w / 7);
    }
  });

  test("runs of identical lines fold to one line and a count; short runs and a final line break stay", () => {
    expect(foldRepeatedLines("0\r\n".repeat(10_000))).toBe("0\r\n...[the line above repeats 9999 more times]...\n");
    expect(foldRepeatedLines("a\na\nb\nb\nb\nc")).toBe("a\na\nb\n...[the line above repeats 2 more times]...\nc");
    expect(foldRepeatedLines("x\n\n\n\ny")).toBe("x\n\n...[the line above repeats 2 more times]...\ny");
  });

  test("within the limits nothing changes; over them, repeats fold before anything is cut", () => {
    const l = toolOutputLimits(32_768);
    expect(trimOutput("hello\nworld", l)).toEqual({ text: "hello\nworld", trimmed: false });
    const folded = trimOutput(`start\n${"0\r\n".repeat(10_000)}end`, l);
    expect(folded).toEqual({ text: "start\n0\r\n...[the line above repeats 9999 more times]...\nend", trimmed: true });
  });

  test("many lines: the first third and the last two thirds of the line limit around a count", () => {
    const text = Array.from({ length: 1_000 }, (_, i) => `line ${i + 1}`).join("\n");
    const { text: out } = trimOutput(text, { maxChars: 100_000, maxLines: 30 });
    expect(out.split("\n")).toEqual([
      ...Array.from({ length: 10 }, (_, i) => `line ${i + 1}`),
      "...[970 lines cut]...",
      ...Array.from({ length: 20 }, (_, i) => `line ${981 + i}`),
    ]);
  });

  test("few long lines: cut by characters as before", () => {
    const { text } = trimOutput(`${"H".repeat(10_000)}${"M".repeat(20_000)}${"T".repeat(20_000)}`, DEFAULT_OUTPUT_LIMITS);
    expect(text).toBe(`${"H".repeat(10_000)}\n...[20000 chars cut]...\n${"T".repeat(20_000)}`);
  });

  test("c17193b2's runaway output, 1.14M chars of `0\\r\\n`, reaches a 32k model as a few lines", () => {
    const raw = "0\r\n".repeat(380_000);
    const out = formatOutputForAgent(raw, LOG, undefined, toolOutputLimits(32_768));
    expect(out.split("\n").length).toBeLessThan(8);
    expect(out).toContain("repeats 379999 more times");
    expect(out).toContain(LOG);
    expect(estimateTextTokens(out)).toBeLessThan(100);
  });
});

describe("token estimates for dense output", () => {
  test("`0\\r\\n` lines cost about two tokens each, not three quarters", () => {
    // Measured on Strata (Qwen): the 10,010-line result cost ~19-20k tokens.
    const zeros = "0\r\n".repeat(10_187);
    expect(Math.ceil(zeros.length / 4)).toBe(7_641);
    expect(estimateTextTokens(zeros)).toBe(20_374);
  });

  test("ordinary code and prose stay near characters / 4", () => {
    const code = Array.from({ length: 50 }, (_, i) => `    def method_${i}(self, value: int) -> int:  # returns value`).join("\n");
    expect(estimateTextTokens(code)).toBeGreaterThanOrEqual(Math.ceil(code.length / 4));
    expect(estimateTextTokens(code)).toBeLessThan(Math.ceil(code.length / 4) * 1.06);
    const prose = "word ".repeat(2_000);
    expect(estimateTextTokens(prose)).toBe(Math.ceil(prose.length / 4));
    expect(estimateTextTokens("")).toBe(0);
  });

  test("tool results are estimated with it; other entries stay at characters / 4", () => {
    const result = { id: "r", parentId: null, timestamp: at(0), type: "tool_result", toolCallId: "c", toolName: "bash", content: "0\r\n".repeat(1_000) } as SessionLogEntry;
    expect(estimateEntryTokens(result)).toBe(2_000 + 12);
    const user = { id: "u", parentId: null, timestamp: at(0), type: "user", text: "0\r\n".repeat(1_000) } as SessionLogEntry;
    expect(estimateEntryTokens(user)).toBe(750 + 12);
  });
});

// ---------------------------------------------------------------------------
// The c17193b2 fixture: a 32k Strata window, a previous summary, a run of
// `sed -n` reads, then the runaway result as the newest exchange.
// ---------------------------------------------------------------------------

const MODEL: ModelInfo = {
  id: "qwen4-35b-a3b",
  provider: "strata",
  transport: "pi-ai",
  displayName: "Strata",
  agentAlias: "Strata",
  contextWindow: 32_768,
  maxOutputTokens: 32_000,
  supportsReasoning: true,
  defaultReasoning: "high",
  supportsPromptCache: true,
};
const THRESHOLD = autoCompactPolicy(MODEL, undefined, { openCodeReserve: true }).threshold;

/** The result c17193b2 logged at 05:42:29 (entry 72d5e237): 30,561 chars, 10,010 lines. */
function runawayResult(): string {
  const head = "0\r\n".repeat(3_334).slice(0, 10_000);
  const tail = "\r\n0".repeat(6_667).slice(-20_000);
  const yieldNote =
    "<note>\n Still running after 120s, so it moved to the background as `sh-74b84081`; its output so far is in `~/.tmp/c17193b2/sh-74b84081.log`.\n</note>";
  return `${head}\n...[1141532 chars cut]...\n${tail}\n\n${longToolResultNote(LOG)}\n\n${yieldNote}`;
}

/** What a Qwen-like tokenizer charges: two tokens a `0` line, otherwise 5% over characters / 4. */
function realTokens(text: string): number {
  const zeros = text.match(/^0\r?$/gm)?.length ?? 0;
  const rest = text.length - zeros * 3;
  return zeros * 2 + Math.ceil((1.05 * Math.max(0, rest)) / 4);
}

const FIXED = Math.ceil(buildMessagesFromLog([]).systemPrompt.length / 4) + Math.ceil(JSON.stringify(buildToolDefinitions()).length / 4);

/** The prompt the model is sent for `entries`, as a Qwen-like tokenizer counts it. */
function realPrompt(entries: SessionLogEntry[]): number {
  const { messages } = buildMessagesFromLog(entries);
  let n = FIXED;
  for (const m of messages) {
    n += realTokens(m.content) + 4;
    if (m.role === "assistant" && m.toolCalls) n += realTokens(JSON.stringify(m.toolCalls));
  }
  return n;
}

function fixture(): SessionLogEntry[] {
  const entries: SessionLogEntry[] = [
    { id: "u0", parentId: null, timestamp: at(0), type: "user", text: "Build MiniLang: lexer, Pratt parser, evaluator, CLI, 40 tests, then a VM." } as SessionLogEntry,
    { id: "old-a", parentId: null, timestamp: at(1), type: "assistant", agent: "Strata", model: "strata/qwen4-35b-a3b", text: "Started." },
    {
      id: "c-prev",
      parentId: null,
      timestamp: at(2),
      type: "compaction",
      summary: `# Session Checkpoint - MiniLang interpreter\n\n${"- decision or file note about the lexer, parser and evaluator\n".repeat(150)}`,
      compactedUpToId: "old-a",
      compactedCount: 2,
      trigger: "auto",
      source: "teacode",
      tokensBefore: 25_005,
      tokensAfter: 9_031,
    },
  ];
  const file = (i: number) =>
    `[exit 0]\n${Array.from({ length: 85 }, (_, k) => `    def helper_${i}_${k}(self, node) -> MiniValue:  # step ${k}`).join("\n")}`;
  let t = 10;
  for (let i = 0; i < 9; i++) {
    entries.push({
      id: `a${i}`,
      parentId: null,
      timestamp: at(t++),
      type: "assistant",
      agent: "Strata",
      model: "strata/qwen4-35b-a3b",
      text: "",
      toolCalls: [{ id: `c${i}`, name: "bash", arguments: { command: `sed -n '${i * 90},${i * 90 + 90}p' minilang/lexer.py`, title: "Read" } }],
    });
    entries.push({ id: `r${i}`, parentId: null, timestamp: at(t++), type: "tool_result", toolCallId: `c${i}`, toolName: "bash", content: file(i) });
  }
  entries.push({
    id: "a-run",
    parentId: null,
    timestamp: at(t++),
    type: "assistant",
    agent: "Strata",
    model: "strata/qwen4-35b-a3b",
    text: "",
    toolCalls: [{ id: "c-run", name: "bash", arguments: { command: `PYTHONPATH=. python - <<'PYEOF'\n${"print(evaluator.eval_source(src))\n".repeat(40)}PYEOF`, title: "Check bodies and error rendering" } }],
  });
  // Every reply measured as the server would have: the real prompt before it.
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.type !== "assistant" || i < 3) continue;
    e.usage = { inputTokens: realPrompt(entries.slice(0, i)), outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 };
  }
  entries.push({ id: "r-run", parentId: null, timestamp: at(t++), type: "tool_result", toolCallId: "c-run", toolName: "bash", content: runawayResult(), logPath: LOG });
  return entries;
}

function harness(entries: SessionLogEntry[], summaryChars = 11_000) {
  let clock = 0;
  const store = {
    loadMeta: async () => ({ id: "c17193b2" }),
    readLog: async () => entries,
    appendLog: async (_sid: string, entry: Record<string, unknown>) => {
      const saved = { ...entry, id: `saved-${++clock}`, parentId: entries[entries.length - 1]?.id ?? null, timestamp: new Date().toISOString() } as SessionLogEntry;
      entries.push(saved);
      return saved;
    },
  };
  const registry = {
    resendsThinking: () => false,
    openAICompat: { sizesReplies: () => true },
    async *stream() {
      yield { type: "text_delta", delta: `# Session Checkpoint - MiniLang\n${"- kept fact\n".repeat(Math.floor(summaryChars / 12))}` };
    },
  } as unknown as ModelRegistry;
  return new SessionCompactor({ store: store as never, registry, emit: () => {} });
}

describe("c17193b2: one compaction suffices", () => {
  test("the fixture is where the session was: over the threshold, the runaway result ~20k real tokens", () => {
    const entries = fixture();
    expect(realTokens(runawayResult())).toBeGreaterThan(19_000);
    // The old estimate (characters / 4) saw a third of it.
    expect(Math.ceil(runawayResult().length / 4)).toBeLessThan(8_000);
    expect(estimateEntryTokens(entries[entries.length - 1]!)).toBeGreaterThan(19_000);
    expect(currentContextSize(entries, false, false).tokens).toBeGreaterThan(THRESHOLD);
  });

  test("the planner keeps the newest exchange, its call and its result, and shortens the result", () => {
    const entries = fixture();
    const plan = planCompaction(entries, 32_768, {
      threshold: THRESHOLD,
      currentTokens: currentContextSize(entries, false, false).tokens,
      resendsThinking: false,
      keepRecentTokens: Math.floor(THRESHOLD / 4),
    });
    expect(plan.shouldCompact).toBe(true);
    expect(plan.entriesToKeep[0]!.type).toBe("assistant");
    expect(plan.entriesToKeep.slice(-2).map((e) => e.id)).toEqual(["a-run", "r-run"]);
    expect(Object.keys(plan.trimmed)).toEqual(["r-run"]);
  });

  test("after the compaction the estimate matches the real prompt, which is under the threshold; the next step does not compact", async () => {
    const entries = fixture();
    const compactor = harness(entries);
    expect(await compactor.autoCompact("c17193b2", MODEL)).toBe(true);
    const compaction = entries[entries.length - 1]!;
    expect(compaction.type).toBe("compaction");
    if (compaction.type !== "compaction") return;
    expect(compaction.trimmed?.["r-run"]).toBeDefined();

    // What the model gets: the call and its shortened result, paired.
    const { messages } = buildMessagesFromLog(entries);
    const call = messages.find((m) => m.role === "assistant" && m.toolCalls?.[0]?.id === "c-run");
    const result = messages.find((m) => m.role === "toolResult" && m.toolCallId === "c-run");
    expect(call).toBeDefined();
    expect(result!.content.length).toBeLessThan(2_000);
    expect(result!.content).toContain(LOG);

    const real = realPrompt(entries);
    expect(real).toBeLessThan(THRESHOLD - 8_000);
    // Not low: c17193b2 reported 14.1k for a 25.2k prompt.
    expect(compaction.tokensAfter!).toBeGreaterThan(real * 0.9);
    expect(compaction.tokensAfter!).toBeLessThan(real * 1.3);

    // The next step, measured, plus a small result: no second compaction.
    entries.push({
      id: "a-next",
      parentId: null,
      timestamp: at(200),
      type: "assistant",
      agent: "Strata",
      model: "strata/qwen4-35b-a3b",
      text: "",
      toolCalls: [{ id: "c-ps", name: "bash", arguments: { command: "tc ps | head -20" } }],
      usage: { inputTokens: real, outputTokens: 346, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 },
    });
    entries.push({ id: "r-ps", parentId: null, timestamp: at(201), type: "tool_result", toolCallId: "c-ps", toolName: "bash", content: "sh-74b84081  2m  background" });
    const count = entries.filter((e) => e.type === "compaction").length;
    expect(await compactor.autoCompact("c17193b2", MODEL)).toBe(false);
    expect(entries.filter((e) => e.type === "compaction").length).toBe(count);
  });

  test("the shortening stays through the next compaction while the result is kept", async () => {
    const entries = fixture();
    const compactor = harness(entries);
    await compactor.autoCompact("c17193b2", MODEL);
    const first = entries[entries.length - 1] as Extract<SessionLogEntry, { type: "compaction" }>;
    // A manual compaction now keeps the last exchange: the result must stay short.
    await compactor.compactNow({ sessionId: "c17193b2", model: MODEL, busy: false });
    const second = entries[entries.length - 1] as Extract<SessionLogEntry, { type: "compaction" }>;
    expect(second.id).not.toBe(first.id);
    const kept = activeContext(entries).entries.find((e) => e.id === "r-run");
    if (kept) {
      expect(second.trimmed?.["r-run"]).toEqual(first.trimmed!["r-run"]!);
      expect(kept.type === "tool_result" && kept.content.length).toBeLessThan(2_000);
    }
  });
});

describe("the post-compaction estimate", () => {
  test("measured over estimated: how far the last measurement ran over chars / 4 (1..2)", () => {
    const entries = fixture();
    const ratio = measuredOverEstimate(entries, FIXED, false);
    expect(ratio).toBeGreaterThanOrEqual(1);
    expect(ratio).toBeLessThan(1.1);
    // A server that counts twice the estimate: capped at 2.
    const doubled = entries.map((e) =>
      e.type === "assistant" && e.usage ? ({ ...e, usage: { ...e.usage, inputTokens: e.usage.inputTokens * 3 } } as SessionLogEntry) : e,
    );
    expect(measuredOverEstimate(doubled, FIXED, false)).toBe(2);
    // Nothing measured since the last compaction: 1.
    expect(measuredOverEstimate(entries.slice(0, 3), FIXED, false)).toBe(1);
  });

  test("the kept part is scaled up by it", async () => {
    const entries = fixture().filter((e) => e.id !== "r-run" && e.id !== "a-run");
    // The server measured 1.6× the estimate for this conversation (dense tokenizer).
    for (const e of entries) if (e.type === "assistant" && e.usage) e.usage.inputTokens = Math.round(e.usage.inputTokens * 1.6);
    entries.push({ id: "big", parentId: null, timestamp: at(150), type: "user", text: "x ".repeat(20_000) } as SessionLogEntry);
    const compactor = harness(entries, 2_000);
    expect(await compactor.compactNow({ sessionId: "c17193b2", model: MODEL, busy: false })).toMatchObject({ compactedEntries: expect.any(Number) });
    const c = entries[entries.length - 1] as Extract<SessionLogEntry, { type: "compaction" }>;
    const plain = currentContextSize([...entries.slice(0, -1), { ...c, tokensAfter: undefined }], false, false).tokens;
    expect(c.tokensAfter!).toBeGreaterThan(plain);
  });
});

describe("compacting again right after a compaction that freed almost nothing", () => {
  const prev = (secondsAgo: number, tokensBefore = 29_656): SessionLogEntry => ({
    id: "c1",
    parentId: null,
    timestamp: new Date(Date.now() - secondsAgo * 1000).toISOString(),
    type: "compaction",
    summary: "s",
    compactedUpToId: "x",
    compactedCount: 32,
    trigger: "auto",
    source: "teacode",
    tokensBefore,
    tokensAfter: 14_094,
  });

  test("detected: within a minute, and the context still at three quarters of what it was", () => {
    // c17193b2 05:42:41 → 05:43:00: 29,656 then 25,608.
    expect(freedAlmostNothing([prev(19)], 25_608)).toBe(true);
    expect(freedAlmostNothing([prev(19)], 12_000)).toBe(false);
    expect(freedAlmostNothing([prev(90)], 25_608)).toBe(false);
    expect(freedAlmostNothing([], 25_608)).toBe(false);
    expect(freedAlmostNothing([{ ...prev(5), source: "vendor" } as SessionLogEntry], 25_608)).toBe(false);
  });

  test("it escalates: less is kept verbatim and kept results are shortened harder", async () => {
    // Right after a compaction that kept a run of big reads: still over the threshold.
    const big = (i: number) => `[exit 0]\n${Array.from({ length: 300 }, (_, k) => `    line ${i} ${k} of a long source file here`).join("\n")}`;
    const build = (secondsAgo: number): SessionLogEntry[] => {
      const entries: SessionLogEntry[] = [{ id: "u0", parentId: null, timestamp: at(0), type: "user", text: "go" } as SessionLogEntry];
      for (let i = 0; i < 6; i++) {
        entries.push({ id: `a${i}`, parentId: null, timestamp: at(1 + i * 2), type: "assistant", agent: "S", model: "strata/q", text: "", toolCalls: [{ id: `c${i}`, name: "bash", arguments: { command: `cat f${i}` } }] });
        entries.push({ id: `r${i}`, parentId: null, timestamp: at(2 + i * 2), type: "tool_result", toolCallId: `c${i}`, toolName: "bash", content: big(i) });
      }
      entries.push({ ...(prev(secondsAgo, 29_000) as object), compactedUpToId: "u0", summary: "# Checkpoint\n- facts" } as SessionLogEntry);
      entries.push({ id: "a6", parentId: null, timestamp: at(20), type: "assistant", agent: "S", model: "strata/q", text: "", toolCalls: [{ id: "c6", name: "bash", arguments: { command: "cat f6" } }] });
      entries.push({ id: "r6", parentId: null, timestamp: at(21), type: "tool_result", toolCallId: "c6", toolName: "bash", content: big(6) });
      expect(currentContextSize(entries, false, false).tokens).toBeGreaterThan(THRESHOLD - 3_000);
      return entries;
    };
    const keptAfter = async (secondsAgo: number) => {
      const entries = build(secondsAgo);
      expect(await harness(entries, 1_000).autoCompact("c17193b2", MODEL)).toBe(true);
      const c = entries[entries.length - 1] as Extract<SessionLogEntry, { type: "compaction" }>;
      return { kept: activeContext(entries).entries.length, tokensAfter: c.tokensAfter!, trimmed: c.trimmed };
    };
    const normal = await keptAfter(300);
    const escalated = await keptAfter(10);
    expect(escalated.kept).toBeLessThanOrEqual(normal.kept);
    expect(escalated.tokensAfter).toBeLessThan(normal.tokensAfter);
    expect(escalated.tokensAfter).toBeLessThan(THRESHOLD / 2);
    const [limits] = Object.values(escalated.trimmed ?? {});
    if (limits) expect(limits.maxChars).toBeLessThanOrEqual(limitsForTokens(THRESHOLD / 16).maxChars);
  });

  test("with nothing left to fold, a huge kept result is still shortened (the summary stays)", async () => {
    const entries: SessionLogEntry[] = [
      { id: "u0", parentId: null, timestamp: at(0), type: "user", text: "go" } as SessionLogEntry,
      { id: "c0", parentId: null, timestamp: at(1), type: "compaction", summary: "# Checkpoint\n- facts", compactedUpToId: "u0", compactedCount: 1, trigger: "auto", source: "teacode", tokensBefore: 25_000, tokensAfter: 3_000 },
      { id: "a0", parentId: null, timestamp: at(2), type: "assistant", agent: "S", model: "strata/q", text: "", toolCalls: [{ id: "c-run", name: "bash", arguments: { command: "python t.py" } }] },
      { id: "r0", parentId: null, timestamp: at(3), type: "tool_result", toolCallId: "c-run", toolName: "bash", content: runawayResult(), logPath: LOG },
      {
        id: "a1",
        parentId: null,
        timestamp: at(4),
        type: "assistant",
        agent: "S",
        model: "strata/q",
        text: "",
        toolCalls: [{ id: "c-ps", name: "bash", arguments: { command: "tc ps" } }],
        usage: { inputTokens: 26_000, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 },
      },
      { id: "r1", parentId: null, timestamp: at(5), type: "tool_result", toolCallId: "c-ps", toolName: "bash", content: "nothing" },
    ];
    const plan = planCompaction(entries, 32_768, {
      threshold: THRESHOLD,
      currentTokens: currentContextSize(entries, false, false).tokens,
      resendsThinking: false,
      keepRecentTokens: Math.floor(THRESHOLD / 4),
    });
    expect(plan.shouldCompact).toBe(true);
    expect(plan.entriesToCompact.map((e) => e.id)).toEqual(["c0"]);
    expect(Object.keys(plan.trimmed)).toEqual(["r0"]);

    expect(await harness(entries).autoCompact("s", MODEL)).toBe(true);
    const c = entries[entries.length - 1] as Extract<SessionLogEntry, { type: "compaction" }>;
    expect(c.summary).toBe("# Checkpoint\n- facts");
    expect(c.compactedUpToId).toBe("u0");
    expect(activeContext(entries).entries.map((e) => e.id)).toEqual(["a0", "r0", "a1", "r1"]);
    expect(c.tokensAfter!).toBeLessThan(THRESHOLD / 2);
  });
});
