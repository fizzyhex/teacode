import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { currentContextSize } from "../context/context-usage.ts";
import { buildMessagesFromLog } from "../context/prompt-builder.ts";
import { TurnPerfMeter } from "../engine/turn-perf.ts";
import { CodexAppServerAdapter, codexModelsFromRows } from "../models/native/codex.ts";
import { codexTokens, CodexTurnUsage } from "../models/native/codex-usage.ts";
import { NativeSessionBindings } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import type { StreamChunk } from "../models/types.ts";
import { getProviderSpec } from "../providers/catalog.ts";
import type { SessionLogEntry } from "../storage/session-store.ts";

/** A `TokenUsageBreakdown` as Codex sends it: input holds the cached and written ones, output the reasoning ones. */
const b = (input: number, cached: number, output: number, reasoning = 0, written = 0) => ({
  totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: written, outputTokens: output, reasoningOutputTokens: reasoning,
});
const spent = (events: Array<{ last?: unknown; total?: unknown }>, before?: ReturnType<typeof b>) => {
  const u = new CodexTurnUsage(before ? codexTokens(before)! : undefined);
  for (const e of events) u.add(e);
  return u.spent;
};

describe("a Codex turn's tokens", () => {
  const call1 = { last: b(100, 60, 10, 4), total: b(1100, 660, 110, 44) };
  const call2 = { last: b(150, 100, 20, 5), total: b(1250, 760, 130, 49) };

  test("taken apart, no token is in two counts", () => {
    expect(codexTokens(b(100, 60, 10, 4, 30))).toEqual({ input: 10, cached: 60, written: 30, output: 10, reasoning: 4 });
    expect(codexTokens({})).toBeNull();
    expect(codexTokens(null)).toBeNull();
  });

  test("are every call's, not the last one's, and a repeat adds nothing", () => {
    const both = { input: 90, cached: 160, written: 0, output: 30, reasoning: 9 };
    expect(spent([call1, call2])).toEqual(both);
    expect(spent([call1, call1, call2, call2, call2])).toEqual(both);
    expect(spent([])).toBeUndefined();
  });

  test("start from the thread's total as known: Codex repeats the last call as the next turn starts", () => {
    expect(spent([call1, call2], call1.total)).toEqual({ input: 50, cached: 100, written: 0, output: 20, reasoning: 5 });
    expect(spent([call1], call1.total)).toBeUndefined();
    // Someone else used the thread since: theirs isn't this turn's.
    expect(spent([call2], b(500, 300, 50, 20))).toEqual({ input: 50, cached: 100, written: 0, output: 20, reasoning: 5 });
  });

  test("a resumed thread's last figures, told late, are where the turn starts, once", () => {
    const resumed = new CodexTurnUsage();
    expect(resumed.startFrom(codexTokens(call1.total)!)).toBe(true);
    expect(resumed.startFrom(codexTokens(call2.total)!)).toBe(false);
    resumed.add(call2);
    expect(resumed.spent?.output).toBe(20);
    expect(new CodexTurnUsage(codexTokens(call1.total)!).startFrom(codexTokens(call2.total)!)).toBe(false);
  });

  test("a compaction's estimate of the context is no call", () => {
    const estimate = { last: { ...b(0, 0, 0), totalTokens: 24_000 }, total: call1.total };
    expect(spent([estimate, call2])).toEqual({ input: 50, cached: 100, written: 0, output: 20, reasoning: 5 });
    expect(spent([call1, estimate, call2])?.output).toBe(30);
  });

  test("a total that drops starts over without losing or repeating what was counted", () => {
    const anew = { last: b(40, 0, 5), total: b(40, 0, 5) };
    const next = { last: b(50, 40, 6), total: b(90, 40, 11) };
    expect(spent([call1, call2, anew, next])).toEqual({ input: 90 + 50, cached: 160 + 40, written: 0, output: 30 + 11, reasoning: 9 });
    // Dropped between turns.
    expect(spent([anew, next], call2.total)).toEqual({ input: 50, cached: 40, written: 0, output: 11, reasoning: 0 });
  });

  test("without totals, each different `last` is a call", () => {
    expect(spent([{ last: call1.last }, { last: call1.last }, { last: call2.last }])?.output).toBe(30);
    // One that comes later covers them.
    expect(spent([call1, { last: call2.last }, call2])?.output).toBe(30);
  });
});

describe("through the app-server", () => {
  const tmp = mkdtempSync(join(tmpdir(), "teacode-codex-usage-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const spec = getProviderSpec("codex")!;

  function launcher(): string {
    const fixture = resolve(import.meta.dir, "fixtures/mock-codex-app-server.ts");
    const win = process.platform === "win32";
    const path = join(tmp, win ? "mock-codex.cmd" : "mock-codex");
    writeFileSync(path, win ? `@"${process.execPath}" "${fixture}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
    if (!win) chmodSync(path, 0o755);
    return path;
  }

  test("a turn reports all of its calls, and the context as the last one left it", async () => {
    const bin = launcher();
    const adapter = new CodexAppServerAdapter(spec, { binaryFor: () => bin }, new PermissionBroker(), new NativeSessionBindings(join(tmp, "bindings.json")));
    const turn = async (events: unknown[]) => {
      const chunks: StreamChunk[] = [];
      for await (const c of adapter.stream({
        sessionKey: "k", sessionId: "s", systemPrompt: "", tools: [], reasoning: "medium", cwd: tmp,
        model: { ...codexModelsFromRows(spec, [{ id: "default", displayName: "Default" }])[0]!, id: "default", supportsReasoning: false },
        messages: [{ role: "user", content: `USAGE ${JSON.stringify(events)} END` }],
      })) chunks.push(c);
      return chunks.find((c) => c.type === "usage")!;
    };
    try {
      const first = [{ last: b(100, 60, 10, 4), total: b(100, 60, 10, 4) }, { last: b(150, 100, 20, 5, 10), total: b(250, 160, 30, 9, 10) }];
      expect(await turn(first)).toMatchObject({
        cacheStats: { inputTokens: 80, cacheReadTokens: 160, cacheWriteTokens: 10, outputTokens: 30, reasoningTokens: 9, cacheHitRate: 0.64, wholeTurn: true },
        contextTokens: 170,
        contextWindow: 258_400,
      });
      // The next turn: the last figures come again, also marked as the earlier turn's, then its own call.
      const again = first[1]!;
      expect(await turn([{ ...again, turnId: "turn-earlier" }, again, { last: b(200, 150, 7), total: b(450, 310, 37, 9, 10) }])).toMatchObject({
        cacheStats: { inputTokens: 50, cacheReadTokens: 150, cacheWriteTokens: 0, outputTokens: 7, wholeTurn: true },
        contextTokens: 207,
      });
      // Nothing heard: no figures, and nothing says they are whole.
      const silent = await turn([]);
      expect(silent).toMatchObject({ cacheStats: { inputTokens: 0, outputTokens: 0, cacheHitRate: 0 } });
      expect((silent as { cacheStats: object }).cacheStats).not.toHaveProperty("wholeTurn");
    } finally {
      adapter.shutdown();
    }
  }, 30_000);
});

describe("a whole turn's tokens are no call's size", () => {
  const usage = { inputTokens: 90_000, outputTokens: 5_000, cacheReadTokens: 900_000, cacheWriteTokens: 0, cacheHitRate: 0.9, wholeTurn: true };

  test("not in the turn's figures, which keep the mark", () => {
    const m = new TurnPerfMeter({ measureSpeed: false });
    m.beginStep(0);
    m.chunk({ type: "text_delta", delta: "x" }, 1);
    m.chunk({ type: "usage", cacheStats: usage }, 2);
    const perf = m.result()!;
    expect(perf).toMatchObject({ inputTokens: 90_000, cacheReadTokens: 900_000, wholeTurn: true });
    expect(perf.promptTokens).toBeUndefined();
  });

  test("not in the context's size, whatever model carries the session on", () => {
    const base = { id: "a", parentId: null, timestamp: "2026-12-22T00:00:00Z" };
    const entries: SessionLogEntry[] = [
      { ...base, id: "u", type: "user", text: "hi", mentions: [] },
      { ...base, type: "assistant", agent: "Codex", model: "codex/x", text: "done", usage },
    ];
    expect(currentContextSize(entries, false)).toMatchObject({ source: "estimate" });
    expect(currentContextSize(entries, false).tokens).toBeLessThan(1_000);
    expect(currentContextSize(entries, true).tokens).toBeLessThan(1_000);
    const reply = buildMessagesFromLog(entries).messages.find((m) => m.role === "assistant");
    expect(reply).toBeDefined();
    expect(reply).not.toHaveProperty("usage");
  });
});
