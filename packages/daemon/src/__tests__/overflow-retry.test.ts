// A provider that says the prompt didn't fit (Ollama truncating at its own,
// smaller num_ctx, then failing in the chat template) gets one compact-and-retry
// instead of ending the turn.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { isContextOverflowError } from "../context/overflow-error.ts";

const model: ModelInfo = {
  id: "m",
  provider: "fake",
  transport: "pi-ai",
  displayName: "Fake",
  agentAlias: "Fake",
  contextWindow: 100_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

const OLLAMA_ERROR =
  "500: {\"error\":{\"message\":\"Jinja Exception: No user query found in messages.\",\"type\":\"api_error\"}}";

/** Two tool steps, then `failures` overflow errors in a row, then a normal reply. Summaries (no tools) always work. */
class OverflowingAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  summaries = 0;
  private steps = 0;
  private failed = 0;
  constructor(private readonly failures: number, private readonly message = OLLAMA_ERROR) {}
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    if (req.tools.length === 0) {
      this.summaries++;
      yield { type: "text_delta", delta: "## Summary\n- the user asked for a long task" };
      yield { type: "done", stopReason: "stop" };
      return;
    }
    const step = this.steps++;
    if (step < 2) {
      yield { type: "tool_call_done", id: `c${step}`, name: "bash", arguments: { command: "echo hi", title: "Step" } };
      yield { type: "done", stopReason: "toolUse" };
    } else if (this.failed < this.failures) {
      this.failed++;
      yield { type: "error", message: this.message };
    } else {
      yield { type: "text_delta", delta: "Recovered." };
      yield { type: "done", stopReason: "stop" };
    }
  }
}

describe("provider errors that mean the prompt didn't fit", () => {
  test("recognised", () => {
    for (const m of [
      OLLAMA_ERROR,
      "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens",
      "Error code: 400 - {'code': 'context_length_exceeded'}",
      "prompt is too long: 215000 tokens > 200000 maximum",
      "Input length and `max_tokens` exceed context limit: 7000 + 4096 > 8192",
      "request exceeds the available context size",
    ]) {
      expect(isContextOverflowError(m)).toBe(true);
    }
    for (const m of ["401: invalid api key", "429 rate limit reached", "connection refused", "", undefined]) {
      expect(isContextOverflowError(m)).toBe(false);
    }
  });
});

describe("compact and retry on a context overflow", () => {
  let root: string;
  let store: SessionStore;
  let engine: SessionEngine | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-overflow-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  });
  afterEach(async () => {
    await engine?.shutdown();
    engine = undefined;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  async function run(adapter: ModelProviderAdapter) {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[model.provider, adapter]]) });
    registry.registerModels([model]);
    engine = new SessionEngine({ store, registry });
    const s = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: s.id, text: "@Fake do the long task" });
    return store.readLog(s.id);
  }
  const turnErrors = (log: Awaited<ReturnType<typeof run>>) =>
    log.flatMap((e) => (e.type === "turn" && e.error ? [e.error] : []));

  test("the turn compacts once and carries on", async () => {
    const adapter = new OverflowingAdapter(1);
    const log = await run(adapter);
    expect(turnErrors(log)).toEqual([]);
    expect(adapter.summaries).toBe(1);
    expect(log.filter((e) => e.type === "compaction").length).toBe(1);
    const last = log.filter((e) => e.type === "assistant").at(-1);
    expect(last && last.type === "assistant" && last.text).toBe("Recovered.");
    // The failed step left nothing in the log: no empty assistant entry before the compaction.
    const at = log.findIndex((e) => e.type === "compaction");
    const before = log.slice(0, at).filter((e) => e.type === "assistant");
    expect(before.every((e) => e.type === "assistant" && (e.toolCalls?.length ?? 0) > 0)).toBe(true);
  });

  test("only once per turn: a second overflow ends the turn with the error", async () => {
    const adapter = new OverflowingAdapter(5);
    const log = await run(adapter);
    expect(adapter.summaries).toBe(1);
    expect(turnErrors(log)).toEqual([OLLAMA_ERROR]);
  });

  test("an unrelated error is not retried", async () => {
    const adapter = new OverflowingAdapter(1, "401: invalid api key");
    const log = await run(adapter);
    expect(adapter.summaries).toBe(0);
    expect(log.some((e) => e.type === "compaction")).toBe(false);
    expect(turnErrors(log)).toEqual(["401: invalid api key"]);
  });
});
