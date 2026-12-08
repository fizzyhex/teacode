// Runtime values from subpaths, not the package root: see pi-provider.ts (compiled-daemon init order).
import { clampThinkingLevel } from "@earendil-works/pi-ai/models";
import { buildBaseOptions } from "@earendil-works/pi-ai/api/simple-options";
import { transformMessages } from "@earendil-works/pi-ai/api/transform-messages";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { sanitizeSurrogates } from "@earendil-works/pi-ai/utils/sanitize-unicode";
import { getSystemMessageText } from "@earendil-works/pi-ai/utils/text";
import { getCurrentTools, resolveTranscript } from "@earendil-works/pi-ai/utils/transcript";
import type {
  Api,
  AssistantMessage,
  Message,
  Model,
  ModelThinkingLevel,
  ProviderStreams,
  SimpleStreamOptions,
  StreamOptions,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ReasoningLevel } from "@teacode/protocol";

/**
 * Ollama's native chat API (`POST /api/chat`, streamed NDJSON) as a pi-ai API,
 * so Ollama models stream like any other pi-ai model while the request carries
 * what `/v1/chat/completions` can't:
 *  - `options.num_ctx`: the window teacode budgets for is the one Ollama loads. Sent
 *    for a model whose Modelfile sets one; for any other Ollama picks its own default
 *    and teacode reads it back from `/api/ps` (ollama-context.ts);
 *  - `truncate: false` and `shift: false`: a prompt past that window fails with
 *    an error (which compacts and retries) instead of being cut from the front;
 *  - `think`: the exact value the model accepts (a bool or one of its named levels).
 * Wire shapes follow ollama/ollama api/types.go (ChatRequest, ChatResponse, Message).
 */

export const OLLAMA_CHAT_API = "ollama-chat";

/** What Ollama's `think` takes: on/off, or a level name the model lists. */
export type OllamaThink = boolean | string;

/** Per model: the `think` value for each teacode effort it offers. A level absent here leaves `think` out. */
export type OllamaThinkMap = Partial<Record<ReasoningLevel, OllamaThink>>;

export interface OllamaChatApiOptions {
  /** The `think` values of a model (by id); undefined for a model that doesn't think. */
  thinkFor(modelId: string): OllamaThinkMap | undefined;
  /** Send `Authorization: Bearer <key>` (only when the owner configured a key). */
  sendApiKey?: boolean;
  /**
   * Whether requests for the model carry `num_ctx` (`pin`: the Modelfile sets one; otherwise
   * Ollama chooses), and whether the window teacode budgets for is known. Default: pinned.
   */
  contextFor?(modelId: string): { pin: boolean; known: boolean };
  /** A request for the model ended, answered or not: Ollama has (or just had) it loaded, so its context can be read. */
  onServed?(modelId: string): void | Promise<void>;
}

/** Ollama's root URL from a configured `.../v1` base URL. */
export function ollamaRootUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v\d+[a-z]*$/i, "");
}

/** Cold model loads can take minutes before the first byte (Cline waits 300 s too). */
const HEADER_TIMEOUT_MS = 300_000;
const MAX_ERROR_CHARS = 2_000;

interface OllamaWireToolCall {
  id?: string;
  function: { index?: number; name: string; arguments: Record<string, unknown> };
}

interface OllamaWireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  thinking?: string;
  images?: string[];
  tool_calls?: OllamaWireToolCall[];
  tool_name?: string;
  tool_call_id?: string;
}

export interface OllamaChatRequest {
  model: string;
  messages: OllamaWireMessage[];
  stream: true;
  tools?: Array<{ type: "function"; function: { name: string; description: string; parameters: unknown } }>;
  think?: OllamaThink;
  truncate: false;
  shift: false;
  options: Record<string, unknown>;
}

/** One NDJSON line of a streamed `/api/chat` answer. */
interface OllamaChatChunk {
  model?: string;
  message?: { role?: string; content?: string; thinking?: string; tool_calls?: OllamaWireToolCall[] };
  done?: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  prompt_eval_cached_count?: number;
  eval_count?: number;
  error?: string;
}

interface OllamaStreamOptions extends StreamOptions {
  think?: OllamaThink;
  /** Send `num_ctx` (default true). False leaves the window to Ollama. */
  pinContext?: boolean;
}

/** teacode effort for a pi-ai level, after pi-ai clamped it to the model's levels. */
function teacodeLevel(level: ModelThinkingLevel): ReasoningLevel {
  switch (level) {
    case "off":
      return "none";
    case "minimal":
      return "low";
    case "max":
      return "xhigh";
    default:
      return level;
  }
}

/** The `think` value for a request: the model's own value for the chosen effort, or nothing. */
export function thinkForRequest(
  model: Model<Api>,
  map: OllamaThinkMap | undefined,
  reasoning: SimpleStreamOptions["reasoning"],
): OllamaThink | undefined {
  if (!model.reasoning || !map) return undefined;
  const level = reasoning ? teacodeLevel(clampThinkingLevel(model, reasoning)) : "none";
  return map[level];
}

function textOf(content: string | ReadonlyArray<{ type: string; text?: string }>): string {
  if (typeof content === "string") return content;
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

function imagesOf(content: string | ReadonlyArray<{ type: string; data?: string }>, supportsImages: boolean): string[] {
  if (!supportsImages || typeof content === "string") return [];
  return content.filter((c) => c.type === "image" && typeof c.data === "string").map((c) => c.data!);
}

/** pi-ai transcript to Ollama messages: images as bare base64 on the message, tool calls with object arguments. */
export function toOllamaMessages(messages: Message[], supportsImages: boolean): OllamaWireMessage[] {
  const out: OllamaWireMessage[] = [];
  for (const [index, msg] of messages.entries()) {
    if (msg.role === "system") {
      // resolveTranscript left one leading system message holding the current prompt.
      const text = index === 0 ? getSystemMessageText(msg) : "";
      if (text) out.push({ role: "system", content: sanitizeSurrogates(text) });
      continue;
    }
    if (msg.role === "user") {
      const images = imagesOf(msg.content, supportsImages);
      out.push({ role: "user", content: sanitizeSurrogates(textOf(msg.content)), ...(images.length ? { images } : {}) });
      continue;
    }
    if (msg.role === "assistant") {
      let content = "";
      let thinking = "";
      const toolCalls: OllamaWireToolCall[] = [];
      for (const block of msg.content) {
        if (block.type === "text") content += block.text;
        else if (block.type === "thinking") thinking += block.thinking;
        else if (block.type === "toolCall") {
          toolCalls.push({
            id: block.id,
            function: { index: toolCalls.length, name: block.name, arguments: (block.arguments ?? {}) as Record<string, unknown> },
          });
        }
      }
      if (!content && !thinking && toolCalls.length === 0) continue;
      out.push({
        role: "assistant",
        content: sanitizeSurrogates(content),
        // Sent back as Ollama's tool-calling docs ask; each model's renderer decides which turns keep it.
        ...(thinking ? { thinking: sanitizeSurrogates(thinking) } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }
    // toolResult
    const images = imagesOf(msg.content, supportsImages);
    const text = textOf(msg.content);
    out.push({
      role: "tool",
      content: sanitizeSurrogates(text || (images.length ? "(see attached image)" : "(no output)")),
      tool_name: msg.toolName,
      tool_call_id: msg.toolCallId,
      ...(images.length ? { images } : {}),
    });
  }
  return out;
}

/** The `/api/chat` body for one request. */
export function buildOllamaChatRequest(
  model: Model<Api>,
  context: TranscriptContext,
  options: OllamaStreamOptions | undefined,
): OllamaChatRequest {
  const transcript = resolveTranscript(context, false);
  const supportsImages = model.input.includes("image");
  const messages = toOllamaMessages(transformMessages(transcript.messages, model), supportsImages);
  const tools = getCurrentTools(transcript.messages);
  const ollamaOptions: Record<string, unknown> = {
    // Model sampling defaults (Modelfile PARAMETERs) stay unless pi-ai was given explicit ones.
    ...(options?.samplingParams ?? {}),
    ...(options?.pinContext === false ? {} : { num_ctx: model.contextWindow }),
  };
  if (options?.temperature !== undefined) ollamaOptions.temperature = options.temperature;
  if (options?.maxTokens !== undefined) ollamaOptions.num_predict = options.maxTokens;
  return {
    model: model.id,
    messages,
    stream: true,
    ...(tools.length
      ? {
          tools: tools.map((t) => ({
            type: "function" as const,
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
        }
      : {}),
    ...(options?.think !== undefined ? { think: options.think } : {}),
    truncate: false,
    shift: false,
    options: ollamaOptions,
  };
}

function emptyOutput(model: Model<Api>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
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
    stopReason: "pending",
    timestamp: Date.now(),
  };
}

class OllamaHttpError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Ollama error (${status}): ${errorText(body)}`);
  }
}

/** The `error` of an Ollama JSON error body, or the body itself. */
function errorText(body: string): string {
  let text = body.trim();
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === "string") text = parsed.error;
    else if (parsed.error && typeof parsed.error === "object" && typeof (parsed.error as { message?: unknown }).message === "string") {
      text = (parsed.error as { message: string }).message;
    }
  } catch {
    // not JSON: keep the text
  }
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}…` : text || "request failed";
}

async function* readNdjson(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<OllamaChatChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const onAbort = () => void reader.cancel().catch(() => {});
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw new Error("Request was aborted");
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) yield JSON.parse(line) as OllamaChatChunk;
      }
      if (done) break;
    }
    const rest = buffer.trim();
    if (rest) yield JSON.parse(rest) as OllamaChatChunk;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // already released
    }
  }
}

let toolCallCounter = 0;
/** Ollama gives tool calls ids since late 2025; older servers don't. */
function newToolCallId(): string {
  toolCallCounter = (toolCallCounter + 1) % 1_000_000;
  return `call_${Date.now().toString(36)}${toolCallCounter.toString(36)}`;
}

/** Ollama sends arguments as an object; a JSON string (a proxy, an old build) is read too. */
function toolArguments(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      return {};
    }
  }
  return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

/** Map one streamed answer into pi-ai events on `output`. */
async function consume(
  model: Model<Api>,
  output: AssistantMessage,
  stream: AssistantMessageEventStream,
  chunks: AsyncIterable<OllamaChatChunk>,
  onEvent?: StreamOptions["onProviderStreamEvent"],
): Promise<void> {
  type Open = { type: "text"; text: string } | { type: "thinking"; thinking: string };
  let open: Open | null = null;
  const index = () => output.content.length - 1;
  const close = () => {
    if (!open) return;
    if (open.type === "text") stream.push({ type: "text_end", contentIndex: index(), content: open.text, partial: output });
    else stream.push({ type: "thinking_end", contentIndex: index(), content: open.thinking, partial: output });
    open = null;
  };
  let sawToolCall = false;
  let done = false;

  for await (const chunk of chunks) {
    await onEvent?.(chunk, model);
    if (typeof chunk.error === "string") throw new Error(`Ollama error: ${errorText(JSON.stringify({ error: chunk.error }))}`);
    const message = chunk.message;
    const thinking = message?.thinking ? sanitizeSurrogates(message.thinking) : "";
    if (thinking) {
      if (open?.type !== "thinking") {
        close();
        open = { type: "thinking", thinking: "" };
        output.content.push(open);
        stream.push({ type: "thinking_start", contentIndex: index(), partial: output });
      }
      open.thinking += thinking;
      stream.push({ type: "thinking_delta", contentIndex: index(), delta: thinking, partial: output });
    }
    const text = message?.content ? sanitizeSurrogates(message.content) : "";
    if (text) {
      if (open?.type !== "text") {
        close();
        open = { type: "text", text: "" };
        output.content.push(open);
        stream.push({ type: "text_start", contentIndex: index(), partial: output });
      }
      open.text += text;
      stream.push({ type: "text_delta", contentIndex: index(), delta: text, partial: output });
    }
    // Ollama parses tool calls server-side and sends each one whole.
    for (const call of message?.tool_calls ?? []) {
      close();
      sawToolCall = true;
      const args = toolArguments(call.function?.arguments);
      const toolCall: ToolCall = {
        type: "toolCall",
        id: call.id || newToolCallId(),
        name: call.function?.name ?? "",
        arguments: args as ToolCall["arguments"],
      };
      output.content.push(toolCall);
      stream.push({ type: "toolcall_start", contentIndex: index(), partial: output });
      stream.push({ type: "toolcall_delta", contentIndex: index(), delta: JSON.stringify(args), partial: output });
      stream.push({ type: "toolcall_end", contentIndex: index(), toolCall, partial: output });
    }
    if (chunk.done) {
      done = true;
      // prompt_eval_count is the whole prompt; prompt_eval_cached_count (newer servers) the part reused from the prefix cache.
      const prompt = chunk.prompt_eval_count ?? 0;
      const cached = Math.min(prompt, Math.max(0, chunk.prompt_eval_cached_count ?? 0));
      output.usage.input = prompt - cached;
      output.usage.cacheRead = cached;
      output.usage.cacheWrite = 0;
      output.usage.output = chunk.eval_count ?? 0;
      output.usage.totalTokens = prompt + output.usage.output;
      output.rawStopReason = chunk.done_reason;
      output.stopReason = sawToolCall ? "toolUse" : chunk.done_reason === "length" ? "length" : "stop";
      if (chunk.model && chunk.model !== model.id) output.responseModel = chunk.model;
    }
  }
  close();
  if (!done) throw new Error("Ollama stream ended before it was done");
}

async function request(
  model: Model<Api>,
  payload: unknown,
  options: OllamaStreamOptions | undefined,
  sendApiKey: boolean,
): Promise<ReadableStream<Uint8Array>> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/x-ndjson" };
  if (sendApiKey && options?.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
  for (const [k, v] of Object.entries({ ...model.headers, ...options?.headers })) {
    if (v === null) delete headers[k.toLowerCase()];
    else if (v !== undefined) headers[k.toLowerCase()] = v;
  }
  // The timeout covers the wait for headers (a cold load); a long answer is never cut.
  const timeoutMs = options?.timeoutMs ?? HEADER_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error(`Ollama did not answer within ${Math.round(timeoutMs / 1000)}s`)), timeoutMs);
  const onAbort = () => ctrl.abort(options?.signal?.reason);
  if (options?.signal?.aborted) onAbort();
  else options?.signal?.addEventListener("abort", onAbort, { once: true });
  let response: Response;
  try {
    response = await (options?.fetch ?? globalThis.fetch)(`${model.baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
  await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers.entries()) }, model);
  if (!response.ok) throw new OllamaHttpError(response.status, await response.text());
  if (!response.body) throw new Error("Ollama answered without a body");
  return response.body;
}

function streamWith(api: OllamaChatApiOptions) {
  const sendApiKey = Boolean(api.sendApiKey);
  return (model: Model<Api>, context: TranscriptContext, options?: OllamaStreamOptions): AssistantMessageEventStream => {
    const stream = new AssistantMessageEventStream();
    const output = emptyOutput(model);
    void (async () => {
      try {
        let payload: unknown = buildOllamaChatRequest(model, context, {
          ...options,
          pinContext: options?.pinContext ?? api.contextFor?.(model.id).pin ?? true,
        });
        const replaced = await options?.onPayload?.(payload, model);
        if (replaced !== undefined) payload = replaced;
        const body = await request(model, payload, options, sendApiKey);
        stream.push({ type: "start", partial: output });
        await consume(model, output, stream, readNdjson(body, options?.signal), options?.onProviderStreamEvent);
        if (options?.signal?.aborted) throw new Error("Request was aborted");
        stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
      } catch (error) {
        output.stopReason = options?.signal?.aborted ? "aborted" : "error";
        output.errorMessage = error instanceof Error ? error.message : String(error);
        stream.push({ type: "error", reason: output.stopReason, error: output });
      }
      // Loaded now, with whatever context Ollama chose: not waited for, the next request awaits it.
      if (output.stopReason !== "aborted") void Promise.resolve(api.onServed?.(model.id)).catch(() => {});
      stream.end();
    })();
    return stream;
  };
}

/** The pi-ai API for one Ollama server's models. */
export function ollamaChatApi(opts: OllamaChatApiOptions): ProviderStreams {
  const stream = streamWith(opts);
  return {
    stream: (model, context, options) => stream(model, context, options),
    streamSimple: (model, context, options) =>
      stream(model, context, {
        ...buildBaseOptions(model, context, options, options?.apiKey),
        // Not pi-ai's estimate-based clamp (on a 4k window it leaves a reply of 1 token): with
        // shift off, Ollama itself stops the reply where the window ends.
        // Until the window Ollama chose is known the reply is left uncapped: it ends where the window does.
        maxTokens: options?.maxTokens ?? (opts.contextFor?.(model.id).known === false ? undefined : model.maxTokens),
        think: thinkForRequest(model, opts.thinkFor(model.id), options?.reasoning),
      }),
  };
}
