// Claude Code's background work and its own subagents, against the mock CLI
// playing shapes recorded from Claude Code 2.1.346:
// - a background task ending after the turn: Claude starts a turn by itself,
//   which teacode shows as a woken turn; the task's card runs on until then;
// - Agent-tool subagents become teacode subagents (own tab, replies, tool
//   cards, pictures, report), foreground and background;
// - messages typed in such a tab reach the running subagent (passed on by its
//   agent); after it finished they are refused; closing its tab stops it.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { DaemonEvent, ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import { ClaudeCodeAdapter, claudeBackgroundWait, claudeIdle } from "../models/native/claude-code.ts";
import { NativeSessionBindings } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import type { StreamChunk, StreamRequest, VendorEvent } from "../models/types.ts";
import { getProviderSpec } from "../providers/catalog.ts";
import { SessionStore } from "../storage/session-store.ts";
import { sleep } from "./support/rpc-client.ts";

const MODEL: ModelInfo = {
  id: "default",
  provider: "claude-code",
  transport: "claude-code",
  displayName: "Claude Code Test",
  agentAlias: "Cc",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

const fixtures = mkdtempSync(join(tmpdir(), "teacode-vendor-bg-"));
const prevConfig = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = join(fixtures, "claude-config");
afterAll(async () => {
  if (prevConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevConfig;
  for (let attempt = 0; ; attempt++) {
    try {
      rmSync(fixtures, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 30) throw err;
      await Bun.sleep(100);
    }
  }
});

let mockClaude: string | undefined;
/** The mock Claude Code CLI. Its argv carries newlines, which a .cmd can't pass: an .exe on Windows. */
function mockClaudeBinary(): string {
  if (mockClaude) return mockClaude;
  const fixture = resolve(import.meta.dir, "fixtures/mock-claude-code.ts");
  if (process.platform !== "win32") {
    const path = join(fixtures, "mock-claude");
    writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`, { mode: 0o755 });
    return (mockClaude = path);
  }
  const exe = join(fixtures, "mock-claude.exe");
  const built = Bun.spawnSync([process.execPath, "build", "--compile", fixture, "--outfile", exe]);
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  return (mockClaude = exe);
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}

let root: string;
let store: SessionStore;
let adapter: ClaudeCodeAdapter;
const engines: SessionEngine[] = [];

function newAdapter(): ClaudeCodeAdapter {
  const bindings = new NativeSessionBindings(join(fixtures, `bindings-${Math.random().toString(36).slice(2)}.json`));
  return new ClaudeCodeAdapter(getProviderSpec("claude-code")!, { binaryFor: () => mockClaudeBinary() }, new PermissionBroker(), bindings);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-vendor-bg-run-"));
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  adapter = newAdapter();
});

afterEach(async () => {
  for (const e of engines.splice(0)) await e.shutdown();
  adapter.shutdown();
  claudeIdle.ms = 20 * 60_000;
  claudeBackgroundWait.ms = 20_000;
  await sleep(30);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function startSession() {
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[MODEL.provider, adapter]]) });
  registry.registerModels([MODEL]);
  const engine = new SessionEngine({ store, registry });
  engines.push(engine);
  const events: DaemonEvent[] = [];
  engine.onEvent((e) => events.push(e));
  const folder = join(root, "work");
  mkdirSync(folder, { recursive: true });
  const sessionId = (await engine.createSession({ cwd: folder })).id;
  const finished = (sub?: string) => events.filter((e) => e.type === "turn.finished" && e.sessionId === sessionId && e.subagentId === sub).length;
  return { engine, events, sessionId, finished };
}

const mainTexts = async (engine: SessionEngine, sessionId: string) =>
  (await engine.getSession(sessionId))!.sections.map((s) => s.content.trim());

describe("Claude's background work after its turn", () => {
  test("a background command's end: its card finishes, and the turn Claude starts by itself is a woken turn", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc BG_BASH:400" });
    await until(() => finished() >= 1, "the first turn");
    // The turn ended, the command runs on: its card is backgrounded (and counts as running work).
    let detail = (await engine.getSession(sessionId))!;
    expect(detail.tools.find((t) => t.id === "toolu_bg_bash")?.status).toBe("backgrounded");
    expect(events.some((e) => e.type === "tool.backgrounded" && e.toolId === "toolu_bg_bash")).toBe(true);
    expect(await mainTexts(engine, sessionId)).toEqual(["WAITING"]);

    await until(() => finished() >= 2, "the woken turn");
    detail = (await engine.getSession(sessionId))!;
    const card = detail.tools.find((t) => t.id === "toolu_bg_bash")!;
    expect(card.status).toBe("completed");
    expect(card.exitCode).toBe(0);
    expect(await mainTexts(engine, sessionId)).toEqual(["WAITING", "GOT bg-finished"]);
    // The card's end is written before the woken turn's reply.
    const log = await store.readLog(sessionId);
    const cardDone = log.findIndex((e) => e.type === "tool_state" && e.tool.id === "toolu_bg_bash" && e.tool.status === "completed");
    const wokenReply = log.findIndex((e) => e.type === "assistant" && e.text === "GOT bg-finished");
    expect(cardDone).toBeGreaterThan(-1);
    expect(wokenReply).toBeGreaterThan(cardDone);
    // Its output: what the command wrote (Claude's output file).
    expect(card.logPath).toBeTruthy();
    // No user message was sent for it.
    expect(log.filter((e) => e.type === "user").length).toBe(1);
  }, 60_000);

  test("two tasks ending back to back: two woken turns, in order", async () => {
    const { engine, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc TWO_BG" });
    await until(() => finished() >= 3, "both woken turns");
    expect(await mainTexts(engine, sessionId)).toEqual(["WAITING", "FIRST done", "SECOND done"]);
    const tools = (await engine.getSession(sessionId))!.tools;
    expect(tools.filter((t) => t.id.startsWith("toolu_bg_")).map((t) => t.status)).toEqual(["completed", "completed"]);
  }, 60_000);

  test("an idle process isn't ended while background work runs", async () => {
    claudeIdle.ms = 50;
    const { engine, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc BG_BASH:700" });
    await until(() => finished() >= 2, "the woken turn after the idle time passed");
    expect(await mainTexts(engine, sessionId)).toEqual(["WAITING", "GOT bg-finished"]);
  }, 60_000);

  test("stopping the chat stops the background command", async () => {
    const { engine, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc BG_BASH:5000" });
    await until(() => finished() >= 1, "the first turn");
    expect(engine.stopChat(sessionId)).toBe(true);
    await until(async () => (await engine.getSession(sessionId))!.tools.find((t) => t.id === "toolu_bg_bash")?.status === "interrupted", "the card to end");
    await sleep(200);
    expect(finished()).toBe(1);
  }, 60_000);

  test("adapter: a message sent before the woken turn is shown takes that turn over (its output first)", async () => {
    const folder = join(root, "work");
    mkdirSync(folder, { recursive: true });
    const seen: VendorEvent[] = [];
    adapter.onVendorEvent((e) => seen.push(e));
    const req = (text: string): StreamRequest => ({
      sessionKey: "race",
      sessionId: "race",
      model: MODEL,
      systemPrompt: "",
      messages: [{ role: "user", content: text }],
      tools: [],
      reasoning: "none",
      cwd: folder,
    });
    for await (const _ of adapter.stream(req("BG_BASH:100"))) void _;
    await until(() => seen.some((e) => e.type === "self_turn"), "Claude's own turn");
    await sleep(100);
    const chunks: StreamChunk[] = [];
    for await (const c of adapter.stream(req("hello"))) chunks.push(c);
    const text = chunks.filter((c) => c.type === "text_delta").map((c) => (c as { delta: string }).delta);
    expect(text[0]).toBe("GOT bg-finished");
    expect(seen.some((e) => e.type === "self_turn_taken")).toBe(true);
    // Nothing is left to attach.
    const attached: StreamChunk[] = [];
    for await (const c of adapter.stream({ ...req(""), attach: true })) attached.push(c);
    expect(attached).toEqual([{ type: "done", stopReason: "end_turn" }]);
  }, 60_000);
});

describe("Claude's own subagents as teacode subagents", () => {
  test("a foreground subagent: tab, prompt, replies, picture card, report, and the parent card opens it", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc FG_AGENT" });
    await until(() => finished() >= 1, "the turn");
    await until(() => events.some((e) => e.type === "subagent.finished"), "the subagent to finish");
    const detail = (await engine.getSession(sessionId))!;
    expect(detail.subagents.length).toBe(1);
    const sub = detail.subagents[0]!;
    expect(sub).toMatchObject({ vendor: "claude-code", agentType: "general-purpose", title: "Look at the picture", status: "completed", prompt: "Read red.png and say its colour" });
    expect(sub.model).toBe("claude-code/claude-haiku-mock");
    expect(sub.messages.map((m) => [m.sender, m.text])).toEqual([["parent", "Read red.png and say its colour"]]);
    expect(sub.sections.map((s) => s.content.trim())).toEqual(["Reading it now.", "It is a red square."]);
    const read = sub.tools.find((t) => t.id === "toolu_sub_read")!;
    expect(read.status).toBe("completed");
    expect(read.mediaKind).toBe("image");
    expect(existsSync(read.mediaPath!)).toBe(true);
    expect(sub.turns.length).toBe(1);
    // The parent's card: opens the tab, with the clean report.
    const card = detail.tools.find((t) => t.id === "toolu_agent_fg")!;
    expect(card).toMatchObject({ tool: "delegate", path: sub.id, status: "completed" });
    const output = events.filter((e) => e.type === "tool.output" && e.toolId === "toolu_agent_fg").map((e) => (e as { chunk: string }).chunk).join("");
    expect(output).toBe("It is a red square.");
    expect(events.some((e) => e.type === "subagent.spawned" && e.subagentId === sub.id && e.vendor === "claude-code")).toBe(true);
    // The main chat's own replies.
    expect(await mainTexts(engine, sessionId)).toEqual(["starting", "agent finished"]);
    // Finished: messages to it are refused.
    await expect(engine.submitChat({ sessionId, subagentId: sub.id, text: "hello?" })).rejects.toThrow(/finished/);
  }, 60_000);

  test("a long tool call's heartbeat (parent_tool_use_id = the call itself) opens no subagent", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc SLOW_MCP" });
    await until(() => finished() >= 1, "the turn");
    await until(() => events.some((e) => e.type === "subagent.finished"), "the subagent to finish");
    const detail = (await engine.getSession(sessionId))!;
    // Only the real subagent, from the Agent call.
    expect(detail.subagents.map((s) => [s.title, s.status])).toEqual([["Wait a while", "completed"]]);
    expect(events.filter((e) => e.type === "subagent.spawned").length).toBe(1);
    const sub = detail.subagents[0]!;
    expect(sub.tools.map((t) => [t.id, t.status])).toEqual([["toolu_sub_slow", "completed"]]);
    // The MCP card opens nothing; the Agent card opens the subagent.
    const mcp = detail.tools.find((t) => t.id === "toolu_slow_mcp")!;
    expect(mcp.status).toBe("completed");
    expect(mcp.path).toBeUndefined();
    expect(detail.tools.find((t) => t.id === "toolu_agent_slow")).toMatchObject({ tool: "delegate", path: sub.id, status: "completed" });
    expect(await mainTexts(engine, sessionId)).toEqual(["all done"]);
  }, 60_000);

  test("after a restart, empty Claude 'subagents' a heartbeat once opened are left out, and their cards open nothing", async () => {
    const { engine, sessionId } = await startSession();
    // As an older daemon left them: a running, empty vendor subagent the MCP card points at, beside a real one.
    const base = { sessionId, model: "claude-code/opus", displayName: "Opus", vendor: "claude-code" as const, createdAt: new Date().toISOString() };
    for (const id of ["ghost1", "real01"]) await store.createSubagentDir(sessionId, id);
    await store.saveSubagentMeta({ ...base, id: "ghost1", title: "Subagent", prompt: "", status: "running" });
    await store.saveSubagentMeta({ ...base, id: "real01", title: "Research", agentType: "general-purpose", prompt: "Look into it", status: "running" });
    const card = { id: "toolu_luau", sessionId, tool: "mcp__teacode__studio__execute_luau", title: "studio · execute_luau", status: "completed" as const, path: "ghost1", startedAt: base.createdAt };
    await store.appendLog(sessionId, { type: "tool_state", tool: card });
    const detail = (await engine.getSession(sessionId))!;
    // The real one shows, stopped (no Claude process runs it); the ghost is gone.
    expect(detail.subagents.map((s) => [s.id, s.status])).toEqual([["real01", "stopped"]]);
    expect(detail.tools.find((t) => t.id === "toolu_luau")!.path).toBeUndefined();
  }, 30_000);

  test("a background subagent: runs on after the turn, takes a message, reports, then Claude's own turn", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc BG_AGENT WAIT_MSG" });
    await until(() => finished() >= 1, "the first turn");
    await until(async () => (await engine.getSession(sessionId))!.subagents[0]?.tools.length === 1, "the subagent's tool");
    let detail = (await engine.getSession(sessionId))!;
    const sub = detail.subagents[0]!;
    expect(sub.status).toBe("running");
    // The parent's card stays running (and opens the tab).
    expect(detail.tools.find((t) => t.id === "toolu_agent_bg")).toMatchObject({ status: "running", path: sub.id });

    // A message from its tab reaches it.
    const sent = await engine.submitChat({ sessionId, subagentId: sub.id, text: "the secret word is PINEAPPLE" });
    expect(sent.result.accepted).toBe(true);
    await until(() => events.some((e) => e.type === "subagent.finished" && e.subagentId === sub.id), "the subagent to finish");
    await until(() => finished() >= 2, "Claude's own turn after it");
    detail = (await engine.getSession(sessionId))!;
    const done = detail.subagents[0]!;
    expect(done.status).toBe("completed");
    expect(done.messages.map((m) => [m.sender, m.text])).toEqual([
      ["parent", "Use Bash to run echo hi"],
      ["user", "the secret word is PINEAPPLE"],
    ]);
    expect(done.sections.at(-1)!.content).toContain("PINEAPPLE");
    expect(detail.tools.find((t) => t.id === "toolu_agent_bg")!.status).toBe("completed");
    // The pass-on turn is plumbing (not shown); Claude's own turn after the subagent is.
    expect(await mainTexts(engine, sessionId)).toEqual(["LAUNCHED", "DONE hi"]);
    await expect(engine.submitChat({ sessionId, subagentId: sub.id, text: "again" })).rejects.toThrow(/finished/);
  }, 60_000);

  test("closing a running Claude subagent's tab stops its task", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc BG_AGENT WAIT_MSG" });
    await until(() => finished() >= 1, "the first turn");
    await until(async () => (await engine.getSession(sessionId))!.subagents.length === 1, "the subagent");
    const sub = (await engine.getSession(sessionId))!.subagents[0]!;
    expect((await engine.closeSubagent(sessionId, sub.id)).stopped).toBe(true);
    await until(async () => (await engine.getSession(sessionId))!.tools.find((t) => t.id === "toolu_agent_bg")?.status === "interrupted", "the card to end");
    const detail = (await engine.getSession(sessionId))!;
    expect(detail.subagents[0]!.status).toBe("stopped");
    expect(events.filter((e) => e.type === "subagent.finished" && e.subagentId === sub.id).length).toBe(1);
  }, 60_000);
});

describe("moving Claude's foreground task to the background (its card's menu)", () => {
  const cardOf = async (engine: SessionEngine, sessionId: string, id: string) =>
    (await engine.getSession(sessionId))!.tools.find((t) => t.id === id);

  test("a command: asked before Claude registered it, it is moved once it has; its end is Claude's own turn", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc FG_BASH:800" });
    await until(async () => (await cardOf(engine, sessionId, "toolu_fg_bash"))?.status === "running", "the command's card");
    expect((await cardOf(engine, sessionId, "toolu_fg_bash"))!.canBackground).toBe(true);

    // Claude refuses an unregistered task: teacode waits for its task_started, then asks.
    const askedAt = Date.now();
    expect(await engine.backgroundTool(sessionId, "toolu_fg_bash")).toEqual({ moved: true });
    expect(Date.now() - askedAt).toBeGreaterThanOrEqual(600);
    await until(() => finished() >= 1, "the turn, cut short by the move");
    expect(events.some((e) => e.type === "tool.backgrounded" && e.toolId === "toolu_fg_bash")).toBe(true);
    expect((await cardOf(engine, sessionId, "toolu_fg_bash"))!.status).toBe("backgrounded");
    expect(await mainTexts(engine, sessionId)).toEqual(["MOVED"]);

    await until(() => finished() >= 2, "Claude's own turn when it ends");
    const card = (await cardOf(engine, sessionId, "toolu_fg_bash"))!;
    expect(card.status).toBe("completed");
    expect(card.exitCode).toBe(0);
    expect(await mainTexts(engine, sessionId)).toEqual(["MOVED", "GOT fg-done"]);
  }, 30_000);

  test("a command Claude never registers in time stays in the foreground", async () => {
    claudeBackgroundWait.ms = 300;
    const { engine, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc FG_BASH:5000" });
    await until(async () => (await cardOf(engine, sessionId, "toolu_fg_bash"))?.status === "running", "the command's card");
    expect(await engine.backgroundTool(sessionId, "toolu_fg_bash")).toEqual({ moved: false });
    expect((await cardOf(engine, sessionId, "toolu_fg_bash"))!.status).toBe("running");
    engine.stopChat(sessionId);
    await until(() => finished() >= 1, "the stopped turn");
  }, 30_000);

  test("a subagent: moved at once, its card no longer offers it; its report comes with Claude's own turn", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc FG_AGENT_MOVE" });
    await until(async () => (await cardOf(engine, sessionId, "toolu_agent_mv"))?.canBackground === true, "the subagent's card");
    expect(await engine.backgroundTool(sessionId, "toolu_agent_mv")).toEqual({ moved: true });
    await until(() => finished() >= 1, "the turn, cut short by the move");
    expect(await mainTexts(engine, sessionId)).toEqual(["MOVED"]);
    // Still running (its subagent works on), but there's nothing left to move.
    const card = (await cardOf(engine, sessionId, "toolu_agent_mv"))!;
    expect(card.status).toBe("running");
    expect(card.canBackground).toBeUndefined();
    expect(await engine.backgroundTool(sessionId, "toolu_agent_mv")).toEqual({ moved: false });

    const sub = (await engine.getSession(sessionId))!.subagents[0]!;
    await until(() => events.some((e) => e.type === "subagent.finished" && e.subagentId === sub.id), "the subagent's report");
    await until(() => finished() >= 2, "Claude's own turn after it");
    const detail = (await engine.getSession(sessionId))!;
    expect(detail.subagents[0]!.status).toBe("completed");
    expect(detail.tools.find((t) => t.id === "toolu_agent_mv")!.status).toBe("completed");
    expect(await mainTexts(engine, sessionId)).toEqual(["MOVED", "GOT the answer"]);
  }, 30_000);
});

describe("steering Claude mid-turn", () => {
  const readsOf = async (sessionId: string, messageId: string) =>
    (await store.readLog(sessionId)).filter((e) => e.type === "message_state" && e.messageId === messageId && e.change === "read");
  const allText = async (engine: SessionEngine, sessionId: string) => (await mainTexts(engine, sessionId)).join("\n");

  const statesOf = async (sessionId: string, messageId: string) =>
    (await store.readLog(sessionId)).flatMap((e) => (e.type === "message_state" && e.messageId === messageId ? [e.change] : []));
  const deliveryOf = async (engine: SessionEngine, sessionId: string, messageId: string) =>
    (await engine.getSession(sessionId))!.messages.find((m) => m.id === messageId)?.delivery;

  test("send now while a foreground subagent works: a steer, no interrupt; queued until Claude takes it in, then read once", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc STEER_AGENT" });
    await until(() => events.some((e) => e.type === "section.delta" && e.sessionId === sessionId), "Claude to start");
    // Before Claude says it can take one (its init), the message waits unread.
    const s = await engine.submitChat({ sessionId, text: "also say PINEAPPLE" });
    const id = s.result.messageId!;
    await until(async () => (await engine.getSession(sessionId))!.subagents[0]?.tools.length === 1, "the subagent's command");
    expect(await readsOf(sessionId, id)).toHaveLength(0);

    expect(await engine.sendMessageNow({ sessionId, messageId: id })).toEqual({ ok: true });
    // Handed over, but Claude holds it until its next step (after the subagent): queued, not read.
    expect(await statesOf(sessionId, id)).toEqual(["queued"]);
    expect(events.some((e) => e.type === "message.updated" && e.messageId === id && e.message?.delivery === "queued")).toBe(true);
    await until(() => finished() >= 1, "the turn");
    await until(async () => (await readsOf(sessionId, id)).length === 1, "the read");
    expect(await statesOf(sessionId, id)).toEqual(["queued", "read"]);
    expect(await deliveryOf(engine, sessionId, id)).toBe("read");
    await sleep(300);
    expect(finished()).toBe(1);
    const turn = events.find((e) => e.type === "turn.finished" && e.sessionId === sessionId) as { stopped?: boolean } | undefined;
    expect(turn?.stopped).toBeFalsy();
    const detail = (await engine.getSession(sessionId))!;
    expect(detail.subagents[0]!.status).toBe("completed");
    expect(detail.tools.find((t) => t.id === "toolu_agent_steer")!.status).toBe("completed");
    // Claude took it in at its next step, in the same turn, and was never interrupted.
    const text = await allText(engine, sessionId);
    expect(text).toContain("FOLDED: ");
    expect(text).toContain("also say PINEAPPLE");
    expect(text).toContain("interrupts=0");
    expect(text.split("also say PINEAPPLE").length).toBe(2);
    expect(await readsOf(sessionId, id)).toHaveLength(1);
  }, 60_000);

  test("a message sent while Claude writes its last reply: it runs right after, in the same teacode turn", async () => {
    const { engine, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc STEER_TEXT" });
    await until(async () => (await allText(engine, sessionId)).includes("Writing a long reply."), "the reply to start", 5_000).catch(() => {});
    await sleep(600);
    const s = await engine.submitChat({ sessionId, text: "and add KIWI" });
    // Steered at once (not kept for a turn of its own): queued until Claude starts on it, then read.
    expect(await statesOf(sessionId, s.result.messageId!)).toEqual(["queued"]);
    await until(async () => (await readsOf(sessionId, s.result.messageId!)).length === 1, "the read");
    await until(() => finished() >= 1, "the turn");
    await sleep(300);
    expect(finished()).toBe(1);
    const text = await allText(engine, sessionId);
    expect(text).toContain("Writing a long reply.");
    expect(text).toContain("AFTER: ");
    expect(text).toContain("and add KIWI");
    expect(text).toContain("interrupts=0");
    // No turn running any more: the caller keeps the message for the next one.
    expect(await adapter.steer({ sessionKey: sessionId, text: "late" })).toBe(false);
  }, 60_000);

  test("a steer queued behind a subagent can't be edited; a stop cancels it and it is unread again", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc STEER_AGENT HOLD" });
    await until(async () => (await engine.getSession(sessionId))!.subagents[0]?.tools.length === 1, "the subagent's command");
    const s = await engine.submitChat({ sessionId, text: "say MANGO" });
    const id = s.result.messageId!;
    await until(async () => (await deliveryOf(engine, sessionId, id)) === "queued", "the steer to queue");
    // Claude has it: no more editing or taking it back.
    await expect(engine.editMessage({ sessionId, messageId: id, text: "say LIME" })).rejects.toThrow(/already has that message/);
    await expect(engine.retractMessage({ sessionId, messageId: id })).rejects.toThrow(/already has that message/);

    expect(engine.stopChat(sessionId)).toBe(true);
    await until(() => finished() >= 1, "the turn");
    await until(async () => (await deliveryOf(engine, sessionId, id)) === "unread", "the steer to be unread again");
    expect(await statesOf(sessionId, id)).toEqual(["queued", "unqueued"]);
    expect(events.some((e) => e.type === "message.updated" && e.messageId === id && e.message?.delivery === "unread")).toBe(true);
    // A stop holds it back: no turn starts for it, and it can be edited again.
    await sleep(300);
    expect(finished()).toBe(1);
    expect((await engine.editMessage({ sessionId, messageId: id, text: "say LIME" })).text).toBe("say LIME");
  }, 60_000);

  test("Stop still interrupts: the subagent is stopped", async () => {
    const { engine, events, sessionId, finished } = await startSession();
    await engine.submitChat({ sessionId, text: "@Cc STEER_AGENT" });
    await until(async () => (await engine.getSession(sessionId))!.subagents[0]?.tools.length === 1, "the subagent's command");
    expect(engine.stopChat(sessionId)).toBe(true);
    await until(() => finished() >= 1, "the turn");
    await until(() => events.some((e) => e.type === "subagent.finished"), "the subagent to end");
    const detail = (await engine.getSession(sessionId))!;
    expect(detail.subagents[0]!.status).toBe("stopped");
    await until(async () => (await engine.getSession(sessionId))!.tools.find((t) => t.id === "toolu_agent_steer")?.status !== "running", "the card to end", 3_000);
    expect((await engine.getSession(sessionId))!.tools.find((t) => t.id === "toolu_agent_steer")!.status).toBe("interrupted");
  }, 60_000);
});
