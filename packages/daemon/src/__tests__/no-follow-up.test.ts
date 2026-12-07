import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type DaemonEvent, type ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, SteerRequest, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { endOfTurnDelivery, NO_FOLLOW_UP_LEAD } from "../engine/no-follow-up.ts";
import { withoutNativeDelivered } from "../models/native/common.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";

// Sending without follow-up: a note that never starts or steers a turn.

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

/** Codex: steers mid-turn and injects into its history between turns. */
const CODEX_MODEL: ModelInfo = {
  ...PI_MODEL,
  id: "codex-test",
  provider: "mockcodex",
  transport: "codex-app-server",
  displayName: "Codex Test",
  agentAlias: "Codex",
};

/** Claude Code (and ACP, agy): neither. */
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

/** Each stream call waits until released (or aborted), then plays `plan(callIndex)`. */
class GatedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  readonly steered: string[] = [];
  readonly injected: string[] = [];
  steer?: (req: SteerRequest) => Promise<boolean>;
  inject?: (req: SteerRequest) => Promise<boolean>;
  private readonly gates: Array<() => void> = [];

  constructor(
    private readonly plan: (index: number) => StreamChunk[],
    vendor: boolean,
  ) {
    if (vendor) {
      this.steer = async (req) => {
        this.steered.push(req.text);
        return true;
      };
      this.inject = async (req) => {
        this.injected.push(req.text);
        return true;
      };
    }
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const index = this.calls.length;
    this.calls.push(req);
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
  }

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

function lastUser(req: StreamRequest | undefined) {
  const msgs = req?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "user") return m;
  }
  return undefined;
}

const toolStep = (name: string, args: Record<string, unknown>): StreamChunk[] => [
  { type: "tool_call_done", id: `call-${Math.random().toString(36).slice(2, 8)}`, name, arguments: args },
  { type: "done", stopReason: "toolUse" },
];
const textStep = (text = "done"): StreamChunk[] => [
  { type: "text_delta", delta: text },
  { type: "done", stopReason: "stop" },
];

let root: string;
let store: SessionStore;
let adapter: GatedAdapter;
let engine: SessionEngine;
let events: DaemonEvent[];
let sessionId: string;
const engines: SessionEngine[] = [];

async function setup(
  opts: { plan?: (index: number) => StreamChunk[]; model?: ModelInfo; others?: ModelInfo[] } = {},
) {
  const model = opts.model ?? PI_MODEL;
  const models = [model, ...(opts.others ?? [])];
  adapter = new GatedAdapter(opts.plan ?? (() => textStep()), model === CODEX_MODEL);
  const registry = new ModelRegistry({
    enableAgyProbe: false,
    customAdapters: new Map(models.map((m) => [m.provider, adapter] as const)),
  });
  registry.registerModels(models);
  engine = new SessionEngine({ store, registry });
  engines.push(engine);
  const own: DaemonEvent[] = [];
  events = own;
  engine.onEvent((e) => own.push(e));
  sessionId = (await engine.createSession({ cwd: root })).id;
}

const turnsStarted = () => events.filter((e) => e.type === "turn.started" && !e.subagentId).length;
const turnsFinished = () => events.filter((e) => e.type === "turn.finished" && !e.subagentId).length;
const reads = () =>
  events.filter((e): e is DeliveryEvent => e.type === "message.updated" && e.message?.delivery === "read").map((e) => e.messageId);
const transcript = async () => (await engine.getSession(sessionId))!.messages;

async function note(text: string): Promise<string> {
  const { result } = await engine.submitChat({ sessionId, text, noFollowUp: true });
  return result.messageId!;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-nfu-"));
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
});

afterEach(async () => {
  for (const e of engines.splice(0)) await e.shutdown();
  await sleep(20);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("end-of-turn delivery per transport", () => {
  test("built-in loop: into its history; Codex: inject; Claude Code, ACP, agy: next turn", () => {
    expect(endOfTurnDelivery(PI_MODEL, false)).toBe("history");
    expect(endOfTurnDelivery(CODEX_MODEL, true)).toBe("inject");
    expect(endOfTurnDelivery(CLAUDE_CODE_MODEL, false)).toBeNull();
    expect(endOfTurnDelivery({ ...PI_MODEL, transport: "acp" } as ModelInfo, false)).toBeNull();
    expect(endOfTurnDelivery({ ...PI_MODEL, transport: "agy-acp" } as ModelInfo, false)).toBeNull();
  });

  test("a carried-on vendor thread's prompt leaves out what was injected", () => {
    const messages = withoutNativeDelivered([
      { role: "user", content: "start" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "NOTE ONE\n\nNOTE TWO\n\nnext question", nativeDelivered: ["NOTE ONE", "NOTE TWO"] },
    ]);
    expect(messages[2]).toEqual({ role: "user", content: "next question" });
  });
});

describe("idle", () => {
  test("no turn starts; the next turn reads every note first, in order, then the message", async () => {
    await setup();
    const a = await note("Note A");
    const b = await note("Note B");
    await sleep(30);
    expect(turnsStarted()).toBe(0);
    expect(adapter.calls).toHaveLength(0);
    const sent = events.find((e): e is UserMessageEvent => e.type === "user.message" && e.message.id === a);
    expect(sent?.message).toMatchObject({ delivery: "unread", noFollowUp: true });
    expect(sent?.message.steered).toBeUndefined();
    expect((await transcript()).map((m) => [m.text, m.delivery, m.noFollowUp])).toEqual([
      ["Note A", "unread", true],
      ["Note B", "unread", true],
    ]);

    const { result, done } = await engine.submitChat({ sessionId, text: "Now do it" });
    await adapter.waitForCall(1);
    const seen = lastUser(adapter.calls[0])!.content;
    expect(seen.indexOf(`${NO_FOLLOW_UP_LEAD}\n\nNote A`)).toBeGreaterThanOrEqual(0);
    expect(seen.indexOf("Note B")).toBeGreaterThan(seen.indexOf("Note A"));
    expect(seen.indexOf("Now do it")).toBeGreaterThan(seen.indexOf("Note B"));
    adapter.release();
    await done;
    expect(reads()).toEqual([a, b]);
    expect(turnsStarted()).toBe(1);
    expect((await transcript()).map((m) => [m.text, m.delivery, Boolean(m.readAt)])).toEqual([
      ["Note A", "read", true],
      ["Note B", "read", true],
      ["Now do it", undefined, false],
    ]);
    expect(result.messageId).toEqual(expect.any(String));
  });

  test("any turn start reads them: an agent woken by a notification", async () => {
    await setup();
    const a = await note("FYI the build is red");
    await engine.notifyAgent({ sessionId, message: "Background job finished." });
    await adapter.waitForCall(1);
    expect(lastUser(adapter.calls[0])!.content).toContain("FYI the build is red");
    adapter.release();
    await until(() => turnsFinished() === 1, "the woken turn");
    expect(reads()).toEqual([a]);
  });

  test("a stop holds them back like other unread messages, and a note doesn't lift it", async () => {
    await setup();
    await engine.submitChat({ sessionId, text: "go" });
    await adapter.waitForCall(1);
    engine.stopChat(sessionId);
    await until(() => turnsFinished() === 1, "the stopped turn");
    await sleep(30);
    const a = await note("later");
    await engine.notifyAgent({ sessionId, message: "job done" });
    await adapter.waitForCall(2);
    expect(lastUser(adapter.calls[1])!.content).not.toContain("later");
    adapter.release();
    await until(() => turnsFinished() === 2, "the woken turn");
    expect(reads()).not.toContain(a);
  });
});

describe("busy", () => {
  test("built-in loop: never read mid-turn, read into its history when the turn ends, no extra turn", async () => {
    await setup({ plan: (i) => (i === 0 ? toolStep("write", { content: "Working" }) : textStep()) });
    await engine.submitChat({ sessionId, text: "Build it" });
    await adapter.waitForCall(1);
    const a = await note("I'll be out for an hour");
    adapter.release();
    await adapter.waitForCall(2);
    // The next step of the same turn doesn't see it.
    expect(JSON.stringify(adapter.calls[1]!.messages)).not.toContain("out for an hour");
    expect(reads()).toEqual([]);
    adapter.release();
    await until(() => reads().includes(a), "the note to be read at turn end");
    await sleep(30);
    expect(turnsStarted()).toBe(1);
    expect(adapter.calls).toHaveLength(2);
    // Read after the turn's last reply, so the next turn has it in context.
    const read = (await store.readLog(sessionId)).filter((e) => e.type === "message_state" && e.change === "read");
    expect(read).toHaveLength(1);
    const agentText = (read[0] as { agentText: string }).agentText;
    expect(agentText).toContain(`${NO_FOLLOW_UP_LEAD}\n\nI'll be out for an hour`);
    expect(agentText).toContain("Sent while you were working. Since then you replied");

    const next = await engine.submitChat({ sessionId, text: "Back" });
    await adapter.waitForCall(3);
    const roles = adapter.calls[2]!.messages.map((m) => m.role);
    expect(roles.at(-1)).toBe("user");
    expect(lastUser(adapter.calls[2])!.content).toContain("out for an hour");
    adapter.release();
    await next.done;
  });

  test("Codex: not steered; injected into its thread when the turn ends, no extra turn", async () => {
    await setup({ model: CODEX_MODEL });
    await engine.submitChat({ sessionId, text: "@Codex start" });
    await adapter.waitForCall(1);
    const a = await note("prefer small commits");
    expect(adapter.steered).toEqual([]);
    expect(reads()).toEqual([]);
    adapter.release();
    await until(() => reads().includes(a), "the inject");
    expect(adapter.injected).toHaveLength(1);
    expect(adapter.injected[0]).toContain(`${NO_FOLLOW_UP_LEAD}\n\nprefer small commits`);
    await sleep(30);
    expect(adapter.calls).toHaveLength(1);

    // The next turn's newest user message marks it as already in Codex's thread.
    const next = await engine.submitChat({ sessionId, text: "next" });
    await adapter.waitForCall(2);
    const last = lastUser(adapter.calls[1])!;
    expect(last.nativeDelivered).toEqual([adapter.injected[0]!]);
    const prompt = withoutNativeDelivered(adapter.calls[1]!.messages).at(-1)!.content;
    expect(prompt).toEndWith("next");
    expect(prompt).not.toContain("prefer small commits");
    adapter.release();
    await next.done;
  });

  test("Codex inject failing: kept for the next turn's start", async () => {
    await setup({ model: CODEX_MODEL });
    adapter.inject = async () => false;
    await engine.submitChat({ sessionId, text: "@Codex start" });
    await adapter.waitForCall(1);
    const a = await note("context for later");
    adapter.release();
    await until(() => turnsFinished() === 1, "turn 1");
    await sleep(30);
    expect(reads()).toEqual([]);
    const next = await engine.submitChat({ sessionId, text: "next" });
    await adapter.waitForCall(2);
    expect(reads()).toEqual([a]);
    expect(lastUser(adapter.calls[1])!.nativeDelivered).toBeUndefined();
    expect(lastUser(adapter.calls[1])!.content).toContain("context for later");
    adapter.release();
    await next.done;
  });

  test("Claude Code: waits for the next turn, which it never starts on its own", async () => {
    await setup({ model: CLAUDE_CODE_MODEL });
    await engine.submitChat({ sessionId, text: "@Cc start" });
    await adapter.waitForCall(1);
    const a = await note("the API key is in .env.local");
    adapter.release();
    await until(() => turnsFinished() === 1, "turn 1");
    await sleep(50);
    expect(adapter.calls).toHaveLength(1);
    expect(reads()).toEqual([]);
    expect((await transcript()).at(-1)).toMatchObject({ id: a, delivery: "unread", noFollowUp: true });

    const next = await engine.submitChat({ sessionId, text: "deploy" });
    await adapter.waitForCall(2);
    const merged = lastUser(adapter.calls[1])!.content;
    expect(merged.indexOf("the API key is in .env.local")).toBeLessThan(merged.indexOf("deploy"));
    adapter.release();
    await next.done;
    expect(reads()).toEqual([a]);
  });

  test("a plain steer still starts the next turn and takes the notes with it", async () => {
    await setup({ model: CLAUDE_CODE_MODEL });
    await engine.submitChat({ sessionId, text: "@Cc start" });
    await adapter.waitForCall(1);
    const a = await note("note");
    const s = (await engine.submitChat({ sessionId, text: "steer" })).result.messageId!;
    adapter.release();
    await adapter.waitForCall(2);
    adapter.release();
    await until(() => turnsFinished() === 2, "turn 2");
    expect(reads()).toEqual([a, s]);
  });
});

describe("while pending", () => {
  test("edit and retract like any unread message; no send now; not with a schedule", async () => {
    await setup();
    const a = await note("first draft");
    const b = await note("take this back");
    expect(await engine.editMessage({ sessionId, messageId: a, text: "second draft" })).toMatchObject({
      id: a,
      text: "second draft",
      delivery: "unread",
      noFollowUp: true,
    });
    expect(await engine.retractMessage({ sessionId, messageId: b })).toEqual({ ok: true });
    await expect(engine.sendMessageNow({ sessionId, messageId: a })).rejects.toThrow("sent without follow-up");
    await expect(
      engine.submitChat({ sessionId, text: "x", noFollowUp: true, schedule: { kind: "turnEnd" } }),
    ).rejects.toThrow("can't be scheduled");
    await sleep(20);
    expect(turnsStarted()).toBe(0);

    const { done } = await engine.submitChat({ sessionId, text: "go" });
    await adapter.waitForCall(1);
    const seen = lastUser(adapter.calls[0])!.content;
    expect(seen).toContain("second draft");
    expect(seen).not.toContain("first draft");
    expect(seen).not.toContain("take this back");
    adapter.release();
    await done;
    expect(reads()).toEqual([a]);
    await expect(engine.editMessage({ sessionId, messageId: a, text: "too late" })).rejects.toThrow(
      "The agent has already read that message.",
    );
  });
});

describe("routing", () => {
  /** A second built-in-loop model the notes name. */
  const OTHER: ModelInfo = { ...PI_MODEL, id: "gem-test", provider: "mockgem", displayName: "Gem Test", agentAlias: "Gem" };
  const agents = async () => (await store.loadMeta(sessionId))!.activeAgents.map((m) => m.agent);
  const modelOf = (req: StreamRequest | undefined) => `${req?.model.provider}/${req?.model.id}`;

  test("a note's mentions, leading or not, never change who answers or the agent order", async () => {
    await setup({ others: [OTHER] });
    const first = await engine.submitChat({ sessionId, text: "@Claude hi" });
    await adapter.waitForCall(1);
    adapter.release();
    await first.done;
    const before = await agents();
    expect(before[0]).toBe("Claude");

    await note("@Gem takes the next one");
    await note("and tell @Gem about the cache");
    await sleep(30);
    expect(await agents()).toEqual(before);

    const next = await engine.submitChat({ sessionId, text: "Carry on" });
    await adapter.waitForCall(2);
    expect(modelOf(adapter.calls[1])).toBe("mock/claude-test");
    const seen = lastUser(adapter.calls[1])!.content;
    // The agent reads each note as typed.
    expect(seen).toContain(`${NO_FOLLOW_UP_LEAD}\n\n@Gem takes the next one`);
    expect(seen).toContain(`${NO_FOLLOW_UP_LEAD}\n\nand tell @Gem about the cache`);
    expect(seen).not.toContain("<AGENT ");
    expect(seen).not.toContain("tc switch");
    expect(seen).not.toContain("tc delegate");
    adapter.release();
    await next.done;
    expect(await agents()).toEqual(before);
    // The stored message keeps its mention chips for the transcript.
    const shown = (await transcript()).find((m) => m.text === "@Gem takes the next one");
    expect(shown?.mentions.map((m) => m.agent)).toEqual(["Gem"]);
  });

  test("a note read at the end of a turn doesn't route the next one", async () => {
    await setup({ others: [OTHER] });
    const first = await engine.submitChat({ sessionId, text: "@Claude build it" });
    await adapter.waitForCall(1);
    const a = await note("@Gem should review this later");
    adapter.release();
    await first.done;
    await until(() => reads().includes(a), "the note to be read at turn end");
    expect((await agents())[0]).toBe("Claude");

    const next = await engine.submitChat({ sessionId, text: "Next step" });
    await adapter.waitForCall(2);
    expect(modelOf(adapter.calls[1])).toBe("mock/claude-test");
    adapter.release();
    await next.done;
  });
});

describe("over RPC", () => {
  test("guests who may chat can send without follow-up; view-only guests can't", async () => {
    await setup();
    const server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1" });
    const { url } = server.start();
    const clients: TestClient[] = [];
    try {
      const owner = await TestClient.connect(url, server.access.getOwnerToken());
      clients.push(owner);
      const chat = await owner.call<{ token: string }>("invite.create", { sessionId, level: "chat" });
      const view = await owner.call<{ token: string }>("invite.create", { sessionId, level: "view" });
      const guest = await TestClient.connect(url, chat.token, { name: "Sam", kind: "browser" });
      const viewer = await TestClient.connect(url, view.token, { name: "Vi", kind: "browser" });
      clients.push(guest, viewer);

      const sent = await guest.call<{ messageId: string }>("chat.send", { sessionId, text: "guest note", noFollowUp: true });
      expect(sent.messageId).toEqual(expect.any(String));
      expect(await rpcErrorCode(viewer.call("chat.send", { sessionId, text: "nope", noFollowUp: true }))).toBe(
        RpcErrorCodes.forbidden,
      );
      await sleep(30);
      expect(turnsStarted()).toBe(0);
      const detail = await guest.call<{ messages: Array<{ text: string; noFollowUp?: boolean; author?: { name: string } }> }>(
        "session.get",
        { id: sessionId },
      );
      expect(detail.messages).toEqual([
        expect.objectContaining({ text: "guest note", noFollowUp: true, author: expect.objectContaining({ name: "Sam" }) }),
      ]);
      expect(await guest.call("message.edit", { sessionId, messageId: sent.messageId, text: "guest note, edited" })).toMatchObject({
        noFollowUp: true,
      });
    } finally {
      for (const c of clients) c.close();
      await server.stop();
    }
  });
});
