// A long task runs to completion (no small step cap); the high backstop, when
// reached anyway, gives the model one last call to report instead of ending the
// turn in silence; an empty reply right after a tool result is re-prompted once.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DEFAULT_MAX_TURN_STEPS, maxTurnSteps } from "../engine/turn-steps.ts";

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

/** Calls `bash` until `toolSteps` calls were made (forever when null), then follows `after`. */
class LoopingAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  constructor(
    private readonly toolSteps: number | null,
    private readonly after: (callIndex: number, req: StreamRequest) => StreamChunk[],
  ) {}
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const i = this.calls.length;
    this.calls.push(req);
    const chunks: StreamChunk[] =
      this.toolSteps === null || i < this.toolSteps
        ? [
            { type: "tool_call_done", id: `c${i}`, name: "bash", arguments: { command: "echo step", title: "Step" } },
            { type: "done", stopReason: "toolUse" },
          ]
        : this.after(i, req);
    for (const chunk of chunks) yield chunk;
  }
}

const said = (text: string): StreamChunk[] => [
  { type: "text_delta", delta: text },
  { type: "done", stopReason: "stop" },
];
const transcript = (req: StreamRequest | undefined) =>
  (req?.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

describe("the model loop's step limit", () => {
  let root: string;
  let store: SessionStore;
  let engine: SessionEngine | undefined;
  let savedLimit: string | undefined;

  beforeEach(async () => {
    savedLimit = process.env.TEACODE_MAX_TURN_STEPS;
    root = await mkdtemp(join(tmpdir(), "teacode-step-cap-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  });
  afterEach(async () => {
    if (savedLimit === undefined) delete process.env.TEACODE_MAX_TURN_STEPS;
    else process.env.TEACODE_MAX_TURN_STEPS = savedLimit;
    await engine?.shutdown();
    engine = undefined;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  function setup(adapter: ModelProviderAdapter): SessionEngine {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[model.provider, adapter]]) });
    registry.registerModels([model]);
    engine = new SessionEngine({ store, registry });
    return engine;
  }

  test("the default backstop is far above the old cap of 16, and configurable", () => {
    expect(DEFAULT_MAX_TURN_STEPS).toBeGreaterThanOrEqual(500);
    expect(maxTurnSteps({})).toBe(DEFAULT_MAX_TURN_STEPS);
    expect(maxTurnSteps({ TEACODE_MAX_TURN_STEPS: "50" })).toBe(50);
    expect(maxTurnSteps({ TEACODE_MAX_TURN_STEPS: "0" })).toBe(DEFAULT_MAX_TURN_STEPS);
    expect(maxTurnSteps({ TEACODE_MAX_TURN_STEPS: "junk" })).toBe(DEFAULT_MAX_TURN_STEPS);
  });

  test("a model that keeps calling tools for more than 16 steps finishes normally", async () => {
    const adapter = new LoopingAdapter(25, () => said("All done."));
    const e = setup(adapter);
    const s = await e.createSession({ cwd: root });
    await e.sendMessage({ sessionId: s.id, text: "@Fake do the long task" });

    expect(adapter.calls.length).toBe(26);
    const log = await store.readLog(s.id);
    expect(log.filter((x) => x.type === "tool_result").length).toBe(25);
    const last = log.filter((x) => x.type === "assistant").at(-1);
    expect(last && last.type === "assistant" && last.text).toBe("All done.");
    expect(log.some((x) => x.type === "note" && x.note.includes("step limit"))).toBe(false);
  });

  test("at the backstop the model gets one last call, told to stop and report", async () => {
    process.env.TEACODE_MAX_TURN_STEPS = "4";
    // Four tool steps, then the 5th call (the final one) answers.
    const looping = new LoopingAdapter(4, () => said("I ran 4 steps and got as far as the menu."));
    const e = setup(looping);
    const s = await e.createSession({ cwd: root });
    await e.sendMessage({ sessionId: s.id, text: "@Fake keep going" });

    expect(looping.calls.length).toBe(5);
    expect(transcript(looping.calls[3])).not.toContain("limit of 4 steps");
    expect(transcript(looping.calls[4])).toContain("limit of 4 steps");
    const log = await store.readLog(s.id);
    const last = log.filter((x) => x.type === "assistant").at(-1);
    expect(last && last.type === "assistant" && last.text).toContain("got as far as the menu");
    // The model said something itself, so no marker is added.
    expect((await store.listSections(s.id)).some((x) => x.content.includes("Stopped:"))).toBe(false);
  });

  test("a model that still asks for tools at the limit has them refused, and the user sees a marker", async () => {
    process.env.TEACODE_MAX_TURN_STEPS = "3";
    const adapter = new LoopingAdapter(null, () => said("unused"));
    const e = setup(adapter);
    const s = await e.createSession({ cwd: root });
    await e.sendMessage({ sessionId: s.id, text: "@Fake never stop" });

    expect(adapter.calls.length).toBe(4);
    const log = await store.readLog(s.id);
    const results = log.filter((x) => x.type === "tool_result");
    expect(results.length).toBe(4);
    expect(results.at(-1)?.type === "tool_result" && results.at(-1)).toMatchObject({ isError: true });
    const sections = await store.listSections(s.id);
    expect(sections.some((x) => x.content.includes("limit of 3 steps"))).toBe(true);
  });

  test("an empty reply right after a tool result is re-prompted once, and then ends", async () => {
    const empty: StreamChunk[] = [{ type: "done", stopReason: "stop" }];
    const adapter = new LoopingAdapter(1, (i) => (i === 1 ? empty : said("Here is what I found.")));
    const e = setup(adapter);
    const s = await e.createSession({ cwd: root });
    await e.sendMessage({ sessionId: s.id, text: "@Fake look" });
    expect(adapter.calls.length).toBe(3);
    expect(transcript(adapter.calls[2])).toContain("Continue: call a tool or reply to the user.");

    // Empty again after the nudge: the turn ends (the nudge is once per turn).
    const again = new LoopingAdapter(1, () => empty);
    await engine?.shutdown();
    const e2 = setup(again);
    const s2 = await e2.createSession({ cwd: root });
    await e2.sendMessage({ sessionId: s2.id, text: "@Fake look" });
    expect(again.calls.length).toBe(3);
  });
});
