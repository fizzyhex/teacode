#!/usr/bin/env bun
/**
 * Minimal stdio MCP server exposing teacode's `bash` tool to `agy acp`.
 * Routes execution to the running teacode daemon HTTP bridge so AGY gets the exact
 * same ShellManager environment (`teacode`/`tc` on PATH, yield/backgrounding,
 * TEACODE_SESSION_ID, TEACODE_PARENT_TOOL_ID, and first-class UI tool cards).
 */

export {};

interface JsonRpcReq {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

const DAEMON_HTTP = process.env.TEACODE_DAEMON_HTTP ?? "";
const DAEMON_TOKEN = process.env.TEACODE_DAEMON_TOKEN ?? "";
const SESSION_ID = process.env.TEACODE_SESSION_ID ?? "";
const SUBAGENT_ID = process.env.TEACODE_SUBAGENT_ID || undefined;
const AGENT_ROLE = process.env.TEACODE_AGENT_ROLE === "researcher" ? "researcher" : undefined;

function send(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRequest(req: JsonRpcReq): Promise<void> {
  const { id, method, params } = req;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: (params?.protocolVersion as string | undefined) ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "teacode", version: "0.1.0" },
      },
    });
    return;
  }

  if (method === "notifications/initialized" || method === "initialized") {
    return;
  }

  if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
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
                    "Maximum seconds you'll wait for this to finish - pick 0 to run it in the background.",
                },
                title: {
                  type: "string",
                  description: "Why? 2-12 words.",
                },
              },
              required: ["command", "yield", "title"],
            },
          },
        ],
      },
    });
    return;
  }

  if (method === "tools/call") {
    const toolName = String(params?.name ?? "");
    const args = (params?.arguments ?? {}) as Record<string, unknown>;

    if (toolName !== "bash") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: `Unknown tool: ${toolName}` }],
          isError: true,
        },
      });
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
    try {
      const req = JSON.parse(line) as JsonRpcReq;
      await handleRequest(req);
    } catch {
      // Ignore malformed lines
    }
  }
}
