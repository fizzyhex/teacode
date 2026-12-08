import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatAgentHandle, formatModelHandle, type Author, type DaemonEvent, type Mention, type ModelInfo } from "@teacode/protocol";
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
/** A second Claude Code model: the same agent alias as CLAUDE_CODE. */
const OPUS: ModelInfo = { ...CLAUDE_CODE, id: "opus", displayName: "Opus 5.5" };
const MODELS = [COPILOT, CLAUDE_CODE, CODEX, OPUS];
// Provider ids are the real ones, so agent names come from the provider catalog.
const COPILOT_LABEL = "Copilot Default (GitHub Copilot)";
const CC_LABEL = "Sonnet (Claude Code)";
const CODEX_LABEL = "GPT Test (Codex)";
const OPUS_LABEL = "Opus 5.5 (Claude Code)";
const SWITCH_LINES =
  "If the user wants a named model to take over or answer this, run `tc switch <ticket>` and end your turn without replying.\n" +
  "If they want its answer as well as yours, run `tc switch --background <ticket>` and keep answering.\n" +
  'Only use `tc delegate --model <ticket> "<prompt>"` to consult it as a subagent while you keep answering.';
const handle = (m: ModelInfo, reasoning?: Mention["reasoning"]) =>
  formatModelHandle({ provider: m.provider, model: m.id, ...(reasoning ? { reasoning } : {}) });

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
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`^- ${escaped}: ticket ([a-z0-9]+)$`, "m").exec(text);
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

  test("several leading mentions: the first answers, the others get the note", async () => {
    const call = await send("@Codex @ClaudeCode compare notes");
    expect(modelOf(call)).toBe("codex/gpt-test");
    const seen = lastUser(call);
    ticketFor(seen, CC_LABEL);
    expect(seen).not.toContain(`- ${CODEX_LABEL}`);
    const meta = await engine.store.loadMeta(sessionId);
    expect(meta?.activeAgents[0]?.agent).toBe("Codex");
  });

  test("two pills of one agent: the first answers, the second gets a ticket", async () => {
    const call = await send(`${handle(OPUS)} ${handle(CLAUDE_CODE)} compare notes`);
    expect(modelOf(call)).toBe("claude-code/opus");
    const seen = lastUser(call);
    const ticket = ticketFor(seen, CC_LABEL);
    expect(seen).toContain("\n\n@Sonnet compare notes\n\n<note>");
    expect(seen).toContain(`<note>\nThe user also named:\n- ${CC_LABEL}: ticket ${ticket}\n${SWITCH_LINES}\n</note>`);
    expect(seen).not.toContain(`- ${OPUS_LABEL}`);
  });

  test("a mid-message mention keeps the current agent and adds one note with a ticket", async () => {
    const text = "have a short conversation with @ClaudeCode about version control";
    const call = await send(text);
    expect(modelOf(call)).toBe("copilot/default");
    const seen = lastUser(call);
    const ticket = ticketFor(seen, CC_LABEL);
    // The mention stays as typed (no <AGENT> tag, no one-time delegate help): the note says who it is.
    expect(seen).toContain("conversation with @ClaudeCode about version control");
    expect(seen).not.toContain("<AGENT ");
    expect(seen).not.toContain("Usage: teacode delegate");
    expect(seen).toContain(`<note>\nThe user also named:\n- ${CC_LABEL}: ticket ${ticket}\n${SWITCH_LINES}\n</note>`);
    const meta = await engine.store.loadMeta(sessionId);
    expect(meta?.activeAgents[0]?.agent).toBe("Copilot");
    // The user sees their message as typed, with the mention chip.
    const msg = (await engine.getSession(sessionId))!.messages.at(-1)!;
    expect(msg.text).toBe(text);
    expect(msg.mentions.map((m) => m.agent)).toContain("ClaudeCode");
  });

  test("several mid-message mentions share one note, a ticket each", async () => {
    const seen = lastUser(await send("ask @ClaudeCode and @Codex what they think"));
    const a = ticketFor(seen, CC_LABEL);
    const b = ticketFor(seen, CODEX_LABEL);
    expect(a).not.toBe(b);
    expect(seen).toContain(
      `<note>
The user also named:
- ${CC_LABEL}: ticket ${a}
- ${CODEX_LABEL}: ticket ${b}
${SWITCH_LINES}
</note>`,
    );
    expect(seen.match(/The user also named/g)).toHaveLength(1);
  });

  test("the agent already answering gets no note", async () => {
    expect(lastUser(await send("tell @Copilot hello"))).not.toContain("tc switch");
  });
});

describe("tc switch", () => {
  test("consumes the ticket, hands over, and the new model answers with a hand-back ticket", async () => {
    const text = "have a short conversation with @ClaudeCode about version control";
    const ticket = ticketFor(lastUser(await send(text)), CC_LABEL);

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
    expect(handoverTitles()).toEqual([`${COPILOT_LABEL} handed over to ${CC_LABEL}`]);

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
      result = await engine.switchResponder({ sessionId, ticket: ticketFor(lastUser(req), CC_LABEL) });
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
    const ticket = ticketFor(lastUser(await send("have a short conversation with @ClaudeCode")), CC_LABEL);
    const back = handBackTicket(lastUser(await switchTo(ticket)));

    const call = await switchTo(back);
    expect(modelOf(call)).toBe("copilot/default");
    const seen = lastUser(call);
    expect(seen).toContain(`${CC_LABEL} handed the user's message over to you; the user had addressed it to ${CC_LABEL}:`);
    expect(handBackTicket(seen)).not.toBe(back);
    expect(handoverTitles()).toEqual([
      `${COPILOT_LABEL} handed over to ${CC_LABEL}`,
      `${CC_LABEL} handed over to ${COPILOT_LABEL}`,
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
    // Delegating by ticket runs the exact model at the pill's effort.
    expect(engine.switchTickets.targetFor(ticketFor(seen, CODEX_LABEL), sessionId)?.reasoning).toBe("low");
    const codex = await switchTo(ticketFor(seen, CODEX_LABEL));
    expect(modelOf(codex)).toBe("codex/gpt-test");
    expect(codex.reasoning).toBe("low");

    const back = await switchTo(handBackTicket(lastUser(codex)));
    expect(modelOf(back)).toBe("claude-code/sonnet");
    expect(back.reasoning).toBe("high");
  });

  test("a ticket from another session is refused and stays usable", async () => {
    const ticket = ticketFor(lastUser(await send("have a word with @ClaudeCode")), CC_LABEL);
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
    const ticket = ticketFor(lastUser(await send("have a word with @ClaudeCode")), CC_LABEL);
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
      `<note>\nThe user also named:\n- ${CC_LABEL}: claude-code/sonnet#medium\n` +
        'Use `tc delegate --model <model> "<prompt>"` to consult it as a subagent while you keep answering.\n</note>',
    );

    const ticket = ticketFor(lastUser(await send("speak with @ClaudeCode", { author: { ...GUEST, id: "inv-chat" } })), CC_LABEL);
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
    const ticket = ticketFor(lastUser(await send("have a word with @ClaudeCode")), CC_LABEL);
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
      `<note>\nThe user also named:\n- ${CC_LABEL}: claude-code/sonnet#medium\n` +
        'Use `tc delegate --model <model> "<prompt>"` to consult it as a subagent while you keep answering.\n</note>',
    );
    // The main chat's responder is untouched.
    expect((await engine.store.loadMeta(sessionId))!.activeAgents[0]?.agent).toBe("Copilot");
  });

  test("a leading instance pill sends the message to that subagent, as from its tab", async () => {
    const mainBefore = (await engine.getSession(sessionId))!.messages.length;
    const from = adapter.calls.length;
    await engine.sendMessage({ sessionId, text: `${formatAgentHandle(SUB)} check the parser again` });
    const call = await callWith("check the parser again", from);
    expect(call.subagentId).toBe(SUB);
    expect(lastUser(call)).not.toContain("@agent:");
    const detail = (await engine.getSession(sessionId))!;
    expect(detail.messages.length).toBe(mainBefore);
    expect(detail.subagents.find((s) => s.id === SUB)!.messages.at(-1)!.text).toBe("check the parser again");
  });

  test("an instance pill further in reads as its label, with how to reach it", async () => {
    const call = await send(`see what ${formatAgentHandle(SUB)} found so far`);
    expect(call.subagentId).toBeUndefined();
    const seen = lastUser(call);
    expect(seen).toContain("see what @Subagent #1 found so far");
    expect(seen).toContain(
      `<note>\nThe user also named:\n- Subagent #1 (subagent ${SUB}, completed): "Sub"\n` +
        'To message a subagent and wait for its reply, run `tc delegate --to <id> "<message>"` (a running one reads it as a steer); with no message it waits for it to finish.\n</note>',
    );
  });

  test("models and instances share one note", async () => {
    const seen = lastUser(await send(`ask ${handle(CODEX)} and ${formatAgentHandle(SUB)} to compare`));
    expect(seen.match(/The user also named/g)).toHaveLength(1);
    ticketFor(seen, CODEX_LABEL);
    expect(seen).toContain(`- Subagent #1 (subagent ${SUB}, completed): "Sub"`);
  });

  test("tc delegate --to messages the subagent and returns its reply", async () => {
    const from = adapter.calls.length;
    const res = await engine.messageSubagent({ sessionId, to: SUB, prompt: "one more thing" });
    expect(res).toEqual({ content: "ok", subagentId: SUB });
    expect((await callWith("one more thing", from)).subagentId).toBe(SUB);
    const sub = (await engine.getSession(sessionId))!.subagents.find((s) => s.id === SUB)!;
    expect(sub.messages.at(-1)!.sender).toBe("parent");
    expect((await engine.messageSubagent({ sessionId, to: "nope", prompt: "" })).isError).toBe(true);
  });
});

describe("tc switch --background", () => {
  test("the other model answers too, as its own reply, and the responder stays", async () => {
    let result: { ok: boolean; content: string } | undefined;
    adapter.during = async (req) => {
      if (!lastUser(req).includes("both of you")) return;
      adapter.during = undefined;
      const seen = lastUser(req);
      result = await engine.switchResponder({ sessionId, ticket: ticketFor(seen, CC_LABEL), background: true });
      // The message's other tickets stay open for more answers.
      expect(engine.switchTickets.get(ticketFor(seen, CODEX_LABEL))?.state).toBe("open");
    };
    const first = await send(`${handle(OPUS)} ${handle(CLAUDE_CODE)} ${handle(CODEX)} both of you, what is a monad?`);
    expect(modelOf(first)).toBe("claude-code/opus");
    expect(result).toEqual({
      ok: true,
      content: `${CC_LABEL} will also answer the user's message, in its own reply, after your turn. Keep answering as usual.`,
    });
    const second = await callWith("asked you to answer it as well");
    expect(modelOf(second)).toBe("claude-code/sonnet");
    expect(lastUser(second)).toContain(
      `<note>\n${OPUS_LABEL} answered the user's message below and asked you to answer it as well, in your own reply:\n\n` +
        "> @Opus 5.5 @Sonnet @GPT Test both of you, what is a monad?\n</note>",
    );
    const detail = await (async () => {
      for (;;) {
        const d = (await engine.getSession(sessionId))!;
        if (d.sections.filter((s) => !s.subagentId).length >= 3) return d;
        await sleep(10);
      }
    })();
    const authors = detail.sections.filter((s) => !s.subagentId).map((s) => s.author?.model);
    expect(authors.slice(-2)).toEqual(["opus", "sonnet"]);
    expect((await engine.store.loadMeta(sessionId))!.activeAgents[0]?.model).toBe("opus");
    expect(handoverTitles()).toEqual([`${OPUS_LABEL} asked ${CC_LABEL} to answer too`]);
  });

  test("a newer message drops a second answer still waiting", async () => {
    adapter.during = async (req) => {
      if (!lastUser(req).includes("first question")) return;
      adapter.during = undefined;
      await engine.switchResponder({ sessionId, ticket: ticketFor(lastUser(req), CC_LABEL), background: true });
      await engine.submitChat({ sessionId, text: "actually, skip it" });
    };
    await send(`first question for ${handle(CLAUDE_CODE)}`);
    await callWith("actually, skip it");
    await sleep(100);
    expect(adapter.calls.some((c) => lastUser(c).includes("asked you to answer it as well"))).toBe(false);
  });
});

describe("tc delegate to an exact pilled model", () => {
  const REMOTE: ModelInfo = {
    ...base,
    transport: "remote",
    id: "qwen3:9b",
    provider: "remote:dev-1:ollama",
    displayName: "Qwen 9B",
    agentAlias: "Ollama",
    supportsReasoning: true,
    defaultReasoning: "medium",
    device: { id: "dev-1", name: "box" },
  };

  async function delegateWith(model: string): Promise<StreamRequest> {
    const from = adapter.calls.length;
    const res = await engine.delegateSubagent({ sessionId, prompt: `research ${model}`, model });
    expect(res.isError).toBeUndefined();
    return callWith(`research ${model}`, from);
  }

  test("by ticket (left usable), by handle and by provider/id#effort, vendor and remote models alike", async () => {
    engine.registry.setRemoteModels([REMOTE], adapter);
    const seen = lastUser(await send(`ask ${handle(OPUS, "high")} and ${handle(REMOTE, "low")} about it`));
    const opusTicket = ticketFor(seen, OPUS_LABEL);
    const byTicket = await delegateWith(opusTicket);
    expect(modelOf(byTicket)).toBe("claude-code/opus");
    expect(byTicket.reasoning).toBe("high");
    expect(engine.switchTickets.get(opusTicket)?.state).toBe("open");

    const remote = await delegateWith(ticketFor(seen, "Qwen 9B · box"));
    expect(modelOf(remote)).toBe("remote:dev-1:ollama/qwen3:9b");
    expect(remote.reasoning).toBe("low");

    const byHandle = await delegateWith(handle(OPUS, "xhigh"));
    expect(modelOf(byHandle)).toBe("claude-code/opus");
    expect(byHandle.reasoning).toBe("xhigh");

    const byRef = await delegateWith("remote:dev-1:ollama/qwen3:9b#high");
    expect(modelOf(byRef)).toBe("remote:dev-1:ollama/qwen3:9b");
    expect(byRef.reasoning).toBe("high");
  });
});

describe("context efficiency", () => {
  test("the system prompt never mentions tc switch", async () => {
    await send(`ask ${handle(CLAUDE_CODE)} too`);
    for (const call of adapter.calls) {
      expect(call.systemPrompt).not.toContain("tc switch");
      expect(call.systemPrompt).not.toContain("delegate --to");
    }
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
    expect(help).toContain("Usage: teacode switch [--background] <ticket>");
    expect(help).toContain("--background: you keep the chat");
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
      CC_LABEL,
    );
    const from = adapter.calls.length;
    const first = await run(`tc switch ${ticket}`);
    expect(first.tool.exitCode).toBe(0);
    expect(first.outputForAgent).toContain(`Handed over to ${CC_LABEL}`);
    expect(modelOf(await callWith(HANDED, from))).toBe("claude-code/sonnet");

    const again = await run(`tc switch ${ticket}`);
    expect(again.tool.exitCode).toBe(1);
    expect(again.outputForAgent).toContain(`Ticket ${ticket} was already used.`);
  }, 30_000);

  test("tc switch --background from the shell queues a second answer", async () => {
    const ticket = ticketFor(lastUser(await send(`what do you and ${handle(CODEX)} think?`)), CODEX_LABEL);
    const from = adapter.calls.length;
    const res = await run(`tc switch --background ${ticket}`);
    expect(res.tool.exitCode).toBe(0);
    expect(res.outputForAgent).toContain(`${CODEX_LABEL} will also answer`);
    expect(modelOf(await callWith("asked you to answer it as well", from))).toBe("codex/gpt-test");
    expect((await engine.store.loadMeta(sessionId))!.activeAgents[0]?.agent).toBe("Copilot");
  }, 30_000);
});
