// Runtime values come from the `models` subpath, not the package root: `bun build --compile`
// wraps models.js in a lazy init (it is also reached through pi-ai's dynamic provider
// imports) and the root's `export *` never runs that init, so module state such as
// telemetry's instrumentCache stayed undefined in the compiled daemon.
import { createModels, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import {
  type Api,
  type AssistantMessage,
  type Context,
  type ImageContent,
  type Message,
  type Model,
  type MutableModels,
  type TextContent,
  type ThinkingLevel,
  type Tool,
} from "@earendil-works/pi-ai";
import type { ModelInfo, ReasoningLevel } from "@teacode/protocol";
import { withPlainUserTurn } from "../context/context-overflow.ts";
import { prepareImageForModel } from "./image-prep.ts";
import { inferModelModalities } from "./modalities.ts";
import type { CanonicalMessage, ModelProviderAdapter, StreamChunk, StreamRequest } from "./types.ts";


function inferAgentAlias(provider: string, modelId: string): string {
  const lower = `${provider}/${modelId}`.toLowerCase();
  if (lower.includes("claude") || provider === "anthropic") return "Claude";
  if (lower.includes("gemini") || provider === "google" || provider === "google-vertex") return "Gemini";
  if (lower.includes("gpt") || lower.includes("o1") || lower.includes("o3") || lower.includes("o4") || provider === "openai" || provider === "openai-codex") {
    return "GPT";
  }
  if (lower.includes("deepseek")) return "DeepSeek";
  if (lower.includes("mistral")) return "Mistral";
  if (lower.includes("grok") || provider === "xai") return "Grok";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

function toPiThinkingLevel(level: ReasoningLevel): ThinkingLevel | undefined {
  if (level === "none") return undefined;
  return level as ThinkingLevel;
}

async function toPiMessages(messages: CanonicalMessage[], model: Model<Api>): Promise<Message[]> {
  const out: Message[] = [];
  const now = Date.now();
  const supportsImage = !model.input || model.input.includes("image");

  for (const msg of messages) {
    if (msg.role === "user") {
      out.push({
        role: "user",
        content: msg.content,
        timestamp: now,
      });
    } else if (msg.role === "assistant") {
      const content: AssistantMessage["content"] = [];
      if (msg.thinking) {
        content.push({ type: "thinking", thinking: msg.thinking });
      }
      if (msg.content) {
        content.push({ type: "text", text: msg.content });
      }
      if (msg.toolCalls) {
        for (const tc of msg.toolCalls) {
          content.push({
            type: "toolCall",
            id: tc.id,
            name: tc.name,
            arguments: tc.arguments as Record<string, never>,
          });
        }
      }
      out.push({
        role: "assistant",
        content,
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: msg.toolCalls && msg.toolCalls.length > 0 ? "toolUse" : "stop",
        timestamp: now,
      });
    } else if (msg.role === "toolResult") {
      const blocks: (TextContent | ImageContent)[] = [{ type: "text", text: msg.content }];
      if (msg.media && msg.media.length > 0 && supportsImage) {
        for (const m of msg.media) {
          if (m.kind !== "image") continue;
          // Downscaled when needed: providers reject huge photos (e.g. Anthropic over 8000 px / 5 MB).
          // Null when the file is gone or unusable; the text result stays intact.
          const prepared = await prepareImageForModel(m.path, m.mimeType);
          if (prepared) {
            blocks.push({
              type: "image",
              data: Buffer.from(prepared.bytes).toString("base64"),
              mimeType: prepared.mimeType,
            });
          }
        }
      }
      out.push({
        role: "toolResult",
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: blocks,
        isError: Boolean(msg.isError),
        timestamp: now,
      });
    }
  }

  return out;
}

/** Adjusts a provider request body just before it is sent (see `PiAiProviderAdapter.addPayloadHook`). */
export type PayloadHook = (model: Model<Api>, payload: unknown) => unknown;

export class PiAiProviderAdapter implements ModelProviderAdapter {
  readonly models: MutableModels;
  private readonly payloadHooks = new Set<PayloadHook>();

  constructor(models?: MutableModels) {
    this.models = models ?? createModels();
  }

  /** Run `hook` on every request body this adapter sends (idempotent per hook). */
  addPayloadHook(hook: PayloadHook): void {
    this.payloadHooks.add(hook);
  }

  async detectAvailableModels(): Promise<ModelInfo[]> {
    const available = await this.models.getAvailable();
    const order: ReasoningLevel[] = ["none", "low", "medium", "high", "xhigh"];
    return available.map((m) => {
      const supported = getSupportedThinkingLevels(m);
      const mapped = new Set<ReasoningLevel>();
      if (supported.length > 0) {
        mapped.add("none");
        for (const lvl of supported) {
          if (lvl === "minimal") {
            mapped.add("low");
          } else if (lvl === "low" || lvl === "medium" || lvl === "high" || lvl === "xhigh") {
            mapped.add(lvl);
          }
        }
      }
      // Only "off" (no real level) means the model doesn't reason.
      const supportedReasoningLevels = mapped.size > 1 ? order.filter((lvl) => mapped.has(lvl)) : [];
      const supportsReasoning = supportedReasoningLevels.length > 0;
      const defaultReasoning: ReasoningLevel = !supportsReasoning
        ? "none"
        : supportedReasoningLevels.includes("medium")
          ? "medium"
          : (supportedReasoningLevels.find((l) => l !== "none") ?? "none");
      return {
        id: m.id,
        provider: String(m.provider),
        transport: "pi-ai" as const,
        displayName: m.name || m.id,
        agentAlias: inferAgentAlias(String(m.provider), m.id),
        contextWindow: m.contextWindow ?? 128_000,
        maxOutputTokens: m.maxTokens,
        supportsReasoning,
        defaultReasoning,
        supportedReasoningLevels,
        supportsPromptCache: true,
        inputModalities: inferModelModalities({
          id: m.id,
          provider: String(m.provider),
          transport: "pi-ai",
          agentAlias: inferAgentAlias(String(m.provider), m.id),
          piInput: m.input,
        }),
      };
    });
  }

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const piModel = this.models.getModel(req.model.provider, req.model.id);
    if (!piModel) {
      yield {
        type: "error",
        message: `Model ${req.model.provider}/${req.model.id} not found in pi-ai registry`,
      };
      return;
    }

    const piTools: Tool[] = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    const context: Context = {
      systemPrompt: req.systemPrompt,
      messages: await toPiMessages(withPlainUserTurn(req.messages), piModel),
      tools: piTools,
    };

    const researchPayload =
      req.role === "researcher" &&
      (req.researchBackend === "pi-native-anthropic" || req.researchBackend === "pi-native-openai")
        ? (payload: unknown) => {
            if (!payload || typeof payload !== "object") return payload;
            const obj = payload as Record<string, unknown>;
            const existingTools = Array.isArray(obj.tools) ? [...obj.tools] : [];
            if (req.researchBackend === "pi-native-anthropic") {
              const hasSearch = existingTools.some(
                (t) =>
                  t &&
                  typeof t === "object" &&
                  String((t as Record<string, unknown>).type ?? "").startsWith("web_search"),
              );
              if (!hasSearch) {
                existingTools.push({
                  type: "web_search_20250305",
                  name: "web_search",
                  max_uses: 5,
                });
              }
            } else if (req.researchBackend === "pi-native-openai") {
              const hasSearch = existingTools.some(
                (t) =>
                  t &&
                  typeof t === "object" &&
                  String((t as Record<string, unknown>).type ?? "").startsWith("web_search"),
              );
              if (!hasSearch) {
                existingTools.push({ type: "web_search_preview" });
              }
            }
            return { ...obj, tools: existingTools };
          }
        : undefined;
    const hooks = [...this.payloadHooks];
    const onPayload =
      researchPayload || hooks.length > 0
        ? (payload: unknown) => {
            let out = researchPayload ? researchPayload(payload) : payload;
            for (const hook of hooks) out = hook(piModel, out);
            return out;
          }
        : undefined;

    const eventStream = this.models.streamSimple(piModel, context, {
      reasoning: toPiThinkingLevel(req.reasoning),
      cacheRetention: "long",
      signal: req.signal,
      ...(onPayload ? { onPayload } : {}),
    });

    const activeToolCalls = new Map<number, { id: string; name: string }>();

    for await (const ev of eventStream) {
      if (ev.type === "thinking_delta") {
        yield { type: "thinking_delta", delta: ev.delta };
      } else if (ev.type === "text_delta") {
        yield { type: "text_delta", delta: ev.delta };
      } else if (ev.type === "toolcall_start") {
        const block = ev.partial.content[ev.contentIndex];
        if (block && block.type === "toolCall") {
          activeToolCalls.set(ev.contentIndex, { id: block.id, name: block.name });
          yield { type: "tool_call_start", id: block.id, name: block.name };
        }
      } else if (ev.type === "toolcall_delta") {
        const info = activeToolCalls.get(ev.contentIndex);
        if (info) {
          yield {
            type: "tool_call_delta",
            id: info.id,
            name: info.name,
            partialArgs: ev.delta,
          };
        }
      } else if (ev.type === "toolcall_end") {
        yield {
          type: "tool_call_done",
          id: ev.toolCall.id,
          name: ev.toolCall.name,
          arguments: (ev.toolCall.arguments ?? {}) as Record<string, unknown>,
        };
      } else if (ev.type === "done") {
        const usage = ev.message.usage;
        const inputTokens = usage.input ?? 0;
        const outputTokens = usage.output ?? 0;
        const cacheReadTokens = usage.cacheRead ?? 0;
        const cacheWriteTokens = usage.cacheWrite ?? 0;
        const totalIn = inputTokens + cacheReadTokens;
        yield {
          type: "usage",
          cacheStats: {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            cacheHitRate: totalIn > 0 ? cacheReadTokens / totalIn : 0,
          },
        };
        yield { type: "done", stopReason: ev.reason };
      } else if (ev.type === "error") {
        yield {
          type: "error",
          message: ev.error.errorMessage ?? `Stream terminated with ${ev.reason}`,
        };
      }
    }
  }
}
