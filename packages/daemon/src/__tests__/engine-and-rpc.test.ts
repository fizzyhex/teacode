import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEvent, ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";

class ScriptedAdapter implements ModelProviderAdapter {
  private readonly handlers: Array<(req: StreamRequest) => StreamChunk[]>;
  calls: StreamRequest[] = [];

  constructor(handlers: Array<(req: StreamRequest) => StreamChunk[]>) {
    this.handlers = handlers;
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    const handler = this.handlers.shift();
    if (!handler) {
      yield { type: "done", stopReason: "stop" };
      return;
    }
    for (const chunk of handler(req)) {
      yield chunk;
    }
  }
}

const TEST_MODELS: ModelInfo[] = [
  {
    id: "claude-test",
    provider: "mock",
    transport: "pi-ai",
    displayName: "Claude Test",
    agentAlias: "Claude",
    contextWindow: 200_000,
    supportsReasoning: true,
    defaultReasoning: "medium",
    supportsPromptCache: true,
  },
  {
    id: "gemini-test",
    provider: "mock",
    transport: "pi-ai",
    displayName: "Gemini Test",
    agentAlias: "Gemini",
    contextWindow: 1_000_000,
    supportsReasoning: true,
    defaultReasoning: "medium",
    supportsPromptCache: true,
  },
];

describe("SessionEngine & DaemonRpcServer integration", () => {
  let root: string;
  let store: SessionStore;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-engine-"));
    store = new SessionStore({
      chatRoot: join(root, "chat"),
      tmpRoot: join(root, "tmp"),
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("streams write tool immediately, injects first-checkbox note, and handles pin/unpin notes", async () => {
    const adapter = new ScriptedAdapter([
      // Turn 1: agent calls `write` with a checkbox
      () => [
        { type: "tool_call_start", id: "tc-1", name: "write" },
        { type: "tool_call_delta", id: "tc-1", name: "write", partialArgs: '{"content":"# Tasks\\n' },
        { type: "tool_call_delta", id: "tc-1", name: "write", partialArgs: '- [ ] Build daemon"}' },
        {
          type: "tool_call_done",
          id: "tc-1",
          name: "write",
          arguments: { content: "# Tasks\n- [ ] Build daemon" },
        },
        {
          type: "usage",
          cacheStats: {
            inputTokens: 100,
            outputTokens: 50,
            cacheReadTokens: 80,
            cacheWriteTokens: 20,
            cacheHitRate: 80 / 180,
          },
        },
        { type: "done", stopReason: "toolUse" },
      ],
      // Turn 1 continuation after write tool result
      () => [{ type: "done", stopReason: "stop" }],
    ]);

    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["mock", adapter]]),
    });
    registry.registerModels(TEST_MODELS);

    const engine = new SessionEngine({ store, registry });
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));

    const session = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: session.id, text: "@Claude create a todo list" });

    // Immediate section streaming occurred
    const deltas = events.filter((e) => e.type === "section.delta");
    expect(deltas.length).toBeGreaterThan(0);

    // Checkbox tip note was injected into the tool_result
    const log = await store.readLog(session.id);
    const toolRes = log.find((e) => e.type === "tool_result" && e.toolName === "write");
    expect(toolRes && toolRes.type === "tool_result" ? toolRes.content : "").toContain(
      "keep its checkboxes up-to-date",
    );

    // Pin & Unpin inject notes
    const sectionPath = `~/.chat/${session.id}/response-00001.md`;
    await engine.pinSection(session.id, sectionPath);
    await engine.unpinSection(session.id, sectionPath);

    const updatedLog = await store.readLog(session.id);
    const notes = updatedLog.filter((e) => e.type === "note").map((e) => e.note);
    expect(notes.some((n) => n.includes("pinned") && n.includes("response-00001.md"))).toBe(true);
    expect(notes.some((n) => n.includes("unpinned") && n.includes("response-00001.md"))).toBe(true);

    await engine.shutdown();
  });

  test("unlocks delegate on 2+ @mentions and executes durable subagent over WS RPC", async () => {
    const adapter = new ScriptedAdapter([
      // Parent agent (@Claude) delegates to @Gemini
      (req) => {
        expect(req.tools.some((t) => t.name === "delegate")).toBe(true);
        return [
          {
            type: "tool_call_done",
            id: "tc-del",
            name: "delegate",
            arguments: { prompt: "Review the code", model: "Gemini" },
          },
          { type: "done", stopReason: "toolUse" },
        ];
      },
      // Subagent (@Gemini) writes review
      (req) => {
        expect(req.model.id).toBe("gemini-test");
        return [
          {
            type: "tool_call_done",
            id: "tc-sub-w",
            name: "write",
            arguments: { content: "LGTM from Gemini!" },
          },
          { type: "done", stopReason: "toolUse" },
        ];
      },
      // Subagent finishes
      () => [{ type: "done", stopReason: "stop" }],
      // Parent finishes after receiving delegate result
      () => [
        {
          type: "tool_call_done",
          id: "tc-par-w",
          name: "write",
          arguments: { content: "Gemini reviewed and approved." },
        },
        { type: "done", stopReason: "toolUse" },
      ],
      () => [{ type: "done", stopReason: "stop" }],
    ]);

    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["mock", adapter]]),
    });
    registry.registerModels(TEST_MODELS);

    const engine = new SessionEngine({ store, registry });
    const server = new DaemonRpcServer(engine, { port: 0 });
    const { url } = server.start();

    try {
      const ws = new WebSocket(url);
      await new Promise<void>((r) => ws.addEventListener("open", () => r(), { once: true }));

      const rpc = <T,>(method: string, params: Record<string, unknown> = {}) =>
        new Promise<T>((resolve, reject) => {
          const id = Math.floor(Math.random() * 1_000_000);
          const handler = (ev: MessageEvent) => {
            const msg = JSON.parse(String(ev.data));
            if (msg.id === id) {
              ws.removeEventListener("message", handler);
              if (msg.error) reject(new Error(msg.error.message));
              else resolve(msg.result as T);
            }
          };
          ws.addEventListener("message", handler);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        });

      const receivedEvents: DaemonEvent[] = [];
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((r) => {
        resolveDone = r;
      });

      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === "event") {
          receivedEvents.push(msg.params as DaemonEvent);
          if (msg.params.type === "turn.finished" && !msg.params.subagentId) {
            resolveDone();
          }
        }
      });

      const created = await rpc<{ id: string }>("session.create", { cwd: root });
      await rpc("session.subscribe", { id: created.id });
      await rpc("chat.send", {
        sessionId: created.id,
        text: "@Claude implement this, and handoff to @Gemini for review afterwards.",
      });

      await donePromise;

      expect(receivedEvents.some((e) => e.type === "subagent.spawned")).toBe(true);
      expect(receivedEvents.some((e) => e.type === "subagent.finished")).toBe(true);

      const detail = await rpc<{ sections: Array<{ content: string; subagentId?: string }> }>(
        "session.get",
        { id: created.id },
      );
      expect(detail.sections.some((s) => s.subagentId && s.content.includes("LGTM from Gemini"))).toBe(true);
      expect(detail.sections.some((s) => !s.subagentId && s.content.includes("Gemini reviewed"))).toBe(true);

      ws.close();
    } finally {
      await server.stop();
      await engine.shutdown();
    }
  });
});
