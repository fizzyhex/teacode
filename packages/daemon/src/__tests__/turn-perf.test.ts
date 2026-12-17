import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import type { Server } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEvent, ModelInfo } from "@teacode/protocol";
import { backfillTurnPerf, MIN_MS, TurnPerfMeter } from "../engine/turn-perf.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { OpenAICompatDiscovery } from "../models/openai-compat.ts";
import { PiAiProviderAdapter } from "../models/pi-provider.ts";
import { ModelRegistry } from "../models/registry.ts";
import { parseServerTimings } from "../models/server-timings.ts";
import type { StreamChunk } from "../models/types.ts";
import { SessionStore, type SessionLogEntry } from "../storage/session-store.ts";

const usage = (over: Partial<Extract<StreamChunk, { type: "usage" }>> = {}, out = 100): StreamChunk => ({
  type: "usage",
  cacheStats: { inputTokens: 50, outputTokens: out, cacheReadTokens: 200, cacheWriteTokens: 0, cacheHitRate: 0.8 },
  ...over,
});

describe("parseServerTimings", () => {
  test("llama.cpp / Strata timings, drafts included", () => {
    const t = parseServerTimings({
      choices: [],
      timings: {
        cache_n: 16,
        prompt_n: 4,
        prompt_ms: 2.5,
        prompt_per_second: 1600,
        predicted_n: 512,
        predicted_ms: 2048,
        predicted_per_second: 250,
        draft_n: 400,
        draft_n_accepted: 240,
      },
    });
    expect(t).toEqual({
      promptTokens: 4,
      promptMs: 2.5,
      promptPerSecond: 1600,
      predictedTokens: 512,
      predictedMs: 2048,
      predictedPerSecond: 250,
      draftTokens: 400,
      draftAccepted: 240,
    });
  });

  test("Ollama's last chunk: durations in nanoseconds", () => {
    const t = parseServerTimings({ done: true, prompt_eval_count: 1000, prompt_eval_duration: 500e6, eval_count: 300, eval_duration: 3e9 });
    expect(t).toEqual({ promptTokens: 1000, promptMs: 500, promptPerSecond: 2000, predictedTokens: 300, predictedMs: 3000, predictedPerSecond: 100 });
  });

  test("anything else: nothing", () => {
    expect(parseServerTimings({ choices: [{ delta: { content: "x" } }] })).toBeUndefined();
    expect(parseServerTimings({ done: false, eval_count: 3 })).toBeUndefined();
    expect(parseServerTimings(null)).toBeUndefined();
    expect(parseServerTimings({ timings: { predicted_n: "x" } })).toBeUndefined();
  });
});

describe("TurnPerfMeter", () => {
  test("server figures win, summed over steps as tokens over time", () => {
    const m = new TurnPerfMeter({ measureSpeed: true });
    m.beginStep(1000);
    m.chunk({ type: "text_delta", delta: "a" }, 1300);
    m.chunk({ type: "tool_call_done", id: "c1", name: "bash", arguments: {} }, 1400);
    m.chunk(usage({ timings: { predictedTokens: 100, predictedMs: 500, promptTokens: 1000, promptMs: 400, draftTokens: 50, draftAccepted: 30 } }), 1500);
    m.endStep();
    m.beginStep(2000);
    m.chunk({ type: "text_delta", delta: "b" }, 2100);
    m.chunk(usage({ timings: { predictedTokens: 300, predictedMs: 1500, draftTokens: 50, draftAccepted: 40 } }, 300), 3600);
    const p = m.result()!;
    expect(p.steps).toBe(2);
    expect(p.toolCalls).toBe(1);
    expect(p.decodeTps).toBe(200); // 400 tokens / 2 s
    expect(p.decodeSource).toBe("server");
    expect(p.ttftMs).toBe(300);
    expect(p.prefillTps).toBe(2500);
    expect(p.draftTokens).toBe(100);
    expect(p.draftAccepted).toBe(70);
    expect(p.outputTokens).toBe(400);
    expect(p.promptTokens).toBe(250);
    expect(p.costUsd).toBeUndefined();
  });

  test("without server figures: tokens after the first over first-to-last token time", () => {
    const m = new TurnPerfMeter({ measureSpeed: true });
    m.beginStep(0);
    m.chunk({ type: "thinking_delta", delta: "x" }, 200);
    m.chunk({ type: "text_delta", delta: "y" }, 1200);
    m.chunk(usage({ costUsd: 0.0123 }, 101), 1250);
    const p = m.result()!;
    expect(p.decodeTps).toBe(100); // 100 tokens / 1 s
    expect(p.decodeSource).toBe("client");
    expect(p.costUsd).toBe(0.0123);
  });

  test("a step too short to time gives no speed", () => {
    const m = new TurnPerfMeter({ measureSpeed: true });
    m.beginStep(0);
    m.chunk({ type: "text_delta", delta: "y" }, 10);
    m.chunk({ type: "text_delta", delta: "y" }, 10 + MIN_MS - 1);
    m.chunk(usage({}, 50));
    expect(m.result()!.decodeTps).toBeUndefined();
  });

  test("vendor agents: tool calls and tokens, never a speed", () => {
    const m = new TurnPerfMeter({ measureSpeed: false });
    m.beginStep(0);
    m.chunk({ type: "text_delta", delta: "y" }, 100);
    const ext = { type: "external_tool_update", id: "t1", name: "Bash", title: "ls", status: "running" } as const;
    m.chunk(ext, 200);
    m.chunk({ ...ext, status: "completed" }, 300);
    m.chunk({ type: "text_delta", delta: "z" }, 5000);
    m.chunk(usage({}, 500), 5100);
    const p = m.result()!;
    expect(p.toolCalls).toBe(1);
    expect(p.decodeTps).toBeUndefined();
    expect(p.ttftMs).toBeUndefined();
  });

  test("a turn that never reached a model has no figures", () => {
    const m = new TurnPerfMeter({ measureSpeed: true });
    m.beginStep(0);
    m.chunk({ type: "error", message: "refused" });
    expect(m.result()).toBeUndefined();
  });
});

describe("backfillTurnPerf", () => {
  const base = { id: "x", parentId: null, timestamp: "2026-01-01T00:00:00Z" };
  const cache = (out: number) => ({ inputTokens: 10, outputTokens: out, cacheReadTokens: 90, cacheWriteTokens: 0, cacheHitRate: 0.9 });

  test("older turns get their model, calls, tool calls and tokens from the log", () => {
    const entries: SessionLogEntry[] = [
      { ...base, type: "user", text: "hi", mentions: [] },
      { ...base, type: "assistant", agent: "A", model: "p/m", text: "", toolCalls: [{ id: "c1", name: "bash", arguments: {} }], usage: cache(5) },
      { ...base, type: "tool_result", toolCallId: "c1", toolName: "bash", content: "ok" },
      { ...base, type: "assistant", agent: "A", model: "p/m", text: "done", usage: cache(7) },
      { ...base, type: "turn", turnId: "t1", startedAt: "a", finishedAt: "b", durationMs: 5 },
      { ...base, type: "assistant", agent: "C", model: "claude-code/opus", text: "x" },
      { ...base, type: "tool_state", tool: { id: "v1", sessionId: "s", tool: "Bash", title: "ls", status: "completed", startedAt: "a" } },
      { ...base, type: "tool_state", tool: { id: "v1", sessionId: "s", tool: "Bash", title: "ls", status: "completed", startedAt: "a" } },
      { ...base, type: "turn", turnId: "t2", startedAt: "c", finishedAt: "d", durationMs: 5 },
      { ...base, type: "turn", turnId: "t3", startedAt: "e", finishedAt: "f", durationMs: 5 },
    ];
    const out = backfillTurnPerf(entries);
    expect(out.get("t1")).toEqual({
      model: "p/m",
      perf: { steps: 2, toolCalls: 1, inputTokens: 20, outputTokens: 12, cacheReadTokens: 180, cacheWriteTokens: 0, promptTokens: 100 },
    });
    expect(out.get("t2")?.model).toBe("claude-code/opus");
    expect(out.get("t2")?.perf?.toolCalls).toBe(1);
    expect(out.has("t3")).toBe(false); // a turn with no reply: nothing to say
  });
});

// End to end: a llama-server-style endpoint that reports usage and `timings`.
describe("a turn on a local server", () => {
  let root: string;
  const servers: Server<undefined>[] = [];
  const engines: SessionEngine[] = [];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-turn-perf-"));
  });
  afterEach(async () => {
    for (const e of engines.splice(0)) await e.shutdown();
    for (const s of servers.splice(0)) s.stop(true);
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  function fakeServer(id: string): Server<undefined> {
    return Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/models") return Response.json({ object: "list", data: [{ id, object: "model", max_model_len: 32_768 }] });
        if (url.pathname === "/v1/chat/completions") {
          const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: object = {}) =>
            `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: id, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
          return new Response(
            [
              chunk({ role: "assistant", content: "Hello" }),
              chunk({ content: " there." }),
              chunk({}, "stop", {
                usage: { prompt_tokens: 120, completion_tokens: 64, total_tokens: 184, prompt_tokens_details: { cached_tokens: 100 } },
                timings: { prompt_n: 20, prompt_ms: 10, prompt_per_second: 2000, predicted_n: 64, predicted_ms: 256, predicted_per_second: 250, draft_n: 40, draft_n_accepted: 30 },
              }),
              "data: [DONE]\n\n",
            ].join(""),
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
  }

  test("turn.finished and the session's turns carry the model and its figures", async () => {
    const id = "fake-local";
    const server = fakeServer(id);
    servers.push(server);
    const pi = new PiAiProviderAdapter(createModels());
    const discovery = new OpenAICompatDiscovery(pi.models, { probeLocal: false, timeoutMs: 1_000 });
    const registry = new ModelRegistry({ enableAgyProbe: false, enableNativeProviders: false, piAdapter: pi, openAICompat: discovery });
    await registry.detect();
    await registry.setOpenAICompatEndpoints([{ id: "fakelocal", name: "fakelocal", baseUrl: `http://127.0.0.1:${server.port}/v1` }]);
    const model = registry.list().find((m: ModelInfo) => m.provider === "fakelocal" && m.id === id)!;
    expect(model).toBeDefined();

    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    const engine = new SessionEngine({ store, registry });
    engines.push(engine);
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));
    const sessionId = (await engine.createSession({ cwd: root })).id;
    await engine.sendMessage({ sessionId, text: `@${model.agentAlias} hi` });

    const finished = events.find((e) => e.type === "turn.finished");
    expect(finished?.type).toBe("turn.finished");
    if (finished?.type !== "turn.finished") return;
    expect(finished.error).toBeUndefined();
    expect(finished.model).toBe(`fakelocal/${id}`);
    expect(finished.perf).toMatchObject({
      steps: 1,
      toolCalls: 0,
      outputTokens: 64,
      decodeTps: 250,
      decodeSource: "server",
      prefillTps: 2000,
      draftTokens: 40,
      draftAccepted: 30,
    });
    expect(finished.perf?.costUsd).toBeUndefined();

    // A reopened session shows the same, from the log.
    const detail = (await engine.getSession(sessionId))!;
    expect(detail.turns.at(-1)?.model).toBe(`fakelocal/${id}`);
    expect(detail.turns.at(-1)?.perf).toEqual(finished.perf);
  });
});
