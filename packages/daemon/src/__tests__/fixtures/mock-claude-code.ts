// A tiny `claude -p --input-format stream-json` for tests. Each user message
// gets a reply reporting the folder the process runs in, its `--resume` id,
// its pid and whether the prompt was seeded with the prior conversation.
// A message containing RUN_TOOL starts a Bash tool and waits: an `interrupt`
// control request then rejects the tool the way Claude Code does.
// A message containing MULTI_STEP plays a turn of several API round trips, as
// recorded from Claude Code 2.1.346: text, a Read of a picture, text, an MCP
// tool returning a picture (and where Claude saved it), one returning only a
// picture, then the answer.
// Background work, as recorded from Claude Code 2.1.346 (probe captures):
// BG_BASH runs a background command; when it ends (after the turn) the CLI
// starts a turn by itself. TWO_BG ends two of them back to back. BG_AGENT runs
// a background subagent (WAIT_MSG: it waits for a message passed on to it with
// SendMessage); FG_AGENT a foreground one, whose report comes only in the tool
// result. A `stop_task` control request stops a running task.
// SHOW_TOKEN (with BG_BASH): the turn it starts by itself reports, a moment
// into it (as its first API call would), the token teacode's MCP server reads.
// Steering, as recorded from Claude Code 2.1.346 (probe captures steer-*): a
// user message with a uuid written while a turn runs is queued
// (`command_lifecycle` queued), taken in at the turn's next step (started),
// and done at its result (completed). STEER_AGENT runs a foreground subagent
// whose Bash waits for a steer (or an interrupt), then the subagent reports and
// the main thread takes the steers in ("FOLDED: ..."). STEER_TEXT writes its
// reply and waits for one: the steer comes after the result, as a turn of its
// own ("AFTER: ..."). Both start a moment late (their init too). With HOLD,
// STEER_AGENT's subagent ignores steers and runs until interrupted.
// SLOW_MCP: an MCP tool call running past 30 s gets Claude Code's heartbeat, a
// `tool_progress` whose parent_tool_use_id is the call's own id (probe capture
// slow-mcp-progress2), then a foreground subagent whose own long tool gets one too.
// Moving a foreground task to the background (`background_tasks`, as probed on
// Claude Code 2.1.348): FG_BASH[:ms] runs a foreground command that registers
// its task only after `ms` (default 300; Claude takes ~4.5 s) and refuses to be
// moved before; FG_AGENT_MOVE a foreground subagent (registered at once). Once
// moved, the call's result comes at once, the turn ends ("MOVED"), and the task
// ends a moment later with a turn of Claude's own. Not moved, each ends by
// itself after 8 s ("NOT MOVED").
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

// --- Background work ---------------------------------------------------------

/** Tasks still running: task id -> its tool call id. */
const pending = new Map<string, string>();
const stoppedTasks = new Set<string>();
let stdinClosed = false;
/** Messages the main thread passed on to a subagent with SendMessage. */
const relayed: string[] = [];
let relayWaiter: (() => void) | null = null;
let selfTurns = 0;
/** What its system/init advertises (Claude Code reports input messages' lifecycle). */
const CAPABILITIES = ["msg_lifecycle_v1"];
function init(): void {
  send({ type: "system", subtype: "init", cwd: process.cwd(), permissionMode, capabilities: CAPABILITIES });
}

// --- Steering ------------------------------------------------------------------

/** A turn that takes steers is running: user messages with a uuid queue for its next step. */
let steerable = false;
const queuedSteers: Array<{ uuid: string; text: string }> = [];
let steerWaiter: ((why: "steer" | "interrupt") => void) | null = null;
let interrupts = 0;

function lifecycle(uuid: string, state: string): void {
  send({ type: "command_lifecycle", command_uuid: uuid, state, uuid: randomUUID() });
}

function waitForSteer(ms: number): Promise<"steer" | "interrupt" | "timeout"> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => done("timeout"), ms);
    const done = (why: "steer" | "interrupt" | "timeout") => {
      clearTimeout(timer);
      steerWaiter = null;
      resolve(why);
    };
    steerWaiter = done;
  });
}

/** An interrupt: queued steers are cancelled when asked (`cancel_queued`), else they run next. */
function cancelSteers(cancel: boolean): void {
  if (!cancel) return;
  for (const s of queuedSteers.splice(0)) lifecycle(s.uuid, "cancelled");
}

async function steerAgent(hold = false): Promise<void> {
  const ptu = "toolu_agent_steer";
  const taskId = "a_steer_1";
  const description = "Count slowly";
  message("msg_s1", [{ type: "tool_use", id: ptu, name: "Agent", input: { description, prompt: "Count to three slowly", subagent_type: "general-purpose", run_in_background: false } }]);
  send({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: ptu, description, subagent_type: "general-purpose", is_backgrounded: false, task_type: "local_agent", prompt: "Count to three slowly", accepts_messages: true });
  sub(ptu, taskId, description, { type: "user", message: { role: "user", content: [{ type: "text", text: "Count to three slowly" }] } });
  subAssistant(ptu, taskId, description, [{ type: "tool_use", id: "toolu_sub_sleep", name: "Bash", input: { command: "sleep 5 && echo three", description: "Count" } }]);
  let why = await waitForSteer(10_000);
  while (hold && why === "steer") why = await waitForSteer(10_000);
  if (why === "interrupt") {
    sub(ptu, taskId, description, { type: "user", message: { role: "user", content: [{ tool_use_id: "toolu_sub_sleep", type: "tool_result", content: REJECTION, is_error: true }] } });
    send({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: ptu, status: "stopped", output_file: "x", summary: "Stopped" });
    send({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: ptu, is_error: true, content: REJECTION }] } });
    send({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } });
    steerable = false;
    return;
  }
  // The subagent runs on to its end: the steer waits for the main thread's next step.
  await new Promise((r) => setTimeout(r, 150));
  sub(ptu, taskId, description, { type: "user", message: { role: "user", content: [{ tool_use_id: "toolu_sub_sleep", type: "tool_result", content: "three", is_error: false }] } });
  subAssistant(ptu, taskId, description, [{ type: "text", text: "Counted to three." }]);
  send({ type: "system", subtype: "task_updated", task_id: taskId, patch: { status: "completed" } });
  send({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: ptu, status: "completed", output_file: "x", summary: "Counted to three." });
  toolResult(ptu, [{ type: "text", text: "  [Subagent hand-back] The report follows:\n  Counted to three." }], {
    tool_use_result: { status: "completed", agentId: taskId, content: [{ type: "text", text: "Counted to three." }], resolvedModel: "claude-haiku-mock", totalToolUseCount: 1 },
  });
  const folded = queuedSteers.splice(0);
  for (const s of folded) lifecycle(s.uuid, "started");
  message("msg_s2", [{ type: "text", text: `FOLDED: ${folded.map((s) => s.text).join(" | ")} interrupts=${interrupts}` }]);
  for (const s of folded) lifecycle(s.uuid, "completed");
  steerable = false;
  result();
}

async function steerText(): Promise<void> {
  message("msg_t1", [{ type: "text", text: "Writing a long reply." }]);
  await waitForSteer(10_000);
  await new Promise((r) => setTimeout(r, 50));
  steerable = false;
  result();
  // What was queued too late for this turn runs next, as a turn of its own.
  const next = queuedSteers.splice(0);
  if (next.length === 0) return;
  for (const s of next) lifecycle(s.uuid, "started");
  init();
  message("msg_t2", [{ type: "text", text: `AFTER: ${next.map((s) => s.text).join(" | ")} interrupts=${interrupts}` }]);
  for (const s of next) lifecycle(s.uuid, "completed");
  result();
}

function tasksChanged(): void {
  send({ type: "system", subtype: "background_tasks_changed", tasks: [...pending.keys()].map((task_id) => ({ task_id })) });
}

function finishTask(taskId: string, toolUseId: string, status: string, summary: string, outputFile = ""): void {
  pending.delete(taskId);
  send({ type: "system", subtype: "task_updated", task_id: taskId, patch: { status, end_time: Date.now() } });
  send({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: toolUseId, status, output_file: outputFile, summary });
  tasksChanged();
}

/** What teacode's MCP server would present now: its token file's content. */
function mcpToken(): string {
  const at = argv.indexOf("--mcp-config");
  if (at < 0) return "(no mcp)";
  try {
    const file = JSON.parse(readFileSync(argv[at + 1]!, "utf8")).mcpServers?.teacode?.env?.TEACODE_DAEMON_TOKEN_FILE;
    return file ? readFileSync(file, "utf8") : "(no token file)";
  } catch {
    return "(unreadable)";
  }
}

/** The turn the CLI starts by itself after a task ends: no input, its own init and result. */
function selfTurn(text: string): void {
  init();
  message(`msg_self_${++selfTurns}`, [{ type: "text", text }]);
  send({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, origin: { kind: "task-notification" } });
  if (stdinClosed && pending.size === 0) process.exit(0);
}

function sub(toolUseId: string, agentId: string, description: string, msg: Record<string, unknown>): void {
  send({ ...msg, parent_tool_use_id: toolUseId, agent_id: agentId, subagent_type: "general-purpose", task_description: description });
}

function subAssistant(toolUseId: string, agentId: string, description: string, blocks: Array<Record<string, unknown>>): void {
  sub(toolUseId, agentId, description, { type: "assistant", message: { model: "claude-haiku-mock", id: `msg_sub_${randomUUID()}`, role: "assistant", content: blocks } });
}

function bgBash(delayMs: number, label: string, id: string, task: string, outName: string): void {
  const out = join(tmpdir(), `mock-claude-${process.pid}-${outName}.output`);
  message(`msg_${id}_1`, [{ type: "tool_use", id, name: "Bash", input: { command: `sleep 1 && echo ${label}`, description: `Sleep then echo ${label}`, run_in_background: true } }]);
  pending.set(task, id);
  tasksChanged();
  send({ type: "system", subtype: "task_started", task_id: task, tool_use_id: id, description: `Sleep then echo ${label}`, is_backgrounded: true, task_type: "local_bash" });
  toolResult(id, `Command running in background with ID: ${task}. Output is being written to: ${out}`, {
    tool_use_result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: task, backgroundOutputPath: out },
  });
  void delayMs;
  writeFileSync(out, `${label}\n`);
}

function bgAgent(waitForMessage: boolean): void {
  const ptu = "toolu_agent_bg";
  const taskId = "a_bg_1";
  const description = "Run echo hi";
  message("msg_a1", [
    { type: "tool_use", id: ptu, name: "Agent", input: { description, prompt: "Use Bash to run echo hi", subagent_type: "general-purpose", run_in_background: true } },
  ]);
  pending.set(taskId, ptu);
  tasksChanged();
  send({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: ptu, description, subagent_type: "general-purpose", is_backgrounded: true, task_type: "local_agent", prompt: "Use Bash to run echo hi", accepts_messages: true });
  toolResult(ptu, [{ type: "text", text: `Async agent launched successfully.\nagentId: ${taskId} (internal ID)` }], {
    tool_use_result: { isAsync: true, status: "async_launched", agentId: taskId, description, outputFile: "x" },
  });
  message("msg_a2", [{ type: "text", text: "LAUNCHED" }]);
  result();
  setTimeout(async () => {
    subAssistant(ptu, taskId, description, [{ type: "tool_use", id: "toolu_sub_bash", name: "Bash", input: { command: "echo hi", description: "Print hi" } }]);
    sub(ptu, taskId, description, { type: "user", message: { role: "user", content: [{ tool_use_id: "toolu_sub_bash", type: "tool_result", content: "hi", is_error: false }] } });
    if (waitForMessage) {
      await new Promise<void>((resolve) => {
        relayWaiter = resolve;
        setTimeout(resolve, 8_000);
      });
    }
    if (stoppedTasks.has(taskId)) return;
    const report = `The command printed hi.${relayed.length > 0 ? ` Messages: ${relayed.join(" | ")}` : ""}`;
    subAssistant(ptu, taskId, description, [{ type: "text", text: report }]);
    finishTask(taskId, ptu, "completed", report, "x");
    selfTurn("DONE hi");
  }, 150);
}

function fgAgent(): void {
  const ptu = "toolu_agent_fg";
  const taskId = "a_fg_1";
  const description = "Look at the picture";
  const picture = join(process.cwd(), "red.png");
  writeFileSync(picture, new Uint8Array(Buffer.from(PNG, "base64")));
  message("msg_f1", [
    { type: "text", text: "starting" },
    { type: "tool_use", id: ptu, name: "Agent", input: { description, prompt: "Read red.png and say its colour", subagent_type: "general-purpose" } },
  ]);
  send({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: ptu, description, subagent_type: "general-purpose", is_backgrounded: false, task_type: "local_agent", prompt: "Read red.png and say its colour", accepts_messages: true });
  // Its prompt comes back as the subagent's first message.
  sub(ptu, taskId, description, { type: "user", message: { role: "user", content: [{ type: "text", text: "Read red.png and say its colour" }] } });
  subAssistant(ptu, taskId, description, [{ type: "text", text: "Reading it now." }]);
  subAssistant(ptu, taskId, description, [{ type: "tool_use", id: "toolu_sub_read", name: "Read", input: { file_path: picture } }]);
  sub(ptu, taskId, description, {
    type: "user",
    message: { role: "user", content: [{ tool_use_id: "toolu_sub_read", type: "tool_result", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }] }] },
  });
  send({ type: "system", subtype: "task_updated", task_id: taskId, patch: { status: "completed" } });
  send({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: ptu, status: "completed", output_file: "x", summary: "It is a red square." });
  toolResult(ptu, [{ type: "text", text: "  [Subagent hand-back] The report follows:\n  It is a red square.\nagentId: a_fg_1 (use SendMessage)" }], {
    tool_use_result: { status: "completed", agentId: taskId, content: [{ type: "text", text: "It is a red square." }], resolvedModel: "claude-haiku-mock", totalToolUseCount: 1 },
  });
  message("msg_f2", [{ type: "text", text: "agent finished" }]);
  result();
}

/** Claude Code's heartbeat for a tool call running 30 s on: it names the call itself as its parent. */
function heartbeat(toolUseId: string, toolName: string, n: number): void {
  send({ type: "tool_progress", tool_use_id: `${toolUseId}-heartbeat-${n}`, tool_name: toolName, parent_tool_use_id: toolUseId, elapsed_time_seconds: 30 * (n + 1), heartbeat: true, uuid: randomUUID() });
}

function slowMcp(): void {
  const mcp = "toolu_slow_mcp";
  const tool = "mcp__teacode__studio__execute_luau";
  message("msg_m1", [{ type: "tool_use", id: mcp, name: tool, input: { code: "wait(40)" } }]);
  heartbeat(mcp, tool, 0);
  heartbeat(mcp, tool, 1);
  toolResult(mcp, [{ type: "text", text: "luau done" }], { tool_use_result: [{ type: "text", text: "luau done" }] });
  const ptu = "toolu_agent_slow";
  const taskId = "a_slow_1";
  const description = "Wait a while";
  message("msg_m2", [{ type: "tool_use", id: ptu, name: "Agent", input: { description, prompt: "Sleep a bit", subagent_type: "general-purpose" } }]);
  send({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: ptu, description, subagent_type: "general-purpose", is_backgrounded: false, task_type: "local_agent", prompt: "Sleep a bit", accepts_messages: true });
  sub(ptu, taskId, description, { type: "user", message: { role: "user", content: [{ type: "text", text: "Sleep a bit" }] } });
  subAssistant(ptu, taskId, description, [{ type: "tool_use", id: "toolu_sub_slow", name: "Bash", input: { command: "sleep 40", description: "Sleep" } }]);
  heartbeat("toolu_sub_slow", "Bash", 0);
  sub(ptu, taskId, description, { type: "user", message: { role: "user", content: [{ tool_use_id: "toolu_sub_slow", type: "tool_result", content: "", is_error: false }] } });
  send({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: ptu, status: "completed", output_file: "x", summary: "Slept." });
  toolResult(ptu, [{ type: "text", text: "Slept." }], {
    tool_use_result: { status: "completed", agentId: taskId, content: [{ type: "text", text: "Slept." }], resolvedModel: "claude-haiku-mock", totalToolUseCount: 1 },
  });
  message("msg_m3", [{ type: "text", text: "all done" }]);
  result();
}

/** The foreground task a `background_tasks` request can move (FG_BASH, FG_AGENT_MOVE). */
let foreground: { toolUseId: string; taskId: string; registered: boolean; moved: () => void; end: ReturnType<typeof setTimeout> } | null = null;

function fgBash(registerMs: number): void {
  const id = "toolu_fg_bash";
  const task = "b_fg_1";
  const description = "Long build";
  const out = join(tmpdir(), `mock-claude-${process.pid}-fg.output`);
  message("msg_fg1", [{ type: "tool_use", id, name: "Bash", input: { command: "sleep 30 && echo fg-done", description } }]);
  const fg = {
    toolUseId: id,
    taskId: task,
    registered: false,
    moved: () => {
      send({ type: "system", subtype: "task_updated", task_id: task, patch: { is_backgrounded: true } });
      tasksChanged();
      toolResult(id, `Command was manually backgrounded by user with ID: ${task}. Output is being written to: ${out}`, {
        tool_use_result: { stdout: "", stderr: "", interrupted: false },
      });
      message("msg_fg2", [{ type: "text", text: "MOVED" }]);
      result();
      setTimeout(() => {
        writeFileSync(out, "fg-done\n");
        finishTask(task, id, "completed", description, out);
        selfTurn("GOT fg-done");
      }, 300);
    },
    end: setTimeout(() => {
      foreground = null;
      pending.delete(task);
      toolResult(id, "fg-done", { tool_use_result: { stdout: "fg-done", stderr: "", interrupted: false } });
      message("msg_fg3", [{ type: "text", text: "NOT MOVED" }]);
      result();
    }, 8_000),
  };
  foreground = fg;
  setTimeout(() => {
    if (foreground !== fg) return;
    fg.registered = true;
    pending.set(task, id);
    send({ type: "system", subtype: "task_started", task_id: task, tool_use_id: id, description, is_backgrounded: false, task_type: "local_bash" });
  }, registerMs);
}

function fgAgentMove(): void {
  const ptu = "toolu_agent_mv";
  const taskId = "a_mv_1";
  const description = "Research slowly";
  const prompt = "Find the answer, slowly";
  message("msg_mv1", [{ type: "tool_use", id: ptu, name: "Agent", input: { description, prompt, subagent_type: "general-purpose" } }]);
  pending.set(taskId, ptu);
  send({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: ptu, description, subagent_type: "general-purpose", is_backgrounded: false, task_type: "local_agent", prompt, accepts_messages: true });
  sub(ptu, taskId, description, { type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } });
  subAssistant(ptu, taskId, description, [{ type: "text", text: "Working on it." }]);
  foreground = {
    toolUseId: ptu,
    taskId,
    registered: true,
    moved: () => {
      send({ type: "system", subtype: "task_updated", task_id: taskId, patch: { is_backgrounded: true } });
      tasksChanged();
      toolResult(ptu, [{ type: "text", text: `Async agent launched successfully.\nagentId: ${taskId} (internal ID)` }], {
        tool_use_result: { isAsync: true, status: "async_launched", agentId: taskId, description, outputFile: "x" },
      });
      message("msg_mv2", [{ type: "text", text: "MOVED" }]);
      result();
      setTimeout(() => {
        subAssistant(ptu, taskId, description, [{ type: "text", text: "The answer is 42." }]);
        finishTask(taskId, ptu, "completed", "The answer is 42.", "x");
        selfTurn("GOT the answer");
      }, 300);
    },
    end: setTimeout(() => {
      foreground = null;
      pending.delete(taskId);
      subAssistant(ptu, taskId, description, [{ type: "text", text: "The answer is 42." }]);
      send({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: ptu, status: "completed", output_file: "x", summary: "The answer is 42." });
      toolResult(ptu, [{ type: "text", text: "The answer is 42." }], {
        tool_use_result: { status: "completed", agentId: taskId, content: [{ type: "text", text: "The answer is 42." }], resolvedModel: "claude-haiku-mock", totalToolUseCount: 0 },
      });
      message("msg_mv3", [{ type: "text", text: "NOT MOVED" }]);
      result();
    }, 8_000),
  };
}

/** `background_tasks`: moves the foreground task of `toolUseId` once its task is registered. */
function backgroundTasks(toolUseId: string): { backgrounded: boolean; then?: () => void } {
  const fg = foreground;
  if (!fg || fg.toolUseId !== toolUseId || !fg.registered) return { backgrounded: false };
  foreground = null;
  clearTimeout(fg.end);
  return { backgrounded: true, then: fg.moved };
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
  if (text.includes("STEER_AGENT") || text.includes("STEER_TEXT")) {
    // A moment late, its init too: until then teacode can't tell whether it may steer.
    steerable = true;
    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Starting. " } } });
    setTimeout(() => {
      init();
      void (text.includes("STEER_AGENT") ? steerAgent(text.includes("HOLD")) : steerText());
    }, 400);
    return;
  }
  init();
  if (text.includes("<teacode_relay>")) {
    // Passed on to the subagent with SendMessage.
    relayed.push(text.slice(text.indexOf("</teacode_relay>") + "</teacode_relay>".length).trim());
    message("msg_relay_1", [{ type: "tool_use", id: `toolu_send_${relayed.length}`, name: "SendMessage", input: { to: "a_bg_1", message: relayed.at(-1) } }]);
    toolResult(`toolu_send_${relayed.length}`, [{ type: "text", text: '{"success":true}' }]);
    message("msg_relay_2", [{ type: "text", text: "Sent it on." }]);
    result();
    relayWaiter?.();
    relayWaiter = null;
    return;
  }
  if (text.includes("SLOW_MCP")) {
    slowMcp();
    return;
  }
  if (text.includes("MULTI_STEP")) {
    multiStep();
    return;
  }
  if (text.includes("BG_AGENT")) {
    bgAgent(text.includes("WAIT_MSG"));
    return;
  }
  if (text.includes("FG_AGENT_MOVE")) {
    fgAgentMove();
    return;
  }
  if (text.includes("FG_BASH")) {
    fgBash(Number(/FG_BASH:(\d+)/.exec(text)?.[1] ?? 300));
    return;
  }
  if (text.includes("FG_AGENT")) {
    fgAgent();
    return;
  }
  if (text.includes("TWO_BG")) {
    bgBash(0, "one", "toolu_bg_1", "b_1", "one");
    bgBash(0, "two", "toolu_bg_2", "b_2", "two");
    message("msg_two_end", [{ type: "text", text: "WAITING" }]);
    result();
    setTimeout(() => {
      // Both end at once: two turns of its own, back to back.
      finishTask("b_1", "toolu_bg_1", "completed", "one", join(tmpdir(), `mock-claude-${process.pid}-one.output`));
      selfTurn("FIRST done");
      finishTask("b_2", "toolu_bg_2", "completed", "two", join(tmpdir(), `mock-claude-${process.pid}-two.output`));
      selfTurn("SECOND done");
    }, 200);
    return;
  }
  if (text.includes("BG_BASH")) {
    const delay = Number(/BG_BASH:(\d+)/.exec(text)?.[1] ?? 300);
    bgBash(delay, "bg-finished", "toolu_bg_bash", "b_bash_1", "bash");
    message("msg_b2", [{ type: "text", text: "WAITING" }]);
    result();
    const showToken = text.includes("SHOW_TOKEN");
    setTimeout(() => {
      if (stoppedTasks.has("b_bash_1")) return;
      finishTask("b_bash_1", "toolu_bg_bash", "completed", "Sleep then echo", join(tmpdir(), `mock-claude-${process.pid}-bash.output`));
      if (!showToken) return selfTurn("GOT bg-finished");
      init();
      setTimeout(() => {
        message(`msg_self_${++selfTurns}`, [{ type: "text", text: `GOT bg-finished TOKEN=${mcpToken()}` }]);
        send({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, origin: { kind: "task-notification" } });
      }, 300);
    }, delay);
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

/** `stop_task`: the task ends as stopped (after the control response). */
function stopTask(taskId: string): void {
  const toolUseId = pending.get(taskId);
  if (!toolUseId) return;
  stoppedTasks.add(taskId);
  finishTask(taskId, toolUseId, "stopped", "Stopped");
  relayWaiter?.();
  relayWaiter = null;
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
      if (steerable && typeof msg.uuid === "string") {
        queuedSteers.push({ uuid: msg.uuid, text });
        lifecycle(msg.uuid, "queued");
        steerWaiter?.("steer");
        return;
      }
      if (text.includes("REPORT_INPUT")) {
        void describeInput(content).then((report) => {
          send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: JSON.stringify(report) } } });
          result();
        });
        return;
      }
      onUser(text);
    } else if (msg.type === "control_request") {
      if (msg.request?.subtype === "interrupt") interrupts++;
      if (msg.request?.subtype === "background_tasks") {
        const { backgrounded, then } = backgroundTasks(String(msg.request.tool_use_id ?? ""));
        send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: { backgrounded } } });
        then?.();
        return;
      }
      send({ type: "control_response", response: { subtype: "success", request_id: msg.request_id, response: controlResponse(msg.request) } });
      if (msg.request?.subtype === "interrupt") {
        cancelSteers(msg.request.cancel_queued === true);
        steerWaiter?.("interrupt");
      }
      if (msg.request?.subtype === "stop_task") stopTask(String(msg.request.task_id ?? ""));
      if (msg.request?.subtype === "interrupt" && foreground) {
        const fg = foreground;
        foreground = null;
        clearTimeout(fg.end);
        pending.delete(fg.taskId);
        send({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: fg.toolUseId, is_error: true, content: REJECTION }] } });
        result();
      }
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
  // Like Claude Code: closing stdin doesn't end it while background tasks run.
  lines.on("close", () => {
    stdinClosed = true;
    if (pending.size === 0) process.exit(0);
  });
}
