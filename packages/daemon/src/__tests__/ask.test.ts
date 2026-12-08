import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAskQuestions, type AskInfo, type AskQuestion, type DaemonEvent, type ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { askReadyNote, claudeAnswers, formatAskResult } from "../engine/asks.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";
import { ASK_HELP, STATIC_SYSTEM_PROMPT } from "../context/system-prompt.ts";
import { NATIVE_AGENT_INSTRUCTIONS } from "../models/native/common.ts";

setDefaultTimeout(30_000);

const MODEL: ModelInfo = {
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

const DB_Q = "Which database should we use?";
const FEAT_Q = "Which features should ship first?";
const QUESTIONS = {
  questions: [
    {
      question: DB_Q,
      header: "Database",
      options: [
        { label: "Postgres (Recommended)", description: "Relational", preview: "CREATE TABLE users (\n  id serial\n);" },
        { label: "SQLite", description: "One file" },
      ],
    },
    {
      question: FEAT_Q,
      header: "Features",
      multiSelect: true,
      options: [
        { label: "Auth", description: "Sign in" },
        { label: "Search", description: "Full text" },
        { label: "Export", description: "CSV" },
      ],
    },
  ],
};

/** Each call takes the next scripted step; afterwards it just says "ok". */
class ScriptedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  constructor(private readonly steps: Array<(req: StreamRequest) => StreamChunk[]>) {}
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    const step = this.steps.shift();
    for (const chunk of step ? step(req) : [{ type: "text_delta", delta: "ok" } as StreamChunk, { type: "done", stopReason: "stop" } as StreamChunk]) {
      yield chunk;
    }
  }
}

function bashCall(id: string, command: string, yieldSec = 60): StreamChunk[] {
  return [
    { type: "tool_call_done", id, name: "bash", arguments: { command, yield: yieldSec, title: "Ask the user" } },
    { type: "done", stopReason: "toolUse" },
  ];
}

const said = (text: string): StreamChunk[] => [
  { type: "text_delta", delta: text },
  { type: "done", stopReason: "stop" },
];

async function until(check: () => boolean | Promise<boolean>, what: string, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(20);
  }
}

const transcript = (req: StreamRequest | undefined) =>
  (req?.messages ?? []).map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");

let root: string;
let store: SessionStore;
let engine: SessionEngine;
let server: DaemonRpcServer | null;
let clients: TestClient[];

function makeEngine(adapter: ModelProviderAdapter): SessionEngine {
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
  registry.registerModels([MODEL]);
  return new SessionEngine({ store, registry });
}

function startServer(): string {
  server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", pwa: null });
  return server.start().url;
}

async function owner(url: string): Promise<TestClient> {
  const c = await TestClient.connect(url, server!.access.getOwnerToken(), { name: "Desk" });
  clients.push(c);
  return c;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-ask-"));
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  server = null;
  clients = [];
  await writeFile(join(root, "q.json"), JSON.stringify(QUESTIONS));
});

afterEach(async () => {
  for (const c of clients) c.close();
  if (server) await server.stop();
  await engine?.shutdown();
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("tc ask: how it is taught", () => {
  test("blocking is the plain default; the flag is only the exception", () => {
    const [usage] = ASK_HELP.split("\n");
    expect(usage).toStartWith("Usage: tc ask '<json>'");
    expect(usage).not.toContain("--needed-to-continue");
    const flagAt = ASK_HELP.indexOf("--needed-to-continue=false");
    expect(flagAt).toBeGreaterThan(ASK_HELP.indexOf("wait for the answers"));
    expect(ASK_HELP).toContain("Only when you have other work to do meanwhile and don't need the answers yet");
    // The prompts that list tc show it without the flag.
    for (const doc of [STATIC_SYSTEM_PROMPT, NATIVE_AGENT_INSTRUCTIONS]) {
      expect(doc).toContain("`tc ask '<json>'`");
      expect(doc).not.toContain("--needed-to-continue");
    }
  });
});

describe("tc ask: validation", () => {
  test("accepts {questions}, a bare array or one question; defaults multiSelect", () => {
    const a = parseAskQuestions(JSON.stringify(QUESTIONS));
    expect(a.ok).toBe(true);
    const b = parseAskQuestions(QUESTIONS.questions);
    expect(b.ok && b.questions[0]!.multiSelect).toBe(false);
    expect(parseAskQuestions(QUESTIONS.questions[0]).ok).toBe(true);
  });

  test("errors are short, pathed and actionable", () => {
    const bad = parseAskQuestions({
      questions: [
        {
          question: "Q?",
          header: "A header that is too long",
          options: [{ label: "Only one" }],
        },
      ],
    });
    expect(bad.ok).toBe(false);
    const errors = bad.ok ? [] : bad.errors;
    expect(errors).toContain("questions[0].header: at most 12 characters");
    expect(errors).toContain("questions[0].options: at least 2 items");
    expect(errors).toContain("questions[0].options[0].description: required (string)");
    const other = parseAskQuestions([
      { question: "R?", header: "R", options: [{ label: "Other", description: "" }, { label: "x", description: "" }] },
      { question: "R?", header: "R", options: [{ label: "a", description: "" }, { label: "A", description: "" }] },
    ]);
    expect(other.ok ? [] : other.errors).toEqual([
      'questions[0].options[0].label: "Other" is added automatically',
      "questions[1].question: duplicate question text (answers are keyed by it)",
      "questions[1].options[1].label: duplicate label",
    ]);
    expect(parseAskQuestions("{nope").ok).toBe(false);
    const five = parseAskQuestions(Array.from({ length: 5 }, (_, i) => ({ ...QUESTIONS.questions[1], question: `Q${i}` })));
    expect(five.ok ? [] : five.errors).toEqual(["questions: at most 4 items"]);
  });

  test("the CLI refuses bad input with exit 2 and the errors, before anything reaches the user", async () => {
    engine = makeEngine(new ScriptedAdapter([]));
    startServer();
    const session = await engine.createSession({ cwd: root });
    await writeFile(join(root, "bad.json"), JSON.stringify({ questions: [{ question: "Q", header: "Much too long header", options: [] }] }));
    const res = await engine.shells.runShell({
      sessionId: session.id,
      command: "tc ask --file bad.json",
      yieldSeconds: 20,
      title: "Ask",
      cwd: root,
    });
    expect(res.tool.exitCode).toBe(2);
    expect(res.outputForAgent).toContain("questions[0].header: at most 12 characters");
    expect(res.outputForAgent).toContain("questions[0].options: at least 2 items");
    expect((await engine.asks.list(session.id)).length).toBe(0);
  });
});

describe("tc ask: flows", () => {
  test("blocking: the card goes out, the answer comes back to the agent keyed by question text", async () => {
    const adapter = new ScriptedAdapter([() => bashCall("c1", "tc ask --file q.json"), () => said("thanks")]);
    engine = makeEngine(adapter);
    const url = startServer();
    const o = await owner(url);
    const session = await engine.createSession({ cwd: root });
    void engine.sendMessage({ sessionId: session.id, text: "@Claude set things up" });

    const created = await o.waitForEvent<Extract<DaemonEvent, { type: "ask.created" }>>((e) => e.type === "ask.created", 15_000);
    expect(created.ask.status).toBe("pending");
    expect(created.ask.background).toBe(false);
    expect(created.ask.agent).toBe("Claude Test");
    expect(created.ask.questions[1]!.multiSelect).toBe(true);
    expect((await o.call<AskInfo[]>("ask.list", { sessionId: session.id })).map((a) => a.id)).toEqual([created.ask.id]);
    const detail = await engine.getSession(session.id);
    expect(detail?.asks?.[0]?.id).toBe(created.ask.id);
    expect((await engine.listSessions()).find((s) => s.id === session.id)?.pendingAsks).toBe(1);
    // Ask files are not response sections.
    expect(detail?.sections.some((s) => s.id.startsWith("ask-"))).toBe(false);

    // Single-select takes one answer.
    expect(
      await rpcErrorCode(
        o.call("ask.answer", { sessionId: session.id, askId: created.ask.id, answers: { [DB_Q]: ["SQLite", "Postgres (Recommended)"], [FEAT_Q]: ["Auth"] } }),
      ),
    ).toBe(-32000);
    const answered = await o.call<AskInfo>("ask.answer", {
      sessionId: session.id,
      askId: created.ask.id,
      answers: { [DB_Q]: ["Postgres (Recommended)"], [FEAT_Q]: ["Auth", "Search", "Webhooks too"] },
      notes: { [DB_Q]: "Keep it local for now" },
    });
    expect(answered.status).toBe("answered");
    // Only its owner has used this session, so no "Answered by" name.
    expect(answered.resolvedBy).toBeUndefined();
    await o.waitForEvent((e) => e.type === "ask.answered");

    await until(() => adapter.calls.length >= 2, "the agent's next step");
    const seen = transcript(adapter.calls[1]);
    expect(seen).toContain(
      `ask-${created.ask.id}: the user answered.\n"${DB_Q}" = Postgres (Recommended)\n  notes: Keep it local for now\n"${FEAT_Q}" = Auth, Search, Other: "Webhooks too"`,
    );
    // It was waited for: no extra note.
    expect(seen).not.toContain("Answers to ask-");

    // Answered once only.
    expect(
      await rpcErrorCode(o.call("ask.dismiss", { sessionId: session.id, askId: created.ask.id })),
    ).toBe(-32000);
  });

  test("--needed-to-continue=false: returns at once with the command that waits, the agent keeps working, and a note brings the answers", async () => {
    const adapter = new ScriptedAdapter([
      () => bashCall("c1", "tc ask --needed-to-continue=false --file q.json", 30),
      () => said("Kept working while you decide."),
    ]);
    engine = makeEngine(adapter);
    const url = startServer();
    const o = await owner(url);
    const session = await engine.createSession({ cwd: root });
    await engine.sendMessage({ sessionId: session.id, text: "@Claude plan it" });

    const created = await o.waitForEvent<Extract<DaemonEvent, { type: "ask.created" }>>((e) => e.type === "ask.created", 15_000);
    expect(created.ask.background).toBe(true);
    await until(() => adapter.calls.length >= 2, "the agent to keep working");
    expect(transcript(adapter.calls[1])).toContain(`ask-${created.ask.id} is waiting for the user; keep working.`);
    expect(transcript(adapter.calls[1])).toContain(
      `If you need the answers before you can continue, run: \`tc ask --wait ${created.ask.id}\``,
    );
    await o.waitForEvent((e) => e.type === "turn.finished" && e.sessionId === session.id, 15_000);

    // `tc ask --status` while pending.
    const status = await engine.shells.runShell({
      sessionId: session.id,
      command: `tc ask --status ask-${created.ask.id}`,
      yieldSeconds: 20,
      title: "Status",
      cwd: root,
    });
    expect(status.outputForAgent).toContain("is still waiting for the user");

    await o.call("ask.answer", {
      sessionId: session.id,
      askId: created.ask.id,
      answers: { [DB_Q]: ["SQLite"], [FEAT_Q]: ["Export"] },
      notes: { [FEAT_Q]: "CSV is enough" },
    });
    // The note wakes the idle agent, and names the command that prints the answers.
    await until(() => adapter.calls.length >= 3, "the note to wake the agent");
    const seen = transcript(adapter.calls[2]);
    expect(seen).toContain(`Answers to ask-${created.ask.id} are ready: ~/.chat/${session.id}/ask-${created.ask.id}.md`);
    expect(seen).toContain("Database: SQLite; Features: Export (+notes)");
    expect(seen).toContain(`To print them in full, run: \`tc ask --wait ${created.ask.id}\``);

    // `tc ask --wait` on an answered ask returns at once.
    const waited = await engine.shells.runShell({
      sessionId: session.id,
      command: `tc ask --wait ${created.ask.id}`,
      yieldSeconds: 20,
      title: "Wait",
      cwd: root,
    });
    expect(waited.outputForAgent).toContain(`"${DB_Q}" = SQLite`);
    expect(waited.outputForAgent).toContain("notes: CSV is enough");
  });

  test("--needed-to-continue takes its value after = or as the next word; --background is gone", async () => {
    engine = makeEngine(new ScriptedAdapter([]));
    startServer();
    const session = await engine.createSession({ cwd: root });
    const run = (command: string) =>
      engine.shells.runShell({ sessionId: session.id, command, yieldSeconds: 20, title: "Ask", cwd: root });

    const spaced = await run("tc ask --needed-to-continue false --file q.json");
    expect(spaced.tool.status).toBe("completed");
    expect(spaced.outputForAgent).toMatch(/ask-([a-z0-9]+) is waiting for the user; keep working\.[\s\S]*run: `tc ask --wait \1`/);
    const asks = await engine.asks.list(session.id);
    expect(asks.map((a) => a.background)).toEqual([true]);

    const old = await run("tc ask --background --file q.json");
    expect(old.tool.status).toBe("failed");
    expect(old.outputForAgent).toContain("Unknown option --background.");
    const short = await run("tc ask -b --file q.json");
    expect(short.outputForAgent).toContain("Unknown option -b.");
    const bad = await run("tc ask --needed-to-continue=maybe --file q.json");
    expect(bad.outputForAgent).toContain("--needed-to-continue takes true or false");
    // No new asks from the refused ones.
    expect((await engine.asks.list(session.id)).length).toBe(1);
  });

  test("dismissed: the blocking ask says so, with the reason", async () => {
    const adapter = new ScriptedAdapter([() => bashCall("c1", "tc ask --file q.json"), () => said("ok")]);
    engine = makeEngine(adapter);
    const url = startServer();
    const o = await owner(url);
    const session = await engine.createSession({ cwd: root });
    void engine.sendMessage({ sessionId: session.id, text: "@Claude go" });
    const created = await o.waitForEvent<Extract<DaemonEvent, { type: "ask.created" }>>((e) => e.type === "ask.created", 15_000);
    await o.call("ask.dismiss", { sessionId: session.id, askId: created.ask.id, reason: "Not now" });
    const updated = await o.waitForEvent<Extract<DaemonEvent, { type: "ask.updated" }>>((e) => e.type === "ask.updated");
    expect(updated.ask.status).toBe("dismissed");
    await until(() => adapter.calls.length >= 2, "the agent's next step");
    expect(transcript(adapter.calls[1])).toContain("the user dismissed the questions without answering: Not now");
  });
});

describe("Claude's own AskUserQuestion", () => {
  test("becomes an ask card; the answers go back keyed by question text, dismissals as a denial", async () => {
    engine = makeEngine(new ScriptedAdapter([]));
    const session = await engine.createSession({ cwd: root });
    const handler = engine.registry.permissions.questionHandler!;
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));

    const pending = handler({ sessionId: session.id, providerId: "claude-code", input: QUESTIONS });
    await until(() => events.some((e) => e.type === "ask.created"), "the card");
    const created = events.find((e) => e.type === "ask.created") as Extract<DaemonEvent, { type: "ask.created" }>;
    expect(created.ask.agent).toBe("Claude Code");
    await engine.asks.answer({
      sessionId: session.id,
      askId: created.ask.id,
      answers: { [DB_Q]: ["SQLite"], [FEAT_Q]: ["Auth", "Export"] },
    });
    expect(await pending).toEqual({ answers: { [DB_Q]: "SQLite", [FEAT_Q]: "Auth, Export" } });
    // Waited for: no note.
    expect((await store.readLog(session.id)).some((e) => e.type === "note")).toBe(false);

    const second = handler({ sessionId: session.id, providerId: "claude-code", input: QUESTIONS });
    await until(() => events.filter((e) => e.type === "ask.created").length === 2, "the second card");
    const id = (events.filter((e) => e.type === "ask.created")[1] as Extract<DaemonEvent, { type: "ask.created" }>).ask.id;
    await engine.asks.dismiss({ sessionId: session.id, askId: id });
    expect(await second).toEqual({ dismissed: "The user dismissed the questions without answering." });

    await expect(handler({ sessionId: session.id, providerId: "claude-code", input: { questions: [] } })).rejects.toThrow(
      "questions: at least 1 items",
    );
  });
});

describe("tc ask: storage", () => {
  const questions = parseAskQuestions(QUESTIONS);
  const qs = (questions.ok ? questions.questions : []) as AskQuestion[];

  test(".md with front-matter state, readable body; pending asks survive a restart and answer with a note", async () => {
    engine = makeEngine(new ScriptedAdapter([]));
    const session = await engine.createSession({ cwd: root });
    const sub = "sub123";
    const ask = await engine.asks.create({ sessionId: session.id, questions: qs, background: false, agent: "Claude Code" });
    const subAsk = await engine.asks.create({ sessionId: session.id, subagentId: sub, questions: qs, background: true });
    const file = join(root, "chat", session.id, `ask-${ask.id}.md`);
    const text = await readFile(file, "utf8");
    expect(text.startsWith("---\nid: ")).toBe(true);
    expect(text).toContain('status: "pending"');
    expect(text).toContain(`## 1. [Database] ${DB_Q}`);
    expect(text).toContain("1. **Postgres (Recommended)**: Relational");
    expect(text).toContain("   CREATE TABLE users (");
    expect(text).toContain("*Pick any.*");
    expect(await readdir(join(root, "chat", session.id, `sub-${sub}`))).toContain(`ask-${subAsk.id}.md`);
    expect(subAsk.path).toBe(`~/.chat/${session.id}/sub-${sub}/ask-${subAsk.id}.md`);
    await engine.shutdown();

    // A new daemon over the same folders.
    engine = makeEngine(new ScriptedAdapter([]));
    const detail = await engine.getSession(session.id);
    expect(detail?.asks?.map((a) => [a.id, a.status, a.subagentId]).sort()).toEqual(
      [
        [ask.id, "pending", undefined],
        [subAsk.id, "pending", sub],
      ].sort(),
    );
    const events: DaemonEvent[] = [];
    engine.onEvent((e) => events.push(e));
    const done = await engine.asks.answer({
      sessionId: session.id,
      askId: `ask-${ask.id}`,
      answers: { [DB_Q]: ["Postgres (Recommended)"], [FEAT_Q]: ["Auth"] },
      by: "Sam",
    });
    expect(events.some((e) => e.type === "ask.answered")).toBe(true);
    const after = await readFile(file, "utf8");
    expect(after).toContain('status: "answered"');
    expect(after).toContain("**Answer:** Postgres (Recommended)");
    expect(after).toContain("*answered by Sam*");
    // Its `tc ask` died with the old daemon: the agent gets a note instead.
    const log = await store.readLog(session.id);
    expect(log.some((e) => e.type === "note" && e.note === askReadyNote(done))).toBe(true);
    // The subagent's answer goes to the subagent's log.
    await engine.asks.dismiss({ sessionId: session.id, askId: subAsk.id });
    const subLog = await store.readLog(session.id, sub);
    expect(subLog.some((e) => e.type === "note" && e.note.includes(`ask-${subAsk.id} was dismissed`))).toBe(true);
  });

  test("formats: tc ask output, the one-line note, Claude's answers", () => {
    const ask: AskInfo = {
      id: "abcd23",
      sessionId: "s",
      questions: qs,
      status: "answered",
      background: true,
      createdAt: "t",
      path: "~/.chat/s/ask-abcd23.md",
      answers: { [DB_Q]: ["SQLite"], [FEAT_Q]: ["Auth", "Export"] },
      notes: { [DB_Q]: "line one\nline two" },
    };
    expect(formatAskResult(ask)).toBe(
      `ask-abcd23: the user answered.\n"${DB_Q}" = SQLite\n  notes: line one / line two\n"${FEAT_Q}" = Auth, Export`,
    );
    expect(askReadyNote(ask)).toBe(
      "<note>\n Answers to ask-abcd23 are ready: ~/.chat/s/ask-abcd23.md\nDatabase: SQLite (+notes); Features: Auth, Export\nTo print them in full, run: `tc ask --wait abcd23`\n</note>",
    );
    expect(claudeAnswers(ask)).toEqual({ [DB_Q]: "SQLite (notes: line one\nline two)", [FEAT_Q]: "Auth, Export" });
  });
});

describe("tc ask: who may answer", () => {
  test("chat and drive guests answer; viewers only see; other sessions are off limits", async () => {
    engine = makeEngine(new ScriptedAdapter([]));
    const url = startServer();
    const o = await owner(url);
    const session = await engine.createSession({ cwd: root });
    const other = await engine.createSession({ cwd: root });
    const questions = parseAskQuestions(QUESTIONS);
    if (!questions.ok) throw new Error("bad fixture");
    const answers = { [DB_Q]: ["SQLite"], [FEAT_Q]: ["Auth"] };

    const asGuest = async (level: "view" | "chat" | "drive", sessionId = session.id) => {
      const { token } = await o.call<{ token: string }>("invite.create", { sessionId, level });
      const g = await TestClient.connect(url, token, { name: `Guest ${level}`, kind: "browser" });
      clients.push(g);
      return g;
    };

    const viewer = await asGuest("view");
    const a1 = await engine.asks.create({ sessionId: session.id, questions: questions.questions, background: true });
    expect((await viewer.call<AskInfo[]>("ask.list", { sessionId: session.id })).length).toBe(1);
    await viewer.waitForEvent((e) => e.type === "ask.created" && e.ask.id === a1.id);
    expect(await rpcErrorCode(viewer.call("ask.answer", { sessionId: session.id, askId: a1.id, answers }))).toBe(-32003);
    expect(await rpcErrorCode(viewer.call("ask.dismiss", { sessionId: session.id, askId: a1.id }))).toBe(-32003);

    const chatter = await asGuest("chat");
    const res = await chatter.call<AskInfo>("ask.answer", { sessionId: session.id, askId: a1.id, answers });
    expect(res.resolvedBy).toBe("Guest chat");

    const a2 = await engine.asks.create({ sessionId: session.id, questions: questions.questions, background: true });
    const driver = await asGuest("drive");
    expect((await driver.call<AskInfo>("ask.dismiss", { sessionId: session.id, askId: a2.id })).status).toBe("dismissed");

    const elsewhere = await asGuest("drive", other.id);
    expect(await rpcErrorCode(elsewhere.call("ask.list", { sessionId: session.id }))).toBe(-32003);
    const a3 = await engine.asks.create({ sessionId: session.id, questions: questions.questions, background: true });
    expect(await rpcErrorCode(elsewhere.call("ask.answer", { sessionId: session.id, askId: a3.id, answers }))).toBe(-32003);
    // Guests of another session never see its asks.
    expect(elsewhere.events.some((e) => e.type === "ask.created")).toBe(false);
  });
});

describe("blocking tc commands keep their shell in the foreground", () => {
  let prevFloor: string | undefined;
  beforeEach(() => {
    prevFloor = process.env.TEACODE_SHELL_YIELD_FLOOR;
    process.env.TEACODE_SHELL_YIELD_FLOOR = "1";
  });
  afterEach(() => {
    if (prevFloor === undefined) delete process.env.TEACODE_SHELL_YIELD_FLOOR;
    else process.env.TEACODE_SHELL_YIELD_FLOOR = prevFloor;
  });

  test("an unanswered tc ask outlives any yield and returns the answer in the foreground", async () => {
    engine = makeEngine(new ScriptedAdapter([]));
    const url = startServer();
    const o = await owner(url);
    const session = await engine.createSession({ cwd: root });
    const run = engine.shells.runShell({
      sessionId: session.id,
      command: "tc ask --file q.json",
      yieldSeconds: 0.1,
      title: "Ask",
      cwd: root,
    });
    const created = await o.waitForEvent<Extract<DaemonEvent, { type: "ask.created" }>>((e) => e.type === "ask.created", 15_000);
    // Well past the 1s floor (and a long-poll's hold grace) before the user answers.
    await sleep(7_000);
    await o.call("ask.answer", {
      sessionId: session.id,
      askId: created.ask.id,
      answers: { [DB_Q]: ["SQLite"], [FEAT_Q]: ["Auth"] },
    });
    const res = await run;
    expect(res.backgrounded).toBe(false);
    expect(res.outputForAgent).toContain(`"${DB_Q}" = SQLite`);
  });

  test("tc wait blocks on a background shell and prints its result; no finished note follows", async () => {
    engine = makeEngine(new ScriptedAdapter([]));
    startServer();
    const session = await engine.createSession({ cwd: root });
    const bg = await engine.shells.runShell({
      sessionId: session.id,
      command: "echo started; sleep 4; echo built-ok",
      yieldSeconds: 0.1,
      title: "Build",
      cwd: root,
    });
    expect(bg.backgrounded).toBe(true);
    const waited = await engine.shells.runShell({
      sessionId: session.id,
      command: `tc wait ${bg.tool.id}`,
      yieldSeconds: 0.1,
      title: "Wait for the build",
      cwd: root,
    });
    expect(waited.backgrounded).toBe(false);
    expect(waited.outputForAgent).toContain("built-ok");
    expect(waited.outputForAgent).toContain("[exit 0]");
    await sleep(300);
    const log = await store.readLog(session.id);
    expect(log.some((e) => e.type === "note" && String((e as { note?: string }).note).includes('Background shell "Build"'))).toBe(false);

    // Waiting again answers at once; a timeout says it is still running; an unknown id is refused.
    const again = await engine.shells.runShell({ sessionId: session.id, command: `tc wait ${bg.tool.id}`, yieldSeconds: 0, title: "Again", cwd: root });
    expect(again.outputForAgent).toContain("built-ok");
    const slow = await engine.shells.runShell({ sessionId: session.id, command: "sleep 30", background: true, title: "Server", cwd: root });
    const timedOut = await engine.shells.runShell({
      sessionId: session.id,
      command: `tc wait ${slow.tool.id} --timeout 1`,
      yieldSeconds: 0,
      title: "Peek",
      cwd: root,
    });
    expect(timedOut.outputForAgent).toContain(`${slow.tool.id} is still running after 1s`);
    const unknown = await engine.shells.runShell({ sessionId: session.id, command: "tc wait sh-nope1234", yieldSeconds: 0, title: "Unknown", cwd: root });
    expect(unknown.tool.exitCode).toBe(1);
    expect(unknown.outputForAgent).toContain("No shell sh-nope1234 in this session.");
    engine.shells.killShell(session.id, slow.tool.id);
  });
});
