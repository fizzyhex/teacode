import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Author, DaemonEvent, Mention, ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { SwitchTickets } from "../engine/switch-tickets.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { sleep } from "./support/rpc-client.ts";

const base = {
  transport: "pi-ai" as const,
  contextWindow: 200_000,
  supportsPromptCache: false,
};
const COPILOT: ModelInfo = {
  ...base,
  id: "default",
  provider: "copilot",
  displayName: "Copilot Default",
  agentAlias: "Copilot",
  supportsReasoning: false,
  defaultReasoning: "none",
};
const CLAUDE_CODE: ModelInfo = {
  ...base,
  id: "sonnet",
  provider: "claude-code",
  displayName: "Sonnet",
  agentAlias: "ClaudeCode",
  supportsReasoning: true,
  defaultReasoning: "medium",
};
const CODEX: ModelInfo = {
  ...base,
  id: "gpt-test",
  provider: "codex",
  displayName: "GPT Test",
  agentAlias: "Codex",
  supportsReasoning: true,
  defaultReasoning: "high",
};
const MODELS = [COPILOT, CLAUDE_CODE, CODEX];
// Provider ids are the real ones, so labels come from the provider catalog.
const COPILOT_LABEL = "GitHub Copilot";

/** Answers at once; `during` runs inside a call, while the turn is live. */
class RecordingAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  during?: (req: StreamRequest) => Promise<void>;

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    if (this.during) await this.during(req);
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
}

let root: string;
let engine: SessionEngine;
let adapter: RecordingAdapter;
let events: DaemonEvent[];
let sessionId: string;
const GUEST: Author = { id: "inv-1", kind: "guest", name: "Guest" };
const HANDED = "handed the user's message over to you";

function lastUser(req: StreamRequest | undefined): string {
  const msgs = req?.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === "user") return m.content;
  }
  return "";
}

function ticketFor(text: string, label: string): string {
  const m = new RegExp("If the user wants " + label + " to take over or answer this, run `tc switch ([a-z0-9]+)`").exec(text);
  if (!m) throw new Error(`no ticket for ${label} in:\n${text}`);
  return m[1]!;
}

function handBackTicket(text: string): string {
  const m = /take this back, run `tc switch ([a-z0-9]+)`/.exec(text);
  if (!m) throw new Error(`no hand-back ticket in:\n${text}`);
  return m[1]!;
}

const modelOf = (req: StreamRequest | undefined) => `${req?.model.provider}/${req?.model.id}`;

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** The first call from index `from` on whose latest user text includes `needle`. */
async function callWith(needle: string, from = 0): Promise<StreamRequest> {
  const find = () => adapter.calls.slice(from).find((c) => lastUser(c).includes(needle));
  await until(() => Boolean(find()), `a call with "${needle}"`);
  return find()!;
}

/**
 * Send and return the model call that read it. A message sent just as the
 * previous turn wraps up lands as a steer and runs a moment later, so calls
 * are found by content, not counted.
 */
async function send(text: string, opts: { mentions?: Mention[]; author?: Author } = {}): Promise<StreamRequest> {
  const from = adapter.calls.length;
  await engine.sendMessage({ sessionId, text, ...opts });
  const needle = text
    .split(/@\S+/)
    .map((p) => p.trim())
    .sort((a, b) => b.length - a.length)[0]!;
  return callWith(needle, from);
}

/** Switch and return the call of the turn it starts. */
async function switchTo(ticket: string): Promise<StreamRequest> {
  const from = adapter.calls.length;
  const res = await engine.switchResponder({ sessionId, ticket });
  expect(res.ok).toBe(true);
  return callWith(HANDED, from);
}

function handoverTitles(): string[] {
  return events
    .filter((e): e is Extract<DaemonEvent, { type: "tool.finished" }> => e.type === "tool.finished")
    .filter((e) => e.tool.tool === "handover")
    .map((e) => e.tool.title);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-switch-"));
  const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  adapter = new RecordingAdapter();
  const registry = new ModelRegistry({
    enableAgyProbe: false,
    customAdapters: new Map(MODELS.map((m) => [m.provider, adapter] as const)),
  });
  registry.registerModels(MODELS);
  engine = new SessionEngine({ store, registry });
  // Owner and the one chat-level guest may drive; anyone else is view-only.
  engine.setAuthorAccessCheck((author) => author.kind === "owner" || author.id === "inv-chat");
  events = [];
  engine.onEvent((e) => events.push(e));
  sessionId = (await engine.createSession({ cwd: root })).id;
  await send("@Copilot hi");
});

afterEach(async () => {
  await engine.shutdown();
  await sleep(20);
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("mentions and who answers", () => {
  test("a leading mention still routes directly, with no switch note", async () => {
    expect(modelOf(adapter.calls[0])).toBe("copilot/default");
    const call = await send("@ClaudeCode explain rebasing");
    expect(modelOf(call)).toBe("claude-code/sonnet");
    expect(lastUser(call)).not.toContain("tc switch");
    const meta = await engine.store.loadMeta(sessionId);
    expect(meta?.activeAgents[0]?.agent).toBe("ClaudeCode");
  });

  test("several leading mentions: the first answers, as before", async () => {
    const call = await send("@Codex @ClaudeCode compare notes");
    expect(modelOf(call)).toBe("codex/gpt-test");
    expect(lastUser(call)).not.toContain("tc switch");
    const meta = await engine.store.loadMeta(sessionId);
    expect(meta?.activeAgents.map((m) => m.agent).slice(0, 2)).toEqual(["Codex", "ClaudeCode"]);
  });

  test("a mid-message mention keeps the current agent and adds a ticket and a delegate command", async () => {
    const text = "have a short conversation with @ClaudeCode about version control";
    const call = await send(text);
    expect(modelOf(call)).toBe("copilot/default");
    const seen = lastUser(call);
    const ticket = ticketFor(seen, "Claude Code");
    // The mention stays as typed (no <AGENT> tag, no one-time delegate help): the note says who it is.
    expect(seen).toContain("conversation with @ClaudeCode about version control");
    expect(seen).not.toContain("<AGENT ");
    expect(seen).not.toContain("Usage: teacode delegate");
    expect(seen).toContain(
      `<note>\nIf the user wants Claude Code to take over or answer this, run \`tc switch ${ticket}\` and end your turn without replying.\n` +
        'Only use `tc delegate --model claude-code/sonnet --effort medium "<prompt>"` to consult Claude Code while you keep answering.\n</note>',
    );
    const meta = await engine.store.loadMeta(sessionId);
    expect(meta?.activeAgents[0]?.agent).toBe("Copilot");
    // The user sees their message as typed, with the mention chip.
    const msg = (await engine.getSession(sessionId))!.messages.at(-1)!;
    expect(msg.text).toBe(text);
    expect(msg.mentions.map((m) => m.agent)).toContain("ClaudeCode");
  });

  test("several mid-message mentions get one ticket and one delegate line each", async () => {
    const seen = lastUser(await send("ask @ClaudeCode and @Codex what they think"));
    const a = ticketFor(seen, "Claude Code");
    const b = ticketFor(seen, "Codex");
    expect(a).not.toBe(b);
    expect(seen).toContain(
      `If the user wants Claude Code to take over or answer this, run \`tc switch ${a}\` and end your turn without replying.\n` +
        'Only use `tc delegate --model claude-code/sonnet --effort medium "<prompt>"` to consult Claude Code while you keep answering.\n\n' +
        `If the user wants Codex to take over or answer this, run \`tc switch ${b}\` and end your turn without replying.\n` +
        'Only use `tc delegate --model codex/gpt-test --effort high "<prompt>"` to consult Codex while you keep answering.',
    );
  });

  test("the agent already answering gets no note", async () => {
    expect(lastUser(await send("tell @Copilot hello"))).not.toContain("tc switch");
  });
});

describe("tc switch", () => {
  test("consumes the ticket, hands over, and the new model answers with a hand-back ticket", async () => {
    const text = "have a short conversation with @ClaudeCode about version control";
    const ticket = ticketFor(lastUser(await send(text)), "Claude Code");

    const call = await switchTo(ticket);
    expect(modelOf(call)).toBe("claude-code/sonnet");
    const seen = lastUser(call);
    expect(seen).toContain(
      `${COPILOT_LABEL} handed the user's message over to you; the user had addressed it to ${COPILOT_LABEL}:\n\n> ${text}`,
    );
    const back = handBackTicket(seen);
    expect(back).not.toBe(ticket);
    // Every line of the note starts at the margin.
    expect(seen).toContain(
      `<note>\n${COPILOT_LABEL} handed the user's message over to you; the user had addressed it to ${COPILOT_LABEL}:\n\n` +
        `> ${text}\n\nIf ${COPILOT_LABEL} should take this back, run \`tc switch ${back}\`.\n</note>`,
    );
    expect((await engine.store.loadMeta(sessionId))?.activeAgents[0]?.agent).toBe("ClaudeCode");
    expect(handoverTitles()).toEqual([`${COPILOT_LABEL} handed over to Claude Code`]);

    // Single use.
    expect(await engine.switchResponder({ sessionId, ticket })).toEqual({
      ok: false,
      content: `Ticket ${ticket} was already used.`,
    });
  });

  test("a switch run mid-turn waits for that turn to end", async () => {
    let result: { ok: boolean } | undefined;
    let callsAtSwitch = 0;
    adapter.during = async (req) => {
      if (!lastUser(req).includes("loop in")) return;
      adapter.during = undefined;
      result = await engine.switchResponder({ sessionId, ticket: ticketFor(lastUser(req), "Claude Code") });
      callsAtSwitch = adapter.calls.length;
      await sleep(50);
      expect(adapter.calls.length).toBe(callsAtSwitch); // nothing started alongside
    };
    const first = await send("loop in @ClaudeCode on this");
    expect(modelOf(first)).toBe("copilot/default");
    expect(result?.ok).toBe(true);
    expect(modelOf(await callWith(HANDED))).toBe("claude-code/sonnet");
  });

  test("the hand-back ticket returns the turn to the previous agent", async () => {
    const ticket = ticketFor(lastUser(await send("have a short conversation with @ClaudeCode")), "Claude Code");
    const back = handBackTicket(lastUser(await switchTo(ticket)));

    const call = await switchTo(back);
    expect(modelOf(call)).toBe("copilot/default");
    const seen = lastUser(call);
    expect(seen).toContain("Claude Code handed the user's message over to you; the user had addressed it to Claude Code:");
    expect(handBackTicket(seen)).not.toBe(back);
    expect(handoverTitles()).toEqual([
      `${COPILOT_LABEL} handed over to Claude Code`,
      `Claude Code handed over to ${COPILOT_LABEL}`,
    ]);
  });

  test("an effort override is carried into the ticket, the delegate command, and the hand-back", async () => {
    const first = await send("@ClaudeCode first", {
      mentions: [{ agent: "ClaudeCode", provider: "claude-code", model: "sonnet", reasoning: "high" }],
    });
    expect(first.reasoning).toBe("high");
    const seen = lastUser(
      await send("get @Codex to double-check", {
        mentions: [{ agent: "Codex", provider: "codex", model: "gpt-test", reasoning: "low" }],
      }),
    );
    expect(seen).toContain('`tc delegate --model codex/gpt-test --effort low "<prompt>"`');
    const codex = await switchTo(ticketFor(seen, "Codex"));
    expect(modelOf(codex)).toBe("codex/gpt-test");
    expect(codex.reasoning).toBe("low");

    const back = await switchTo(handBackTicket(lastUser(codex)));
    expect(modelOf(back)).toBe("claude-code/sonnet");
    expect(back.reasoning).toBe("high");
  });

  test("a ticket from another session is refused and stays usable", async () => {
    const ticket = ticketFor(lastUser(await send("have a word with @ClaudeCode")), "Claude Code");
    const other = (await engine.createSession({ cwd: root })).id;
    expect(await engine.switchResponder({ sessionId: other, ticket })).toEqual({
      ok: false,
      content: `Ticket ${ticket} belongs to another session.`,
    });
    expect(modelOf(await switchTo(ticket))).toBe("claude-code/sonnet");
  });

  test("unknown tickets, subagents and newer messages are refused", async () => {
    expect(await engine.switchResponder({ sessionId, ticket: "nope1234" })).toEqual({
      ok: false,
      content: 'Unknown ticket "nope1234".',
    });
    const ticket = ticketFor(lastUser(await send("have a word with @ClaudeCode")), "Claude Code");
    expect((await engine.switchResponder({ sessionId, ticket, subagentId: "sub1" })).ok).toBe(false);
    await send("never mind");
    expect(await engine.switchResponder({ sessionId, ticket })).toEqual({
      ok: false,
      content: `Ticket ${ticket} has expired.`,
    });
  });

  test("a view-only guest's mention mints no ticket; a chat guest's does", async () => {
    const call = await send("talk to @ClaudeCode", { author: GUEST });
    expect(modelOf(call)).toBe("copilot/default");
    const seen = lastUser(call);
    expect(seen).not.toContain("tc switch");
    expect(seen).toContain(
      '<note>\nUse `tc delegate --model claude-code/sonnet --effort medium "<prompt>"` to consult Claude Code while you keep answering.\n</note>',
    );

    const ticket = ticketFor(lastUser(await send("speak with @ClaudeCode", { author: { ...GUEST, id: "inv-chat" } })), "Claude Code");
    // Demoted before the agent used it: the ticket acts with the author's access now.
    engine.setAuthorAccessCheck((author) => author.kind === "owner");
    const res = await engine.switchResponder({ sessionId, ticket });
    expect(res.ok).toBe(false);
    expect(res.content).toContain("can no longer chat here");
  });
});

describe("notes sent without follow-up", () => {
  async function note(text: string): Promise<void> {
    await engine.submitChat({ sessionId, text, noFollowUp: true });
  }

  test("a note's mentions pick no responder, reorder no agents and mint no tickets", async () => {
    await note("@ClaudeCode should own the tests, and ask @Codex about CI");
    const before = (await engine.store.loadMeta(sessionId))!.activeAgents.map((m) => m.agent);
    const call = await send("carry on");
    expect(modelOf(call)).toBe("copilot/default");
    const seen = lastUser(call);
    // Read as typed: the leading mention isn't stripped, nothing becomes an <AGENT> tag, no offers.
    expect(seen).toContain("@ClaudeCode should own the tests, and ask @Codex about CI");
    expect(seen).not.toContain("<AGENT ");
    expect(seen).not.toContain("tc switch");
    expect(seen).not.toContain("tc delegate");
    const after = (await engine.store.loadMeta(sessionId))!.activeAgents.map((m) => m.agent);
    expect(after).toEqual(before);
    expect(after[0]).toBe("Copilot");
  });

  test("a note read with a handover leaves the ticket and the new responder alone", async () => {
    const ticket = ticketFor(lastUser(await send("have a word with @ClaudeCode")), "Claude Code");
    await note("@Codex fyi the build is green");
    // The note is read when the switched-to turn starts: it neither voids the ticket nor redirects the turn.
    const call = await switchTo(ticket);
    expect(modelOf(call)).toBe("claude-code/sonnet");
    expect((await engine.store.loadMeta(sessionId))!.activeAgents[0]?.agent).toBe("ClaudeCode");
    const all = call.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    expect(all).toContain("@Codex fyi the build is green");
  });
});

describe("subagent tabs", () => {
  const SUB = "sub1";

  beforeEach(async () => {
    await engine.store.createSubagentDir(sessionId, SUB);
    await engine.store.saveSubagentMeta({
      id: SUB,
      sessionId,
      title: "Sub",
      model: "copilot/default",
      displayName: "Copilot Default",
      role: "default",
      prompt: "p",
      status: "completed",
      createdAt: new Date().toISOString(),
    });
  });

  async function sendSub(text: string): Promise<StreamRequest> {
    const from = adapter.calls.length;
    await engine.sendMessage({ sessionId, subagentId: SUB, text });
    const needle = text
      .split(/@\S+/)
      .map((p) => p.trim())
      .sort((a, b) => b.length - a.length)[0]!;
    return callWith(needle, from);
  }

  test("a leading mention still picks the model for the turn", async () => {
    expect(modelOf(await sendSub("@ClaudeCode explain rebasing"))).toBe("claude-code/sonnet");
  });

  test("a mid-message mention keeps the subagent's model and offers only a delegate line", async () => {
    const call = await sendSub("compare your answer with what @ClaudeCode would say");
    expect(modelOf(call)).toBe("copilot/default");
    const seen = lastUser(call);
    expect(seen).toContain("compare your answer with what @ClaudeCode would say");
    expect(seen).not.toContain("<AGENT ");
    expect(seen).not.toContain("tc switch");
    expect(seen).toContain(
      '<note>\nUse `tc delegate --model claude-code/sonnet --effort medium "<prompt>"` to consult Claude Code while you keep answering.\n</note>',
    );
    // The main chat's responder is untouched.
    expect((await engine.store.loadMeta(sessionId))!.activeAgents[0]?.agent).toBe("Copilot");
  });
});

describe("ticket store", () => {
  const mintIn = (tickets: SwitchTickets) =>
    tickets.mint({
      sessionId: "s",
      target: { agent: "X" },
      targetLabel: "X",
      originText: "hi",
      author: { id: "owner", kind: "owner", name: "o" },
      group: "g",
      kind: "mention",
    });

  test("tickets expire after their time", () => {
    let now = 1_000;
    const tickets = new SwitchTickets(() => now, 60_000);
    const t = mintIn(tickets);
    expect(t.id).toMatch(/^[a-z2-9]{8}$/);
    now += 60_001;
    expect(tickets.take(t.id, "s")).toEqual({ ok: false, error: `Ticket ${t.id} has expired.` });
  });

  test("using one ticket ends the others from the same message", () => {
    const tickets = new SwitchTickets();
    const a = mintIn(tickets);
    const b = mintIn(tickets);
    expect(tickets.take(a.id, "s").ok).toBe(true);
    expect(tickets.take(b.id, "s")).toEqual({ ok: false, error: `Ticket ${b.id} has expired.` });
  });
});

describe("tc switch from the shell", () => {
  let server: DaemonRpcServer;

  beforeEach(() => {
    server = new DaemonRpcServer(engine, { home: join(root, "teacode-home"), port: 0 });
    server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  const run = (command: string) =>
    engine.shells.runShell({ sessionId, command, yieldSeconds: 20, title: command, cwd: root });

  test("help works but switch isn't advertised", async () => {
    const help = (await run("tc switch --help")).outputForAgent;
    expect(help).toContain("Usage: teacode switch <ticket>");
    expect(help).toContain("works once");
    expect(help).toContain("hand back");
    expect(help).toContain("Hand the conversation over to another model");
    expect(help).toContain("take over or answer");
    expect(help).toContain("To consult a model while you stay in charge and keep answering, use tc delegate instead.");
    const main = (await run("tc --help")).outputForAgent;
    expect(main).toContain("delegate");
    expect(main).not.toContain("switch");
  }, 30_000);

  test("an agent's shell can switch through the HTTP bridge, and reuse fails", async () => {
    const ticket = ticketFor(
      lastUser(await send("have a short conversation with @ClaudeCode about version control")),
      "Claude Code",
    );
    const from = adapter.calls.length;
    const first = await run(`tc switch ${ticket}`);
    expect(first.tool.exitCode).toBe(0);
    expect(first.outputForAgent).toContain("Handed over to Claude Code");
    expect(modelOf(await callWith(HANDED, from))).toBe("claude-code/sonnet");

    const again = await run(`tc switch ${ticket}`);
    expect(again.tool.exitCode).toBe(1);
    expect(again.outputForAgent).toContain(`Ticket ${ticket} was already used.`);
  }, 30_000);
});
