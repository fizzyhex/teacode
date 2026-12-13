// A tiny ACP agent for tests: answers initialize / session/new / set_config_option,
// and on session/prompt streams text, a tool call that needs approval, a plan and a diff.
import { createInterface } from "node:readline";
import { describeInput } from "./describe-input.ts";

const rl = createInterface({ input: process.stdin });
let nextId = 1000;
const pending = new Map<number, (result: unknown) => void>();
let cancelPrompt: (() => void) | null = null;
const sessions = new Map<string, { model: string; effort: string; cwd?: string; forkedFrom?: string; rules?: string; systemPrompt?: unknown }>();

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
}

function update(sessionId: string, u: Record<string, unknown>): void {
  send({ method: "session/update", params: { sessionId, update: u } });
}

function request(method: string, params: unknown): Promise<any> {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve) => pending.set(id, resolve));
}

function configOptions(s: { model: string; effort: string }) {
  return [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: s.model,
      options: [
        { value: "mock-large", name: "Mock Large", description: "The big one" },
        { value: "mock-small", name: "Mock Small" },
      ],
    },
    {
      id: "effort",
      category: "thought_level",
      type: "select",
      currentValue: s.effort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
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
      send({
        id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: false,
            ...(process.env.MOCK_ACP_IMAGES === "1" ? { promptCapabilities: { image: true } } : {}),
            // MOCK_ACP_FORK=1: the agent can fork a session (`session/fork`). MOCK_ACP_SYSTEM_PROMPT=1: session/new takes `systemPrompt`.
            ...(process.env.MOCK_ACP_FORK === "1" || process.env.MOCK_ACP_SYSTEM_PROMPT === "1"
              ? {
                  sessionCapabilities: {
                    ...(process.env.MOCK_ACP_FORK === "1" ? { fork: {} } : {}),
                    ...(process.env.MOCK_ACP_SYSTEM_PROMPT === "1" ? { systemPrompt: {} } : {}),
                  },
                }
              : {}),
          },
          agentInfo: { name: "mock", version: "9.9.9" },
          authMethods: [{ id: "mock-login", name: "Mock login" }],
        },
      });
      return;
    case "session/new": {
      if (process.env.MOCK_ACP_AUTH === "1") {
        send({ id, error: { code: -32000, message: "Authentication required" } });
        return;
      }
      const sessionId = `s${sessions.size + 1}`;
      const s = { model: "mock-large", effort: "medium", cwd: params.cwd as string, rules: params._meta?.rules as string | undefined, systemPrompt: params.systemPrompt };
      sessions.set(sessionId, s);
      send({ id, result: { sessionId, configOptions: configOptions(s) } });
      return;
    }
    case "session/fork": {
      const from = sessions.get(params.sessionId);
      if (!from) {
        send({ id, error: { code: -32602, message: "unknown session" } });
        return;
      }
      const sessionId = `s${sessions.size + 1}`;
      const s = { ...from, cwd: params.cwd as string, forkedFrom: params.sessionId as string, rules: params._meta?.rules as string | undefined, systemPrompt: params.systemPrompt ?? from.systemPrompt };
      sessions.set(sessionId, s);
      send({ id, result: { sessionId, configOptions: configOptions(s) } });
      return;
    }
    case "session/set_config_option": {
      const s = sessions.get(params.sessionId)!;
      if (params.configId === "model") s.model = params.value;
      if (params.configId === "effort") s.effort = params.value;
      send({ id, result: { configOptions: configOptions(s) } });
      return;
    }
    case "session/cancel":
      cancelPrompt?.();
      cancelPrompt = null;
      return;
    case "session/prompt": {
      const sid = params.sessionId as string;
      const s = sessions.get(sid)!;
      if (JSON.stringify(params.prompt).includes("REPORT_PROMPT")) {
        // The session's rules (`_meta.rules`) and the prompt's text, as received.
        const prompt = (params.prompt as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ sessionId: sid, rules: s.rules ?? null, prompt }) } });
        send({ id, result: { stopReason: "end_turn" } });
        return;
      }
      if (JSON.stringify(params.prompt).includes("REPORT_INPUT")) {
        const report = await describeInput(params.prompt);
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(report) } });
        send({ id, result: { stopReason: "end_turn" } });
        return;
      }
      if (JSON.stringify(params.prompt).includes("REPORT_SYSTEM")) {
        // What teacode appended to this session's system prompt, and the prompt text it sent.
        const prompt = (params.prompt as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
        update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify({ systemPrompt: s.systemPrompt ?? null, prompt }) } });
        send({ id, result: { stopReason: "end_turn" } });
        return;
      }
      if (JSON.stringify(params.prompt).includes("MULTI_MESSAGE")) {
        // Text, a tool, then two messages told apart by their ids.
        update(sid, { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Let me look." } });
        update(sid, { sessionUpdate: "tool_call", toolCallId: "m1", title: "Read a.txt", kind: "read", status: "in_progress", locations: [{ path: "a.txt" }] });
        update(sid, { sessionUpdate: "tool_call_update", toolCallId: "m1", status: "completed" });
        update(sid, { sessionUpdate: "agent_message_chunk", messageId: "a2", content: { type: "text", text: "Found it." } });
        update(sid, { sessionUpdate: "agent_message_chunk", messageId: "a3", content: { type: "text", text: "Anything else?" } });
        send({ id, result: { stopReason: "end_turn" } });
        return;
      }
      if (JSON.stringify(params.prompt).includes("RUN_TOOL")) {
        // A long tool the user interrupts: the agent fails it with a rejection.
        update(sid, { sessionUpdate: "tool_call", toolCallId: "t9", title: "Run sleep", kind: "execute", status: "in_progress", rawInput: { command: "sleep 100" } });
        await new Promise<void>((resolve) => (cancelPrompt = resolve));
        update(sid, {
          sessionUpdate: "tool_call_update",
          toolCallId: "t9",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "The user doesn't want to proceed with this tool use. The tool use was rejected." } }],
        });
        send({ id, result: { stopReason: "cancelled" } });
        return;
      }
      update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `session=${sid} cwd=${s.cwd}${s.forkedFrom ? ` fork=${s.forkedFrom}` : ""}` } });
      update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `model=${s.model} effort=${s.effort}` } });
      update(sid, {
        sessionUpdate: "plan",
        entries: [
          { content: "Look around", status: "completed" },
          { content: "Change things", status: "in_progress" },
        ],
      });
      const toolCall = {
        toolCallId: "t1",
        title: "Run ls",
        kind: "execute",
        status: "pending",
        rawInput: { command: "ls -la" },
      };
      update(sid, { sessionUpdate: "tool_call", ...toolCall });
      const answer = await request("session/request_permission", {
        sessionId: sid,
        toolCall,
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      });
      const allowed = answer?.outcome?.outcome === "selected" && answer.outcome.optionId === "yes";
      update(sid, {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: allowed ? "completed" : "failed",
        rawOutput: { stdout: allowed ? "a.txt" : "", exitCode: allowed ? 0 : 1 },
      });
      update(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "t2",
        title: "Edit a.txt",
        kind: "edit",
        status: "completed",
        content: [{ type: "diff", path: "a.txt", oldText: "one\n", newText: "one\ntwo\n" }],
      });
      send({ id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 30 } } });
      return;
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: `no ${method}` } });
  }
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  void handle(JSON.parse(line));
});
