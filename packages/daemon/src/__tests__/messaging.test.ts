import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type DaemonEvent, type ModelInfo, type UsageLimit } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, SteerRequest, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine, type ScheduleFiredEvent } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { activitySince, sinceThenNote } from "../storage/user-messages.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";

const PI_MODEL: ModelInfo = {
  id: "claude-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Claude Test",
  agentAlias: "Claude",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

/** A vendor agent that takes input mid-turn (Codex). */
const CODEX_MODEL: ModelInfo = {
  ...PI_MODEL,
  id: "codex-test",
  provider: "mockcodex",
  transport: "codex-app-server",
  displayName: "Codex Test",
  agentAlias: "Codex",
};

/** A vendor agent that can't (Claude Code, ACP, agy). */
const CLAUDE_CODE_MODEL: ModelInfo = {
  ...PI_MODEL,
  id: "cc-test",
  provider: "mockcc",
  transport: "claude-code",
  displayName: "Claude Code Test",
  agentAlias: "Cc",
};

type DeliveryEvent = Extract<DaemonEvent, { type: "message.updated" }>;
type UserMessageEvent = Extract<DaemonEvent, { type: "user.message" }>;

/**
 * Each stream call waits until released (or aborted), then plays `plan(callIndex)`.
 * Tracks how many loops run at once. `canSteer` gives it a `steer` method.
 */
class GatedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  readonly steered: string[] = [];
  active = 0;
  maxActive = 0;
  steer?: (req: SteerRequest) => Promise<boolean>;
  private readonly gates: Array<() => void> = [];

  constructor(
    private readonly plan: (index: number) => StreamChunk[] = () => [
      { type: "text_delta", delta: "ok" },
      { type: "done", stopReason: "stop" },
    ],
    canSteer = false,
  ) {
    if (canSteer) {
      this.steer = async (req) => {
        this.steered.push(req.text);
        return true;
      };
    }
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const index = this.calls.length;
    this.calls.push(req);
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await new Promise<void>((resolve) => {
        this.gates.push(resolve);
        req.signal?.addEventListener(
          "abort",
          () => {
            // An aborted call no longer waits: drop its gate so release() reaches the live one.
            const i = this.gates.indexOf(resolve);
            if (i >= 0) this.gates.splice(i, 1);
            resolve();
          },
          { once: true },
        );
      });
      if (req.signal?.aborted) return;
      for (const chunk of this.plan(index)) yield chunk;
    } finally {
      this.active--;
    }
  }

  /** Let the oldest waiting call continue. */
  release(): void {
    this.gates.shift()?.();
  }

  async waitForCall(n: number): Promise<void> {
    await until(() => this.calls.length >= n, `call ${n}`);
  }
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** The last user message the model saw (notes included). */
function lastUser(req: StreamRequest | undefined): string {
  const msgs = req?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "user") return m.content;
  }
  return "";
}

/** The same, minus any daemon notes. */
function lastUserText(req: StreamRequest | undefined): string {
  return lastUser(req).replace(/<note>[\s\S]*?<\/note>\s*/g, "").trim();
}

let root: string;
let store: SessionStore;
let adapter: GatedAdapter;
let engine: SessionEngine;
let events: DaemonEvent[];
let fired: ScheduleFiredEvent[];
let sessionId: string;
const engines: SessionEngine[] = [];

function makeEngine(a: ModelProviderAdapter, models: ModelInfo[] = [PI_MODEL]): SessionEngine {
  const registry = new ModelRegistry({
    enableAgyProbe: false,
    customAdapters: new Map(models.map((m) => [m.provider, a] as const)),
  });
  registry.registerModels(models);
  const e = new SessionEngine({ store, registry });
  engines.push(e);
  return e;
}

async function setup(opts: { plan?: (index: number) => StreamChunk[]; models?: ModelInfo[]; canSteer?: boolean } = {}) {
  adapter = new GatedAdapter(opts.plan, opts.canSteer);
  engine = makeEngine(adapter, opts.models);
  // Each engine gets its own lists, so a previous test's engine can't leak events in.
  const own: DaemonEvent[] = [];
  events = own;
  engine.onEvent((e) => own.push(e));
  const ownFired: ScheduleFiredEvent[] = [];
  fired = ownFired;
  engine.onScheduleFired((e) => ownFired.push(e));
  sessionId = (await engine.createSession({ cwd: root })).id;
}

function finishedTurns(): Array<Extract<DaemonEvent, { type: "turn.finished" }>> {
  return events.filter(
    (e): e is Extract<DaemonEvent, { type: "turn.finished" }> =>
      e.type === "turn.finished" && !e.subagentId && e.sessionId === sessionId,
  );
}

async function turnsFinished(n: number): Promise<void> {
  await until(() => finishedTurns().length >= n, `${n} finished turns`);
}

function reads(): DeliveryEvent[] {
  return events.filter((e): e is DeliveryEvent => e.type === "message.updated" && e.message?.delivery === "read");
}

async function transcript() {
  return (await engine.getSession(sessionId))!.messages;
}

const toolStep = (name: string, args: Record<string, unknown>): StreamChunk[] => [
  { type: "tool_call_done", id: `call-${Math.random().toString(36).slice(2, 8)}`, name, arguments: args },
  { type: "done", stopReason: "toolUse" },
];
const textStep = (text = "done"): StreamChunk[] => [
  { type: "text_delta", delta: text },
  { type: "done", stopReason: "stop" },
];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-msg-"));
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
});

afterEach(async () => {
  for (const e of engines.splice(0)) await e.shutdown();
  await sleep(20);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("the since-then note", () => {
  test("counts tools by name and replies; nothing in between means no note", () => {
    expect(sinceThenNote({ tools: ["bash", "bash", "edit"], replies: 1 })).toBe(
      "Sent while you were working. Since then you ran 3 tools (bash ×2, edit) and replied once; the user may not have seen those yet.",
    );
    expect(sinceThenNote({ tools: ["bash"], replies: 0 })).toBe(
      "Sent while you were working. Since then you ran 1 tool (bash); the user may not have seen those yet.",
    );
    expect(sinceThenNote({ tools: [], replies: 2 })).toContain("you replied twice;");
    expect(sinceThenNote({ tools: [], replies: 0 })).toBeNull();
  });

  test("reads activity after the message from the log", () => {
    const base = { parentId: null, timestamp: "t" };
    const tool = (id: string, name: string) => ({
      ...base,
      id: `ts-${id}`,
      type: "tool_state" as const,
      tool: { id, sessionId: "s", tool: name, title: name, status: "running" as const, startedAt: "t" },
    });
    const activity = activitySince(
      [
        { ...base, id: "u1", type: "user", text: "hi", mentions: [] },
        { ...base, id: "a1", type: "assistant", agent: "A", model: "m", text: "Looking", toolCalls: [{ id: "c", name: "bash", arguments: {} }] },
        tool("sh-1", "bash"),
        tool("sh-1", "bash"),
        tool("tc-1", "edit"),
        tool("tc-2", "user_send"),
      ],
      0,
    );
    expect(activity).toEqual({ tools: ["bash", "edit"], replies: 2 });
  });
});

describe("plain sends and steers", () => {
  test("idle: runs at once and is read when sent", async () => {
    await setup();
    const { result, done } = await engine.submitChat({ sessionId, text: "A" });
    expect(result).toEqual({ accepted: true, messageId: expect.any(String) });
    await adapter.waitForCall(1);
    adapter.release();
    await done;
    const [msg] = await transcript();
    expect(msg).toMatchObject({ id: result.messageId, text: "A", author: { id: "owner" } });
    expect(msg?.delivery).toBeUndefined();
    expect(msg?.steered).toBeUndefined();
  });

  test("busy: lands unread at once, the built-in loop reads it at its next step with a short note", async () => {
    // Step 1 writes a reply (a tool), so the loop takes a second step.
    await setup({ plan: (i) => (i === 0 ? toolStep("write", { content: "Working on it" }) : textStep()) });
    await engine.submitChat({ sessionId, text: "Build it" });
    await adapter.waitForCall(1);
    const s = await engine.submitChat({ sessionId, text: "Use tabs, not spaces" });
    expect(s.result.messageId).toEqual(expect.any(String));

    const sent = events.find((e): e is UserMessageEvent => e.type === "user.message" && e.message.id === s.result.messageId);
    expect(sent?.message).toMatchObject({ delivery: "unread", steered: true, text: "Use tabs, not spaces" });
    expect((await transcript()).map((m) => m.delivery)).toEqual([undefined, "unread"]);

    adapter.release();
    await adapter.waitForCall(2);
    const seen = lastUser(adapter.calls[1]);
    expect(seen).toContain("Use tabs, not spaces");
    expect(seen).toContain("Sent while you were working. Since then you replied once; the user may not have seen those yet.");
    // Model-context order = read order: after the step it took meanwhile.
    expect(adapter.calls[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "user"]);
    adapter.release();
    await turnsFinished(1);

    expect(events.filter((e) => e.type === "turn.started")).toHaveLength(1);
    expect(reads().map((e) => e.messageId)).toEqual([s.result.messageId!]);
    expect(reads()[0]!.message).toMatchObject({ delivery: "read", readAt: expect.any(String), steered: true });
    // Transcript order = send order.
    expect((await transcript()).map((m) => [m.text, m.delivery])).toEqual([
      ["Build it", undefined],
      ["Use tabs, not spaces", "read"],
    ]);
  });

  test("two sends at the same instant start one turn; the other is a steer", async () => {
    await setup();
    const [x, y] = await Promise.all([
      engine.submitChat({ sessionId, text: "X" }),
      engine.submitChat({ sessionId, text: "Y" }),
    ]);
    expect(x.result.messageId).not.toBe(y.result.messageId);
    await adapter.waitForCall(1);
    await sleep(20);
    expect(adapter.calls).toHaveLength(1);
    // The steer is read at the first step (if it landed before it) or starts the next turn.
    const steer = events.find((e): e is UserMessageEvent => e.type === "user.message" && e.message.delivery === "unread");
    expect([x.result.messageId, y.result.messageId]).toContain(steer?.message.id);
    const started = () => events.filter((e) => e.type === "turn.started").length;
    await until(async () => {
      adapter.release();
      await sleep(10);
      return reads().some((e) => e.messageId === steer?.message.id) && finishedTurns().length === started();
    }, "the steer to be read");
    expect(adapter.maxActive).toBe(1);
  });

  test("vendor agents that can't steer: unread messages start the next turn together", async () => {
    await setup({ models: [CLAUDE_CODE_MODEL] });
    await engine.submitChat({ sessionId, text: "@Cc start" });
    await adapter.waitForCall(1);
    const b = await engine.submitChat({ sessionId, text: "S1" });
    const c = await engine.submitChat({ sessionId, text: "S2" });
    await sleep(20);
    expect(adapter.calls).toHaveLength(1);

    adapter.release();
    await adapter.waitForCall(2);
    const merged = lastUser(adapter.calls[1]);
    expect(merged.indexOf("S1")).toBeGreaterThan(-1);
    expect(merged.indexOf("S2")).toBeGreaterThan(merged.indexOf("S1"));
    // The first turn replied after S1 and S2 were written.
    expect(merged).toContain("Since then you replied once");
    adapter.release();
    await turnsFinished(2);
    expect(reads().map((e) => e.messageId)).toEqual([b.result.messageId!, c.result.messageId!]);
    expect(adapter.calls).toHaveLength(2);
  });

  test("Codex takes a steer mid-turn: read at once, no note, no extra turn", async () => {
    await setup({ models: [CODEX_MODEL], canSteer: true });
    await engine.submitChat({ sessionId, text: "@Codex start" });
    await adapter.waitForCall(1);
    const s = await engine.submitChat({ sessionId, text: "also check the tests" });
    expect(adapter.steered).toEqual(["also check the tests"]);
    expect(reads().map((e) => e.messageId)).toEqual([s.result.messageId!]);
    adapter.release();
    await turnsFinished(1);
    await sleep(20);
    expect(adapter.calls).toHaveLength(1);
  });

  test("edit and retract: author's unread message only, in place", async () => {
    await setup({ plan: (i) => (i === 0 ? toolStep("write", { content: "x" }) : textStep()) });
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    const b = (await engine.submitChat({ sessionId, text: "B" })).result.messageId!;
    const c = (await engine.submitChat({ sessionId, text: "C" })).result.messageId!;

    const edited = await engine.editMessage({ sessionId, messageId: b, text: "B, but better" });
    expect(edited).toMatchObject({ id: b, text: "B, but better", delivery: "unread" });
    expect(await engine.retractMessage({ sessionId, messageId: c })).toEqual({ ok: true });
    const retracted = events.find((e): e is DeliveryEvent => e.type === "message.updated" && e.messageId === c);
    expect(retracted?.message).toBeUndefined();
    expect((await transcript()).map((m) => m.text)).toEqual(["A", "B, but better"]);

    adapter.release();
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("B, but better");
    expect(lastUser(adapter.calls[1])).not.toContain("C");
    await expect(engine.editMessage({ sessionId, messageId: b, text: "too late" })).rejects.toThrow(
      "The agent has already read that message.",
    );
    await expect(engine.retractMessage({ sessionId, messageId: c })).rejects.toThrow("That message no longer exists.");
    adapter.release();
    await turnsFinished(1);
  });
});

describe("send now", () => {
  test("built-in loop: running shells move to the background and the agent reads it with a note per task", async () => {
    await setup({
      plan: (i) =>
        i === 0 ? toolStep("bash", { command: "sleep 3", yield: 60, title: "Long build" }) : textStep(),
    });
    await engine.submitChat({ sessionId, text: "Build" });
    await adapter.waitForCall(1);
    adapter.release();
    await until(() => events.some((e) => e.type === "tool.started"), "the shell to start");
    const s = await engine.submitChat({ sessionId, text: "Stop waiting for that" });
    const startedAt = Date.now();
    expect(await engine.sendMessageNow({ sessionId, messageId: s.result.messageId! })).toEqual({ ok: true });

    await adapter.waitForCall(2);
    expect(Date.now() - startedAt).toBeLessThan(2_500);
    const req = adapter.calls[1]!;
    const toolResult = req.messages.find((m) => m.role === "toolResult");
    expect(toolResult?.role === "toolResult" && toolResult.content).toContain("The user moved this to the background");
    const seen = lastUser(req);
    expect(seen).toMatch(/The user moved task sh-[a-z0-9]+ \(Long build\) to the background to send this\. It is still running/);
    expect(seen).toContain("Stop waiting for that");
    expect(seen).toContain("ran 1 tool (bash)");
    adapter.release();
    await turnsFinished(1);
  });

  test("vendor agents that can't steer are interrupted and continue with the message", async () => {
    await setup({ models: [CLAUDE_CODE_MODEL] });
    await engine.submitChat({ sessionId, text: "@Cc start" });
    await adapter.waitForCall(1);
    const s = await engine.submitChat({ sessionId, text: "Do this instead" });
    await engine.sendMessageNow({ sessionId, messageId: s.result.messageId! });

    await adapter.waitForCall(2);
    const seen = lastUser(adapter.calls[1]);
    expect(seen).toContain("The user interrupted your previous step (writing a reply) to send this.");
    expect(seen).toContain("Do this instead");
    expect(finishedTurns()[0]).toMatchObject({ stopped: false });
    expect(finishedTurns()[0]!.error).toBeUndefined();
    adapter.release();
    await turnsFinished(2);
  });

  test("a vendor tool still running when its turn is interrupted ends as interrupted", async () => {
    // Starts a tool, then (like a vendor that never reports the tool again) stops at the interrupt.
    let calls = 0;
    const vendor: ModelProviderAdapter = {
      async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
        if (calls++ > 0) {
          yield { type: "done", stopReason: "stop" };
          return;
        }
        yield { type: "external_tool_update", id: "t-long", name: "bash", title: "sleep 100", status: "running", command: "sleep 100" };
        if (req.signal?.aborted) return;
        await new Promise<void>((resolve) => req.signal?.addEventListener("abort", () => resolve(), { once: true }));
      },
    };
    engine = makeEngine(vendor, [CLAUDE_CODE_MODEL]);
    const own: DaemonEvent[] = [];
    events = own;
    engine.onEvent((e) => own.push(e));
    sessionId = (await engine.createSession({ cwd: root })).id;

    await engine.submitChat({ sessionId, text: "@Cc start" });
    await until(() => own.some((e) => e.type === "tool.started"), "tool start");
    const s = await engine.submitChat({ sessionId, text: "Do this instead" });
    await engine.sendMessageNow({ sessionId, messageId: s.result.messageId! });
    await until(() => own.some((e) => e.type === "tool.finished"), "tool end");
    const finished = own.find((e): e is Extract<DaemonEvent, { type: "tool.finished" }> => e.type === "tool.finished")!;
    expect(finished.tool.status).toBe("interrupted");
    expect(finished.tool.exitCode).toBeUndefined();
    await turnsFinished(2);
  });

  test("when idle (after a stop), sending now starts a turn with it", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    const s = await engine.submitChat({ sessionId, text: "B" });
    engine.stopChat(sessionId);
    await turnsFinished(1);
    await sleep(30);
    // A stop holds unread messages back.
    expect(adapter.calls).toHaveLength(1);
    expect((await transcript()).at(-1)?.delivery).toBe("unread");

    await engine.sendMessageNow({ sessionId, messageId: s.result.messageId! });
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("B");
    adapter.release();
    await turnsFinished(2);
    await expect(engine.sendMessageNow({ sessionId, messageId: s.result.messageId! })).rejects.toThrow(
      "already read",
    );
  });
});

describe("move to background (a running card's menu)", () => {
  test("built-in loop: the shell's call returns at once with the user's note; its end wakes the agent", async () => {
    await setup({
      plan: (i) =>
        i === 0 ? toolStep("bash", { command: "sleep 1.5; echo built-it", yield: 60, title: "Long build" }) : textStep(),
    });
    await engine.submitChat({ sessionId, text: "Build" });
    await adapter.waitForCall(1);
    adapter.release();
    await until(() => events.some((e) => e.type === "tool.started"), "the shell to start");
    const started = events.find((e): e is Extract<DaemonEvent, { type: "tool.started" }> => e.type === "tool.started")!;
    expect(started.tool.canBackground).toBe(true);

    const movedAt = Date.now();
    expect(await engine.backgroundTool(sessionId, started.tool.id)).toEqual({ moved: true });
    await adapter.waitForCall(2);
    expect(Date.now() - movedAt).toBeLessThan(1_000);
    const toolResult = adapter.calls[1]!.messages.find((m) => m.role === "toolResult");
    expect(toolResult?.role === "toolResult" && toolResult.content).toContain("The user moved this to the background. It is still running");
    expect(events.some((e) => e.type === "tool.backgrounded" && e.toolId === started.tool.id)).toBe(true);
    // Once moved, there's nothing left to move.
    expect(await engine.backgroundTool(sessionId, started.tool.id)).toEqual({ moved: false });
    adapter.release();
    await turnsFinished(1);

    // Its end reaches the agent as any background shell's does: a note, and a turn.
    await adapter.waitForCall(3);
    expect(lastUser(adapter.calls[2])).toContain('Background shell "Long build" finished (exit 0)');
    expect(lastUser(adapter.calls[2])).toContain("built-it");
    adapter.release();
    await turnsFinished(2);
  });

  test("a vendor's own command its agent can't move (Codex, ACP): refused; one it can is passed to its adapter", async () => {
    const asked: Array<[string, string]> = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const vendor: ModelProviderAdapter = {
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: "external_tool_update", id: "codex-cmd", name: "bash", title: "sleep 100", status: "running", command: "sleep 100" };
        yield { type: "external_tool_update", id: "cc-cmd", name: "bash", title: "sleep 100", status: "running", command: "sleep 100", canBackground: true };
        await gate;
        yield { type: "external_tool_update", id: "codex-cmd", name: "bash", title: "sleep 100", status: "completed" };
        yield { type: "external_tool_update", id: "cc-cmd", name: "bash", title: "sleep 100", status: "completed" };
        yield { type: "done", stopReason: "stop" };
      },
      async backgroundTask(sessionKey: string, toolUseId: string) {
        asked.push([sessionKey, toolUseId]);
        return true;
      },
    };
    engine = makeEngine(vendor, [CLAUDE_CODE_MODEL]);
    const own: DaemonEvent[] = [];
    events = own;
    engine.onEvent((e) => own.push(e));
    sessionId = (await engine.createSession({ cwd: root })).id;
    await engine.submitChat({ sessionId, text: "@Cc start" });
    await until(() => own.filter((e) => e.type === "tool.started").length >= 2, "both cards");
    const cards = own.filter((e): e is Extract<DaemonEvent, { type: "tool.started" }> => e.type === "tool.started");
    expect(cards.find((e) => e.tool.id === "codex-cmd")!.tool.canBackground).toBeUndefined();
    expect(cards.find((e) => e.tool.id === "cc-cmd")!.tool.canBackground).toBe(true);

    expect(await engine.backgroundTool(sessionId, "codex-cmd")).toEqual({ moved: false });
    expect(await engine.backgroundTool(sessionId, "no-such-tool")).toEqual({ moved: false });
    expect(asked).toEqual([]);
    expect(await engine.backgroundTool(sessionId, "cc-cmd")).toEqual({ moved: true });
    expect(asked).toEqual([[sessionId, "cc-cmd"]]);
    release();
    await turnsFinished(1);
    // Ended: nothing to move.
    expect(await engine.backgroundTool(sessionId, "cc-cmd")).toEqual({ moved: false });
  });
});

describe("scheduled messages", () => {
  const turnEnd = { kind: "turnEnd" } as const;

  test("turnEnd items fire one at a time, in order, when the turn ends", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    const b = (await engine.submitChat({ sessionId, text: "B", schedule: turnEnd })).result.scheduled!;
    const c = (await engine.submitChat({ sessionId, text: "C", schedule: turnEnd })).result.scheduled!;
    expect(b).toMatchObject({ text: "B", trigger: turnEnd, state: "waiting", author: { id: "owner" } });
    expect(events.filter((e) => e.type === "schedule.updated").at(-1)).toMatchObject({
      schedule: { paused: false, items: [{ id: b.id }, { id: c.id }] },
    });
    // Scheduled messages wait outside the transcript.
    expect((await transcript()).map((m) => m.text)).toEqual(["A"]);

    adapter.release();
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("B");
    expect((await engine.getSession(sessionId))!.schedules[0]!.items.map((i) => i.text)).toEqual(["C"]);
    adapter.release();
    await adapter.waitForCall(3);
    expect(lastUserText(adapter.calls[2])).toBe("C");
    adapter.release();
    await turnsFinished(3);
    expect(adapter.maxActive).toBe(1);
    expect(fired.map((f) => f.item.text)).toEqual(["B", "C"]);
    expect(fired[0]!.messageId).toEqual(expect.any(String));
    expect((await engine.getSession(sessionId))!.schedules).toEqual([]);
  });

  test("turnEnd while idle has no turn to wait for", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "now-ish", schedule: turnEnd });
    await adapter.waitForCall(1);
    adapter.release();
    await turnsFinished(1);
  });

  test("update, move and remove; a turnEnd item being sent can no longer change", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    const b = (await engine.submitChat({ sessionId, text: "B", schedule: turnEnd })).result.scheduled!;
    const c = (await engine.submitChat({ sessionId, text: "C", schedule: turnEnd })).result.scheduled!;
    const d = (await engine.submitChat({ sessionId, text: "D", schedule: turnEnd })).result.scheduled!;

    await engine.moveSchedule({ sessionId, itemId: d.id, index: 0 });
    expect((await engine.updateSchedule({ sessionId, itemId: c.id, text: "C edited" })).text).toBe("C edited");
    await engine.removeSchedule({ sessionId, itemId: b.id });
    expect((await engine.getSession(sessionId))!.schedules[0]!.items.map((i) => i.text)).toEqual(["D", "C edited"]);
    await expect(engine.removeSchedule({ sessionId, itemId: b.id })).rejects.toThrow(
      "That scheduled message has already been sent or removed.",
    );

    adapter.release();
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("D");
    await expect(engine.updateSchedule({ sessionId, itemId: d.id, text: "again" })).rejects.toThrow();
    adapter.release();
    await adapter.waitForCall(3);
    expect(lastUserText(adapter.calls[2])).toBe("C edited");
    adapter.release();
    await turnsFinished(3);
    expect(adapter.calls).toHaveLength(3);
  });

  test("stop pauses turnEnd items only; resume (or any new send) carries on", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    await engine.submitChat({ sessionId, text: "B", schedule: turnEnd });
    await engine.submitChat({ sessionId, text: "later", schedule: { kind: "delay", minutes: 60 } });

    expect(engine.stopChat(sessionId)).toBe(true);
    await turnsFinished(1);
    await sleep(30);
    expect(adapter.calls).toHaveLength(1);
    const schedule = (await engine.getSession(sessionId))!.schedules[0]!;
    expect(schedule.paused).toBe(true);
    // Time triggers keep their time.
    expect(schedule.items.map((i) => [i.text, i.state])).toEqual([
      ["B", "waiting"],
      ["later", "waiting"],
    ]);

    await engine.resumeSchedule(sessionId);
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("B");
    adapter.release();
    await turnsFinished(2);

    // Stop again with an item waiting, then a plain send: it runs, then the item.
    await engine.submitChat({ sessionId, text: "C" });
    await adapter.waitForCall(3);
    await engine.submitChat({ sessionId, text: "D", schedule: turnEnd });
    engine.stopChat(sessionId);
    await turnsFinished(3);
    await engine.submitChat({ sessionId, text: "E" });
    await adapter.waitForCall(4);
    expect(lastUserText(adapter.calls[3])).toBe("E");
    adapter.release();
    await adapter.waitForCall(5);
    expect(lastUserText(adapter.calls[4])).toBe("D");
    adapter.release();
    await turnsFinished(5);
  });

  test("stop with no turnEnd items pauses nothing", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    engine.stopChat(sessionId);
    await turnsFinished(1);
    expect((await engine.getSession(sessionId))!.schedules).toEqual([]);
  });

  test("time triggers fire like a plain send (an unread steer when busy) and tell the push hook", async () => {
    await setup({ plan: (i) => (i === 0 ? toolStep("write", { content: "x" }) : textStep()) });
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    const at = new Date(Date.now() + 150).toISOString();
    const item = (await engine.submitChat({ sessionId, text: "Ping", schedule: { kind: "at", at } })).result.scheduled!;
    expect(item.fireAt).toBe(at);
    const delayed = (await engine.submitChat({ sessionId, text: "x", schedule: { kind: "delay", minutes: 5 } })).result
      .scheduled!;
    expect(Date.parse(delayed.fireAt!) - Date.now()).toBeGreaterThan(4.9 * 60_000);

    await until(() => fired.length === 1, "the scheduled message to fire");
    expect(fired[0]).toMatchObject({ sessionId, item: { id: item.id, text: "Ping" }, messageId: expect.any(String) });
    expect((await transcript()).at(-1)).toMatchObject({ text: "Ping", delivery: "unread", steered: true });
    adapter.release();
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("Ping");
    adapter.release();
    await turnsFinished(1);
    expect((await engine.getSession(sessionId))!.schedules[0]!.items.map((i) => i.text)).toEqual(["x"]);
    await expect(
      engine.submitChat({ sessionId, text: "bad", schedule: { kind: "at", at: "not a date" } }),
    ).rejects.toThrow("That time isn't a valid date and time.");
  });

  test("time triggers fire while stopped", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    engine.stopChat(sessionId);
    await turnsFinished(1);
    await engine.submitChat({ sessionId, text: "Wake", schedule: { kind: "at", at: new Date(Date.now() + 50).toISOString() } });
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("Wake");
    adapter.release();
    await turnsFinished(2);
  });

  test("usageReset fires when the exhausted limit resets, once that time is known", async () => {
    // Set when it is reported, not now: past before the turn ends, the item would fire before it is seen waiting.
    let resetsAt = "";
    const exhausted = (): UsageLimit[] => [{ label: "5h", remainingPercent: 0, resetsAt: (resetsAt = new Date(Date.now() + 1_500).toISOString()) }];
    await setup({
      plan: (i) =>
        i === 0
          ? [
              {
                type: "usage",
                cacheStats: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 },
                usageLimits: exhausted(),
              },
              ...textStep("out of usage"),
            ]
          : textStep(),
    });
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    const item = (await engine.submitChat({ sessionId, text: "Carry on", schedule: { kind: "usageReset" } })).result
      .scheduled!;
    expect(item.fireAt).toBeUndefined();

    adapter.release();
    await turnsFinished(1);
    await until(
      async () => (await engine.getSession(sessionId))!.schedules[0]?.items[0]?.fireAt === resetsAt,
      "the reset time",
    );
    await adapter.waitForCall(2);
    expect(lastUserText(adapter.calls[1])).toBe("Carry on");
    expect(fired.map((f) => f.item.trigger.kind)).toEqual(["usageReset"]);
    adapter.release();
    await turnsFinished(2);
  });

  test("usageReset with known limits: the latest exhausted reset, else the next one", async () => {
    const soon = new Date(Date.now() + 60 * 60_000).toISOString();
    const later = new Date(Date.now() + 5 * 60 * 60_000).toISOString();
    await setup({
      models: [
        { ...PI_MODEL, usageLimits: [{ label: "5h", remainingPercent: 40, resetsAt: later }, { label: "1h", remainingPercent: 70, resetsAt: soon }] },
        {
          ...PI_MODEL,
          id: "other",
          agentAlias: "Other",
          usageLimits: [
            { label: "5h", used: 10, limit: 10, resetsAt: soon },
            { label: "week", remainingPercent: 0, resetsAt: later },
          ],
        },
      ],
    });
    const next = await engine.submitChat({ sessionId, text: "x", schedule: { kind: "usageReset", agent: "Claude" } });
    expect(next.result.scheduled!.fireAt).toBe(soon);
    const exhausted = await engine.submitChat({ sessionId, text: "y", schedule: { kind: "usageReset", agent: "Other" } });
    expect(exhausted.result.scheduled!.fireAt).toBe(later);
  });

  test("persisted with the full payload; after a restart turnEnd is paused and overdue time items are missed", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "A" });
    await adapter.waitForCall(1);
    await engine.submitChat({
      sessionId,
      text: "B with a file",
      schedule: turnEnd,
      files: [{ label: "plan.md", path: join(root, "plan.md") }],
      attachments: [{ name: "pic.png", kind: "image", mimeType: "image/png", base64: "iVBORw0KGgo=" }],
    });
    const soon = (
      await engine.submitChat({ sessionId, text: "Soon", schedule: { kind: "at", at: new Date(Date.now() + 400).toISOString() } })
    ).result.scheduled!;
    await engine.submitChat({ sessionId, text: "Tomorrow", schedule: { kind: "delay", minutes: 24 * 60 } });
    await engine.schedules.flush(sessionId);
    const file = join(root, "chat", sessionId, "schedule.json");
    const onDisk = JSON.parse(await readFile(file, "utf8"));
    expect(onDisk.schedules[0].items[0].payload.attachments[0].base64).toBe("iVBORw0KGgo=");
    if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

    // The daemon goes away before "Soon" is due...
    engine.stopChat(sessionId);
    await turnsFinished(1);
    await engine.shutdown();
    await sleep(500);

    // ...and a new one starts over the same storage.
    const adapter2 = new GatedAdapter();
    const engine2 = makeEngine(adapter2);
    const fired2: ScheduleFiredEvent[] = [];
    engine2.onScheduleFired((e) => fired2.push(e));
    await engine2.schedulesReady;
    const detail = await engine2.getSession(sessionId);
    expect(detail!.schedules).toEqual([
      expect.objectContaining({
        paused: true,
        items: [
          expect.objectContaining({ text: "B with a file", attachmentCount: 1, fileCount: 1, state: "waiting" }),
          expect.objectContaining({ text: "Soon", state: "missed" }),
          expect.objectContaining({ text: "Tomorrow", state: "waiting" }),
        ],
      }),
    ]);
    await sleep(50);
    expect(adapter2.calls).toHaveLength(0);

    // Rescheduling clears missed; sending now sends.
    const moved = await engine2.updateSchedule({ sessionId, itemId: soon.id, trigger: { kind: "delay", minutes: 10 } });
    expect(moved).toMatchObject({ state: "waiting", trigger: { kind: "delay", minutes: 10 } });
    await engine2.sendScheduleNow({ sessionId, itemId: soon.id });
    await adapter2.waitForCall(1);
    expect(lastUserText(adapter2.calls[0])).toBe("Soon");
    // A user's send now isn't a schedule firing on its own.
    expect(fired2).toEqual([]);
    adapter2.release();
    // The plain send lifted the pause: B follows.
    await adapter2.waitForCall(2);
    expect(lastUserText(adapter2.calls[1])).toContain("B with a file");
    adapter2.release();
  });

  test("a phase-1 queue.json comes back as paused turnEnd items", async () => {
    const id = "legacy1";
    await store.createSession({ id, cwd: root });
    const dir = join(root, "chat", id);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "queue.json"),
      JSON.stringify({
        queues: [
          {
            paused: false,
            items: [
              { id: "q-1", mode: "queue", author: { id: "owner", kind: "owner", name: "me" }, createdAt: "2026-01-01T00:00:00Z", payload: { text: "old" } },
            ],
          },
        ],
      }),
    );
    adapter = new GatedAdapter();
    engine = makeEngine(adapter);
    await engine.schedulesReady;
    expect((await engine.getSession(id))!.schedules).toEqual([
      expect.objectContaining({ paused: true, items: [expect.objectContaining({ id: "q-1", text: "old", trigger: { kind: "turnEnd" } })] }),
    ]);
    await engine.schedules.flush(id);
    await expect(stat(join(dir, "queue.json"))).rejects.toThrow();
  });
});

describe("over RPC", () => {
  test("guests schedule with every trigger, see updates, and touch only their own unless driving", async () => {
    await setup();
    const server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
    const { url } = server.start();
    const clients: TestClient[] = [];
    try {
      const owner = await TestClient.connect(url, server.access.getOwnerToken());
      clients.push(owner);
      const { invite, token } = await owner.call<{ invite: { id: string }; token: string }>("invite.create", {
        sessionId,
        level: "chat",
      });
      const guest = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
      clients.push(guest);

      await owner.call("chat.send", { sessionId, text: "A" });
      await adapter.waitForCall(1);
      type Scheduled = { scheduled: { id: string; author: { kind: string; name: string } } };
      const mine = await guest.call<Scheduled>("chat.send", { sessionId, text: "guest item", schedule: { kind: "turnEnd" } });
      expect(mine.scheduled.author).toMatchObject({ kind: "guest", name: "Sam" });
      for (const schedule of [
        { kind: "delay", minutes: 5 },
        { kind: "at", at: new Date(Date.now() + 3_600_000).toISOString() },
        { kind: "usageReset" },
      ]) {
        expect(await guest.call("chat.send", { sessionId, text: "t", schedule })).toMatchObject({ accepted: true });
      }
      const theirs = await owner.call<Scheduled>("chat.send", { sessionId, text: "owner item", schedule: { kind: "turnEnd" } });
      await guest.waitForEvent((e) => e.type === "schedule.updated");

      await guest.call("schedule.update", { sessionId, itemId: mine.scheduled.id, text: "guest item, edited" });
      await guest.call("schedule.move", { sessionId, itemId: mine.scheduled.id, index: 1 });
      expect(await rpcErrorCode(guest.call("schedule.remove", { sessionId, itemId: theirs.scheduled.id }))).toBe(
        RpcErrorCodes.forbidden,
      );
      expect(await rpcErrorCode(guest.call("schedule.sendNow", { sessionId, itemId: theirs.scheduled.id }))).toBe(
        RpcErrorCodes.forbidden,
      );
      expect(await rpcErrorCode(guest.call("schedule.resume", { sessionId }))).toBe(RpcErrorCodes.forbidden);

      await owner.call("invite.update", { id: invite.id, level: "drive" });
      await guest.waitForEvent((e) => e.type === "access.changed");
      expect(await guest.call("schedule.remove", { sessionId, itemId: theirs.scheduled.id })).toEqual({ ok: true });
      expect(await guest.call("chat.stop", { sessionId })).toEqual({ stopped: true });
      await turnsFinished(1);
      const detail = await guest.call<{ schedules: Array<{ paused: boolean }> }>("session.get", { id: sessionId });
      expect(detail.schedules).toEqual([expect.objectContaining({ paused: true })]);
      expect(await guest.call("schedule.resume", { sessionId })).toEqual({ ok: true });
      await adapter.waitForCall(2);
      expect(lastUserText(adapter.calls[1])).toBe("guest item, edited");
      adapter.release();
      await turnsFinished(2);
    } finally {
      for (const c of clients) c.close();
      await server.stop();
    }
  });
});
