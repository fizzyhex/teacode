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

export {};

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
const SESSION_ID = process.env.TEACODE_SESSION_ID ?? "";
const SUBAGENT_ID = process.env.TEACODE_SUBAGENT_ID || undefined;
const AGENT_ROLE = process.env.TEACODE_AGENT_ROLE === "researcher" ? "researcher" : undefined;
/** How often to ask the daemon whether MCP servers or toggles changed. */
const POLL_MS = Number(process.env.TEACODE_MCP_POLL_MS) || 2000;
/** The daemon's names start with this; vendors add their own `mcp__teacode__`. */
const DAEMON_PREFIX = "mcp__";

function send(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function postDaemon(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${DAEMON_HTTP}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(DAEMON_TOKEN ? { authorization: `Bearer ${DAEMON_TOKEN}` } : {}),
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
          {
            name: "bash",
            description:
              "Run a bash command (or chained commands). The `teacode` (alias `tc`) CLI is on PATH; run `tc --help` for file/session tools.",
            inputSchema: {
              type: "object",
              properties: {
                command: {
                  type: "string",
                  description: "The bash command (or chained commands) to run.",
                },
                yield: {
                  type: "number",
                  description:
                    "Seconds to wait for it to finish; 0 waits until it does. If it is still running when they run out, it carries on in the background and the result says so.",
                },
                background: {
                  type: "boolean",
                  description: "true to start it in the background straight away; you'll be notified when it finishes.",
                },
                title: {
                  type: "string",
                  description: "Why? 2-12 words.",
                },
              },
              required: ["command", "yield", "title"],
            },
          },
          ...mcp.tools,
        ],
      },
    });
    return;
  }

  if (method === "tools/call") {
    const toolName = String(params?.name ?? "");
    const args = (params?.arguments ?? {}) as Record<string, unknown>;

    if (toolName !== "bash") {
      // One of the aggregated MCP servers' tools.
      let result: Record<string, unknown>;
      if (!DAEMON_HTTP || !SESSION_ID) {
        result = { content: [{ type: "text", text: `Unknown tool: ${toolName}` }], isError: true };
      } else {
        try {
          result = await postDaemon("/api/mcp/call", { name: `${DAEMON_PREFIX}${toolName}`, arguments: args });
        } catch (err) {
          result = { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
        }
      }
      send({ jsonrpc: "2.0", id, result });
      return;
    }

    if (!DAEMON_HTTP || !SESSION_ID) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: "teacode MCP bash server missing TEACODE_DAEMON_HTTP or TEACODE_SESSION_ID" }],
          isError: true,
        },
      });
      return;
    }

    try {
      const res = await fetch(`${DAEMON_HTTP}/api/bash`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(DAEMON_TOKEN ? { authorization: `Bearer ${DAEMON_TOKEN}` } : {}),
        },
        body: JSON.stringify({
          sessionId: SESSION_ID,
          subagentId: SUBAGENT_ID,
          agentRole: AGENT_ROLE,
          command: String(args.command ?? ""),
          yield: Number(args.yield ?? 10),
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
      if (!res.ok) {
        send({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: data.error ?? `HTTP ${res.status}` }],
            isError: true,
          },
        });
        return;
      }
      const content: Array<Record<string, unknown>> = [
        { type: "text", text: data.outputForAgent ?? "" },
      ];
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
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content,
          isError: Boolean(data.isError),
        },
      });
    } catch (err) {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        },
      });
    }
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
