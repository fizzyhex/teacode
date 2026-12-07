// A tiny `claude -p --input-format stream-json` for tests. Each user message
// gets a reply reporting the folder the process runs in, its `--resume` id,
// its pid and whether the prompt was seeded with the prior conversation.
// A message containing RUN_TOOL starts a Bash tool and waits: an `interrupt`
// control request then rejects the tool the way Claude Code does.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { describeInput } from "./describe-input.ts";

const argv = process.argv.slice(2);
const resumeAt = argv.indexOf("--resume");
const resume = resumeAt >= 0 ? argv[resumeAt + 1] : undefined;
const sessionId = resume ?? `claude-${randomUUID()}`;
let waitingTool: string | null = null;

const REJECTION =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ session_id: sessionId, ...msg })}\n`);
}

function result(): void {
  send({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
}

function onUser(text: string): void {
  send({ type: "system", subtype: "init", cwd: process.cwd() });
  if (text.includes("RUN_TOOL")) {
    waitingTool = "tu1";
    send({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "sleep 100" } }] },
    });
    return;
  }
  const report = { cwd: process.cwd(), resume: resume ?? null, pid: process.pid, seeded: text.includes("<prior_conversation>") };
  send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: JSON.stringify(report) } } });
  result();
}

rl();

function rl(): void {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      const content = msg.message?.content ?? [];
      const text = content.map((c: { text?: string }) => c.text ?? "").join("");
      if (text.includes("REPORT_INPUT")) {
        void describeInput(content).then((report) => {
          send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: JSON.stringify(report) } } });
          result();
        });
        return;
      }
      onUser(text);
    } else if (msg.type === "control_request") {
      send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: {} } });
      if (msg.request?.subtype === "interrupt" && waitingTool) {
        const id = waitingTool;
        waitingTool = null;
        send({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: REJECTION }] },
        });
        result();
      }
    }
  });
  lines.on("close", () => process.exit(0));
}
