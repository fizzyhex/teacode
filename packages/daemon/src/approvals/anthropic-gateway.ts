import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import type { CanonicalMessage, StreamChunk, StreamRequest } from "../models/types.ts";

/**
 * An Anthropic Messages API endpoint in the daemon, so Claude Code can use
 * any model teacode knows (Ollama, Strata, any `/v1` server, another API) as
 * its auto-mode classifier (`CLAUDE_CODE_AUTO_MODE_MODEL`) through
 * `ANTHROPIC_BASE_URL`, set per spawned Claude process only.
 *
 * Requests for a model registered here are answered by teacode's own model
 * call (text only, which is all the classifier uses: no tools, XML verdicts).
 * Everything else passes through, byte for byte with Claude's own auth
 * headers, to the Anthropic endpoint Claude would have used, so the main
 * agent's calls are unchanged.
 *
 * Reachable only on the daemon's main (loopback) listener, under a secret
 * path made at start.
 */
export class AnthropicGateway {
  readonly secret = randomBytes(18).toString("hex");
  private daemonUrl: string | null = null;
  private readonly aliases = new Map<string, ModelInfo>();

  constructor(
    private readonly deps: {
      stream: (req: StreamRequest) => AsyncIterable<StreamChunk>;
      /** Where pass-through requests go (default: the user's own ANTHROPIC_BASE_URL, else api.anthropic.com). */
      upstream?: () => string;
      fetch?: typeof fetch;
    },
  ) {}

  setDaemonUrl(url: string): void {
    this.daemonUrl = url.replace(/\/+$/, "");
  }

  /** The base URL Claude gets as ANTHROPIC_BASE_URL; null before the daemon listens. */
  baseUrl(): string | null {
    return this.daemonUrl ? `${this.daemonUrl}/anthropic/${this.secret}` : null;
  }

  /** The id Claude asks for to reach `model` (stable per model). */
  register(model: ModelInfo): string {
    const alias = `teacode-${`${model.provider}-${model.id}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`;
    this.aliases.set(alias, model);
    return alias;
  }

  /** `/anthropic/<secret>/...`: null when the path isn't the gateway's. */
  async handle(req: Request, pathname: string, search: string): Promise<Response | null> {
    const prefix = `/anthropic/${this.secret}`;
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return null;
    const rest = pathname.slice(prefix.length) || "/";
    const bodyText = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
    if (req.method === "POST" && rest === "/v1/messages") {
      let body: Record<string, unknown> | null = null;
      try {
        body = JSON.parse(bodyText) as Record<string, unknown>;
      } catch {
        body = null;
      }
      const model = body && typeof body.model === "string" ? this.aliases.get(body.model) : undefined;
      if (body && model) return this.serve(body, model, req.signal);
    }
    return this.passThrough(req, rest + search, bodyText);
  }

  private async passThrough(req: Request, path: string, body: string): Promise<Response> {
    const upstream = (this.deps.upstream ?? defaultUpstream)().replace(/\/+$/, "");
    const headers = new Headers(req.headers);
    for (const h of ["host", "content-length", "connection", "accept-encoding"]) headers.delete(h);
    const res = await (this.deps.fetch ?? fetch)(`${upstream}${path}`, {
      method: req.method,
      headers,
      ...(body ? { body } : {}),
      signal: req.signal,
    });
    const out = new Headers(res.headers);
    out.delete("content-encoding");
    out.delete("content-length");
    return new Response(res.body, { status: res.status, headers: out });
  }

  private async serve(body: Record<string, unknown>, model: ModelInfo, signal: AbortSignal): Promise<Response> {
    const systemPrompt = textOf(body.system);
    const messages: CanonicalMessage[] = [];
    for (const m of Array.isArray(body.messages) ? (body.messages as Array<{ role?: string; content?: unknown }>) : []) {
      const content = textOf(m.content);
      if (m.role === "assistant") messages.push({ role: "assistant", content });
      else messages.push({ role: "user", content });
    }
    const stops = Array.isArray(body.stop_sequences) ? (body.stop_sequences as unknown[]).filter((s): s is string => typeof s === "string") : [];
    let text = "";
    let stopSequence: string | null = null;
    try {
      for await (const chunk of this.deps.stream({
        model,
        systemPrompt,
        messages,
        tools: [],
        reasoning: "none",
        signal,
        sessionKey: "teacode-anthropic-gateway",
      })) {
        if (chunk.type === "text_delta") text += chunk.delta;
        else if (chunk.type === "error") return anthropicError(502, chunk.message);
        const hit = stops.map((s) => ({ s, i: text.indexOf(s) })).filter((x) => x.i >= 0).sort((a, b) => a.i - b.i)[0];
        if (hit) {
          text = text.slice(0, hit.i);
          stopSequence = hit.s;
          break;
        }
      }
    } catch (err) {
      return anthropicError(502, err instanceof Error ? err.message : String(err));
    }
    // Reasoning models may think aloud first; the verdict follows.
    text = text.replace(/<think>[\s\S]*?<\/think>\s*/gi, "");
    const id = `msg_teacode_${randomBytes(8).toString("hex")}`;
    const usage = { input_tokens: Math.ceil((systemPrompt.length + messages.reduce((n, m) => n + m.content.length, 0)) / 4), output_tokens: Math.ceil(text.length / 4) };
    const message = {
      id,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [{ type: "text", text }],
      stop_reason: stopSequence ? "stop_sequence" : "end_turn",
      stop_sequence: stopSequence,
      usage,
    };
    if (body.stream !== true) return Response.json(message);
    const events: Array<[string, unknown]> = [
      ["message_start", { type: "message_start", message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: message.stop_reason, stop_sequence: stopSequence }, usage: { output_tokens: usage.output_tokens } }],
      ["message_stop", { type: "message_stop" }],
    ];
    const sse = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("");
    return new Response(sse, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  }
}

/** Text of a system prompt or message content: a string, or the text of its blocks (tool results included). */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b: { type?: string; text?: unknown; content?: unknown }) => {
      if (typeof b?.text === "string") return b.text;
      if (b?.type === "tool_result") return textOf(b.content);
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function anthropicError(status: number, message: string): Response {
  return Response.json({ type: "error", error: { type: "api_error", message } }, { status });
}

/**
 * The Anthropic endpoint Claude would use without teacode: the daemon's own
 * ANTHROPIC_BASE_URL, else the one in the user's Claude settings (read only),
 * else the API.
 */
export function defaultUpstream(): string {
  const fromEnv = process.env.ANTHROPIC_BASE_URL?.trim();
  if (fromEnv) return fromEnv;
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as { env?: Record<string, unknown> };
    const url = settings.env?.ANTHROPIC_BASE_URL;
    if (typeof url === "string" && url.trim()) return url.trim();
  } catch {
    // No user settings: the API.
  }
  return "https://api.anthropic.com";
}
