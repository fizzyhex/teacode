#!/usr/bin/env bun
/**
 * The `teacode` stdio MCP server every agent gets.
 *
 * - `bash` routes to the daemon's HTTP bridge, so agents get the exact same
 *   ShellManager environment (`teacode`/`tc` on PATH, yield/backgrounding,
 *   TEACODE_SESSION_ID, TEACODE_PARENT_TOOL_ID, and first-class UI tool cards).
 * - Every enabled MCP server the daemon knows (its own and linked devices')
 *   is re-exposed here as `<server>__<tool>` (vendors show it as
 *   `mcp__teacode__<server>__<tool>`), listed from /api/mcp/tools and called
 *   through /api/mcp/call. The daemon's MCP version is polled; when the tool
 *   set changes this sends `notifications/tools/list_changed`.
 */

import { readFileSync } from "node:fs";
import { BASH_TOOL_DESCRIPTION, BASH_TOOL_INPUT_SCHEMA, parseYieldArg } from "./bash-tool-schema.ts";

interface JsonRpcReq {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface AgentMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

const DAEMON_HTTP = process.env.TEACODE_DAEMON_HTTP ?? "";
const DAEMON_TOKEN = process.env.TEACODE_DAEMON_TOKEN ?? "";
/**
 * A sandboxed vendor agent's: the file holding its current turn's token (a
 * sentinel the sandbox's proxy swaps for the session's token), re-read on
 * every call, since the token changes each turn and this server outlives one.
 */
const DAEMON_TOKEN_FILE = process.env.TEACODE_DAEMON_TOKEN_FILE ?? "";

function daemonToken(): string {
  if (!DAEMON_TOKEN_FILE) return DAEMON_TOKEN;
  try {
    return readFileSync(DAEMON_TOKEN_FILE, "utf8").trim();
  } catch {
    return "";
  }
}
const SESSION_ID = process.env.TEACODE_SESSION_ID ?? "";
const SUBAGENT_ID = process.env.TEACODE_SUBAGENT_ID || undefined;
const AGENT_ROLE = process.env.TEACODE_AGENT_ROLE === "researcher" ? "researcher" : undefined;
/** How often to ask the daemon whether MCP servers or toggles changed. */
const POLL_MS = Number(process.env.TEACODE_MCP_POLL_MS) || 2000;
/** The daemon's names start with this; vendors add their own `mcp__teacode__`. */
const DAEMON_PREFIX = "mcp__";

/**
 * How often a long `tools/call` reports progress, when the client gave a
 * progressToken. Claude Code aborts a stdio call after 30 min with neither a
 * response nor progress, and the MCP SDK's 60s request timeout restarts on
 * progress when the client asks it to (resetTimeoutOnProgress).
 */
const PROGRESS_MS = Number(process.env.TEACODE_MCP_PROGRESS_MS) || 30_000;

function send(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

/** Calls still running, by JSON-RPC id: what `notifications/cancelled` stops. */
const inflight = new Map<string, { abort: AbortController; callId?: string; cancelled: boolean }>();

/** Sends `notifications/progress` every PROGRESS_MS until stopped. */
function startProgress(params: Record<string, unknown> | undefined): () => void {
  const meta = params?._meta as Record<string, unknown> | undefined;
  const token = meta?.progressToken;
  if (typeof token !== "string" && typeof token !== "number") return () => {};
  const started = Date.now();
  const timer = setInterval(() => {
    const seconds = Math.round((Date.now() - started) / 1000);
    send({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: { progressToken: token, progress: seconds, message: `Still running (${seconds}s)` },
    });
  }, PROGRESS_MS);
  return () => clearInterval(timer);
}

/** The client gave up on a call: stop its shell (or its pending start) and send no reply. */
function cancelCall(requestId: unknown): void {
  if (typeof requestId !== "string" && typeof requestId !== "number") return;
  const call = inflight.get(String(requestId));
  if (!call || call.cancelled) return;
  call.cancelled = true;
  if (call.callId) void postDaemon("/api/shell/stop", { callId: call.callId }).catch(() => {});
  call.abort.abort();
}

async function postDaemon(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const token = daemonToken();
  const res = await fetch(`${DAEMON_HTTP}${path}`, {
    // No idle limit: a bash call lasts as long as its yield (up to 30 min).
    timeout: false,
    signal,
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ sessionId: SESSION_ID, subagentId: SUBAGENT_ID, ...body }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
  return data;
}

/** What tools/list last returned besides `bash`, and at which daemon version. */
let listedVersion = -1;
let listedSignature = "";

async function fetchMcpTools(): Promise<{ version: number; tools: AgentMcpTool[] }> {
  if (!DAEMON_HTTP || !SESSION_ID) return { version: 0, tools: [] };
  try {
    const data = await postDaemon("/api/mcp/tools", {});
    const tools = Array.isArray(data.tools) ? (data.tools as AgentMcpTool[]) : [];
    return {
      version: typeof data.version === "number" ? data.version : 0,
      tools: tools.map((t) => ({
        name: t.name.startsWith(DAEMON_PREFIX) ? t.name.slice(DAEMON_PREFIX.length) : t.name,
        ...(t.description ? { description: t.description } : {}),
        inputSchema: t.inputSchema ?? { type: "object", properties: {} },
      })),
    };
  } catch {
    // Daemon busy or older: bash alone still works.
    return { version: -1, tools: [] };
  }
}

let polling: ReturnType<typeof setInterval> | null = null;
let pollBusy = false;

/** Watch the daemon's MCP version; re-list and tell the client when the tool set really changed. */
function startPolling(): void {
  if (polling || !DAEMON_HTTP || !SESSION_ID) return;
  polling = setInterval(async () => {
    if (pollBusy) return;
    pollBusy = true;
    try {
      const data = await postDaemon("/api/mcp/version", {});
      const version = typeof data.version === "number" ? data.version : -1;
      if (version === listedVersion) return;
      const { version: v, tools } = await fetchMcpTools();
      if (v < 0) return;
      listedVersion = v;
      const signature = JSON.stringify(tools);
      if (signature === listedSignature) return;
      listedSignature = signature;
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    } catch {
      // Try again next time.
    } finally {
      pollBusy = false;
    }
  }, POLL_MS);
  (polling as { unref?: () => void }).unref?.();
}

const errorResult = (text: string) => ({ content: [{ type: "text", text }], isError: true });

/** One `tools/call`: `bash` through /api/bash, anything else through the daemon's MCP aggregator. */
async function callTool(
  params: Record<string, unknown> | undefined,
  call: { abort: AbortController; callId?: string; cancelled: boolean },
): Promise<Record<string, unknown>> {
  const toolName = String(params?.name ?? "");
  const args = (params?.arguments ?? {}) as Record<string, unknown>;
  const signal = call.abort.signal;

  if (toolName !== "bash") {
    // One of the aggregated MCP servers' tools.
    if (!DAEMON_HTTP || !SESSION_ID) return errorResult(`Unknown tool: ${toolName}`);
    try {
      return await postDaemon("/api/mcp/call", { name: `${DAEMON_PREFIX}${toolName}`, arguments: args }, signal);
    } catch (err) {
      return errorResult(err instanceof Error ? err.message : String(err));
    }
  }

  if (!DAEMON_HTTP || !SESSION_ID) {
    return errorResult("teacode MCP bash server missing TEACODE_DAEMON_HTTP or TEACODE_SESSION_ID");
  }

  // Names the shell to the daemon, so a cancel can stop it.
  call.callId = crypto.randomUUID();
  const token = daemonToken();
  try {
    const res = await fetch(`${DAEMON_HTTP}/api/bash`, {
      // No idle limit: the call lasts as long as the command's wait (up to 30 min).
      timeout: false,
      signal,
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({
        sessionId: SESSION_ID,
        subagentId: SUBAGENT_ID,
        agentRole: AGENT_ROLE,
        callId: call.callId,
        command: String(args.command ?? ""),
        yield: parseYieldArg(args.yield),
        background: args.background === true,
        title: String(args.title ?? "Run bash command"),
      }),
    });
    const data = (await res.json()) as {
      outputForAgent?: string;
      isError?: boolean;
      error?: string;
      media?: Array<{
        kind: "image" | "video" | "audio";
        mimeType: string;
        base64: string;
        uri: string;
      }>;
    };
    if (!res.ok) return errorResult(data.error ?? `HTTP ${res.status}`);
    const content: Array<Record<string, unknown>> = [{ type: "text", text: data.outputForAgent ?? "" }];
    if (Array.isArray(data.media)) {
      for (const item of data.media) {
        if (item.kind === "image") {
          content.push({ type: "image", data: item.base64, mimeType: item.mimeType });
        } else if (item.kind === "audio") {
          content.push({ type: "audio", data: item.base64, mimeType: item.mimeType });
        } else if (item.kind === "video") {
          content.push({
            type: "resource",
            resource: { uri: item.uri, mimeType: item.mimeType, blob: item.base64 },
          });
        }
      }
    }
    return { content, isError: Boolean(data.isError) };
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }
}

async function handleRequest(req: JsonRpcReq): Promise<void> {
  const { id, method, params } = req;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: (params?.protocolVersion as string | undefined) ?? "2024-11-05",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "teacode", version: "0.1.0" },
      },
    });
    return;
  }

  if (method === "notifications/initialized" || method === "initialized") {
    startPolling();
    return;
  }

  if (method === "notifications/cancelled") {
    cancelCall(params?.requestId);
    return;
  }

  if (method === "tools/call" && id !== undefined && id !== null) {
    const key = String(id);
    const call = { abort: new AbortController(), callId: undefined as string | undefined, cancelled: false };
    inflight.set(key, call);
    const stopProgress = startProgress(params);
    try {
      const result = await callTool(params, call);
      // A cancelled call gets no reply (MCP's rule).
      if (!call.cancelled) send({ jsonrpc: "2.0", id, result });
    } finally {
      stopProgress();
      inflight.delete(key);
    }
    return;
  }

  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    const mcp = await fetchMcpTools();
    if (mcp.version >= 0) {
      listedVersion = mcp.version;
      listedSignature = JSON.stringify(mcp.tools);
    }
    startPolling();
    send({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          { name: "bash", description: BASH_TOOL_DESCRIPTION, inputSchema: BASH_TOOL_INPUT_SCHEMA },
          ...mcp.tools,
        ],
      },
    });
    return;
  }

  if (id !== undefined && id !== null) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

const decoder = new TextDecoder();
let buffer = "";

for await (const chunk of process.stdin) {
  buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
  let nl: number;
  while ((nl = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let req: JsonRpcReq;
    try {
      req = JSON.parse(line) as JsonRpcReq;
    } catch {
      continue; // Ignore malformed lines
    }
    // Concurrently: a long bash or MCP call mustn't hold up the others (replies carry their id).
    void handleRequest(req).catch(() => {});
  }
}
