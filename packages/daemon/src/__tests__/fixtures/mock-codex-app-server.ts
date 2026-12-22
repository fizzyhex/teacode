// A tiny `codex app-server` for tests: answers initialize / thread/start / turn/start,
// and in each turn asks to run a command, then reports the policy the turn ran
// under and the approval decision as the agent's message.
import { createInterface } from "node:readline";
import { describeInput } from "./describe-input.ts";

const rl = createInterface({ input: process.stdin });
let nextId = 1000;
let threadPolicy: unknown = null;
let threadsStarted = 0;
const threadCwds = new Map<string, string>();
/** Each thread's `developerInstructions`, as the last thread/start, resume or fork gave them. */
const threadDeveloperInstructions = new Map<string, string | null>();
const pending = new Map<number, (result: unknown) => void>();
/** Requests a test asks about (thread/turns/list, thread/fork), in order. */
const methods: string[] = [];
const forks = new Map<string, { from: string; lastTurnId: string | null }>();
/** Every `account/login/start` (a sandboxed server is signed in by teacode each turn). */
const logins: unknown[] = [];
/** Each thread's `config` overrides, as the last thread/start or resume gave them. */
const threadConfigs = new Map<string, unknown>();

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function request(method: string, params: unknown): Promise<any> {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve) => pending.set(id, resolve));
}

let interruptTurn: (() => void) | null = null;

/** A long command that prints a little, then is killed by turn/interrupt. */
async function runInterruptedTurn(threadId: string, turnId: string): Promise<void> {
  const item = { type: "commandExecution", id: "cmd-long", command: "sleep 100", status: "inProgress" };
  send({ method: "item/started", params: { threadId, item } });
  send({ method: "item/commandExecution/outputDelta", params: { threadId, itemId: "cmd-long", delta: "partial" } });
  await new Promise<void>((resolve) => (interruptTurn = resolve));
  send({ method: "item/completed", params: { threadId, item: { ...item, status: "failed", exitCode: -1, aggregatedOutput: "partial" } } });
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted" } } });
}

async function runTurn(threadId: string, params: any): Promise<void> {
  const turnId = `turn-${nextId++}`;
  send({ method: "turn/started", params: { threadId, turn: { id: turnId } } });
  if (JSON.stringify(params.input).includes("RUN_TOOL")) return runInterruptedTurn(threadId, turnId);
  if (JSON.stringify(params.input).includes("MULTI_MESSAGE")) {
    // An agent message, a command, then another message: items of their own.
    const say = (id: string, text: string) => {
      send({ method: "item/started", params: { threadId, item: { type: "agentMessage", id, text: "" } } });
      send({ method: "item/agentMessage/delta", params: { threadId, itemId: id, delta: text } });
      send({ method: "item/completed", params: { threadId, item: { type: "agentMessage", id, text } } });
    };
    say("msg-1", "Let me look.");
    const cmd = { type: "commandExecution", id: "cmd-ls", command: "ls", status: "inProgress" };
    send({ method: "item/started", params: { threadId, item: cmd } });
    send({ method: "item/completed", params: { threadId, item: { ...cmd, status: "completed", exitCode: 0, aggregatedOutput: "a.txt" } } });
    say("msg-2", "Found it.");
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    return;
  }
  if (JSON.stringify(params.input).includes("AUTH_REFRESH")) {
    // The API refused the sign-in: Codex asks its client for a fresh one.
    const answer = await request("account/chatgptAuthTokens/refresh", { reason: "unauthorized", previousAccountId: null });
    send({ method: "item/agentMessage/delta", params: { threadId, delta: JSON.stringify({ refreshed: answer ?? null }) } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    return;
  }
  const usage = /USAGE (\[.*\]) END/.exec((params.input as Array<{ text?: string }>).map((i) => i.text ?? "").join(""));
  if (usage) {
    // Token usage as a test spells it out: `{ last, total, turnId? }`, one notification each.
    for (const { turnId: of, ...tokenUsage } of JSON.parse(usage[1]!)) {
      send({ method: "thread/tokenUsage/updated", params: { threadId, turnId: of ?? turnId, tokenUsage: { modelContextWindow: 258_400, ...tokenUsage } } });
    }
    send({ method: "item/agentMessage/delta", params: { threadId, delta: "Done." } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    return;
  }
  if (JSON.stringify(params.input).includes("REPORT_INPUT")) {
    const report = await describeInput(params.input);
    send({ method: "item/agentMessage/delta", params: { threadId, delta: JSON.stringify(report) } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
    return;
  }
  // Codex only asks when its approval policy lets it.
  let decision = "none";
  if (params.approvalPolicy !== "never") {
    const answer = await request("item/commandExecution/requestApproval", {
      threadId,
      turnId,
      itemId: "cmd1",
      command: "echo hi",
      availableDecisions: ["accept", "acceptForSession", "decline", "cancel"],
    });
    decision = String(answer?.decision);
  }
  const report = {
    thread: threadPolicy,
    turn: { approvalPolicy: params.approvalPolicy, sandboxPolicy: params.sandboxPolicy },
    decision,
    threadId,
    threadCwd: threadCwds.get(threadId) ?? null,
    turnCwd: params.cwd ?? null,
    forkedFrom: forks.get(threadId) ?? null,
    methods,
    developerInstructions: threadDeveloperInstructions.get(threadId) ?? null,
    input: (params.input as Array<{ text?: string }>).map((i) => i.text ?? "").join(""),
    logins,
    config: threadConfigs.get(threadId) ?? null,
    codexHome: process.env.CODEX_HOME ?? null,
    pid: process.pid,
  };
  send({ method: "item/agentMessage/delta", params: { threadId, delta: JSON.stringify(report) } });
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
}

async function handle(msg: any): Promise<void> {
  if (msg.id !== undefined && !msg.method) {
    pending.get(msg.id)?.(msg.result);
    pending.delete(msg.id);
    return;
  }
  const { id, method, params } = msg;
  switch (method) {
    case "initialize":
      send({ id, result: { userAgent: "mock-codex/0.0.1" } });
      return;
    case "initialized":
      return;
    case "thread/start":
    case "thread/resume": {
      threadPolicy = { approvalPolicy: params.approvalPolicy, sandbox: params.sandbox };
      // A new thread each thread/start (thread-1, thread-2...); a resume keeps its id.
      const threadId = params.threadId ?? `thread-${++threadsStarted}`;
      threadCwds.set(threadId, params.cwd);
      threadDeveloperInstructions.set(threadId, params.developerInstructions ?? null);
      threadConfigs.set(threadId, params.config ?? null);
      send({ id, result: { thread: { id: threadId } } });
      return;
    }
    case "thread/turns/list":
      // MOCK_CODEX_TURNS: the source thread's turns, newest first (JSON).
      methods.push(method);
      send({ id, result: { data: JSON.parse(process.env.MOCK_CODEX_TURNS ?? "[]"), nextCursor: null } });
      return;
    case "thread/fork": {
      methods.push(method);
      if (process.env.MOCK_CODEX_FORK === "reject") {
        send({ id, error: { code: -32600, message: "no rollout for that thread" } });
        return;
      }
      const threadId = `thread-${++threadsStarted}`;
      threadCwds.set(threadId, params.cwd);
      threadDeveloperInstructions.set(threadId, params.developerInstructions ?? null);
      forks.set(threadId, { from: params.threadId, lastTurnId: params.lastTurnId ?? null });
      send({ id, result: { thread: { id: threadId, forkedFromId: params.threadId } } });
      return;
    }
    case "account/login/start":
      logins.push(params);
      send({ id, result: { type: params.type } });
      return;
    case "turn/interrupt":
      send({ id, result: {} });
      interruptTurn?.();
      interruptTurn = null;
      return;
    case "turn/start":
      send({ id, result: { turn: { id: "pending" } } });
      void runTurn(params.threadId, params);
      return;
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `unknown ${method}` } });
  }
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  void handle(JSON.parse(line));
});
