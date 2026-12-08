import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { McpCallResult, McpServerStatus, McpToolInfo } from "@teacode/protocol";
import { DAEMON_VERSION } from "../mesh/device-identity.ts";
import { expandEnvVars, type McpServerDef } from "./mcp-config.ts";

export interface McpConnectionOptions {
  /** Status, error or tools changed. */
  onChange: () => void;
  /** Give up connecting after this long. Default 30 s. */
  connectTimeoutMs?: number;
  /** After a failure, wait this long before connecting again on use. Default 30 s. */
  retryAfterMs?: number;
  /** Default timeout of one tools/call. Default 10 min (progress notifications extend it). */
  callTimeoutMs?: number;
}

/** Keep this much of a stdio server's stderr, to explain a failure. */
const STDERR_TAIL_BYTES = 4096;

/**
 * One MCP server the daemon talks to. Connects on first use, caches
 * `tools/list` (refreshed on `notifications/tools/list_changed`), reconnects
 * on the next use after the server goes away, and kills its process on close.
 */
export class McpConnection {
  status: McpServerStatus = "idle";
  error: string | undefined;
  tools: McpToolInfo[] = [];
  /** What the server says it is (from `initialize`), about 100 characters; undefined when it says nothing. */
  description: string | undefined;

  private client: Client | null = null;
  private transport: Transport | null = null;
  private connecting: Promise<void> | null = null;
  /** Bumped on every (re)connect and close: late callbacks of an old connection are ignored. */
  private generation = 0;
  private stderrTail = "";
  private pid: number | null = null;
  private lastAttemptAt = 0;

  constructor(
    readonly def: McpServerDef,
    private readonly opts: McpConnectionOptions,
  ) {}

  /**
   * Connect if not connected yet. Never throws: the outcome is in
   * `status`/`error`. A server that failed is retried only after
   * `retryAfterMs` (default 30 s), unless `force`.
   */
  async ensureReady(force = false): Promise<void> {
    if (this.status === "ready" && this.client) return;
    if (
      !force &&
      !this.connecting &&
      this.status === "error" &&
      Date.now() - this.lastAttemptAt < (this.opts.retryAfterMs ?? 30_000)
    ) {
      return;
    }
    if (!this.connecting) {
      this.lastAttemptAt = Date.now();
      const gen = ++this.generation;
      const attempt: Promise<void> = this.connect(gen).finally(() => {
        if (this.connecting === attempt) this.connecting = null;
      });
      this.connecting = attempt;
    }
    await this.connecting;
  }

  private setStatus(status: McpServerStatus, error?: string): void {
    this.status = status;
    this.error = error;
    this.opts.onChange();
  }

  private async connect(gen: number): Promise<void> {
    this.setStatus("connecting");
    this.stderrTail = "";
    let transport: Transport;
    try {
      transport = this.makeTransport();
    } catch (err) {
      this.setStatus("error", errorMessage(err));
      return;
    }
    const client = new Client(
      { name: "teacode", version: DAEMON_VERSION },
      {
        capabilities: {},
        listChanged: {
          tools: {
            onChanged: (error, tools) => {
              if (this.generation !== gen) return;
              if (error) return;
              this.tools = (tools ?? []).map(toToolInfo);
              this.opts.onChange();
            },
          },
        },
      },
    );
    client.onclose = () => {
      if (this.generation !== gen) return;
      this.client = null;
      this.transport = null;
      this.pid = null;
      this.description = undefined;
      // Gone on its own: say why, and reconnect on the next use.
      this.tools = [];
      this.setStatus("error", this.exitReason("The server closed the connection"));
    };
    const timeoutMs = this.opts.connectTimeoutMs ?? 30_000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          await client.connect(transport);
          if (transport instanceof StdioClientTransport) this.pid = transport.pid;
          const listed = await listAllTools(client, timeoutMs);
          if (this.generation !== gen) return;
          this.tools = listed;
          this.description = describeServer(client.getServerVersion(), client.getInstructions(), this.def.name);
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
        }),
      ]);
      if (this.generation !== gen) {
        await closeQuietly(client, transport, this.pid);
        return;
      }
      this.client = client;
      this.transport = transport;
      this.setStatus("ready");
    } catch (err) {
      const pid = transport instanceof StdioClientTransport ? transport.pid : null;
      if (this.generation === gen) {
        this.generation++;
        this.client = null;
        this.transport = null;
        this.pid = null;
        this.tools = [];
        this.description = undefined;
        this.setStatus("error", this.exitReason(describeConnectError(err)));
      }
      await closeQuietly(client, transport, pid);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private makeTransport(): Transport {
    const def = this.def;
    if (def.transport === "stdio") {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        // The daemon's own callback settings are for teacode's agents only.
        if (typeof v === "string" && !k.startsWith("TEACODE_")) env[k] = v;
      }
      for (const [k, v] of Object.entries(def.env ?? {})) env[k] = expandEnvVars(v);
      // cross-spawn (inside the SDK) finds `npx.cmd` and friends on Windows.
      const transport = new StdioClientTransport({
        command: expandEnvVars(def.command ?? ""),
        args: (def.args ?? []).map((a) => expandEnvVars(a)),
        env,
        cwd: def.cwd,
        stderr: "pipe",
      });
      transport.stderr?.on("data", (chunk: Buffer | string) => {
        this.stderrTail = (this.stderrTail + chunk.toString()).slice(-STDERR_TAIL_BYTES);
      });
      return transport;
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(def.headers ?? {})) headers[k] = expandEnvVars(v);
    for (const [k, v] of Object.entries(def.envHeaders ?? {})) {
      const value = expandEnvVars(v);
      if (value.trim() && value.trim() !== "Bearer") headers[k] = value;
    }
    const url = new URL(expandEnvVars(def.url ?? ""));
    return def.transport === "sse"
      ? new SSEClientTransport(url, { requestInit: { headers } })
      : new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  }

  private exitReason(base: string): string {
    const tail = this.stderrTail.trim().split(/\r?\n/).slice(-6).join("\n").trim();
    return tail ? `${base}\n${tail}` : base;
  }

  /** Re-fetch the tool list (connecting first if needed). */
  async refreshTools(): Promise<void> {
    await this.ensureReady();
    if (!this.client) return;
    try {
      this.tools = await listAllTools(this.client, this.opts.connectTimeoutMs ?? 30_000);
      this.opts.onChange();
    } catch {
      // Keep the cached list; the next call shows any real problem.
    }
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs?: number): Promise<McpCallResult> {
    // A call is worth a fresh attempt even right after a failure.
    await this.ensureReady(true);
    const client = this.client;
    if (!client) throw new Error(`MCP server ${this.def.name} is not available: ${this.error ?? this.status}`);
    const result = (await client.callTool({ name, arguments: args }, undefined, {
      timeout: timeoutMs ?? this.opts.callTimeoutMs ?? 10 * 60_000,
      resetTimeoutOnProgress: true,
    })) as Record<string, unknown>;
    // Old servers answer with `toolResult` instead of `content`.
    const content = Array.isArray(result.content)
      ? (result.content as Array<Record<string, unknown>>)
      : "toolResult" in result
        ? [{ type: "text", text: typeof result.toolResult === "string" ? result.toolResult : JSON.stringify(result.toolResult) }]
        : [];
    return {
      content,
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      ...(result.isError ? { isError: true } : {}),
    };
  }

  /** Close and connect again. */
  async restart(): Promise<void> {
    await this.close("idle");
    await this.ensureReady(true);
  }

  /** Disconnect and stop the server process. `status` becomes `next` ("idle", or "disabled"). */
  async close(next: McpServerStatus = "idle"): Promise<void> {
    this.generation++;
    this.connecting = null;
    const { client, transport, pid } = this;
    this.client = null;
    this.transport = null;
    this.pid = null;
    this.tools = [];
    this.description = undefined;
    this.status = next;
    this.error = undefined;
    if (client || transport) await closeQuietly(client, transport, pid);
    this.opts.onChange();
  }

  /** For daemon exit: kill the process tree now, without waiting. */
  killNow(): void {
    this.generation++;
    if (this.pid) killTree(this.pid);
    this.pid = null;
    void this.client?.close().catch(() => {});
    this.client = null;
    this.transport = null;
  }
}

async function listAllTools(client: Client, timeoutMs: number): Promise<McpToolInfo[]> {
  if (!client.getServerCapabilities()?.tools) return [];
  const tools: McpToolInfo[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await client.listTools(cursor ? { cursor } : undefined, { timeout: timeoutMs });
    tools.push(...res.tools.map(toToolInfo));
    cursor = res.nextCursor;
    if (!cursor) break;
  }
  return tools;
}

/** Longest server description kept for the index (characters). */
export const MAX_SERVER_DESCRIPTION = 100;

/**
 * One short line saying what a server is, from its `initialize` result: the
 * serverInfo description, else the first sentence of its instructions, else
 * its title (unless that only repeats the name). Undefined when it says nothing.
 */
export function describeServer(
  info: { name?: string; title?: string; description?: string } | undefined,
  instructions: string | undefined,
  configName?: string,
): string | undefined {
  const fromDescription = shortSentence(info?.description);
  if (fromDescription) return fromDescription;
  const fromInstructions = shortSentence(instructions);
  if (fromInstructions) return fromInstructions;
  const title = info?.title?.replace(/\s+/g, " ").trim();
  const norm = (v: string | undefined) => (v ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (title && norm(title) !== norm(info?.name) && norm(title) !== norm(configName)) {
    return clip(title, MAX_SERVER_DESCRIPTION);
  }
  return undefined;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/** The first sentence of the first non-empty paragraph, markdown markers dropped, clipped. */
function shortSentence(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const paragraphs = text
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
    .filter((lines) => lines.length > 0);
  // A heading ("# Blender MCP") isn't a description: prefer the prose under it.
  const prose = paragraphs.map((lines) => lines.filter((l) => !l.startsWith("#"))).find((lines) => lines.length > 0);
  const para = (prose ?? paragraphs[0] ?? [])
    .join(" ")
    .replace(/^[\s#>*-]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!para) return undefined;
  const sentence = para.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? para;
  const line = sentence.replace(/[.!?]$/, "");
  return line ? clip(line, MAX_SERVER_DESCRIPTION) : undefined;
}

function toToolInfo(tool: { name: string; description?: string; inputSchema?: unknown }): McpToolInfo {
  return {
    name: tool.name,
    ...(tool.description ? { description: tool.description } : {}),
    ...(tool.inputSchema && typeof tool.inputSchema === "object"
      ? { inputSchema: tool.inputSchema as Record<string, unknown> }
      : {}),
  };
}

async function closeQuietly(client: Client | null, transport: Transport | null, pid: number | null): Promise<void> {
  // Ends stdin (most servers exit on that), then SIGTERM, then SIGKILL.
  const closing = (client ? client.close() : (transport?.close() ?? Promise.resolve())).catch(() => {});
  // On Windows a `.cmd` (npx and the like) runs under cmd.exe, and killing
  // that leaves node running: if it hasn't exited shortly, end the whole tree.
  if (pid && process.platform === "win32") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = await Promise.race([
      closing.then(() => true),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(false), 500))),
    ]);
    if (timer) clearTimeout(timer);
    if (!exited) killTree(pid);
  }
  await closing;
}

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    } else {
      process.kill(pid, "SIGTERM");
    }
  } catch {
    // Already exited.
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeConnectError(err: unknown): string {
  const msg = errorMessage(err);
  const name = err instanceof Error ? err.name : "";
  if (name === "UnauthorizedError" || /\b401\b|unauthori[sz]ed|invalid_token/i.test(msg)) {
    return `The server needs sign-in (OAuth), which teacode doesn't support yet. Add an Authorization header instead. (${msg})`;
  }
  if (/ENOENT|not found|is not recognized/i.test(msg)) return `Command not found: ${msg}`;
  return msg;
}
