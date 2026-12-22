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
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { AdapterScales, ModelInfo, ReasoningLevel, ServerTimings } from "@teacode/protocol";
import { withPlainUserTurn } from "../context/context-overflow.ts";
import { prepareImageForModel } from "./image-prep.ts";
import { inferModelModalities } from "./modalities.ts";
import { OLLAMA_CHAT_API } from "./ollama-chat.ts";
import { fitReply, type ReplyFit } from "./reply-sizing.ts";
import { parseServerTimings } from "./server-timings.ts";
import type {
  CanonicalMessage,
  MeasuredUsage,
  ModelProviderAdapter,
  SignedThinking,
  StreamChunk,
  StreamRequest,
  ThinkingReplay,
} from "./types.ts";

type ThinkingContent = Extract<AssistantMessage["content"][number], { type: "thinking" }>;

/**
 * A finished reply's thinking blocks, when the provider signed them (or sent
 * redacted_thinking): all of them, in order, so they can go back unchanged.
 * None when no block has a signature (other providers, an empty signature).
 */
export function signedThinkingOf(content: AssistantMessage["content"]): SignedThinking[] {
  const blocks = content.filter((b): b is ThinkingContent => b.type === "thinking");
  if (!blocks.some((b) => b.redacted || (b.thinkingSignature && b.thinkingSignature.trim().length > 0))) return [];
  return blocks.map((b) =>
    b.redacted ? { signature: b.thinkingSignature ?? "", redacted: true } : { thinking: b.thinking, signature: b.thinkingSignature ?? "" },
  );
}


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

/**
 * Which earlier thinking pi-ai sends back to `model` (pi-ai 1.8, api/*.js
 * `convertMessages`), as teacode hands it over (`toPiMessages`):
 *  - Anthropic Messages, and Claude on Bedrock: only signed blocks ("signed").
 *    teacode keeps the signature (and redacted_thinking's data) and resends
 *    them unchanged, as Claude Code does; thinking without one (older logs, a
 *    stopped stream) is dropped, not sent as text: the API verifies
 *    signatures, and readable thinking sent as text reads as part of the reply.
 *    Anthropic-compatible servers marked `allowEmptySignature` take it unsigned.
 *  - Bedrock with `supportsReasoningReplay` off: none.
 *  - OpenAI Responses (and Azure, Codex): none, a reasoning item needs its
 *    encrypted payload;
 *  - chat completions (`/v1` servers, OpenRouter, DeepSeek...): none, as there
 *    is no reasoning field to replay it in, unless the model is marked
 *    `requiresThinkingAsText`;
 *  - Google, Mistral, Ollama's /api/chat, other Bedrock models and the rest:
 *    all of it, as thinking.
 */
export function replaysThinking(model: Pick<Model<Api>, "api" | "compat"> & Partial<Pick<Model<Api>, "id" | "name">>): ThinkingReplay {
  const compat = model.compat as
    | { requiresThinkingAsText?: boolean; supportsReasoningReplay?: boolean; allowEmptySignature?: boolean }
    | undefined;
  switch (model.api) {
    case "openai-responses":
    case "azure-openai-responses":
    case "openai-codex-responses":
      return false;
    case "openai-completions":
      return compat?.requiresThinkingAsText === true;
    case "anthropic-messages":
      return compat?.allowEmptySignature === true ? true : "signed";
    case "bedrock-converse-stream":
      if (compat?.supportsReasoningReplay === false) return false;
      // pi-ai sends a signature (and needs one) only for Anthropic's models there.
      return /claude|anthropic/i.test(`${model.id ?? ""} ${model.name ?? ""}`) ? "signed" : true;
    default:
      return true;
  }
}

/** The provider part of a `provider/id` model name. */
function providerOf(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : undefined;
}

/**
 * The thinking blocks of an earlier reply to send to `model`, per `replay`:
 * the signed blocks when the reply came from the same provider (the same
 * account: the API drops a block another of its models can't read, without
 * error or cost, so a switch between Claude models keeps them, as Anthropic
 * advises); unsigned thinking only where the API takes it.
 */
export function thinkingToSend(
  msg: Extract<CanonicalMessage, { role: "assistant" }>,
  model: Pick<Model<Api>, "provider">,
  replay: ThinkingReplay,
): AssistantMessage["content"] {
  if (replay === false) return [];
  const signed = msg.thinkingBlocks?.length && providerOf(msg.model) === model.provider ? msg.thinkingBlocks : undefined;
  if (signed) {
    return signed.map((b) =>
      b.redacted
        ? { type: "thinking" as const, thinking: "", thinkingSignature: b.signature, redacted: true }
        : { type: "thinking" as const, thinking: b.thinking ?? msg.thinking ?? "", thinkingSignature: b.signature },
    );
  }
  if (replay === "signed" || !msg.thinking) return [];
  return [{ type: "thinking", thinking: msg.thinking }];
}

function piUsage(m: MeasuredUsage | undefined, resendsThinking = true): AssistantMessage["usage"] {
  const input = m?.input ?? 0;
  // The thinking a transport drops is not in the next prompt: pi-ai sizes the prompt from this.
  const output = Math.max(0, (m?.output ?? 0) - (resendsThinking ? 0 : (m?.reasoning ?? 0)));
  const cacheRead = m?.cacheRead ?? 0;
  const cacheWrite = m?.cacheWrite ?? 0;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * The least reply budget teacode sends: a few thousand tokens, or an eighth of
 * a small window, never more than the model's own limit. pi-ai fits max_tokens
 * into what its prompt estimate leaves of the window, down to 1; a request
 * that would get less than this is refused as too long instead (the engine
 * compacts and asks again), so the model never answers into a 1-token budget.
 * Claude Code likewise stops shrinking max_tokens at a floor and compacts.
 */
export function minReplyTokens(model: Pick<Model<Api>, "contextWindow" | "maxTokens">): number {
  const window = model.contextWindow > 0 ? model.contextWindow : 128_000;
  return Math.min(model.maxTokens > 0 ? model.maxTokens : Infinity, Math.max(1_024, Math.min(4_096, Math.floor(window / 8))));
}

/** The reply budget pi-ai will send for `context`, and the prompt size it estimated. */
export function replyBudget(model: Model<Api>, context: Context): { maxTokens: number; promptTokens: number } {
  // As streamSimple sees it: the system prompt and tools ride in the transcript.
  const transcript = normalizeContext(context);
  return {
    maxTokens: clampMaxTokensToContext(model, transcript, model.maxTokens),
    promptTokens: estimateContextTokens(transcript).tokens,
  };
}

/**
 * The reply budget teacode itself gives a request to an OpenAI-compatible `/v1`
 * server (reply-sizing.ts): the window less what the server measured for the
 * last reply and a padded estimate of what followed, capped at the model's
 * output limit. `promptTokens` is the prompt as counted (measured + estimated).
 */
export function localReplyBudget(model: Model<Api>, context: Context): ReplyFit & { promptTokens: number } {
  const estimate = estimateContextTokens(normalizeContext(context));
  const fit = fitReply({
    window: model.contextWindow,
    outputLimit: model.maxTokens,
    measured: estimate.usageTokens,
    estimated: estimate.trailingTokens,
  });
  return { ...fit, promptTokens: estimate.tokens };
}

/** Put `maxTokens` in the request body pi-ai built, in the field the server takes, after pi-ai's own clamp. */
function withMaxTokens(model: Model<Api>, maxTokens: number, next?: (payload: unknown) => unknown) {
  const field =
    (model.compat as { maxTokensField?: string } | undefined)?.maxTokensField === "max_completion_tokens" ? "max_completion_tokens" : "max_tokens";
  return (payload: unknown) => {
    const out = next ? next(payload) : payload;
    if (!out || typeof out !== "object") return out;
    const { max_tokens: _a, max_completion_tokens: _b, ...rest } = out as Record<string, unknown>;
    return { ...rest, [field]: maxTokens };
  };
}

async function toPiMessages(messages: CanonicalMessage[], model: Model<Api>): Promise<Message[]> {
  const out: Message[] = [];
  const now = Date.now();
  const supportsImage = !model.input || model.input.includes("image");
  const replay = replaysThinking(model);

  for (const msg of messages) {
    if (msg.role === "user") {
      out.push({
        role: "user",
        content: msg.content,
        timestamp: now,
      });
    } else if (msg.role === "assistant") {
      // Thinking the API would drop anyway is left out, so pi-ai's prompt estimate leaves it out too.
      const content: AssistantMessage["content"] = thinkingToSend(msg, model, replay);
      const thinkingResent = content.length > 0;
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
        // What the server reported for this reply, when this model measured it: pi-ai sizes the
        // prompt from the last one (plus an estimate of what followed) instead of characters
        // and a fixed cost per image, which overcounted image-heavy chats past the window.
        usage: piUsage(msg.usage?.model === `${model.provider}/${model.id}` ? msg.usage : undefined, thinkingResent),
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

export class PiAiProviderAdapter implements ModelProviderAdapter {
  readonly models: MutableModels;

  /** Models whose reply budget teacode fits itself instead of pi-ai (the `/v1` servers discovery found). */
  private sizesReplies: (model: Model<Api>) => boolean = () => false;

  constructor(models?: MutableModels) {
    this.models = models ?? createModels();
  }

  setReplySizing(predicate: (model: Model<Api>) => boolean): void {
    this.sizesReplies = predicate;
  }

  private loraFor: (model: Model<Api>, scales: AdapterScales | undefined) => Array<{ id: number; scale: number }> | undefined = () => undefined;

  /** How a request to a server with LoRA adapters says which apply, and how strongly (`lora`). */
  setAdapterScaling(lora: (model: Model<Api>, scales: AdapterScales | undefined) => Array<{ id: number; scale: number }> | undefined): void {
    this.loraFor = lora;
  }

  /** Which earlier thinking `model`'s API gets back (`replaysThinking`); all of it when the model is unknown. */
  resendsThinking(model: Pick<ModelInfo, "provider" | "id">): ThinkingReplay {
    const piModel = this.models.getModel(model.provider, model.id);
    return piModel ? replaysThinking(piModel) : true;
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

    // Too little room left for a reply: say the prompt is too long (an overflow the engine
    // compacts for and retries) rather than let the model answer into a few tokens.
    // (Not for Ollama's /api/chat, which skips pi-ai's clamp: Ollama ends the reply where the window does.)
    // A `/v1` server's budget is fitted here (reply-sizing.ts) and sent past pi-ai's clamp,
    // whose fixed 4,096-token margin would take half of an 8k window.
    const local = piModel.api !== OLLAMA_CHAT_API && this.sizesReplies(piModel) ? localReplyBudget(piModel, context) : null;
    const budget = local
      ? { maxTokens: local.room, promptTokens: local.promptTokens, floor: local.floor }
      : piModel.api === OLLAMA_CHAT_API
        ? null
        : { ...replyBudget(piModel, context), floor: minReplyTokens(piModel) };
    if (budget && budget.maxTokens < budget.floor) {
      yield {
        type: "error",
        message:
          `The prompt is too long for ${piModel.name || piModel.id}'s ${piModel.contextWindow.toLocaleString("en-US")}-token window: ` +
          `about ${budget.promptTokens.toLocaleString("en-US")} tokens leave only ${Math.max(0, budget.maxTokens).toLocaleString("en-US")} for the reply ` +
          `(at least ${budget.floor.toLocaleString("en-US")} needed).`,
      };
      return;
    }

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
    const lora = this.loraFor(piModel, req.adapters);
    const sized = local ? withMaxTokens(piModel, local.maxTokens, researchPayload) : researchPayload;
    const onPayload = lora
      ? (payload: unknown) => {
          const out = sized ? sized(payload) : payload;
          return out && typeof out === "object" ? { ...out, lora } : out;
        }
      : sized;
    // A local server's own speed figures ride on its last raw event (server-timings.ts).
    let timings: ServerTimings | undefined;
    const eventStream = this.models.streamSimple(piModel, context, {
      reasoning: toPiThinkingLevel(req.reasoning),
      cacheRetention: "long",
      signal: req.signal,
      onProviderStreamEvent: (raw) => {
        timings = parseServerTimings(raw) ?? timings;
      },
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
        // Only where thinking can go back: chat completions put the reasoning field's name
        // (`reasoning_content`) in `thinkingSignature`, which is no signature.
        const blocks = replaysThinking(piModel) === false ? [] : signedThinkingOf(ev.message.content);
        if (blocks.length > 0) yield { type: "thinking_blocks", blocks };
        const usage = ev.message.usage;
        const inputTokens = usage.input ?? 0;
        const outputTokens = usage.output ?? 0;
        const cacheReadTokens = usage.cacheRead ?? 0;
        const cacheWriteTokens = usage.cacheWrite ?? 0;
        const reasoningTokens = (usage as { reasoning?: number }).reasoning ?? 0;
        const totalIn = inputTokens + cacheReadTokens;
        const costUsd = usage.cost?.total;
        yield {
          type: "usage",
          cacheStats: {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            cacheHitRate: totalIn > 0 ? cacheReadTokens / totalIn : 0,
            ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
          },
          ...(typeof costUsd === "number" && costUsd > 0 ? { costUsd } : {}),
          ...(timings ? { timings } : {}),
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
