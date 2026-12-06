import { spawn, type Subprocess } from "bun";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelInfo, UsageLimit } from "@teacode/protocol";
import { RESEARCHER_SYSTEM_PROMPT, STATIC_SYSTEM_PROMPT } from "../context/system-prompt.ts";
import { resolveCwd } from "../storage/paths.ts";
import { inferModelModalities } from "./modalities.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "./types.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_BASH_SERVER_PATH = resolve(__dirname, "../tools/mcp-bash-server.ts");
const TEACODE_AGY_AGENT_NAME = "teacode";
const TEACODE_AGY_RESEARCHER_AGENT_NAME = "teacode-researcher";

/**
 * Ensures the custom `teacode` AGY agent definition exists globally with all
 * built-in AGY tools disabled (`tools: []`), so AGY only uses our MCP `bash`
 * tool and never invokes default tools like `update_steps`.
 */
export function ensureTeacodeAgyAgent(): string {
  const agentDir = join(homedir(), ".gemini", "config", "agents", TEACODE_AGY_AGENT_NAME);
  mkdirSync(agentDir, { recursive: true });
  const agentFile = join(agentDir, "agent.md");
  const content = `---
name: ${TEACODE_AGY_AGENT_NAME}
description: TeaCode minimal bash-only agent with default tools disabled.
tools: []
mainAgent: true
subagent: false
---

${STATIC_SYSTEM_PROMPT}
`;
  writeFileSync(agentFile, content, "utf8");
  return agentFile;
}

/**
 * Ensures the custom `teacode-researcher` AGY agent definition exists globally
 * with only AGY's built-in `search_web` tool enabled (plus our MCP `bash` tool,
 * which provides `tc web_fetch` via donsetch / native fetch).
 */
export function ensureTeacodeResearcherAgyAgent(): string {
  const agentDir = join(homedir(), ".gemini", "config", "agents", TEACODE_AGY_RESEARCHER_AGENT_NAME);
  mkdirSync(agentDir, { recursive: true });
  const agentFile = join(agentDir, "agent.md");
  const content = `---
name: ${TEACODE_AGY_RESEARCHER_AGENT_NAME}
description: TeaCode web researcher agent with built-in web search enabled.
tools:
  - search_web
mainAgent: true
subagent: false
---

${RESEARCHER_SYSTEM_PROMPT}
`;
  writeFileSync(agentFile, content, "utf8");
  return agentFile;
}

function isTeacodeMcpBashTool(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "bash" ||
    lower === "teacode__bash" ||
    lower === "teacode:bash" ||
    lower === "teacode/bash" ||
    lower === "mcp_teacode_bash" ||
    lower.endsWith("__bash") ||
    lower.endsWith("/bash")
  );
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".tiff",
  ".tif",
  ".svg",
]);

function isImagePath(p: string): boolean {
  const lower = p.trim().toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTENSIONS.has(lower.slice(dot));
}

function isReadLikeTool(name: string, kind: string): boolean {
  const lower = `${name} ${kind}`.toLowerCase();
  return (
    lower.includes("read") ||
    lower.includes("view") ||
    lower.includes("image") ||
    lower.includes("open_file") ||
    lower.includes("inspect")
  );
}

interface JsonRpcMessage {
  jsonrpc?: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

/**
 * Official Agent Client Protocol (ACP) stdio client for Google Antigravity (`agy acp`).
 * Uses the sanctioned `agy acp` interface and extracts model catalog & usage limits.
 */
function inferAgyAgentAlias(modelId: string, name?: string): string {
  const lower = `${modelId} ${name ?? ""}`.toLowerCase();
  if (lower.includes("claude")) return "Claude";
  if (lower.includes("gemini")) return "Gemini";
  if (lower.includes("gpt") || lower.includes("o1") || lower.includes("o3") || lower.includes("o4")) {
    return "GPT";
  }
  return "Gemini";
}

export class AgyAcpClient {
  private proc: Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  private notificationHandlers = new Set<(method: string, params: Record<string, unknown>) => void>();
  private readLoopStarted = false;
  private initialized = false;
  private lastUsageLimits: UsageLimit[] = [];

  constructor(
    private readonly agyBinary = "agy",
    private readonly agentName = TEACODE_AGY_AGENT_NAME,
    private readonly ensureAgentFn: () => string = ensureTeacodeAgyAgent,
  ) {}

  async start(): Promise<void> {
    if (this.proc) return;
    this.ensureAgentFn();
    this.proc = spawn(
      [
        this.agyBinary,
        "acp",
        "--agent",
        this.agentName,
        "--include-default-customizations=false",
        "--dangerously-skip-permissions",
        "--process-per-session",
      ],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    this.startReadLoop();

    if (!this.initialized) {
      await this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "teacode", version: "0.1.0" },
      });
      this.initialized = true;
    }
  }

  private startReadLoop(): void {
    if (this.readLoopStarted || !this.proc) return;
    this.readLoopStarted = true;

    const reader = this.proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          let nl: number;
          while ((nl = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            try {
              const msg = JSON.parse(line) as JsonRpcMessage;
              this.handleMessage(msg);
            } catch {
              // Ignore non-JSON log lines
            }
          }
        }
      } catch {
        // Process exited
      } finally {
        for (const [, waiter] of this.pending) {
          waiter.reject(new Error("agy acp process closed"));
        }
        this.pending.clear();
        this.proc = null;
        this.initialized = false;
        this.readLoopStarted = false;
      }
    })();
  }

  private handleMessage(msg: JsonRpcMessage): void {
    // Response to a client -> server request
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const waiter = this.pending.get(Number(msg.id));
      if (!waiter) return;
      this.pending.delete(Number(msg.id));
      if (msg.error) {
        waiter.reject(new Error(`ACP error ${msg.error.code}: ${msg.error.message}`));
      } else {
        waiter.resolve(msg.result ?? {});
      }
      return;
    }

    // Incoming server -> client request (e.g. session/request_permission)
    if (msg.id !== undefined && msg.method) {
      this.handleServerRequest(msg.id, msg.method, msg.params ?? {});
      return;
    }

    if (msg.method && msg.params) {
      this.extractUsageLimits(msg.params);
      for (const handler of this.notificationHandlers) {
        handler(msg.method, msg.params);
      }
    }
  }

  private handleServerRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (!this.proc) return;
    if (method === "session/request_permission") {
      const options = Array.isArray(params.options)
        ? (params.options as Array<{ optionId?: string; kind?: string }>)
        : [];
      const chosen =
        options.find((o) => o.kind === "allow_once") ??
        options.find((o) => o.kind === "allow_always") ??
        options[0];
      const response = {
        jsonrpc: "2.0",
        id,
        result: {
          outcome: chosen?.optionId
            ? { outcome: "selected", optionId: chosen.optionId }
            : { outcome: "cancelled" },
        },
      };
      this.proc.stdin.write(JSON.stringify(response) + "\n");
      return;
    }

    // Respond with method-not-found for any unsupported server->client request so ACP never stalls
    const errResp = {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Unsupported client method: ${method}` },
    };
    this.proc.stdin.write(JSON.stringify(errResp) + "\n");
  }

  private extractUsageLimits(payload: Record<string, unknown>): void {
    const meta = (payload._meta ?? payload.meta ?? payload) as Record<string, unknown>;
    const rawLimits = (meta.usageLimits ?? meta.quotas ?? meta.limits) as unknown;
    if (!Array.isArray(rawLimits)) return;

    const parsed: UsageLimit[] = [];
    for (const item of rawLimits) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      parsed.push({
        label: String(obj.label ?? obj.model ?? obj.name ?? "Gemini"),
        used: typeof obj.used === "number" ? obj.used : undefined,
        limit: typeof obj.limit === "number" ? obj.limit : undefined,
        remainingPercent:
          typeof obj.remainingPercent === "number"
            ? obj.remainingPercent
            : typeof obj.remainingFraction === "number"
              ? Math.round(obj.remainingFraction * 100)
              : undefined,
        resetsAt: typeof obj.resetsAt === "string" ? obj.resetsAt : undefined,
      });
    }
    if (parsed.length > 0) {
      this.lastUsageLimits = parsed;
    }
  }

  getUsageLimits(): UsageLimit[] {
    return [...this.lastUsageLimits];
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    if (!this.proc) await this.start();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          this.extractUsageLimits(val);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.proc!.stdin.write(payload);
    });
  }

  onNotification(handler: (method: string, params: Record<string, unknown>) => void): () => void {
    this.notificationHandlers.add(handler);
    return () => this.notificationHandlers.delete(handler);
  }

  async probeModels(cwd = process.cwd()): Promise<{ models: ModelInfo[]; usageLimits: UsageLimit[] }> {
    await this.start();
    const res = await this.request("session/new", { cwd, mcpServers: [] }, 8_000);
    const modelsBlock = res.models as
      | { availableModels?: Array<{ modelId: string; name?: string; description?: string }> }
      | undefined;

    const detected: ModelInfo[] = [];
    if (modelsBlock?.availableModels && Array.isArray(modelsBlock.availableModels)) {
      for (const m of modelsBlock.availableModels) {
        const alias = inferAgyAgentAlias(m.modelId, m.name);
        detected.push({
          id: m.modelId,
          provider: "agy",
          transport: "agy-acp",
          displayName: m.name ?? m.modelId,
          agentAlias: alias,
          contextWindow: 1_000_000,
          supportsReasoning: true,
          defaultReasoning: "medium",
          supportsPromptCache: true,
          inputModalities: inferModelModalities({
            id: m.modelId,
            provider: "agy",
            transport: "agy-acp",
            agentAlias: alias,
          }),
          usageLimits: this.lastUsageLimits.length > 0 ? this.lastUsageLimits : undefined,
        });
      }
    }

    return { models: detected, usageLimits: this.getUsageLimits() };
  }

  stop(): void {
    if (this.proc) {
      this.proc.kill();
      this.proc = null;
      this.initialized = false;
      this.readLoopStarted = false;
    }
  }
}

/**
 * Streams turns through `agy acp` using the official Agent Client Protocol.
 * Reuses a persistent ACP session per teacode session key so full conversation
 * history and server-side prompt caching are preserved across turns.
 */
export class AgyAcpProviderAdapter implements ModelProviderAdapter {
  private readonly sessionMap = new Map<string, { acpSessionId: string; modelId: string }>();
  private daemonHttpUrl?: string;

  constructor(
    private readonly client: AgyAcpClient,
    private readonly researcherClient?: AgyAcpClient,
  ) {}

  setDaemonHttpUrl(url: string): void {
    this.daemonHttpUrl = url;
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const isResearcher = req.role === "researcher";
    const activeClient = isResearcher && this.researcherClient ? this.researcherClient : this.client;
    await activeClient.start();

    const key = `${req.sessionKey ?? "default"}:${isResearcher ? "researcher" : "default"}`;
    let existing = this.sessionMap.get(key);
    let isFreshAcpSession = false;

    if (!existing) {
      const mcpServers =
        this.daemonHttpUrl && req.sessionId
          ? [
              {
                name: "teacode",
                command: process.execPath || "bun",
                args: ["run", MCP_BASH_SERVER_PATH],
                env: [
                  { name: "TEACODE_DAEMON_HTTP", value: this.daemonHttpUrl },
                  { name: "TEACODE_SESSION_ID", value: req.sessionId },
                  ...(req.subagentId
                    ? [{ name: "TEACODE_SUBAGENT_ID", value: req.subagentId }]
                    : []),
                  ...(isResearcher
                    ? [{ name: "TEACODE_AGENT_ROLE", value: "researcher" }]
                    : []),
                ],
              },
            ]
          : [];

      const sessionRes = await activeClient.request("session/new", {
        cwd: resolveCwd(req.cwd),
        mcpServers,
      });
      const acpSessionId = String(sessionRes.sessionId ?? "");
      existing = { acpSessionId, modelId: "" };
      if (acpSessionId) {
        this.sessionMap.set(key, existing);
      }
      isFreshAcpSession = true;
    }

    const acpSessionId = existing.acpSessionId;

    if (acpSessionId && req.model.id && existing.modelId !== req.model.id) {
      await activeClient
        .request("session/set_model", { sessionId: acpSessionId, modelId: req.model.id }, 5_000)
        .then(() => {
          if (existing) existing.modelId = req.model.id;
        })
        .catch(() => {
          // Some ACP servers set model via configOptions or default
        });
    }

    // If this is a fresh ACP session with prior teacode history (e.g. after daemon restart),
    // seed the conversation transcript so zero context is lost. Otherwise, send the latest
    // user/note turn (which already includes any queued <note> entries).
    let promptText = "";
    if (isFreshAcpSession && req.messages.length > 1) {
      const prior = req.messages
        .slice(0, -1)
        .map((m) => {
          if (m.role === "user") return `[User]\n${m.content}`;
          if (m.role === "assistant") return `[Assistant]\n${m.content}`;
          return `[Tool:${m.toolName}]\n${m.content}`;
        })
        .join("\n\n");
      const last = req.messages[req.messages.length - 1];
      const latestText = last && last.role === "user" ? last.content : "";
      promptText = `<prior_conversation>\n${prior}\n</prior_conversation>\n\n${latestText}`;
    } else {
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
      promptText = lastUser && lastUser.role === "user" ? lastUser.content : "";
    }

    const queue: StreamChunk[] = [];
    let notify: (() => void) | null = null;
    let finished = false;

    const push = (chunk: StreamChunk) => {
      queue.push(chunk);
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const unsub = activeClient.onNotification((method, params) => {
      if (method !== "session/update") return;
      if (params.sessionId && params.sessionId !== acpSessionId) return;
      const update = (params.update ?? params) as Record<string, unknown>;
      const kind = String(update.sessionUpdate ?? update.type ?? "");

      if (kind === "agent_message_chunk") {
        const content = update.content as { text?: string } | undefined;
        if (content?.text) push({ type: "text_delta", delta: content.text });
      } else if (kind === "agent_thought_chunk") {
        const content = update.content as { text?: string } | undefined;
        if (content?.text) push({ type: "thinking_delta", delta: content.text });
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        const toolCallId = String(update.toolCallId ?? "");
        if (!toolCallId) return;
        const name = String(update.name ?? update.kind ?? "tool");
        if (isTeacodeMcpBashTool(name)) {
          // ShellManager already emits live ToolRunInfo events for our MCP `bash` tool
          return;
        }
        const args = (update.args ?? update.rawInput ?? {}) as Record<string, unknown>;
        const rawTitle =
          (typeof args.toolSummary === "string" && args.toolSummary.trim()) ||
          (typeof update.title === "string" && update.title.trim()) ||
          (typeof args.CommandLine === "string" && args.CommandLine.trim()) ||
          (typeof args.Path === "string" && args.Path.trim()) ||
          name;
        const firstLineTitle = rawTitle.split(/\r?\n/)[0]?.trim() || name;
        const title = firstLineTitle.length > 90 ? `${firstLineTitle.slice(0, 88)}…` : firstLineTitle;

        const candidatePath =
          (typeof args.Path === "string" && args.Path.trim()) ||
          (typeof args.path === "string" && args.path.trim()) ||
          (typeof args.file_path === "string" && args.file_path.trim()) ||
          (typeof args.filePath === "string" && args.filePath.trim()) ||
          (typeof args.AbsolutePath === "string" && args.AbsolutePath.trim()) ||
          (typeof args.absolutePath === "string" && args.absolutePath.trim()) ||
          (Array.isArray(update.locations) &&
          typeof (update.locations[0] as { path?: unknown } | undefined)?.path === "string"
            ? String((update.locations[0] as { path: string }).path).trim()
            : undefined);

        const command =
          typeof args.CommandLine === "string"
            ? args.CommandLine
            : candidatePath;

        let imagePath: string | undefined;
        let imageData: { base64: string; mimeType: string } | undefined;

        if (candidatePath && isImagePath(candidatePath) && isReadLikeTool(name, String(update.kind ?? ""))) {
          imagePath = isAbsolute(candidatePath)
            ? candidatePath
            : resolve(resolveCwd(req.cwd), candidatePath);
        }

        const rawStatus = String(update.status ?? "in_progress").toLowerCase();
        const status: "running" | "completed" | "failed" =
          rawStatus === "completed"
            ? "completed"
            : rawStatus === "failed" || rawStatus === "error" || rawStatus === "cancelled"
              ? "failed"
              : "running";

        let output: string | undefined;
        let exitCode: number | null | undefined;
        const rawOutput = update.rawOutput as Record<string, unknown> | string | undefined;
        if (typeof rawOutput === "string") {
          output = rawOutput;
        } else if (rawOutput && typeof rawOutput === "object") {
          if (typeof rawOutput.output === "string") {
            output = rawOutput.output;
          }
          if (typeof rawOutput.exit_code === "number") {
            exitCode = rawOutput.exit_code;
          } else if (typeof rawOutput.exitCode === "number") {
            exitCode = rawOutput.exitCode;
          }
        }
        if (Array.isArray(update.content)) {
          const texts: string[] = [];
          for (const item of update.content as Array<{
            type?: string;
            text?: string;
            data?: string;
            mimeType?: string;
            uri?: string;
            content?: { type?: string; text?: string; data?: string; mimeType?: string };
          }>) {
            const inner = item?.content ?? item;
            if (inner?.type === "image" && typeof inner.data === "string" && !imageData) {
              imageData = {
                base64: inner.data,
                mimeType: typeof inner.mimeType === "string" ? inner.mimeType : "image/png",
              };
            } else if (typeof item?.uri === "string" && item.uri.startsWith("file://") && !imagePath) {
              try {
                const parsed = decodeURIComponent(new URL(item.uri).pathname);
                const normalized =
                  process.platform === "win32" && /^\/[a-zA-Z]:/.test(parsed)
                    ? parsed.slice(1)
                    : parsed;
                if (isImagePath(normalized)) imagePath = normalized;
              } catch {
                // ignore malformed URI
              }
            }
            if (!output) {
              if (typeof item?.content?.text === "string") texts.push(item.content.text);
              else if (typeof item?.text === "string") texts.push(item.text);
            }
          }
          if (!output && texts.length > 0) output = texts.join("\n");
        }

        push({
          type: "external_tool_update",
          id: toolCallId,
          name,
          title,
          status,
          command,
          imagePath,
          imageData,
          output,
          exitCode,
        });
      }
    });

    const onAbort = () => {
      if (acpSessionId) {
        void activeClient.request("session/cancel", { sessionId: acpSessionId }, 3_000).catch(() => {});
      }
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });

    const promptPromise = activeClient
      .request(
        "session/prompt",
        {
          sessionId: acpSessionId,
          prompt: [{ type: "text", text: promptText }],
        },
        300_000,
      )
      .then((res) => {
        const usage = (res.usage ?? {}) as Record<string, number>;
        const inputTokens = usage.inputTokens ?? 0;
        const outputTokens = usage.outputTokens ?? 0;
        const cacheReadTokens = usage.cachedReadTokens ?? usage.cacheReadTokens ?? 0;
        const cacheWriteTokens = usage.cachedWriteTokens ?? usage.cacheWriteTokens ?? 0;
        const totalIn = inputTokens + cacheReadTokens;
        push({
          type: "usage",
          cacheStats: {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            cacheHitRate: totalIn > 0 ? cacheReadTokens / totalIn : 0,
          },
          usageLimits: activeClient.getUsageLimits(),
        });
        push({ type: "done", stopReason: String(res.stopReason ?? "end_turn") });
      })
      .catch((err: unknown) => {
        push({ type: "error", message: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        finished = true;
        unsub();
        req.signal?.removeEventListener("abort", onAbort);
        if (notify) {
          const fn = notify;
          notify = null;
          fn();
        }
      });

    while (!finished || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((r) => {
          notify = r;
        });
      }
      while (queue.length > 0) {
        yield queue.shift()!;
      }
    }

    await promptPromise;
  }
}
