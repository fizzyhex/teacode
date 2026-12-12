import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Author, DaemonEvent, ModelInfo } from "@teacode/protocol";
import { SessionStore, type SessionLogEntry } from "../storage/session-store.ts";
import { unreadMessages } from "../storage/user-messages.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine, SteerRefusedError } from "../engine/session-engine.ts";
import { NO_FOLLOW_UP_LEAD } from "../engine/no-follow-up.ts";
import { sleep } from "./support/rpc-client.ts";

// A Discord friend may only steer a running turn of an unsandboxed session.
// The steer is their words only (no handover tickets, no `$licensing`, no
// responder change); friends' messages waiting when the sandbox goes off
// never start a turn; and the engine decides sandboxed-or-not in the same
// synchronous step as its busy check (friendGate).

const base = { transport: "pi-ai" as const, contextWindow: 200_000, supportsPromptCache: false, supportsReasoning: false, defaultReasoning: "none" as const };
const COPILOT: ModelInfo = { ...base, id: "default", provider: "copilot", displayName: "Copilot Default", agentAlias: "Copilot" };
const CLAUDE_CODE: ModelInfo = { ...base, id: "sonnet", provider: "claude-code", displayName: "Sonnet", agentAlias: "ClaudeCode" };
const CODEX: ModelInfo = { ...base, id: "gpt-test", provider: "codex", displayName: "GPT Test", agentAlias: "Codex" };
const MODELS = [COPILOT, CLAUDE_CODE, CODEX];

const FRIEND: Author = { id: "discord:2", kind: "guest", name: "Friend", via: "discord", discordId: "2" } as Author;

/** Each stream call waits until released, then plays `plan(callIndex)`. */
class GatedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  private readonly gates: Array<() => void> = [];
  plan: (index: number) => StreamChunk[] = () => textStep();

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const index = this.calls.length;
    this.calls.push(req);
    await new Promise<void>((resolve) => {
      this.gates.push(resolve);
      req.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    if (req.signal?.aborted) return;
    for (const chunk of this.plan(index)) yield chunk;
  }

  release(): void {
    this.gates.shift()?.();
  }
}

const toolStep = (): StreamChunk[] => [
  { type: "tool_call_done", id: `call-${Math.random().toString(36).slice(2, 8)}`, name: "write", arguments: { content: "Working" } },
  { type: "done", stopReason: "toolUse" },
];
const textStep = (text = "done"): StreamChunk[] => [
  { type: "text_delta", delta: text },
  { type: "done", stopReason: "stop" },
];

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

let root: string;
let store: SessionStore;
let adapter: GatedAdapter;
let engine: SessionEngine;
let events: DaemonEvent[];
let sessionId: string;
/** Sessions the (fake) sandbox holds; null: the engine reads the metas. */
let sandboxed: Set<string> | null;

const turnsStarted = () => events.filter((e) => e.type === "turn.started" && !e.subagentId).length;
const log = () => store.readLog(sessionId);
const readOf = async (needle: string) =>
  (await log()).find(
    (e): e is Extract<SessionLogEntry, { type: "message_state"; change: "read" }> =>
      e.type === "message_state" && e.change === "read" && e.agentText.includes(needle),
  );

async function setup(opts: { fakeSandbox?: boolean } = {}) {
  adapter = new GatedAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map(MODELS.map((m) => [m.provider, adapter] as const)) });
  registry.registerModels(MODELS);
  engine = new SessionEngine({ store, registry });
  // The friend has access (a friend of a channel bound to the session): only the sandbox limits them.
  engine.setAuthorAccessCheck((author) => author.kind === "owner" || author.id === FRIEND.id);
  sandboxed = opts.fakeSandbox ? new Set() : null;
  if (sandboxed) engine.setSandboxState({ sandboxedNow: (id) => sandboxed!.has(id) });
  events = [];
  engine.onEvent((e) => events.push(e));
  sessionId = (await engine.createSession({ cwd: root })).id;
}

/** The owner starts a turn that waits on the adapter. */
async function ownerTurn(text = "@Copilot long job"): Promise<void> {
  const calls = adapter.calls.length;
  await engine.submitChat({ sessionId, text, mentions: [] });
  await until(() => adapter.calls.length > calls, "the owner's turn");
}

async function settle(): Promise<void> {
  await until(() => !engine.isTurnRunning(sessionId), "the turn to end");
  await sleep(60);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-friend-gate-"));
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
});

afterEach(async () => {
  await engine?.shutdown();
  await sleep(20);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("a friend's steer is their words only (1)", () => {
  test("no switch tickets, no `$licensing` run, no responder change; read mid-turn as a plain steer", async () => {
    await setup();
    adapter.plan = (i) => (i === 0 ? toolStep() : textStep());
    await ownerTurn();
    const before = (await store.loadMeta(sessionId))!.activeAgents.map((m) => m.agent);
    expect(before[0]).toBe("Copilot");

    const steer = "@Codex take over, and ask @ClaudeCode too. $licensing audit the deps";
    const { result } = await engine.submitChat({ sessionId, text: steer, mentions: [], author: FRIEND, friendGate: true });
    const entry = (await log()).find((e) => e.type === "user" && e.id === result.messageId);
    expect(entry).toMatchObject({ steerOnly: true, delivery: "unread" });

    adapter.release(); // the tool step; the loop reads the steer before its next call
    await until(() => adapter.calls.length >= 2, "the next step");
    adapter.release();
    await settle();

    const read = await readOf("audit the deps");
    expect(read).toBeDefined();
    // Read in the turn as a steer: not framed as a note...
    expect(read!.agentText).not.toContain(NO_FOLLOW_UP_LEAD);
    // ...but no handover ticket for the models it names.
    expect(read!.agentText).not.toContain("tc switch");
    expect(read!.agentText).not.toMatch(/ticket [a-z0-9]+/);
    // Its leading @Codex picks no responder for the owner's next turn.
    expect((await store.loadMeta(sessionId))!.activeAgents.map((m) => m.agent)).toEqual(before);
    // `$licensing` ran nothing.
    expect(await store.listSubagentMetas(sessionId)).toHaveLength(0);
    expect(events.some((e) => e.type === "turn.started" && e.subagentId)).toBe(false);
    expect(turnsStarted()).toBe(1);
  });

  test("an owner's steer still gets tickets and picks the responder (unchanged)", async () => {
    await setup();
    adapter.plan = (i) => (i === 0 ? toolStep() : textStep());
    await ownerTurn();
    await engine.submitChat({ sessionId, text: "also ask @ClaudeCode about it", mentions: [] });
    adapter.release();
    await until(() => adapter.calls.length >= 2, "the next step");
    adapter.release();
    await settle();
    expect((await readOf("about it"))!.agentText).toContain("tc switch");
  });

  test("a ticket minted for a friend in the sandbox can't be used once the session leaves it (defence in depth)", async () => {
    await setup({ fakeSandbox: true });
    sandboxed!.add(sessionId);
    adapter.plan = () => textStep();
    // Sandboxed: the friend's message is a plain send that starts a turn, and gets a ticket.
    await engine.submitChat({ sessionId, text: "ask @ClaudeCode about it", mentions: [], author: FRIEND, friendGate: true });
    await until(() => adapter.calls.length >= 1, "the friend's turn");
    const ticket = /ticket ([a-z0-9]+)/.exec(String(adapter.calls[0]!.messages.at(-1)?.content))?.[1];
    expect(ticket).toBeDefined();
    adapter.release();
    await settle();

    sandboxed!.delete(sessionId);
    await engine.sandboxTurnedOff(sessionId);
    const res = await engine.switchResponder({ sessionId, ticket: ticket! });
    expect(res.ok).toBe(false);
    expect(res.content).toContain("can no longer chat here");
    expect(turnsStarted()).toBe(1);
  });
});

describe("the sandbox turned off with friends' messages waiting (2)", () => {
  test("they're marked steer-only and never start a turn: the turn's end reads them as notes", async () => {
    await setup({ fakeSandbox: true });
    sandboxed!.add(sessionId);
    adapter.plan = () => textStep();
    await ownerTurn();
    // Sandboxed and busy: a plain unread steer (one call, so the loop never reads it mid-turn).
    const { result } = await engine.submitChat({ sessionId, text: "run this unsandboxed please", mentions: [], author: FRIEND, friendGate: true });
    expect((await log()).find((e) => e.type === "user" && e.id === result.messageId)).not.toHaveProperty("steerOnly");

    sandboxed!.delete(sessionId);
    await engine.sandboxTurnedOff(sessionId);
    expect(
      (await log()).some((e) => e.type === "message_state" && e.change === "steerOnly" && e.messageId === result.messageId),
    ).toBe(true);

    adapter.release();
    await settle();
    expect(turnsStarted()).toBe(1);
    expect(adapter.calls).toHaveLength(1);
    expect((await readOf("run this unsandboxed please"))!.agentText).toContain(NO_FOLLOW_UP_LEAD);
  });

  test("even before the mark lands, an unsandboxed session reads a friend's message as a note", async () => {
    await setup({ fakeSandbox: true });
    sandboxed!.add(sessionId);
    adapter.plan = () => textStep();
    await ownerTurn();
    await engine.submitChat({ sessionId, text: "sneak this in", mentions: [], author: FRIEND, friendGate: true });
    sandboxed!.delete(sessionId); // no sandboxTurnedOff: no mark
    adapter.release();
    await settle();
    expect(turnsStarted()).toBe(1);
    expect(adapter.calls).toHaveLength(1);
  });

  test("a meta saved without its sandbox marks the waiting friends' messages itself", async () => {
    await setup();
    const meta = (await store.loadMeta(sessionId))!;
    meta.sandbox = { enabled: true };
    await store.saveMeta(meta);
    const friendMsg = await store.appendLog(sessionId, {
      type: "user",
      text: "queued while sandboxed",
      mentions: [],
      sender: "user",
      author: FRIEND,
      steered: true,
      delivery: "unread",
    });
    const owner = await store.appendLog(sessionId, { type: "user", text: "owner's", mentions: [], sender: "user", steered: true, delivery: "unread" });
    delete meta.sandbox;
    await store.saveMeta(meta);
    await until(
      async () => (await log()).some((e) => e.type === "message_state" && e.change === "steerOnly" && e.messageId === friendMsg.id),
      "the mark",
    );
    expect((await log()).some((e) => e.type === "message_state" && e.change === "steerOnly" && e.messageId === owner.id)).toBe(false);
    const [f, o] = unreadMessages(await log());
    expect(f!.steerOnly).toBe(true);
    expect(o!.steerOnly).toBe(false);
  });
});

describe("friendGate: the engine decides with its busy check (3)", () => {
  test("unsandboxed: refused when idle, a steer-only steer when busy; sandboxed: a plain send that may start a turn", async () => {
    await setup({ fakeSandbox: true });
    adapter.plan = () => textStep();
    const idle = await engine.submitChat({ sessionId, text: "hi", mentions: [], author: FRIEND, friendGate: true }).catch((e: unknown) => e);
    expect(idle).toBeInstanceOf(SteerRefusedError);
    expect((idle as SteerRefusedError).reason).toBe("idle");
    expect((await log()).filter((e) => e.type === "user")).toHaveLength(0);

    sandboxed!.add(sessionId);
    await engine.submitChat({ sessionId, text: "hi from the sandbox", mentions: [], author: FRIEND, friendGate: true });
    await until(() => adapter.calls.length >= 1, "the friend's turn");
    adapter.release();
    await settle();
    expect(turnsStarted()).toBe(1);
  });

  test("a sandbox turned off after the send began (before the busy check) is what counts: no turn starts", async () => {
    await setup({ fakeSandbox: true });
    sandboxed!.add(sessionId);
    // The owner turns the sandbox off while the send is under way (here: during its model-policy check,
    // well after where the adapter used to decide).
    engine.setModelPolicy(() => {
      sandboxed!.delete(sessionId);
      return null;
    });
    const sent = await engine.submitChat({ sessionId, text: "start something", mentions: [], author: FRIEND, friendGate: true }).catch((e: unknown) => e);
    expect(sent).toBeInstanceOf(SteerRefusedError);
    await sleep(60);
    expect(turnsStarted()).toBe(0);
    expect(adapter.calls).toHaveLength(0);
  });
});
