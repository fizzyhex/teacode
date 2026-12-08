import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEvent, ModelInfo, SectionAuthor } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { sleep } from "./support/rpc-client.ts";

// Every reply a turn streams lands as a section, however the turn ends: text
// said alongside tool calls, and text cut off by a stop. Logs from daemons that
// dropped the former still show it.

const MODEL: ModelInfo = {
  id: "qwen-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Qwen Test",
  agentAlias: "Ollama",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};
const BY_QWEN: SectionAuthor = { agent: "Ollama", provider: "mock", model: "qwen-test", label: "Qwen Test" };

type Step = (req: StreamRequest, signal: AbortSignal | undefined) => AsyncIterable<StreamChunk>;

class StepAdapter implements ModelProviderAdapter {
  constructor(private readonly steps: Step[]) {}
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const step = this.steps.shift();
    if (!step) {
      yield { type: "done", stopReason: "stop" };
      return;
    }
    yield* step(req, req.signal);
  }
}

/** Resolves once the signal aborts (a stopped turn). */
const aborted = (signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    if (!signal || signal.aborted) return resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });

let root: string;
let store: SessionStore;
const engines: SessionEngine[] = [];

function makeEngine(steps: Step[]): { engine: SessionEngine; events: DaemonEvent[] } {
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", new StepAdapter(steps)]]) });
  registry.registerModels([MODEL]);
  const engine = new SessionEngine({ store, registry });
  engines.push(engine);
  const events: DaemonEvent[] = [];
  engine.onEvent((e) => events.push(e));
  return { engine, events };
}

async function until(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** Every streamed section got its section.updated, and before the turn ended. */
function expectAllSettled(events: DaemonEvent[]): void {
  const finished = events.findIndex((e) => e.type === "turn.finished");
  expect(finished).toBeGreaterThan(-1);
  const streamed = new Set(events.flatMap((e) => (e.type === "section.delta" ? [e.sectionId] : [])));
  const settled = new Set(
    events.slice(0, finished).flatMap((e) => (e.type === "section.updated" ? [e.section.id] : [])),
  );
  for (const id of streamed) expect(settled.has(id)).toBe(true);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-step-replies-"));
});

afterEach(async () => {
  for (const e of engines.splice(0)) await e.shutdown();
  await sleep(20);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("step replies", () => {
  test("text said with tool calls lands as an authored section, and streams with its author", async () => {
    const { engine, events } = makeEngine([
      async function* () {
        yield { type: "text_delta", delta: "Let me look " };
        yield { type: "text_delta", delta: "first:" };
        yield { type: "tool_call_done", id: "c1", name: "nope", arguments: {} };
        yield { type: "done", stopReason: "toolUse" };
      },
      async function* () {
        yield { type: "text_delta", delta: "Done." };
        yield { type: "done", stopReason: "stop" };
      },
    ]);
    const sessionId = (await engine.createSession({ cwd: root })).id;
    await engine.sendMessage({ sessionId, text: "@Ollama go" });

    const detail = (await engine.getSession(sessionId))!;
    expect(detail.sections.map((s) => [s.content, s.author])).toEqual([
      ["Let me look first:", BY_QWEN],
      ["Done.", BY_QWEN],
    ]);
    expect(detail.sections.every((s) => s.path.length > 0)).toBe(true);
    expectAllSettled(events);
    const deltas = events.filter((e) => e.type === "section.delta");
    expect(deltas.every((e) => e.type === "section.delta" && e.author?.label === "Qwen Test")).toBe(true);

    // The log ties the text to its section, and no note splits a tool call from its result.
    const log = await store.readLog(sessionId);
    const first = log.find((e) => e.type === "assistant" && e.toolCalls?.length);
    expect(first?.type === "assistant" && first.sectionId).toBe(detail.sections[0]!.id);
    const firstIx = log.indexOf(first!);
    expect(log[firstIx + 1]?.type).toBe("tool_result");
  });

  test("a stop mid-reply keeps the text already shown", async () => {
    const { engine, events } = makeEngine([
      async function* (_req, signal) {
        yield { type: "text_delta", delta: "Halfway through" };
        await aborted(signal);
      },
    ]);
    const sessionId = (await engine.createSession({ cwd: root })).id;
    const sent = engine.sendMessage({ sessionId, text: "@Ollama go" });
    await until(() => events.some((e) => e.type === "section.delta"), "the first delta");
    engine.stopSession(sessionId);
    await sent;
    await until(() => events.some((e) => e.type === "turn.finished"), "the turn to end");

    const finished = events.find((e) => e.type === "turn.finished");
    expect(finished?.type === "turn.finished" && finished.stopped).toBe(true);
    expectAllSettled(events);
    const detail = (await engine.getSession(sessionId))!;
    expect(detail.sections.map((s) => [s.content, s.author])).toEqual([["Halfway through", BY_QWEN]]);
  });

  test("a stop while a `write` streams keeps the draft", async () => {
    const { engine, events } = makeEngine([
      async function* (_req, signal) {
        yield { type: "tool_call_start", id: "w1", name: "write" };
        yield { type: "tool_call_delta", id: "w1", name: "write", partialArgs: '{"content":"# Draft\\nfirst line' };
        await aborted(signal);
      },
    ]);
    const sessionId = (await engine.createSession({ cwd: root })).id;
    const sent = engine.sendMessage({ sessionId, text: "@Ollama write it" });
    await until(() => events.some((e) => e.type === "section.delta"), "the draft to stream");
    engine.stopSession(sessionId);
    await sent;
    await until(() => events.some((e) => e.type === "turn.finished"), "the turn to end");

    expectAllSettled(events);
    const detail = (await engine.getSession(sessionId))!;
    expect(detail.sections.map((s) => s.content)).toEqual(["# Draft\nfirst line"]);
  });

  test("an older log's text-with-tool-calls shows as a reply with no file, named by the model list", async () => {
    const { engine } = makeEngine([]);
    const sessionId = (await engine.createSession({ cwd: root })).id;
    await store.appendLog(sessionId, { type: "user", text: "go", mentions: [] });
    await store.appendLog(sessionId, {
      type: "assistant",
      agent: "Ollama",
      model: "mock/qwen-test",
      text: "MC rollouts all hit the cap. Let me fix:",
      toolCalls: [{ id: "c1", name: "bash", arguments: { command: "true" } }],
    });
    await store.appendLog(sessionId, { type: "tool_result", toolCallId: "c1", toolName: "bash", content: "" });
    // Thinking-only steps and steps whose text has a section are not repeated.
    await store.appendLog(sessionId, {
      type: "assistant",
      agent: "Ollama",
      model: "mock/qwen-test",
      text: "",
      toolCalls: [{ id: "c2", name: "bash", arguments: { command: "true" } }],
    });

    const detail = (await engine.getSession(sessionId))!;
    expect(detail.sections).toHaveLength(1);
    const reply = detail.sections[0]!;
    expect(reply.content).toBe("MC rollouts all hit the cap. Let me fix:");
    expect(reply.path).toBe("");
    expect(reply.id.startsWith("reply-")).toBe(true);
    expect(reply.author).toEqual(BY_QWEN);

    // Hiding it works like any reply.
    const meta = (await store.loadMeta(sessionId))!;
    meta.hiddenSections = [reply.id];
    await store.saveMeta(meta);
    expect((await engine.getSession(sessionId))!.sections).toHaveLength(0);
  });

  test("with no turn running, a tool the log left running shows as interrupted, not working", async () => {
    const { engine } = makeEngine([]);
    const sessionId = (await engine.createSession({ cwd: root })).id;
    const tool = (id: string, status: "running" | "completed") => ({
      id,
      sessionId,
      tool: "bash",
      title: id,
      status,
      startedAt: "2026-12-08T16:18:16.000Z",
    });
    await store.appendLog(sessionId, { type: "tool_state", tool: tool("sh-left", "running") });
    await store.appendLog(sessionId, { type: "tool_state", tool: tool("sh-done", "completed") });

    const detail = (await engine.getSession(sessionId))!;
    expect(detail.tools.map((t) => [t.id, t.status])).toEqual([
      ["sh-left", "interrupted"],
      ["sh-done", "completed"],
    ]);
    expect(detail.hasInterruptedWork).toBe(true);
    // The log is left as it was: Resume still finds and marks it.
    const logged = (await store.readLog(sessionId)).find((e) => e.type === "tool_state" && e.tool.id === "sh-left");
    expect(logged?.type === "tool_state" && logged.tool.status).toBe("running");
  });

  test("an older reply from a model this daemon doesn't list is named from its id", async () => {
    const { engine } = makeEngine([]);
    const sessionId = (await engine.createSession({ cwd: root })).id;
    await store.appendLog(sessionId, {
      type: "assistant",
      agent: "Ollama",
      model: "ollama/hf.co/mradermacher/Qwen3.5-9B-heretic-GGUF:Q4_K_M",
      text: "Let me look:",
      toolCalls: [{ id: "c1", name: "bash", arguments: { command: "true" } }],
    });
    const [reply] = (await engine.getSession(sessionId))!.sections;
    expect(reply?.author).toEqual({
      agent: "Ollama",
      provider: "ollama",
      model: "hf.co/mradermacher/Qwen3.5-9B-heretic-GGUF:Q4_K_M",
      label: "Qwen3.5-9B-heretic:Q4_K_M",
    });
  });
});
