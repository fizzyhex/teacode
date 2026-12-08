// A reply that is only thinking (no text, no tool call) gets one hidden
// re-prompt before the turn ends, in teacode's own model loop only.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";

const NUDGE = "Continue: call a tool or reply to the user.";

const model = (over: Partial<ModelInfo> = {}): ModelInfo => ({
  id: "m",
  provider: "fake",
  transport: "pi-ai",
  displayName: "Fake",
  agentAlias: "Fake",
  contextWindow: 100_000,
  supportsReasoning: true,
  defaultReasoning: "medium",
  supportsPromptCache: false,
  ...over,
});

/** Each call takes the next scripted reply; afterwards it says "ok". */
class ScriptedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  constructor(private readonly steps: StreamChunk[][]) {}
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    const step = this.steps.shift() ?? said("ok");
    for (const chunk of step) yield chunk;
  }
}

const thoughtOnly = (thought: string): StreamChunk[] => [
  { type: "thinking_delta", delta: thought },
  { type: "done", stopReason: "stop" },
];
const said = (text: string): StreamChunk[] => [
  { type: "text_delta", delta: text },
  { type: "done", stopReason: "stop" },
];
const bash = (id: string, command: string): StreamChunk[] => [
  { type: "thinking_delta", delta: "Let me check." },
  { type: "tool_call_done", id, name: "bash", arguments: { command, title: "Check" } },
  { type: "done", stopReason: "toolUse" },
];

const transcript = (req: StreamRequest | undefined) =>
  (req?.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

describe("a reply that is only thinking", () => {
  let root: string;
  let store: SessionStore;
  let engine: SessionEngine | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-thinking-only-"));
    store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  });
  afterEach(async () => {
    await engine?.shutdown();
    engine = undefined;
    await rm(root, { recursive: true, force: true }).catch(() => {});
  });

  function setup(adapter: ModelProviderAdapter, m: ModelInfo = model()): SessionEngine {
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[m.provider, adapter]]) });
    registry.registerModels([m]);
    engine = new SessionEngine({ store, registry });
    return engine;
  }

  test("after a tool result: re-prompted once with a hidden note, and the turn goes on", async () => {
    const adapter = new ScriptedAdapter([bash("c1", "echo 42"), thoughtOnly("Let me structure this properly."), said("The answer is 42.")]);
    const e = setup(adapter);
    const s = await e.createSession({ cwd: root });
    await e.sendMessage({ sessionId: s.id, text: "@Fake what is it?" });

    expect(adapter.calls.length).toBe(3);
    expect(transcript(adapter.calls[1])).not.toContain(NUDGE);
    expect(transcript(adapter.calls[2])).toContain(NUDGE);
    const log = await store.readLog(s.id);
    // Hidden: a note for the model, not a user message.
    expect(log.filter((x) => x.type === "note" && x.note.includes(NUDGE)).length).toBe(1);
    expect(log.some((x) => x.type === "user" && x.text.includes(NUDGE))).toBe(false);
    const last = log.filter((x) => x.type === "assistant").at(-1);
    expect(last && last.type === "assistant" && last.text).toBe("The answer is 42.");
  });

  test("only once per turn: thinking-only again ends the turn", async () => {
    const adapter = new ScriptedAdapter([thoughtOnly("Hmm."), thoughtOnly("Hmm again."), thoughtOnly("Next turn."), said("Here.")]);
    const e = setup(adapter);
    const s = await e.createSession({ cwd: root });
    await e.sendMessage({ sessionId: s.id, text: "@Fake hello" });
    expect(adapter.calls.length).toBe(2);

    // The next turn gets its own re-prompt.
    await e.sendMessage({ sessionId: s.id, text: "again" });
    expect(adapter.calls.length).toBe(4);
    expect(transcript(adapter.calls[3])).toContain(NUDGE);
  });

  test("a reply with text, or with nothing at all, is left alone", async () => {
    const adapter = new ScriptedAdapter([
      [{ type: "thinking_delta", delta: "Easy." }, { type: "text_delta", delta: "Hi!" }, { type: "done", stopReason: "stop" }],
      [{ type: "done", stopReason: "stop" }],
    ]);
    const e = setup(adapter);
    const s = await e.createSession({ cwd: root });
    await e.sendMessage({ sessionId: s.id, text: "@Fake hello" });
    expect(adapter.calls.length).toBe(1);
    await e.sendMessage({ sessionId: s.id, text: "and?" });
    expect(adapter.calls.length).toBe(2);
    expect((await store.readLog(s.id)).some((x) => x.type === "note" && x.note.includes(NUDGE))).toBe(false);
  });

  test("vendor agents run their own loop: no re-prompt", async () => {
    const adapter = new ScriptedAdapter([thoughtOnly("Thinking in Claude Code."), said("never asked for")]);
    const e = setup(adapter, model({ provider: "fakecc", id: "default", agentAlias: "CC", displayName: "Claude Code", transport: "claude-code" }));
    const s = await e.createSession({ cwd: root });
    await e.sendMessage({ sessionId: s.id, text: "@CC hello" });
    expect(adapter.calls.length).toBe(1);
  });
});
