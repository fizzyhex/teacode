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

  test("lists sessions past other files in the chat folder", async () => {
    const s = await store.createSession({ title: "Kept" });
    await Bun.write(join(root, "chat", "open-docs.json"), "{}");
    await Bun.write(join(root, "chat", "skills-config.json"), "{}");
    const list = await store.listSessions();
    expect(list.map((x) => x.id)).toEqual([s.id]);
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

  test("preserves sessionKey across multi-turn conversations and streams over WS RPC", async () => {
    const seenSessionKeys: string[] = [];
    const adapter = new ScriptedAdapter([
      (req) => {
        seenSessionKeys.push(req.sessionKey ?? "");
        return [
          {
            type: "tool_call_done",
            id: "tc-w1",
            name: "write",
            arguments: { content: "First answer from Claude." },
          },
          { type: "done", stopReason: "toolUse" },
        ];
      },
      () => [{ type: "done", stopReason: "stop" }],
      (req) => {
        seenSessionKeys.push(req.sessionKey ?? "");
        // Full prior history is preserved on turn 2
        expect(req.messages.length).toBeGreaterThanOrEqual(3);
        return [
          {
            type: "tool_call_done",
            id: "tc-w2",
            name: "write",
            arguments: { content: "Second answer remembering turn 1." },
          },
          { type: "done", stopReason: "toolUse" },
        ];
      },
      () => [{ type: "done", stopReason: "stop" }],
    ]);

    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["mock", adapter]]),
    });
    registry.registerModels(TEST_MODELS);

    const engine = new SessionEngine({ store, registry });
    const server = new DaemonRpcServer(engine, { home: join(root, "teacode-home"), port: 0 });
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
      let turnResolve: (() => void) | null = null;
      const waitForTurn = () =>
        new Promise<void>((r) => {
          turnResolve = r;
        });

      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.method === "event") {
          receivedEvents.push(msg.params as DaemonEvent);
          if (msg.params.type === "turn.finished" && !msg.params.subagentId) {
            turnResolve?.();
            turnResolve = null;
          }
        }
      });

      await rpc("auth.hello", {
        token: server.access.getOwnerToken(),
        client: { name: "Test desktop", kind: "desktop", capabilities: [] },
      });
      const created = await rpc<{ id: string }>("session.create", { cwd: root });
      await rpc("session.subscribe", { id: created.id });

      const t1 = waitForTurn();
      await rpc("chat.send", { sessionId: created.id, text: "@Claude first message" });
      await t1;

      const t2 = waitForTurn();
      await rpc("chat.send", { sessionId: created.id, text: "do you remember my first message?" });
      await t2;

      expect(seenSessionKeys[0]).toBe(created.id);
      expect(seenSessionKeys[1]).toBe(created.id);
      expect(receivedEvents.some((e) => e.type === "user.message")).toBe(true);

      const detail = await rpc<{
        messages: Array<{ text: string }>;
        sections: Array<{ content: string }>;
      }>("session.get", { id: created.id });
      expect(detail.messages).toHaveLength(2);
      expect(detail.sections).toHaveLength(2);

      ws.close();
    } finally {
      await server.stop();
      await engine.shutdown();
    }
  });

  test("switching sessions does not kill or falsely mark an active turn as interrupted", async () => {
    let releaseStream!: () => void;
    const gate = new Promise<void>((r) => {
      releaseStream = r;
    });
    let streamStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      streamStarted = r;
    });

    const slowAdapter: ModelProviderAdapter = {
      async *stream(_req: StreamRequest): AsyncIterable<StreamChunk> {
        yield { type: "text_delta", delta: "Working..." };
        streamStarted();
        await gate;
        yield { type: "text_delta", delta: " Done!" };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["mock", slowAdapter]]),
    });
    registry.registerModels(TEST_MODELS);

    const engine = new SessionEngine({ store, registry });
    try {
      const s1 = await engine.createSession({ cwd: root, title: "First" });
      const s2 = await engine.createSession({ cwd: root, title: "Second" });

      const sendPromise = engine.sendMessage({ sessionId: s1.id, text: "@Claude keep running" });
      await startedPromise;

      // Switch to s2 and inspect it
      const detail2 = await engine.getSession(s2.id);
      expect(detail2?.activeTurn).toBe(false);
      expect(detail2?.hasInterruptedWork).toBe(false);

      // Switch back to s1 while its turn is still running
      const detail1During = await engine.getSession(s1.id);
      expect(detail1During?.activeTurn).toBe(true);
      expect(detail1During?.hasInterruptedWork).toBe(false);

      // Let s1 complete
      releaseStream();
      await sendPromise;

      const detail1After = await engine.getSession(s1.id);
      expect(detail1After?.activeTurn).toBe(false);
      expect(detail1After?.hasInterruptedWork).toBe(false);
      expect(detail1After?.sections).toHaveLength(1);
      expect(detail1After?.sections[0]?.content).toBe("Working... Done!");
    } finally {
      await engine.shutdown();
    }
  });

  test("tracks turn duration, burnt tokens, and usage delta across turn events and session detail", async () => {
    const adapter: ModelProviderAdapter = {
      async *stream(_req: StreamRequest): AsyncIterable<StreamChunk> {
        yield { type: "text_delta", delta: "All done." };
        yield {
          type: "usage",
          cacheStats: {
            inputTokens: 100_000,
            outputTokens: 50_000,
            cacheReadTokens: 150_000,
            cacheWriteTokens: 0,
            cacheHitRate: 0.6,
          },
          usageLimits: [{ label: "Claude", remainingPercent: 99.7 }],
        };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["mock", adapter]]),
    });
    registry.registerModels([
      {
        ...TEST_MODELS[0]!,
        usageLimits: [{ label: "Claude", remainingPercent: 100 }],
      },
    ]);

    const engine = new SessionEngine({ store, registry });
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));

    try {
      const created = await engine.createSession({ cwd: root, title: "Turn Metrics" });
      await engine.sendMessage({ sessionId: created.id, text: "@Claude measure turn" });

      const started = events.find((e) => e.type === "turn.started");
      const usage = events.find((e) => e.type === "turn.usage");
      const finished = events.find((e) => e.type === "turn.finished");

      expect(started?.type === "turn.started" && typeof started.startedAt === "string").toBe(true);
      expect(usage?.type === "turn.usage" && usage.tokensUsed).toBe(300_000);
      expect(usage?.type === "turn.usage" && usage.usagePercent).toBe(0.3);
      expect(usage?.type === "turn.usage" && usage.usageLabel).toBe("Claude");

      expect(finished?.type === "turn.finished" && finished.tokensUsed).toBe(300_000);
      expect(finished?.type === "turn.finished" && finished.usagePercent).toBe(0.3);
      expect(finished?.type === "turn.finished" && finished.usageLabel).toBe("Claude");
      expect(finished?.type === "turn.finished" && typeof finished.durationMs === "number").toBe(true);

      const detail = await engine.getSession(created.id);
      expect(detail?.turns).toHaveLength(1);
      expect(detail?.turns[0]?.tokensUsed).toBe(300_000);
      expect(detail?.turns[0]?.usagePercent).toBe(0.3);
      expect(detail?.turns[0]?.usageLabel).toBe("Claude");
      expect(typeof detail?.turns[0]?.finishedAt).toBe("string");
    } finally {
      await engine.shutdown();
    }
  });

  test("action.runScript passes args inline without waking the agent and action.recordScriptNote logs a silent note", async () => {
    let modelCalls = 0;
    const adapter: ModelProviderAdapter = {
      async *stream(_req: StreamRequest): AsyncIterable<StreamChunk> {
        modelCalls++;
        yield { type: "text_delta", delta: "Unexpected wake!" };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["mock", adapter]]),
    });
    registry.registerModels(TEST_MODELS);

    const engine = new SessionEngine({ store, registry });
    const server = new DaemonRpcServer(engine, { home: join(root, "teacode-home"), port: 0 });
    const { url } = server.start();

    const scriptPath = join(root, "echo-args.js");
    const outPath = join(root, "out.json");
    await Bun.write(
      scriptPath,
      `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(outPath)}, JSON.stringify(process.argv.slice(2))); console.log("ok");\n`,
    );

    try {
      const ws = new WebSocket(url);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = (err) => reject(err);
      });

      let reqId = 1;
      const pending = new Map<string, (res: { result?: unknown; error?: { message: string } }) => void>();
      ws.onmessage = (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: string;
          result?: unknown;
          error?: { message: string };
        };
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)!(msg);
          pending.delete(msg.id);
        }
      };

      const rpc = <T>(method: string, params: unknown): Promise<T> =>
        new Promise((resolve, reject) => {
          const id = String(reqId++);
          pending.set(id, (msg) => {
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result as T);
          });
          ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        });

      await rpc("auth.hello", {
        token: server.access.getOwnerToken(),
        client: { name: "Test desktop", kind: "desktop", capabilities: [] },
      });
      const created = await rpc<{ id: string }>("session.create", { cwd: root, title: "Script Test" });

      const runRes = await rpc<{ ok: boolean; exitCode: number; stdout: string }>("action.runScript", {
        sessionId: created.id,
        scriptPath,
        args: ["--title", "Joe's Café", "--wind", "storm"],
        inline: true,
        recordNote: false,
      });

      expect(runRes.ok).toBe(true);
      expect(runRes.exitCode).toBe(0);
      expect(JSON.parse(await Bun.file(outPath).text())).toEqual([
        "--title",
        "Joe's Café",
        "--wind",
        "storm",
      ]);

      await rpc("action.recordScriptNote", {
        sessionId: created.id,
        scriptPath,
        args: ["--title", "Joe's Café", "--wind", "storm"],
        exitCode: 0,
        stderr: null,
      });

      // Wait briefly to confirm no background turn is triggered.
      await new Promise((r) => setTimeout(r, 150));
      expect(modelCalls).toBe(0);

      const log = await store.readLog(created.id);
      expect(
        log.some(
          (e) =>
            e.type === "note" &&
            e.note.includes("The user ran local script") &&
            e.note.includes("Joe's Café") &&
            e.note.includes("exit 0"),
        ),
      ).toBe(true);

      ws.close();
    } finally {
      await server.stop();
      await engine.shutdown();
    }
  });

  test("a send right after a turn ends starts its own turn instead of becoming a steer", async () => {
    let calls = 0;
    const adapter: ModelProviderAdapter = {
      async *stream(): AsyncIterable<StreamChunk> {
        calls++;
        yield { type: "text_delta", delta: `reply ${calls}` };
        yield { type: "done", stopReason: "stop" };
      },
    };
    const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
    registry.registerModels(TEST_MODELS);
    const engine = new SessionEngine({ store, registry });
    try {
      const created = await engine.createSession({ cwd: root, title: "Back to back" });
      await engine.sendMessage({ sessionId: created.id, text: "@Claude go" });
      for (let i = 2; i <= 8; i++) {
        // The previous turn's post-turn drain may still hold the key here.
        await engine.sendMessage({ sessionId: created.id, text: `prompt ${i}` });
        expect(calls).toBe(i);
      }
      const log = await store.readLog(created.id);
      const steered = log.filter((e) => e.type === "user" && (e as { steered?: boolean }).steered);
      expect(steered).toEqual([]);
    } finally {
      await engine.shutdown();
    }
  });

  test("injects editable-response note once on first plain-text response and re-triggers after compaction", async () => {
    const seenLastUserMessages: string[] = [];
    let turnCount = 0;

    const adapter: ModelProviderAdapter = {
      async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
        turnCount++;
        const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
        seenLastUserMessages.push(lastUser?.content ?? "");
        yield { type: "text_delta", delta: `Plain response #${turnCount}` };
        yield { type: "done", stopReason: "stop" };
      },
    };

    const registry = new ModelRegistry({
      enableAgyProbe: false,
      customAdapters: new Map([["mock", adapter]]),
    });
    registry.registerModels(TEST_MODELS);

    const engine = new SessionEngine({ store, registry });
    try {
      const created = await engine.createSession({ cwd: root, title: "Plain-text tip" });

      // Turn 1: plain-text response -> injects note with response-00001.md path for next turn
      await engine.sendMessage({ sessionId: created.id, text: "@Claude first prompt" });

      // Turn 2: agent sees the note with response-00001.md; turn 2's response does NOT inject again
      await engine.sendMessage({ sessionId: created.id, text: "second prompt" });
      expect(seenLastUserMessages[1]).toContain(
        `<note>\n Response saved to \`~/.chat/${created.id}/response-00001.md\`. You can edit the response file later - the user always sees the latest version.\n</note>`,
      );

      // Turn 3 (before compaction): no repeated note
      await engine.sendMessage({ sessionId: created.id, text: "third prompt" });
      expect(seenLastUserMessages[2]).not.toContain("You can edit the response file later");

      // Compaction boundary -> next plain-text response re-triggers the note
      await store.appendLog(created.id, {
        type: "compaction",
        summary: "Compacted summary.",
        compactedUpToId: "dummy",
        compactedCount: 3,
      });

      await engine.sendMessage({ sessionId: created.id, text: "fourth prompt" });
      await engine.sendMessage({ sessionId: created.id, text: "fifth prompt" });
      expect(seenLastUserMessages[4]).toContain(
        `<note>\n Response saved to \`~/.chat/${created.id}/response-00004.md\`. You can edit the response file later - the user always sees the latest version.\n</note>`,
      );
    } finally {
      await engine.shutdown();
    }
  });
});
