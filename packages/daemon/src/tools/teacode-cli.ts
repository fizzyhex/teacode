#!/usr/bin/env bun
import { statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { parseAskQuestions } from "@teacode/protocol";
import { ASK_HELP, BROWSER_HELP, DELEGATE_HELP, DISCORD_HELP, formatMcpServerLine, MCP_HELP,PS_HELP, SKILL_HELP, STOP_HELP, SWITCH_HELP, TAB_HELP, VOICE_HELP, WAIT_HELP } from "../context/system-prompt.ts";
import { MEMORY_HELP } from "../memory/memory-prompt.ts";
import {
  executeEditFile,
  executeReadFile,
  executeWriteFile,
  formatSize,
  parseEditBlocks,
  resolveFilePath,
  type EditReplacementInput,
} from "./file-tools.ts";

const DAEMON_HTTP = process.env.TEACODE_DAEMON_HTTP;
const DAEMON_TOKEN = process.env.TEACODE_DAEMON_TOKEN;
const SESSION_ID = process.env.TEACODE_SESSION_ID;
const SUBAGENT_ID = process.env.TEACODE_SUBAGENT_ID;
const PARENT_TOOL_ID = process.env.TEACODE_PARENT_TOOL_ID;

function buildMainHelp(): string {
  return `teacode (alias: tc) — agent tools

Usage:
  teacode <tool> [args...]

Tools:
  read <path>... [-o|--offset N] [-l|--limit N]
      Read file contents (up to 2000 lines / 50KB) or inspect media (image, video, audio).
  edit <path> [--old <text> --new <text>] [--json]
      Precise exact/fuzzy text replacement. Batch multiple edits via stdin:
        <<<OLD
        old text
        ===
        new text
        >>>NEW
  write <path> [-c|--content <text>]
      Create or overwrite a file (auto-creates parent dirs). Reads stdin if -c omitted.
  user_send [message]
      Send a markdown message to the user (accepts positional text or stdin).
  ask ['<json>'] | --wait <id> | --status <id>
      Ask the user 1-4 multiple-choice questions in a card and wait for the answers (tc ask --help).
  notify [message]
      Wakes you up with a message (accepts positional text or stdin).
  wait <sh-id> [--timeout <seconds>]
      Wait for a background shell to finish and print its output.
  ps
      List your running shells.
  stop <sh-id>...
      Stop running shells of yours (use this, not kill, for a stuck or runaway one).
  delegate [--type <default|researcher|licensing>] [--model <id>] [--effort <level>] [--title <title>] [prompt]
      Spawn a subagent in its own tab (use --type researcher for web research, --type licensing for IP/licensing clearance).
  browser <new|page|snapshot|exec|move|input|capture|resize|logs> [args...]
      Open and control interactive Browser tabs.
  tab <list|focus|close> [tab_id]
      List, focus, or close tabs in the workspace (shells are not tabs: \`tc stop\`).
  skill <name|list>
      Load a skill's full SKILL.md instructions or list enabled skills.
  mcp <list [server]|describe <tool>|call <tool> [json]>
      Use the tools of the user's MCP servers.
  web_search <query> [--limit N]
      Search the web (returns ref IDs like [w1], titles, URLs, and snippets).
  web_fetch <url|ref> [--focus <topic>]
      Fetch a webpage (by URL or search ref like w1) as readable Markdown.
  memory <save|list|show|search|delete> [args...]
      Memory that persists across sessions, when the user turned it on (tc memory --help).

Run \`teacode <tool> --help\` for detailed options.`;
}

const TOOL_HELP: Record<string, string> = {
  read: `Usage: teacode read <path>... [-o|--offset <line>] [-l|--limit <lines>]
Read a text file (1-indexed offset, 2000 lines / 50KB cap) or inspect media (image, video, audio). Several paths: each is read in turn.`,
  edit: `Usage: teacode edit <path> [--old <text> --new <text>]... [--json]
Edit a file with exact (or whitespace/quote-tolerant) unique replacement.
Modes:
  1. Stdin blocks (default when stdin is piped):
       teacode edit file.ts <<'EOF'
       <<<OLD
       const a = 1;
       ===
       const a = 2;
       >>>NEW
       EOF
     Repeat <<<OLD/===/>>>NEW blocks to batch multiple disjoint edits.
  2. Flags: teacode edit file.ts --old "foo" --new "bar"
  3. JSON via stdin: teacode edit file.ts --json <<< '[{"oldText":"a","newText":"b"}]'`,
  write: `Usage: teacode write <path> [-c|--content <text>]
Create or overwrite a file (auto-creates parent directories).
Reads content from stdin when -c/--content is not provided:
  teacode write src/hello.ts <<'EOF'
  export const hi = "hello";
  EOF`,
  user_send: `Usage: teacode user_send [message]
Send a markdown message to the user. Reads stdin if no positional message is given.`,
  notify: `Usage: teacode notify [message]
Wake/trigger the agent with a <note> message. Reads stdin if no positional message is given.`,
  ask: ASK_HELP,
  wait: WAIT_HELP,
  ps: PS_HELP,
  stop: STOP_HELP,
  delegate: DELEGATE_HELP,
  // Not in the main help on purpose: agents learn of it from the notes that carry tickets.
  switch: SWITCH_HELP,
  browser: BROWSER_HELP,
  tab: TAB_HELP,
  skill: SKILL_HELP,
  mcp: MCP_HELP,
  memory: MEMORY_HELP,
  web_search: `Usage: teacode web_search <query> [--limit <N>]
Search the web and return ranked ref IDs ([w1], [w2], ...), titles, URLs, and snippets (default limit: 8, max: 20).`,
  web_fetch: `Usage: teacode web_fetch <url|ref> [--ref <wN>] [--focus <topic>]
Fetch a webpage as readable Markdown by URL or session ref ID (e.g. \`tc web_fetch w1 --focus "hours"\`).`,
};

async function readStdinIfPiped(): Promise<string | null> {
  if (process.stdin.isTTY) return null;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function postDaemon(endpoint: string, body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
  if (!DAEMON_HTTP || !SESSION_ID) return null;
  try {
    const res = await fetch(`${DAEMON_HTTP}${endpoint}`, {
      // No idle limit: `tc delegate` and other blocking calls wait as long as they must.
      timeout: false,
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(DAEMON_TOKEN ? { authorization: `Bearer ${DAEMON_TOKEN}` } : {}),
      },
      body: JSON.stringify({
        sessionId: SESSION_ID,
        subagentId: SUBAGENT_ID || undefined,
        parentToolId: PARENT_TOOL_ID || undefined,
        ...body,
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Daemon ${endpoint} failed (${res.status}): ${text}`);
    }
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  } catch (err) {
    if (endpoint === "/api/tool-event") {
      // Telemetry/UI event reporting should never break local file tools
      return null;
    }
    throw err;
  }
}

async function cmdRead(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    console.log(TOOL_HELP.read);
    return;
  }

  const filePaths: string[] = [];
  let offset: number | undefined;
  let limit: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-o" || a === "--offset") {
      offset = Number(args[++i]);
    } else if (a.startsWith("--offset=")) {
      offset = Number(a.slice("--offset=".length));
    } else if (a === "-l" || a === "--limit") {
      limit = Number(args[++i]);
    } else if (a.startsWith("--limit=")) {
      limit = Number(a.slice("--limit=".length));
    } else {
      filePaths.push(a);
    }
  }

  if (filePaths.length === 0) {
    throw new Error("Missing <path>. Usage: teacode read <path>... [-o offset] [-l limit]");
  }

  // Each file is its own row (a child of the shell run that called us), and
  // each is resolved here, in the shell's real working directory: that is
  // where a `cd dir && tc read a.png` or a script's `cd` took us. The clients
  // draw the row from the absolute path reported, never from the command text.
  const cwd = process.cwd();
  let failed = 0;
  for (const filePath of filePaths) {
    try {
      const res = await executeReadFile({ path: filePath, cwd, offset, limit });
      const daemonResp = await postDaemon("/api/tool-event", {
        tool: "read",
        title: basename(filePath),
        path: filePath,
        absolutePath: res.absolutePath,
        status: "completed",
        lineRange: res.lineRange,
        imagePath: res.isImage ? res.absolutePath : undefined,
        mediaPath: res.isMedia ? res.absolutePath : undefined,
        mediaKind: res.mediaKind,
        mimeType: res.mimeType,
        sizeBytes: res.sizeBytes,
        detail: res.isMedia ? `${res.mimeType} (${formatSize(res.sizeBytes)})` : res.lineRange,
        output: res.outputText,
      });
      const outputText =
        typeof daemonResp?.mediaHint === "string" && daemonResp.mediaHint.length > 0
          ? daemonResp.mediaHint
          : res.outputText;
      // Several files: say which is which, as `head` does.
      if (filePaths.length > 1 && !res.isMedia) process.stdout.write(`==> ${filePath} <==\n`);
      if (outputText.length > 0) {
        process.stdout.write(outputText.endsWith("\n") ? outputText : `${outputText}\n`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await postDaemon("/api/tool-event", {
        tool: "read",
        title: basename(filePath),
        path: filePath,
        status: "failed",
        detail: msg,
        output: msg,
      });
      if (filePaths.length === 1) throw err;
      // The other files are still read; the failure is said where it happened and ends the run.
      process.stderr.write(`teacode read: ${filePath}: ${msg}\n`);
      failed++;
    }
  }
  if (failed > 0) throw new Error(`Could not read ${failed} of ${filePaths.length} files.`);
}

async function cmdEdit(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    console.log(TOOL_HELP.edit);
    return;
  }

  let filePath = "";
  let jsonMode = false;
  const flagOlds: string[] = [];
  const flagNews: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--json") {
      jsonMode = true;
    } else if (a === "--old") {
      flagOlds.push(args[++i] ?? "");
    } else if (a.startsWith("--old=")) {
      flagOlds.push(a.slice("--old=".length));
    } else if (a === "--new") {
      flagNews.push(args[++i] ?? "");
    } else if (a.startsWith("--new=")) {
      flagNews.push(a.slice("--new=".length));
    } else if (!filePath) {
      filePath = a;
    }
  }

  if (!filePath) {
    throw new Error("Missing <path>. Usage: teacode edit <path> [--old ... --new ...] or stdin blocks");
  }

  let edits: EditReplacementInput[] = [];
  if (flagOlds.length > 0 || flagNews.length > 0) {
    if (flagOlds.length !== flagNews.length) {
      throw new Error("Each --old flag must be paired with a --new flag.");
    }
    for (let i = 0; i < flagOlds.length; i++) {
      edits.push({ oldText: flagOlds[i]!, newText: flagNews[i]! });
    }
  } else {
    const stdin = await readStdinIfPiped();
    if (!stdin || stdin.trim().length === 0) {
      throw new Error("No edits provided. Pass --old/--new flags or pipe <<<OLD/===/>>>NEW blocks to stdin.");
    }
    if (jsonMode || stdin.trimStart().startsWith("[") || stdin.trimStart().startsWith("{")) {
      const parsed = JSON.parse(stdin) as unknown;
      if (Array.isArray(parsed)) {
        edits = parsed as EditReplacementInput[];
      } else if (
        parsed &&
        typeof parsed === "object" &&
        "edits" in parsed &&
        Array.isArray((parsed as { edits: unknown }).edits)
      ) {
        edits = (parsed as { edits: EditReplacementInput[] }).edits;
      } else if (
        parsed &&
        typeof parsed === "object" &&
        "oldText" in parsed &&
        "newText" in parsed
      ) {
        edits = [parsed as EditReplacementInput];
      } else {
        throw new Error("Invalid JSON edit payload. Expected [{oldText, newText}] or {edits: [...]}.");
      }
    } else {
      edits = parseEditBlocks(stdin);
      if (edits.length === 0) {
        throw new Error("No <<<OLD ... === ... >>>NEW blocks found in stdin.");
      }
    }
  }

  try {
    const res = await executeEditFile({ path: filePath, edits });
    const summary = `Edited ${filePath} (+${res.addedLines} -${res.removedLines})`;
    const output = res.diff ? `${summary}\n${res.diff}` : summary;
    const eventRes = await postDaemon("/api/tool-event", {
      tool: "edit",
      title: basename(filePath),
      path: filePath,
      absolutePath: res.absolutePath,
      status: "completed",
      diff: res.diff,
      addedLines: res.addedLines,
      removedLines: res.removedLines,
      detail: `+${res.addedLines} -${res.removedLines}`,
      output,
    });
    const note = eventRes && typeof eventRes.note === "string" ? eventRes.note : "";
    console.log(note ? `${output}\n\n${note}` : output);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await postDaemon("/api/tool-event", {
      tool: "edit",
      title: basename(filePath),
      path: filePath,
      status: "failed",
      detail: msg,
      output: msg,
    });
    throw err;
  }
}

async function cmdWrite(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    console.log(TOOL_HELP.write);
    return;
  }

  let filePath = "";
  let content: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-c" || a === "--content") {
      content = args[++i] ?? "";
    } else if (a.startsWith("--content=")) {
      content = a.slice("--content=".length);
    } else if (!filePath) {
      filePath = a;
    }
  }

  if (!filePath) {
    throw new Error("Missing <path>. Usage: teacode write <path> [-c content] (or pipe stdin)");
  }

  if (content === undefined) {
    const stdin = await readStdinIfPiped();
    if (stdin === null) {
      throw new Error("No content provided. Pass -c/--content or pipe content to stdin.");
    }
    content = stdin;
  }

  try {
    const existed = await access(resolveFilePath(filePath)).then(
      () => true,
      () => false,
    );
    const res = await executeWriteFile({ path: filePath, content });
    const eventRes = await postDaemon("/api/tool-event", {
      tool: "write",
      title: basename(filePath),
      path: filePath,
      absolutePath: res.absolutePath,
      existed,
      status: "completed",
      addedLines: res.lines,
      detail: `${res.lines} lines (${formatSize(res.bytes)})`,
      output: res.outputText,
    });
    const note = eventRes && typeof eventRes.note === "string" ? eventRes.note : "";
    console.log(note ? `${res.outputText}\n\n${note}` : res.outputText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await postDaemon("/api/tool-event", {
      tool: "write",
      title: basename(filePath),
      path: filePath,
      status: "failed",
      detail: msg,
      output: msg,
    });
    throw err;
  }
}

async function cmdUserSend(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(TOOL_HELP.user_send);
    return;
  }

  let content = args.join(" ").trim();
  if (!content) {
    const stdin = await readStdinIfPiped();
    content = (stdin ?? "").trim();
  }
  if (!content) {
    throw new Error("Missing message. Usage: teacode user_send <message> (or pipe stdin)");
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode user_send requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }

  const res = await postDaemon("/api/user-send", { content });
  const resultText =
    res && typeof res.toolResultText === "string"
      ? res.toolResultText
      : `Sent ${content.length} chars to user.`;
  console.log(resultText);
}

async function cmdNotify(args: string[]): Promise<void> {
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(TOOL_HELP.notify);
    return;
  }

  let message = args.join(" ").trim();
  if (!message) {
    const stdin = await readStdinIfPiped();
    message = (stdin ?? "").trim();
  }
  if (!message) {
    throw new Error("Missing message. Usage: teacode notify <message> (or pipe stdin)");
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode notify requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }

  await postDaemon("/api/notify", { message });
  console.log(`Notified agent: ${message.slice(0, 120)}`);
}

async function cmdDelegate(args: string[]): Promise<void> {
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(TOOL_HELP.delegate);
    return;
  }

  let type: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let title: string | undefined;
  let to: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--to") {
      to = args[++i];
    } else if (a.startsWith("--to=")) {
      to = a.slice("--to=".length);
    } else if (a === "--type" || a === "-T" || a === "--role") {
      type = args[++i];
    } else if (a.startsWith("--type=")) {
      type = a.slice("--type=".length);
    } else if (a.startsWith("--role=")) {
      type = a.slice("--role=".length);
    } else if (a === "--model" || a === "-m") {
      model = args[++i];
    } else if (a.startsWith("--model=")) {
      model = a.slice("--model=".length);
    } else if (a === "--effort" || a === "-e") {
      effort = args[++i];
    } else if (a.startsWith("--effort=")) {
      effort = a.slice("--effort=".length);
    } else if (a === "--title" || a === "-t") {
      title = args[++i];
    } else if (a.startsWith("--title=")) {
      title = a.slice("--title=".length);
    } else {
      positional.push(a);
    }
  }

  let prompt = positional.join(" ").trim();
  if (!prompt) {
    const stdin = await readStdinIfPiped();
    prompt = (stdin ?? "").trim();
  }
  // `--to <id>` without a message only waits for that subagent.
  if (!prompt && to === undefined) {
    throw new Error("Missing prompt. Usage: teacode delegate [--type <default|researcher|licensing>] [--model <id>] [--effort <level>] <prompt>");
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode delegate requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }

  const res = await postDaemon("/api/delegate", to !== undefined ? { to, prompt } : { type, model, effort, title, prompt });
  const content = res && typeof res.content === "string" ? res.content : "Subagent finished.";
  if (res && res.isError) {
    console.error(content);
    process.exit(1);
  }
  console.log(content);
}

/** Poll window per `/api/ask/wait` call; the daemon holds each one at most this long. */
const ASK_POLL_MS = 30_000;

async function cmdAsk(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(TOOL_HELP.ask);
    return;
  }
  // `--needed-to-continue=false`: the agent can keep working without the answers.
  let neededToContinue = true;
  let file: string | undefined;
  let waitId: string | undefined;
  let statusId: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === NEEDED_FLAG || a.startsWith(`${NEEDED_FLAG}=`)) {
      let value = a.startsWith(`${NEEDED_FLAG}=`) ? a.slice(NEEDED_FLAG.length + 1) : undefined;
      if (value === undefined && args[i + 1] !== undefined && /^(true|false|yes|no)$/i.test(args[i + 1]!)) value = args[++i];
      const parsed = parseBoolFlag(value ?? "true");
      if (parsed === null) throw new Error(`${NEEDED_FLAG} takes true or false, not "${value}".`);
      neededToContinue = parsed;
    } else if (a === "--file" || a === "-f") file = args[++i];
    else if (a.startsWith("--file=")) file = a.slice("--file=".length);
    else if (a === "--wait") waitId = args[++i];
    else if (a.startsWith("--wait=")) waitId = a.slice("--wait=".length);
    else if (a === "--status") statusId = args[++i];
    else if (a.startsWith("--status=")) statusId = a.slice("--status=".length);
    else if (/^-{1,2}[a-z]/i.test(a)) throw new Error(`Unknown option ${a}.\n\n${TOOL_HELP.ask}`);
    else positional.push(a);
  }
  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode ask requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }
  if (statusId) {
    const res = await askCall("/api/ask/status", { askId: statusId });
    console.log(res.status === "pending" ? `ask-${normalizeId(statusId)} is still waiting for the user.` : String(res.text ?? ""));
    return;
  }
  if (waitId) {
    console.log(await waitForAsk(waitId));
    return;
  }

  let raw = positional.join(" ").trim();
  if (file) raw = await readFileOf(file, "utf8");
  else if (!raw) raw = ((await readStdinIfPiped()) ?? "").trim();
  if (!raw) throw new Error(`Missing questions JSON.\n\n${TOOL_HELP.ask}`);
  const parsed = parseAskQuestions(raw);
  if (!parsed.ok) {
    console.error(`tc ask: invalid questions\n${parsed.errors.map((e) => `- ${e}`).join("\n")}\nSee tc ask --help.`);
    process.exit(2);
  }
  const created = await askCall("/api/ask", { questions: parsed.questions, background: !neededToContinue });
  const id = String(created.id);
  if (!neededToContinue) {
    console.log(askStartedText(id, String(created.path)));
    return;
  }
  console.log(await waitForAsk(id));
}

const NEEDED_FLAG = "--needed-to-continue";

function parseBoolFlag(value: string): boolean | null {
  if (/^(true|yes|1)$/i.test(value)) return true;
  if (/^(false|no|0)$/i.test(value)) return false;
  return null;
}

/** What `tc ask --needed-to-continue=false` prints: the exact command that waits for the answers. */
function askStartedText(id: string, path: string): string {
  return (
    `ask-${id} is waiting for the user; keep working. A note will say when the answers are ready (answers file: ${path}).\n` +
    `If you need the answers before you can continue, run: \`tc ask --wait ${id}\``
  );
}

function normalizeId(raw: string): string {
  return raw.trim().replace(/^ask-/i, "").toLowerCase();
}

async function askCall(endpoint: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${DAEMON_HTTP}${endpoint}`, {
    timeout: false,
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(DAEMON_TOKEN ? { authorization: `Bearer ${DAEMON_TOKEN}` } : {}),
    },
    body: JSON.stringify({
      sessionId: SESSION_ID,
      subagentId: SUBAGENT_ID || undefined,
      // Lets the daemon keep this shell in the foreground while it waits for the user.
      parentToolId: PARENT_TOOL_ID || undefined,
      ...body,
    }),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    console.error(`tc ask: ${typeof json.error === "string" ? json.error : `daemon error ${res.status}`}`);
    process.exit(res.status === 400 ? 2 : 1);
  }
  return json;
}

/** Long-poll until the ask is answered or dismissed; the result text the daemon formats. */
async function waitForAsk(rawId: string): Promise<string> {
  const askId = normalizeId(rawId);
  for (;;) {
    let res: Record<string, unknown>;
    try {
      res = await askCall("/api/ask/wait", { askId, timeoutMs: ASK_POLL_MS });
    } catch {
      // The daemon restarting: the ask is on disk, so keep asking.
      await new Promise((r) => setTimeout(r, 2_000));
      continue;
    }
    if (res.status !== "pending") return String(res.text ?? "");
  }
}

/** Poll window per `/api/shell/wait` call; the daemon holds each one at most this long. */
const SHELL_WAIT_POLL_MS = 30_000;
/** Without --timeout, a wait this long on a shell silent for that long ends: it may have hung. */
const SHELL_WAIT_MIN_MS = 5 * 60_000;
const SHELL_WAIT_QUIET_MS = 10 * 60_000;

async function cmdWait(args: string[]): Promise<void> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(WAIT_HELP);
    return;
  }
  let shellId: string | undefined;
  let timeoutSec: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--timeout" || a === "-t") timeoutSec = Number(args[++i]);
    else if (a.startsWith("--timeout=")) timeoutSec = Number(a.slice("--timeout=".length));
    else if (!shellId) shellId = a.replace(/^`|`$/g, "");
  }
  if (!shellId) throw new Error(WAIT_HELP);
  if (timeoutSec !== undefined && !(timeoutSec >= 0)) throw new Error("--timeout takes a number of seconds.");
  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode wait requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }
  const started = Date.now();
  const deadline = timeoutSec === undefined ? Infinity : started + timeoutSec * 1000;
  // Not finished: exit 1, so `tc wait … && next` doesn't go on.
  const stillRunning = (why: string, res: Record<string, unknown> | null): never => {
    const tail = String(res?.tail ?? "").trim();
    console.log(`${why}${tail ? `\nIts last output:\n${tail}` : "\nIt has printed nothing so far."}`);
    process.exit(1);
  };
  for (;;) {
    const left = deadline - Date.now();
    let res: Record<string, unknown> | null;
    try {
      res = await postDaemon("/api/shell/wait", { shellId, timeoutMs: Math.max(0, Math.min(SHELL_WAIT_POLL_MS, left)) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // A refused request (an unknown or invalid id) won't change; a restarting daemon will.
      if (/\((400|404)\)/.test(msg)) {
        const detail = /"error":"([^"]*)"/.exec(msg)?.[1];
        throw new Error(detail ?? msg);
      }
      if (left <= 0) throw err;
      await new Promise((r) => setTimeout(r, 2_000));
      continue;
    }
    const state = res?.state;
    if (state === "done") {
      const text = String(res?.text ?? "").trim();
      console.log(text || `[exit ${String(res?.exitCode ?? "unknown")}]`);
      return;
    }
    if (state === "lost") {
      console.log(`${shellId} stopped when teacode restarted. Its output so far: ${String(res?.logPath ?? "")}`);
      process.exit(1);
    }
    if (state === "running" && res?.message === true) {
      stillRunning(
        `${shellId} is still running; the wait ended because a message arrived for you (you'll see it next). Answer it, then run \`tc wait ${shellId}\` again if you still need the result.`,
        res,
      );
    }
    const quietMs = Number(res?.quietMs ?? 0);
    if (timeoutSec === undefined && quietMs >= SHELL_WAIT_QUIET_MS && Date.now() - started >= SHELL_WAIT_MIN_MS) {
      stillRunning(
        `${shellId} is still running but has printed nothing for ${Math.round(quietMs / 60_000)} minutes, so it may have hung. \`tc stop ${shellId}\` stops it; if it is meant to be silent, run \`tc wait ${shellId}\` again.`,
        res,
      );
    }
    if (Date.now() >= deadline) {
      console.log(
        `${shellId} is still running after ${timeoutSec}s; it carries on in the background. Its output so far: ${String(res?.logPath ?? "")}`,
      );
      return;
    }
  }
}

async function cmdPs(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(PS_HELP);
    return;
  }
  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode ps requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }
  const res = await postDaemon("/api/shell/list", {});
  console.log(String(res?.text ?? "No running shells."));
}

async function cmdStop(args: string[]): Promise<void> {
  const ids = args.filter((a) => !a.startsWith("-")).map((a) => a.replace(/^`|`$/g, ""));
  if (ids.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(STOP_HELP);
    return;
  }
  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode stop requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }
  let failed = false;
  for (const shellId of ids) {
    try {
      const res = await postDaemon("/api/shell/stop", { shellId });
      console.log(String(res?.text ?? `Stopped ${shellId}.`));
    } catch (err) {
      failed = true;
      const msg = err instanceof Error ? err.message : String(err);
      console.error(/"error":"([^"]*)"/.exec(msg)?.[1] ?? msg);
    }
  }
  if (failed) process.exit(1);
}

async function cmdSwitch(args: string[]): Promise<void> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    console.log(TOOL_HELP.switch);
    return;
  }
  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode switch requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }
  const background = args.includes("--background") || args.includes("-b");
  const ticket = args.find((a) => !a.startsWith("-"));
  if (!ticket) throw new Error("Missing ticket. Usage: teacode switch [--background] <ticket>");
  const res = await postDaemon("/api/switch", { ticket, background });
  const content = res && typeof res.content === "string" ? res.content : "Switch failed.";
  if (!res || res.ok !== true) {
    console.error(content);
    process.exit(1);
  }
  console.log(content);
}

async function cmdWebSearch(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    console.log(TOOL_HELP.web_search);
    return;
  }

  let limit: number | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--limit" || a === "-l") {
      limit = Number(args[++i]);
    } else if (a.startsWith("--limit=")) {
      limit = Number(a.slice("--limit=".length));
    } else {
      positional.push(a);
    }
  }

  let query = positional.join(" ").trim();
  if (!query) {
    const stdin = await readStdinIfPiped();
    query = (stdin ?? "").trim();
  }
  if (!query) {
    throw new Error("Missing query. Usage: teacode web_search <query> [--limit N]");
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode web_search requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }

  const res = await postDaemon("/api/web-search", { query, limit });
  const output = res && typeof res.output === "string" ? res.output : "";
  if (res && res.isError) {
    console.error(output || "web_search failed");
    process.exit(1);
  }
  console.log(output);
}

async function cmdWebFetch(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    console.log(TOOL_HELP.web_fetch);
    return;
  }

  let url = "";
  let focus: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--focus" || a === "-f") {
      focus = args[++i];
    } else if (a.startsWith("--focus=")) {
      focus = a.slice("--focus=".length);
    } else if (a === "--ref" || a === "-r") {
      url = args[++i] ?? "";
    } else if (a.startsWith("--ref=")) {
      url = a.slice("--ref=".length);
    } else if (!url) {
      url = a;
    }
  }

  if (!url) {
    throw new Error("Missing URL or ref. Usage: teacode web_fetch <url|ref> [--focus <topic>]");
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode web_fetch requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }

  const res = await postDaemon("/api/web-fetch", { url, focus });
  const output = res && typeof res.output === "string" ? res.output : "";
  if (res && res.isError) {
    console.error(output || "web_fetch failed");
    process.exit(1);
  }
  console.log(output);
}

interface BrowserInputAction {
  kind: "move" | "click" | "down" | "up" | "type" | "key" | "scroll" | "wait";
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  holdMs?: number;
  text?: string;
  key?: string;
  dx?: number;
  dy?: number;
  ms?: number;
  /** A `tc browser snapshot` ref (`e12`) to aim at instead of x/y. */
  ref?: string;
}

/** A snapshot ref such as `e12`. */
const BROWSER_REF = /^e[1-9]\d*$/;

/** Longest `tc browser exec --timeout`, in seconds. */
const EXEC_MAX_TIMEOUT_S = 60;

function parseCoordsPair(raw: string | undefined): { x: number; y: number } | null {
  if (!raw) return null;
  const parts = raw.split(/[,\s]+/).filter(Boolean);
  if (parts.length !== 2) return null;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function parseInputScript(script: string): BrowserInputAction[] {
  const actions: BrowserInputAction[] = [];
  for (const rawLine of script.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const spaceIdx = line.indexOf(" ");
    const cmd = (spaceIdx >= 0 ? line.slice(0, spaceIdx) : line).toLowerCase();
    const rest = spaceIdx >= 0 ? line.slice(spaceIdx + 1).trim() : "";
    const toks = rest ? rest.split(/\s+/) : [];
    switch (cmd) {
      case "move": {
        const x = Number(toks[0]);
        const y = Number(toks[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          actions.push({ kind: "move", x, y });
        }
        break;
      }
      case "click":
      case "down":
      case "up": {
        const action: BrowserInputAction = { kind: cmd };
        let idx = 0;
        if (toks.length >= 2 && Number.isFinite(Number(toks[0])) && Number.isFinite(Number(toks[1]))) {
          action.x = Number(toks[0]);
          action.y = Number(toks[1]);
          idx = 2;
        } else if (toks[0] && BROWSER_REF.test(toks[0])) {
          action.ref = toks[0];
          idx = 1;
        }
        for (; idx < toks.length; idx++) {
          const t = toks[idx]!.toLowerCase();
          if (t === "left" || t === "right" || t === "middle") {
            action.button = t;
          } else if (Number.isFinite(Number(t))) {
            action.holdMs = Number(t);
          }
        }
        actions.push(action);
        break;
      }
      case "type":
        if (rest.length > 0) actions.push({ kind: "type", text: rest });
        break;
      case "key":
        if (rest.length > 0) actions.push({ kind: "key", key: rest });
        break;
      case "scroll": {
        const dx = Number(toks[0] ?? 0);
        const dy = Number(toks[1] ?? 0);
        actions.push({ kind: "scroll", dx: Number.isFinite(dx) ? dx : 0, dy: Number.isFinite(dy) ? dy : 0 });
        break;
      }
      case "wait": {
        const ms = Number(toks[0] ?? 100);
        actions.push({ kind: "wait", ms: Number.isFinite(ms) ? ms : 100 });
        break;
      }
    }
  }
  return actions;
}

/** A `--ref` value, checked: refs look like `e12`. */
function browserRef(raw: string | undefined): string {
  const ref = (raw ?? "").trim();
  if (!BROWSER_REF.test(ref)) {
    throw new Error(`"${ref}" is not a ref. Refs look like e12; take them from \`tc browser snapshot\`.`);
  }
  return ref;
}

/** Names models guess for a browser subcommand, and the one they mean. */
const BROWSER_ALIASES: Record<string, string> = { open: "new", goto: "page", navigate: "page", screenshot: "capture" };

/** Tab listing lives under `tc tab`; models reach for it under `tc browser`. */
const BROWSER_TAB_LIST_ALIASES = new Set(["list", "tabs"]);

const BROWSER_NEW_USAGE =
  "Usage: tc browser new [url|file] [--url <url>] [--title <t>] [--width <px>] [--height <px>] [--ephemeral] [--focus]";
const BROWSER_PAGE_USAGE = "Usage: tc browser page [url|file] [--url <url>] [--back] [--forward] [--reload]";

/** `--url <u>` / `--url=<u>` on new/page: its value, and whether it took the next argument; null when `a` is neither. */
function browserUrlFlag(a: string, next: string | undefined): { value: string; usedNext: boolean } | null {
  if (a !== "--url" && !a.startsWith("--url=")) return null;
  const usedNext = a === "--url";
  const value = usedNext ? next : a.slice("--url=".length);
  if (!value) throw new Error("Missing value for --url.");
  return { value, usedNext };
}

/** An option no new/page flag matches: a typo must not become a search query or URL. */
function unknownBrowserOption(a: string, usage: string): Error {
  return new Error(`Unknown option ${a.split("=")[0]}.\n${usage}`);
}

/**
 * A `tc browser new|page` target as the desktop should load it: a local file
 * (`./index.html`, `C:\site\a.html`, `~/x.html`) becomes a file:// URL for
 * this shell's folder, since the desktop runs elsewhere; anything else (a URL,
 * `example.com`, search words) passes through.
 */
function browserTarget(raw: string, cwd = process.cwd()): string {
  const t = raw.trim();
  // A scheme (`https:`, `about:`); one letter is a Windows drive, not a scheme.
  if (/^[a-z][a-z0-9+.-]+:/i.test(t)) return t;
  const pathLike = /^(\.{1,2}[\\/]|~([\\/]|$)|[\\/]|[a-z]:[\\/])/i.test(t);
  const abs = resolveFilePath(t, cwd);
  let isFile = false;
  try {
    isFile = statSync(abs).isFile();
  } catch {}
  return pathLike || isFile ? pathToFileURL(abs).href : t;
}

async function cmdBrowser(args: string[]): Promise<void> {
  const sub = BROWSER_ALIASES[args[0] ?? ""] ?? args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    console.log(TOOL_HELP.browser);
    return;
  }
  if (BROWSER_TAB_LIST_ALIASES.has(sub)) {
    await cmdTab(["list", ...args.slice(1)]);
    return;
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode browser requires an active teacode session.");
  }

  const rest = args.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    console.log(TOOL_HELP.browser);
    return;
  }

  let tabId: string | undefined;
  const filtered: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "-t" || a === "--tab") {
      tabId = rest[++i];
    } else if (a.startsWith("--tab=")) {
      tabId = a.slice("--tab=".length);
    } else {
      filtered.push(a);
    }
  }

  let action: "new" | "page" | "exec" | "move" | "input" | "capture" | "resize" | "logs" | "snapshot";
  const params: Record<string, unknown> = {};

  switch (sub) {
    case "new": {
      action = "new";
      for (let i = 0; i < filtered.length; i++) {
        const a = filtered[i]!;
        const urlFlag = browserUrlFlag(a, filtered[i + 1]);
        if (urlFlag) {
          if (urlFlag.usedNext) i++;
          params.url = browserTarget(urlFlag.value);
        } else if (a === "--title") {
          params.title = filtered[++i];
        } else if (a.startsWith("--title=")) {
          params.title = a.slice("--title=".length);
        } else if (a === "--width" || a === "-w") {
          params.width = Number(filtered[++i]);
        } else if (a.startsWith("--width=")) {
          params.width = Number(a.slice("--width=".length));
        } else if (a === "--height" || a === "-H") {
          params.height = Number(filtered[++i]);
        } else if (a.startsWith("--height=")) {
          params.height = Number(a.slice("--height=".length));
        } else if (a === "--ephemeral" || a === "--incognito") {
          params.ephemeral = true;
        } else if (a === "--focus") {
          params.focus = true;
        } else if (a.startsWith("-") && a.length > 1) {
          throw unknownBrowserOption(a, BROWSER_NEW_USAGE);
        } else if (!params.url) {
          params.url = browserTarget(a);
        }
      }
      break;
    }
    case "page": {
      action = "page";
      for (let i = 0; i < filtered.length; i++) {
        const a = filtered[i]!;
        const urlFlag = browserUrlFlag(a, filtered[i + 1]);
        if (urlFlag) {
          if (urlFlag.usedNext) i++;
          params.url = browserTarget(urlFlag.value);
        } else if (a === "--back") {
          params.history = "back";
        } else if (a === "--forward") {
          params.history = "forward";
        } else if (a === "--reload") {
          params.history = "reload";
        } else if (a.startsWith("-") && a.length > 1) {
          throw unknownBrowserOption(a, BROWSER_PAGE_USAGE);
        } else if (!params.url) {
          params.url = browserTarget(a);
        }
      }
      if (!params.url && !params.history) {
        throw new Error("Missing URL or history flag (--back, --forward, --reload).");
      }
      break;
    }
    case "exec": {
      action = "exec";
      const codeArgs: string[] = [];
      for (let i = 0; i < filtered.length; i++) {
        const a = filtered[i]!;
        const timeout = a === "--timeout" ? filtered[++i] : a.startsWith("--timeout=") ? a.slice("--timeout=".length) : null;
        if (timeout !== null) {
          const secs = Number(timeout);
          if (!Number.isFinite(secs) || secs <= 0 || secs > EXEC_MAX_TIMEOUT_S) {
            throw new Error(`--timeout takes seconds, more than 0 and at most ${EXEC_MAX_TIMEOUT_S}.`);
          }
          params.timeoutMs = Math.round(secs * 1000);
        } else if (a === "--stop") {
          params.stop = true;
        } else {
          codeArgs.push(a);
        }
      }
      if (params.stop) {
        if (codeArgs.length > 0) throw new Error("`tc browser exec --stop` takes no code: it only stops timers earlier exec calls left running.");
        break;
      }
      let code = codeArgs.join(" ").trim();
      if (!code) {
        const stdin = await readStdinIfPiped();
        code = (stdin ?? "").trim();
      }
      if (!code) {
        throw new Error("Missing JavaScript code. Pass as argument or pipe via stdin.");
      }
      params.code = code;
      break;
    }
    case "move": {
      action = "move";
      const nums: number[] = [];
      for (let i = 0; i < filtered.length; i++) {
        const a = filtered[i]!;
        if (a === "--selector" || a === "-s") {
          params.selector = filtered[++i];
        } else if (a.startsWith("--selector=")) {
          params.selector = a.slice("--selector=".length);
        } else if (a.startsWith("@") && a.length > 1) {
          params.selector = a.slice(1);
        } else if (a === "--ref") {
          params.ref = browserRef(filtered[++i]);
        } else if (a.startsWith("--ref=")) {
          params.ref = browserRef(a.slice("--ref=".length));
        } else if (BROWSER_REF.test(a)) {
          params.ref = a;
        } else {
          const n = Number(a);
          if (Number.isFinite(n)) nums.push(n);
        }
      }
      // No page has an <e12> element: a selector shaped like a ref is one.
      if (typeof params.selector === "string" && BROWSER_REF.test(params.selector)) {
        params.ref = params.selector;
        delete params.selector;
      }
      if (!params.selector && !params.ref) {
        if (nums.length < 2) {
          throw new Error("Usage: tc browser move <x> <y> | tc browser move --ref <eN> | tc browser move --selector <css>");
        }
        params.x = nums[0];
        params.y = nums[1];
      }
      break;
    }
    case "input": {
      action = "input";
      const actions: BrowserInputAction[] = [];
      let defaultButton: "left" | "right" | "middle" = "left";
      let defaultHoldMs: number | undefined;
      for (let i = 0; i < filtered.length; i++) {
        const a = filtered[i]!;
        if (a === "--button" || a === "-b") {
          const b = (filtered[++i] ?? "left").toLowerCase();
          if (b === "left" || b === "right" || b === "middle") defaultButton = b;
        } else if (a.startsWith("--button=")) {
          const b = a.slice("--button=".length).toLowerCase();
          if (b === "left" || b === "right" || b === "middle") defaultButton = b;
        } else if (a === "--hold") {
          defaultHoldMs = Number(filtered[++i]);
        } else if (a.startsWith("--hold=")) {
          defaultHoldMs = Number(a.slice("--hold=".length));
        } else if (a === "--click" || a === "--down" || a === "--up") {
          const kind = a.slice(2) as "click" | "down" | "up";
          const next = filtered[i + 1];
          const coords = next && !next.startsWith("-") ? parseCoordsPair(next) : null;
          const ref = !coords && next && BROWSER_REF.test(next) ? next : undefined;
          if (coords || ref) i++;
          actions.push({
            kind,
            x: coords?.x,
            y: coords?.y,
            ref,
            button: defaultButton,
            holdMs: kind === "click" ? defaultHoldMs : undefined,
          });
        } else if (a === "--ref" || a.startsWith("--ref=")) {
          const ref = browserRef(a === "--ref" ? filtered[++i] : a.slice("--ref=".length));
          const last = actions.at(-1);
          if (!last || !["click", "down", "up", "move"].includes(last.kind) || last.x !== undefined || last.ref) {
            throw new Error(`Put --ref after --click, --down or --up, e.g. \`tc browser input --click --ref ${ref}\`.`);
          }
          last.ref = ref;
        } else if (a === "--move") {
          const coords = parseCoordsPair(filtered[++i]);
          if (coords) actions.push({ kind: "move", x: coords.x, y: coords.y });
        } else if (a === "--type") {
          actions.push({ kind: "type", text: filtered[++i] ?? "" });
        } else if (a.startsWith("--type=")) {
          actions.push({ kind: "type", text: a.slice("--type=".length) });
        } else if (a === "--key") {
          actions.push({ kind: "key", key: filtered[++i] ?? "" });
        } else if (a.startsWith("--key=")) {
          actions.push({ kind: "key", key: a.slice("--key=".length) });
        } else if (a === "--scroll") {
          const pair = parseCoordsPair(filtered[++i]);
          if (pair) actions.push({ kind: "scroll", dx: pair.x, dy: pair.y });
        } else if (a === "--wait") {
          actions.push({ kind: "wait", ms: Number(filtered[++i] ?? 100) });
        } else if (a.startsWith("--wait=")) {
          actions.push({ kind: "wait", ms: Number(a.slice("--wait=".length)) });
        }
      }
      // Back-apply --hold / --button if specified after --click/--down/--up
      for (const act of actions) {
        if ((act.kind === "click" || act.kind === "down" || act.kind === "up") && !act.button) {
          act.button = defaultButton;
        }
        if (act.kind === "click" && act.holdMs === undefined && defaultHoldMs !== undefined) {
          act.holdMs = defaultHoldMs;
        }
      }
      if (actions.length === 0) {
        const stdin = await readStdinIfPiped();
        if (stdin && stdin.trim().length > 0) {
          actions.push(...parseInputScript(stdin));
        }
      }
      if (actions.length === 0) {
        throw new Error(
          "No input actions provided. Pass flags (--click, --down, --up, --hold, --type, --key, --scroll, --wait) or pipe a script to stdin.",
        );
      }
      params.actions = actions;
      break;
    }
    case "snapshot": {
      action = "snapshot";
      for (let i = 0; i < filtered.length; i++) {
        const a = filtered[i]!;
        if (a === "--selector" || a === "-s") {
          params.selector = filtered[++i];
        } else if (a.startsWith("--selector=")) {
          params.selector = a.slice("--selector=".length);
        } else {
          throw new Error(`Unknown option ${a}.\nUsage: tc browser snapshot [--selector <css>] [-t <tab_id>]`);
        }
      }
      if (params.selector !== undefined && !String(params.selector).trim()) throw new Error("Missing value for --selector.");
      break;
    }
    case "capture": {
      action = "capture";
      for (let i = 0; i < filtered.length; i++) {
        const a = filtered[i]!;
        if (a === "--video" || a === "-v") {
          params.video = true;
        } else if (a === "--duration" || a === "-d") {
          params.duration = Number(filtered[++i]);
          params.video = true;
        } else if (a.startsWith("--duration=")) {
          params.duration = Number(a.slice("--duration=".length));
          params.video = true;
        } else if (a === "--fps") {
          params.fps = Number(filtered[++i]);
        } else if (a.startsWith("--fps=")) {
          params.fps = Number(a.slice("--fps=".length));
        } else if (a === "--grid") {
          params.grid = true;
        } else if (a === "--out" || a === "-o") {
          // The daemon and desktop run in their own folders: resolve against this shell's.
          const out = filtered[++i];
          if (out) params.outPath = resolveFilePath(out);
        } else if (a.startsWith("--out=")) {
          const out = a.slice("--out=".length);
          if (out) params.outPath = resolveFilePath(out);
        }
      }
      break;
    }
    case "resize": {
      action = "resize";
      const nums: number[] = [];
      for (const a of filtered) {
        if (a === "--reset" || a === "reset" || a === "auto") {
          params.reset = true;
        } else {
          const n = Number(a);
          if (Number.isFinite(n) && n > 0) nums.push(Math.round(n));
        }
      }
      if (!params.reset) {
        if (nums.length < 2) {
          throw new Error("Usage: tc browser resize <width> <height> | tc browser resize --reset");
        }
        params.width = nums[0];
        params.height = nums[1];
      }
      break;
    }
    case "logs": {
      action = "logs";
      for (const a of filtered) {
        if (a === "--errors" || a === "-e") params.errorsOnly = true;
        else if (a === "--clear" || a === "-c") params.clear = true;
      }
      break;
    }
    default:
      throw new Error(`Unknown browser subcommand: ${sub}. To list tabs, run \`tc tab list\`.\n\n${TOOL_HELP.browser}`);
  }

  const res = await postDaemon("/api/browser", { action, tabId, params });
  const output = res && typeof res.output === "string" ? res.output : "";
  if (res && res.isError) {
    console.error(output || `browser ${action} failed`);
    process.exit(1);
  }
  console.log(output);
}

async function cmdTab(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    console.log(TOOL_HELP.tab);
    return;
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode tab requires an active teacode session.");
  }

  if (sub !== "list" && sub !== "focus" && sub !== "close" && sub !== "open") {
    throw new Error(`Unknown tab subcommand: ${sub}\n\n${TOOL_HELP.tab}`);
  }

  if (sub === "open") {
    const target = args.slice(1).join(" ").trim();
    if (!target) throw new Error("Missing <path>. Usage: tc tab open <path.md>");
    const res = await postDaemon("/api/tab", { action: sub, path: resolveFilePath(target) });
    const output = res && typeof res.output === "string" ? res.output : "";
    if (res && res.isError) {
      console.error(output || "tab open failed");
      process.exit(1);
    }
    console.log(output);
    return;
  }

  const tabId = args[1];
  if ((sub === "focus" || sub === "close") && !tabId) {
    throw new Error(`Missing <tab_id>. Usage: tc tab ${sub} <tab_id>`);
  }

  const res = await postDaemon("/api/tab", { action: sub, tabId });
  const output = res && typeof res.output === "string" ? res.output : "";
  if (res && res.isError) {
    console.error(output || `tab ${sub} failed`);
    process.exit(1);
  }
  console.log(output);
}

async function cmdSkill(args: string[]): Promise<void> {
  const arg = args[0];
  if (!arg || arg === "--help" || arg === "-h" || arg === "help") {
    console.log(TOOL_HELP.skill);
    return;
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode skill requires an active teacode session.");
  }

  const action = arg === "list" ? "list" : "read";
  const name = action === "read" ? arg : undefined;
  const res = await postDaemon("/api/skill", { action, name });
  const output = res && typeof res.output === "string" ? res.output : "";
  if (res && res.isError) {
    console.error(output || `skill ${arg} failed`);
    process.exit(1);
  }
  console.log(output);
}

interface CliMcpServer {
  name: string;
  /** Device id hosting it. */
  device: string;
  description?: string;
  toolCount: number;
  remoteDevice?: string;
}

interface CliMcpTool {
  name: string;
  serverName?: string;
  device?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/** Text of an MCP tools/call result, for the terminal. */
function formatMcpContent(result: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const item of Array.isArray(result.content) ? (result.content as Array<Record<string, unknown>>) : []) {
    if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (item.type === "image" || item.type === "audio") {
      parts.push(`[${item.type} ${String(item.mimeType ?? "")}, ${Math.round(String(item.data ?? "").length * 0.75)} bytes]`);
    } else if (item.type === "resource" && item.resource && typeof item.resource === "object") {
      const r = item.resource as Record<string, unknown>;
      parts.push(typeof r.text === "string" ? r.text : `[resource ${String(r.uri ?? "")}]`);
    } else if (item.type === "resource_link") {
      parts.push(`[resource ${String(item.uri ?? "")}]`);
    } else {
      parts.push(JSON.stringify(item));
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent, null, 2));
  }
  return parts.join("\n");
}

// --- tc discord ---------------------------------------------------------------

const DISCORD_CAP = process.env.TEACODE_DISCORD_CAP;

/**
 * One `/api/discord/<verb>` call, authorized by the turn's cap. A 202 means a
 * card is waiting for the person who prompted the turn: ask again until it's
 * answered (each request waits up to ~25s), the way `tc ask` long-polls.
 */
async function discordCall(verb: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!DAEMON_HTTP || !DISCORD_CAP) {
    throw new Error(
      "tc discord works only during a teacode turn while the Discord bot runs on this daemon (TEACODE_DISCORD_CAP is not set).",
    );
  }
  let told = false;
  let failures = 0;
  for (;;) {
    let res: Response;
    try {
      res = await fetch(`${DAEMON_HTTP}/api/discord/${verb}`, {
        timeout: false,
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${DISCORD_CAP}`,
          // The session's own token: a turn's cap works only beside it.
          ...(DAEMON_TOKEN ? { "x-teacode-agent-token": DAEMON_TOKEN } : {}),
        },
        body: JSON.stringify({ ...body, parentToolId: PARENT_TOOL_ID || undefined }),
      });
    } catch (err) {
      // The daemon restarting: a few tries, then give up.
      if (++failures > 5) throw err;
      await new Promise((r) => setTimeout(r, 2_000));
      continue;
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.status === 202 && json.pending) {
      if (!told) console.error(String(json.text ?? "Waiting for the user to allow this."));
      told = true;
      continue;
    }
    if (!res.ok) {
      console.error(`tc discord: ${typeof json.error === "string" ? json.error : `daemon error ${res.status}`}`);
      process.exit(res.status === 400 ? 2 : 1);
    }
    return json;
  }
}

/**
 * A file the user named, or a clear error. Not `Bun.file(path).text()` or
 * `.arrayBuffer()`: a missing file's read holds nothing open, so tc can end,
 * exit 0 and silent, before its rejection arrives (seen on Bun 1.4.5).
 */
function readFileOf(path: string): Promise<Buffer>;
function readFileOf(path: string, encoding: "utf8"): Promise<string>;
async function readFileOf(path: string, encoding?: "utf8"): Promise<Buffer | string> {
  try {
    return encoding ? await readFile(path, encoding) : await readFile(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new Error(code === "ENOENT" ? `Can't read ${path}: no such file.` : `Can't read ${path}${code ? ` (${code})` : ""}.`);
  }
}

/** Markdown from `--file <path>` / `-file <path>`, `-` (stdin), the words given, or piped stdin. */
async function discordMarkdown(words: string[], file: string | undefined): Promise<string> {
  if (file) return readFileOf(file, "utf8");
  if (words.length === 1 && words[0] === "-") return (await readStdinIfPiped()) ?? "";
  if (words.length > 0) return words.join(" ");
  return (await readStdinIfPiped()) ?? "";
}

async function fileForDiscord(path: string): Promise<{ name: string; base64: string }> {
  const data = await readFileOf(path);
  return { name: basename(path), base64: data.toString("base64") };
}

/**
 * `tc discord automation <add|update|list|pause|resume|rm|logs>`: persistent
 * scripts on gateway events or cron (discord/automations). Adding or updating
 * one raises a card for the person who prompted the turn.
 */
async function cmdDiscordAutomation(args: string[]): Promise<void> {
  const sub = args[0];
  const usage = "Usage: tc discord automation add|update|list|pause|resume|rm|logs (see tc discord --help)";
  const positional: string[] = [];
  const flags: Record<string, string[]> = {};
  const valued = new Set(["on", "channel", "match", "cron", "name", "guild", "in", "may"]);
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    const m = /^--([a-z]+)(?:=(.*))?$/s.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const key = m[1]!;
    if (key === "dms") {
      flags.dms = ["true"];
      continue;
    }
    if (!valued.has(key)) throw new Error(`Unknown flag ${a}.
${usage}`);
    const value = m[2] ?? args[++i];
    if (value === undefined) throw new Error(`${a} needs a value.`);
    (flags[key] ??= []).push(value);
  }
  const one = (k: string) => flags[k]?.[flags[k]!.length - 1];
  const scriptOf = async (path: string | undefined) => {
    if (!path) throw new Error(usage);
    const source = await readFileOf(path, "utf8");
    return { name: basename(path), source };
  };
  let res: Record<string, unknown>;
  switch (sub) {
    case "add":
      res = await discordCall("automation/add", {
        script: await scriptOf(positional[0]),
        trigger: { event: one("on"), cron: one("cron"), channels: flags.channel ?? [], match: one("match") },
        ...(one("name") ? { name: one("name") } : {}),
        ...(one("guild") ? { guild: one("guild") } : {}),
        in: flags.in ?? [],
        ...(flags.may ? { may: flags.may } : {}),
        dms: Boolean(flags.dms),
      });
      break;
    case "update":
      if (!positional[0]) throw new Error("Usage: tc discord automation update <id> <script>");
      res = await discordCall("automation/update", { id: positional[0], script: await scriptOf(positional[1]) });
      break;
    case "list":
      res = await discordCall("automation/list", {});
      break;
    case "pause":
    case "resume":
    case "rm":
    case "logs":
      if (!positional[0]) throw new Error(`Usage: tc discord automation ${sub} <id>`);
      res = await discordCall(`automation/${sub}`, { id: positional[0] });
      break;
    default:
      throw new Error(usage);
  }
  console.log(String(res.text ?? "OK"));
}

/**
 * `tc voice clip`: words in the agent's current voice as an .ogg, with the
 * attachment fields a Discord voice message needs, to post with `tc discord api`.
 */
async function cmdVoice(args: string[]): Promise<void> {
  if (args[0] !== "clip" || args.includes("--help") || args.includes("-h")) {
    console.log(VOICE_HELP);
    return;
  }
  const words: string[] = [];
  let out: string | undefined;
  let file: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--out" || a.startsWith("--out=")) out = a.includes("=") ? a.slice(6) : args[++i];
    else if (a === "-file" || a === "--file") file = args[++i];
    else words.push(a);
  }
  const text = (await discordMarkdown(words, file)).trim();
  if (!text) throw new Error(`Nothing to say.\n\n${VOICE_HELP}`);
  const res = await discordCall("voice-clip", { text });
  let path = out;
  if (!path) {
    path = "voice.ogg";
    for (let n = 2; await access(path).then(() => true, () => false); n++) path = `voice-${n}.ogg`;
  }
  await Bun.write(path, Buffer.from(String(res.ogg ?? ""), "base64"));
  const seconds = Number(res.durationSecs ?? 0);
  const body = { flags: 8192, attachments: [{ id: 0, filename: basename(path), duration_secs: seconds, waveform: String(res.waveform ?? "") }] };
  const channel = typeof res.channelId === "string" ? res.channelId : "<channel id>";
  console.log(`Wrote ${path} (${seconds} s).
To post it as a voice message (no text with it):
  tc discord api POST /channels/${channel}/messages --file ${path} --json '${JSON.stringify(body)}'`);
}

/** `tc discord <verb>`: see DISCORD_HELP. Not in `tc --help`; the Discord tip names it. */
async function cmdDiscord(args: string[]): Promise<void> {
  const verb = args[0];
  if (!verb || verb === "--help" || verb === "-h" || verb === "help" || args.includes("--help")) {
    console.log(DISCORD_HELP);
    return;
  }
  if (verb === "automation" || verb === "automations") return cmdDiscordAutomation(args.slice(1));
  const positional: string[] = [];
  const flags: Record<string, string[]> = {};
  const valued = new Set(["json", "query", "file", "reason", "reply", "caption"]);
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    const m = /^--?(json|query|file|reason|reply|caption|notify)(?:=(.*))?$/s.exec(a);
    if (m && (a.startsWith("--") || m[1] === "file")) {
      const key = m[1]!;
      if (!valued.has(key)) {
        flags[key] = ["true"];
        continue;
      }
      const value = m[2] ?? rest[++i];
      if (value === undefined) throw new Error(`${a} needs a value.\n\n${DISCORD_HELP}`);
      (flags[key] ??= []).push(value);
    } else positional.push(a);
  }
  const one = (k: string) => flags[k]?.[flags[k]!.length - 1];
  const notify = Boolean(flags.notify);
  let res: Record<string, unknown>;
  switch (verb) {
    case "api": {
      const [method, route] = positional;
      if (!method || !route) throw new Error(`Usage: tc discord api <METHOD> <route> [--json '<body>']\n\n${DISCORD_HELP}`);
      let body: unknown;
      const raw = one("json");
      if (raw !== undefined) {
        try {
          body = JSON.parse(raw);
        } catch (err) {
          throw new Error(`--json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const query: [string, string][] = (flags.query ?? []).map((q) => {
        const eq = q.indexOf("=");
        if (eq <= 0) throw new Error(`--query takes k=v, not ${q}`);
        return [q.slice(0, eq), q.slice(eq + 1)];
      });
      const files = await Promise.all((flags.file ?? []).map(fileForDiscord));
      res = await discordCall("api", {
        method,
        route,
        ...(body !== undefined ? { body } : {}),
        ...(query.length ? { query } : {}),
        ...(files.length ? { files } : {}),
        ...(one("reason") ? { reason: one("reason") } : {}),
      });
      break;
    }
    case "resolve":
      if (positional.length === 0) throw new Error(`Usage: tc discord resolve <message link | <@id> | <#id> | <@&id>>`);
      res = await discordCall("resolve", { target: positional.join(" ") });
      break;
    case "send": {
      const [channel, ...words] = positional;
      if (!channel) throw new Error(`Usage: tc discord send <here|channel> [--reply <message>] [--notify] <markdown>`);
      const markdown = await discordMarkdown(words, one("file"));
      if (!markdown.trim()) throw new Error("Nothing to send.");
      res = await discordCall("send", { channel, markdown, notify, ...(one("reply") ? { replyTo: one("reply") } : {}) });
      break;
    }
    case "edit": {
      const [message, ...words] = positional;
      if (!message) throw new Error(`Usage: tc discord edit <message link|id> <markdown>`);
      const markdown = await discordMarkdown(words, one("file"));
      if (!markdown.trim()) throw new Error("Nothing to edit to.");
      res = await discordCall("edit", { message, markdown });
      break;
    }
    case "react": {
      const [message, emoji] = positional;
      if (!message || !emoji) throw new Error(`Usage: tc discord react <message link|id> <emoji>`);
      res = await discordCall("react", { message, emoji });
      break;
    }
    case "upload": {
      const [channel, path] = positional;
      if (!channel || !path) throw new Error(`Usage: tc discord upload <here|channel> <file> [--caption <text>]`);
      res = await discordCall("upload", { channel, file: await fileForDiscord(path), notify, ...(one("caption") ? { caption: one("caption") } : {}) });
      break;
    }
    default:
      console.error(`Unknown tc discord verb: ${verb}\n`);
      console.error(DISCORD_HELP);
      process.exit(1);
  }
  console.log(String(res.text ?? "OK"));
}

async function cmdMcp(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    console.log(TOOL_HELP.mcp);
    return;
  }
  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode mcp requires an active teacode session.");
  }
  const fetchMcp = async (): Promise<{ tools: CliMcpTool[]; servers: CliMcpServer[] }> => {
    const res = await postDaemon("/api/mcp/tools", {});
    return {
      tools: Array.isArray(res?.tools) ? (res!.tools as CliMcpTool[]) : [],
      servers: Array.isArray(res?.servers) ? (res!.servers as CliMcpServer[]) : [],
    };
  };
  const listTools = async (): Promise<CliMcpTool[]> => (await fetchMcp()).tools;
  const find = (tools: CliMcpTool[], name: string): CliMcpTool | undefined => {
    const wanted = (name.startsWith("mcp__") ? name : `mcp__${name}`).toLowerCase();
    return tools.find((t) => t.name.toLowerCase() === wanted);
  };

  if (sub === "list") {
    const { tools, servers } = await fetchMcp();
    if (servers.length === 0) {
      console.log("No MCP servers are turned on (turn them on in /mcp).");
      return;
    }
    const wanted = args[1];
    // No server: the same index the context note carries.
    if (!wanted) {
      console.log(servers.map(formatMcpServerLine).join("\n"));
      console.log("\n`tc mcp list <server>` shows a server's tools.");
      return;
    }
    const matches = servers.filter((s) => s.name.toLowerCase() === wanted.toLowerCase());
    if (matches.length === 0) {
      const asTool = find(tools, wanted);
      const hint = asTool
        ? ` That is a tool of ${asTool.serverName ?? "a server"}: \`tc mcp describe ${wanted}\` shows its arguments.`
        : "";
      throw new Error(
        `Unknown MCP server: ${wanted}. Servers that are on: ${servers.map((s) => s.name).join(", ")}. \`tc mcp list\` shows what each is for.${hint}`,
      );
    }
    for (const server of matches) {
      console.log(formatMcpServerLine(server).slice(2));
      for (const t of tools.filter((x) => x.serverName === server.name && x.device === server.device)) {
        const desc = (t.description ?? "").split(/\r?\n/)[0]?.trim() ?? "";
        console.log(`  ${t.name}${desc ? ` - ${desc.length > 120 ? `${desc.slice(0, 119)}…` : desc}` : ""}`);
      }
    }
    return;
  }

  if (sub === "describe") {
    const name = args[1];
    if (!name) throw new Error("Usage: tc mcp describe <tool>");
    const tool = find(await listTools(), name);
    if (!tool) throw new Error(`Unknown MCP tool: ${name}. \`tc mcp list <server>\` shows a server's tools.`);
    console.log(`${tool.name} (server ${tool.serverName ?? "?"})`);
    if (tool.description) console.log(`\n${tool.description}`);
    console.log(`\nArguments (JSON Schema):\n${JSON.stringify(tool.inputSchema ?? {}, null, 2)}`);
    return;
  }

  if (sub === "call") {
    const name = args[1];
    if (!name) throw new Error("Usage: tc mcp call <tool> ['<json>']");
    let raw: string | null | undefined = args.slice(2).join(" ").trim();
    if (!raw) raw = (await readStdinIfPiped())?.trim();
    let parsed: unknown = {};
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Arguments must be a JSON object: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Arguments must be a JSON object.");
    }
    const res = (await postDaemon("/api/mcp/call", { name, arguments: parsed })) ?? {};
    const text = formatMcpContent(res);
    if (res.isError) {
      console.error(text || `${name} failed`);
      process.exit(1);
    }
    console.log(text);
    return;
  }

  console.error(`Unknown mcp subcommand: ${sub}\n`);
  console.error(TOOL_HELP.mcp);
  process.exit(1);
}

async function cmdMemory(args: string[]): Promise<void> {
  const sub = args[0];
  const wantsHelp = !sub || ["--help", "-h", "help"].includes(sub) || args.includes("--help") || args.includes("-h");
  if (!DAEMON_HTTP || !SESSION_ID) {
    if (wantsHelp) {
      console.log(TOOL_HELP.memory);
      return;
    }
    throw new Error("teacode memory requires an active teacode session.");
  }
  // Only `save` takes a body on stdin, and only when none came as arguments.
  const stdin = sub === "save" || sub === "add" || sub === "update" ? await readStdinIfPiped() : null;
  const res = await postDaemon("/api/memory", { args, stdin: stdin ?? undefined });
  const output = res && typeof res.output === "string" ? res.output : "";
  if (res && res.isError) {
    console.error(output || `memory ${sub} failed`);
    process.exit(1);
  }
  console.log(output);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(buildMainHelp());
    return;
  }

  const rest = args.slice(1);
  switch (cmd) {
    case "read":
      await cmdRead(rest);
      break;
    case "edit":
      await cmdEdit(rest);
      break;
    case "write":
      await cmdWrite(rest);
      break;
    case "user_send":
      await cmdUserSend(rest);
      break;
    case "notify":
      await cmdNotify(rest);
      break;
    case "ask":
      await cmdAsk(rest);
      break;
    case "delegate":
      await cmdDelegate(rest);
      break;
    case "wait":
      await cmdWait(rest);
      break;
    case "ps":
      await cmdPs(rest);
      break;
    case "stop":
      await cmdStop(rest);
      break;
    case "switch":
      await cmdSwitch(rest);
      break;
    case "web_search":
      await cmdWebSearch(rest);
      break;
    case "web_fetch":
      await cmdWebFetch(rest);
      break;
    case "browser":
      await cmdBrowser(rest);
      break;
    case "tab":
      await cmdTab(rest);
      break;
    case "mcp":
      await cmdMcp(rest);
      break;
    case "skill":
      await cmdSkill(rest);
      break;
    // Hidden from `tc --help`: the Discord tip points at `tc discord --help`.
    case "discord":
      await cmdDiscord(rest);
      break;
    // Hidden from `tc --help` like discord: DISCORD_HELP names it.
    case "voice":
      await cmdVoice(rest);
      break;
    case "memory":
      await cmdMemory(rest);
      break;
    default:
      console.error(`Unknown teacode tool: ${cmd}\n`);
      console.error(buildMainHelp());
      process.exit(1);
  }
}

// tc always ends with its result or an error. Should the event loop empty
// while a command is still waiting on something that held it open in no
// way (a Bun file read that never settles), it would end with exit 0 and no
// output, which reads as success: say so and fail instead.
let settled = false;
process.on("beforeExit", () => {
  if (settled) return;
  console.error("tc: ended before it finished (what it was waiting on never came back). Treat this as a failure: it may not have done what was asked.");
  process.exit(1);
});

main().then(
  () => {
    settled = true;
  },
  (err) => {
    settled = true;
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  },
);
