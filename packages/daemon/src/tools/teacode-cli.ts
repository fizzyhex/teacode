#!/usr/bin/env bun
import { access } from "node:fs/promises";
import { basename } from "node:path";
import { DELEGATE_HELP } from "../context/system-prompt.ts";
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
const SESSION_ID = process.env.TEACODE_SESSION_ID;
const SUBAGENT_ID = process.env.TEACODE_SUBAGENT_ID;
const PARENT_TOOL_ID = process.env.TEACODE_PARENT_TOOL_ID;
const AGENT_ROLE = process.env.TEACODE_AGENT_ROLE;
const IS_RESEARCHER = AGENT_ROLE === "researcher";

function buildMainHelp(): string {
  const researcherSection = IS_RESEARCHER
    ? `
  web_search <query> [--limit N]
      Search the web via donsetch (researcher-only).
  web_fetch <url> [--focus <topic>]
      Fetch a webpage as clean Markdown (researcher-only; uses donsetch or native fetch).`
    : "";

  return `teacode (alias: tc) — token-efficient agent tools

Usage:
  teacode <tool> [args...]

Tools:
  read <path> [-o|--offset N] [-l|--limit N]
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
  notify [message]
      Trigger/wake the agent with a message (accepts positional text or stdin).
  delegate [--type <default|researcher>] [--model <id>] [--effort <level>] [--title <title>] [prompt]
      Spawn a subagent in its own tab (use --type researcher for web research).${researcherSection}

Run \`teacode <tool> --help\` for detailed options.`;
}

const TOOL_HELP: Record<string, string> = {
  read: `Usage: teacode read <path> [-o|--offset <line>] [-l|--limit <lines>]
Read a text file (1-indexed offset, 2000 lines / 50KB cap) or inspect media (image, video, audio).`,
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
  delegate: DELEGATE_HELP,
  web_search: `Usage: teacode web_search <query> [--limit <N>]
Search the web (researcher-only, backed by donsetch).`,
  web_fetch: `Usage: teacode web_fetch <url> [--focus <topic>]
Fetch a webpage as clean Markdown (researcher-only, backed by donsetch with native fetch fallback).`,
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
      method: "POST",
      headers: { "content-type": "application/json" },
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

  let filePath = "";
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
    } else if (!filePath) {
      filePath = a;
    }
  }

  if (!filePath) {
    throw new Error("Missing <path>. Usage: teacode read <path> [-o offset] [-l limit]");
  }

  try {
    const res = await executeReadFile({ path: filePath, offset, limit });
    const daemonResp = await postDaemon("/api/tool-event", {
      tool: "read",
      title: basename(filePath),
      path: filePath,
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
    throw err;
  }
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
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--type" || a === "-T" || a === "--role") {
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
  if (!prompt) {
    throw new Error("Missing prompt. Usage: teacode delegate [--type <default|researcher>] [--model <id>] [--effort <level>] <prompt>");
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode delegate requires an active teacode session (TEACODE_DAEMON_HTTP / TEACODE_SESSION_ID not set).");
  }

  const res = await postDaemon("/api/delegate", {
    type,
    model,
    effort,
    title,
    prompt,
  });
  const content = res && typeof res.content === "string" ? res.content : "Subagent finished.";
  if (res && res.isError) {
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
    throw new Error("teacode web_search requires an active teacode researcher session.");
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
    } else if (!url) {
      url = a;
    }
  }

  if (!url) {
    throw new Error("Missing URL. Usage: teacode web_fetch <url> [--focus <topic>]");
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    throw new Error("teacode web_fetch requires an active teacode researcher session.");
  }

  const res = await postDaemon("/api/web-fetch", { url, focus });
  const output = res && typeof res.output === "string" ? res.output : "";
  if (res && res.isError) {
    console.error(output || "web_fetch failed");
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
    case "delegate":
      await cmdDelegate(rest);
      break;
    case "web_search":
      await cmdWebSearch(rest);
      break;
    case "web_fetch":
      await cmdWebFetch(rest);
      break;
    default:
      console.error(`Unknown teacode tool: ${cmd}\n`);
      console.error(buildMainHelp());
      process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
