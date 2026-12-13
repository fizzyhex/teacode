// A tiny `claude -p --input-format stream-json` for tests. Each user message
// gets a reply reporting the folder the process runs in, its `--resume` id,
// its pid and whether the prompt was seeded with the prior conversation.
// A message containing RUN_TOOL starts a Bash tool and waits: an `interrupt`
// control request then rejects the tool the way Claude Code does.
// A message containing MULTI_STEP plays a turn of several API round trips, as
// recorded from Claude Code 2.1.346: text, a Read of a picture, text, an MCP
// tool returning a picture (and where Claude saved it), one returning only a
// picture, then the answer.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describeInput } from "./describe-input.ts";

const argv = process.argv.slice(2);
const resumeAt = argv.indexOf("--resume");
const resume = resumeAt >= 0 ? argv[resumeAt + 1] : undefined;
// `--fork-session`: the resumed conversation is copied under a new id (up to `--resume-session-at`).
const forkSession = argv.includes("--fork-session");
const resumeSessionAtIdx = argv.indexOf("--resume-session-at");
const resumeSessionAt = resumeSessionAtIdx >= 0 ? argv[resumeSessionAtIdx + 1] : null;
const sessionId = resume && !forkSession ? resume : `claude-${randomUUID()}`;
let waitingTool: string | null = null;
// `--settings <file>`: its env, as Claude layers it over the user's settings.
const settingsAt = argv.indexOf("--settings");
const settingsPath = settingsAt >= 0 ? argv[settingsAt + 1] : null;
const settingsEnv: Record<string, string> = settingsPath ? (JSON.parse(readFileSync(settingsPath, "utf8")).env ?? {}) : {};
// `--permission-mode`; auto refuses a classifier model named "refuse-me" (as Claude does for one it won't take).
const modeAt = argv.indexOf("--permission-mode");
const askedMode = modeAt >= 0 ? argv[modeAt + 1] : null;
let permissionMode = askedMode === "auto" && settingsEnv.CLAUDE_CODE_AUTO_MODE_MODEL === "refuse-me" ? "default" : (askedMode ?? "default");
// `--append-system-prompt <text>` or `--append-system-prompt-file <file>`: what it adds to the system prompt.
const appendAt = argv.indexOf("--append-system-prompt");
const appendFileAt = argv.indexOf("--append-system-prompt-file");
const appendSystemPrompt =
  appendFileAt >= 0 ? readFileSync(argv[appendFileAt + 1]!, "utf8") : appendAt >= 0 ? (argv[appendAt + 1] ?? null) : null;
const appendSystemPromptFile = appendFileAt >= 0 ? argv[appendFileAt + 1]! : null;

const REJECTION =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

function send(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ session_id: sessionId, ...msg })}\n`);
}

function result(): void {
  send({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
}

/** An 8x8 PNG (the probe's swatch). */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC";

function streamEvent(event: Record<string, unknown>): void {
  send({ type: "stream_event", event, parent_tool_use_id: null });
}

/** One content block, streamed then sent whole, as Claude Code does. */
function block(msgId: string, index: number, b: Record<string, unknown>): void {
  const start = b.type === "text" ? { type: "text", text: "" } : b.type === "thinking" ? { type: "thinking", thinking: "" } : { ...b, input: {} };
  streamEvent({ type: "content_block_start", index, content_block: start });
  if (b.type === "text") streamEvent({ type: "content_block_delta", index, delta: { type: "text_delta", text: b.text } });
  if (b.type === "thinking") streamEvent({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: b.thinking } });
  send({ type: "assistant", message: { id: msgId, role: "assistant", content: [b] }, parent_tool_use_id: null });
  streamEvent({ type: "content_block_stop", index });
}

function message(id: string, blocks: Array<Record<string, unknown>>): void {
  streamEvent({ type: "message_start", message: { id, role: "assistant", content: [] } });
  blocks.forEach((b, i) => block(id, i, b));
  streamEvent({ type: "message_delta", delta: { stop_reason: blocks.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn" } });
  streamEvent({ type: "message_stop" });
}

function toolResult(id: string, content: unknown, extra: Record<string, unknown> = {}): void {
  send({ type: "user", message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", content }] }, parent_tool_use_id: null, ...extra });
}

function multiStep(): void {
  const picture = join(process.cwd(), "red.png");
  writeFileSync(picture, new Uint8Array(Buffer.from(PNG, "base64")));
  const saved = join(tmpdir(), `mock-claude-${process.pid}`, "tool-results");
  mkdirSync(saved, { recursive: true });
  const blob = join(saved, "mcp-imgprobe-blob-1.png");
  writeFileSync(blob, new Uint8Array(Buffer.from(PNG, "base64")));
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } };

  message("msg_1", [
    { type: "text", text: "Let me look at the picture." },
    { type: "tool_use", id: "toolu_read", name: "Read", input: { file_path: picture } },
  ]);
  toolResult("toolu_read", [image], { tool_use_result: { type: "image", file: { base64: PNG, type: "image/png" } } });
  message("msg_2", [
    { type: "thinking", thinking: "It is red. Now the swatch." },
    { type: "text", text: "Now I'll check the swatch." },
    { type: "tool_use", id: "toolu_mcp", name: "mcp__imgprobe__get_swatch", input: {} },
  ]);
  toolResult("toolu_mcp", [{ type: "text", text: "here is the swatch" }, image, { type: "text", text: `[Image: source: ${blob}]` }]);
  message("msg_3", [{ type: "tool_use", id: "toolu_inline", name: "mcp__imgprobe__render", input: {} }]);
  toolResult("toolu_inline", [image]);
  message("msg_4", [{ type: "text", text: "Both are red." }]);
  result();
}

function onUser(text: string): void {
  send({ type: "system", subtype: "init", cwd: process.cwd(), permissionMode });
  if (text.includes("MULTI_STEP")) {
    multiStep();
    return;
  }
  if (text.startsWith("/review")) {
    // One of the commands listed in `initialize`: echo what arrived.
    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: `SLASH:${text}` } } });
    result();
    return;
  }
  if (text.startsWith("/compact")) {
    // Claude Code's own /compact: a boundary, the summary it continues from, a result.
    send({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 48_000 } });
    send({
      type: "user",
      isCompactSummary: true,
      message: { role: "user", content: `This session is being continued from a previous conversation. Asked: ${text}` },
    });
    result();
    return;
  }
  if (text.includes("RUN_TOOL")) {
    waitingTool = "tu1";
    send({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "sleep 100" } }] },
    });
    return;
  }
  const report = {
    cwd: process.cwd(),
    resume: resume ?? null,
    forkSession,
    resumeSessionAt,
    sessionId,
    pid: process.pid,
    seeded: text.includes("<prior_conversation>"),
    permissionMode,
    askedMode,
    settingsPath,
    settingsEnv,
    appendSystemPrompt,
    appendSystemPromptFile,
    prompt: text,
    // What teacode appended to Claude's own system prompt (inline or from its file).
    appended: appendSystemPrompt,
  };
  send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: JSON.stringify(report) } } });
  send({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, cache_read_input_tokens: 30_000, cache_creation_input_tokens: 2_000, output_tokens: 90 } },
  });
  send({
    type: "result",
    subtype: "success",
    is_error: false,
    stop_reason: "end_turn",
    usage: { input_tokens: 99, output_tokens: 99 },
    modelUsage: { "claude-mock": { contextWindow: 200_000 } },
  });
  // `--prompt-suggestions` (asked for in `initialize`): a guess after the turn, unless paused.
  if (text.includes("SUGGEST") && suggestionsOn && !suggestionsPaused) {
    send({ type: "prompt_suggestion", suggestion: "run the tests", uuid: randomUUID() });
  }
}

let suggestionsOn = false;
let suggestionsPaused = false;

/** What the mock answers a control request with. */
function controlResponse(request: Record<string, unknown> | undefined): Record<string, unknown> {
  if (request?.subtype === "initialize") {
    suggestionsOn = request.promptSuggestions === true;
    return {
      commands: [
        { name: "review", description: "Review a pull request", argumentHint: "[pr]" },
        { name: "terminal-only", description: "Only in a terminal", isTerminalOnly: true },
        { name: "craft:explain (MCP)", description: "Not typeable" },
        { name: "simplify", description: "Simplify the code" },
      ],
    };
  }
  if (request?.subtype === "set_prompt_suggestions_paused") suggestionsPaused = request.paused === true;
  if (request?.subtype === "set_permission_mode" && typeof request.mode === "string") permissionMode = request.mode;
  return {};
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
      send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: controlResponse(msg.request) } });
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
