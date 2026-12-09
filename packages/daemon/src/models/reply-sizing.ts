/**
 * How many tokens teacode lets a model on an OpenAI-compatible `/v1` server
 * (llama-server, vLLM, LM Studio, Strata, an owner's endpoint) spend on one
 * reply. Ollama has its own path (ollama-chat.ts) and is not sized here.
 *
 * pi-ai fits max_tokens into its prompt estimate less a fixed 4,096-token
 * margin, made for strict gateways such as OpenRouter that count the prompt
 * higher than the provider. On an 8k window that margin is half the window.
 * teacode sizes these requests itself, as OpenCode does
 * (anomalyco/opencode packages/core/src/session/model-request.ts `outputLimit`,
 * PRs #51271 and #59934):
 *
 *   room      = floor(0.99 × window) − measured − ceil(1.15 × estimated)
 *   maxTokens = min(output limit, room)
 *
 * `measured` is the prompt and reply the server reported for the last reply,
 * `estimated` is pi-ai's estimate (3.5 characters a token, ~1,371 an image) of
 * what came after it. Only the estimate gets the 15% pad. A room under the
 * floor (1,024, or a quarter of a tiny window, as Strata's `fit_floor`) is
 * refused as "prompt is too long", which the engine compacts for.
 */

/** Share of the window left unused: strict servers count a few tokens more (template, tool schemas). */
export const WINDOW_HEADROOM = 0.01;
/** Pad on the part of the prompt that is only estimated. */
export const ESTIMATE_ERROR = 0.15;
/** The least room a reply gets before the request is refused as too long: an answer plus a tool call. */
export const REPLY_FLOOR = 1_024;
/** Output limit when the server advertises none (OpenCode's fallback). */
export const OUTPUT_TOKEN_FALLBACK = 32_000;
/**
 * No reply may take more than half the window (Strata's own `replyCap`). Sizing
 * alone would hand a fresh 8k chat ~7k tokens, which a thinking model can spend
 * before it answers; the capped reply leaves the conversation room to go on and
 * to be summarised. 30% (Strata's harness) would starve an 8k window.
 */
export const REPLY_WINDOW_SHARE = 0.5;

/** The floor for a window: 1,024, or a quarter of a window under 4k. */
export function replyFloor(window: number): number {
  return Math.max(1, Math.min(REPLY_FLOOR, Math.floor(window / 4)));
}

/**
 * The most one reply may run to on a `/v1` server: what the server advertises
 * (`limit.output`), else 32k, and never more than half the window.
 */
export function localOutputLimit(window: number, advertised?: number): number {
  const requested = advertised && advertised > 0 ? advertised : OUTPUT_TOKEN_FALLBACK;
  return Math.max(1, Math.min(requested, window > 0 ? Math.floor(window * REPLY_WINDOW_SHARE) : requested));
}

export interface ReplyFit {
  /** What to send as max_tokens (meaningless when `room < floor`). */
  maxTokens: number;
  /** What the window leaves after the prompt, headroom and pad. */
  room: number;
  /** Below this the request is refused as too long. */
  floor: number;
}

export function fitReply(o: {
  window: number;
  outputLimit: number;
  /** Tokens the server reported for the prompt and reply of the last measured reply. */
  measured: number;
  /** Estimated tokens of everything after it (the whole prompt when nothing was measured). */
  estimated: number;
  headroom?: number;
}): ReplyFit {
  if (o.window <= 0) return { maxTokens: o.outputLimit, room: o.outputLimit, floor: 1 };
  const room =
    Math.floor(o.window * (1 - (o.headroom ?? WINDOW_HEADROOM))) - o.measured - Math.ceil(o.estimated * (1 + ESTIMATE_ERROR));
  const floor = Math.min(replyFloor(o.window), o.outputLimit);
  return { maxTokens: Math.max(1, Math.min(o.outputLimit, room)), room, floor };
}

/** pi-ai's estimate: 3.5 characters a token (utils/estimate.js). */
const CHARS_PER_TOKEN = 3.5;

/**
 * How many characters a compaction summary request (system prompt, instructions
 * and transcript) may hold so it fits the window with room for the summary:
 * a quarter of the window for the reply (at least the floor, at most 8k and the
 * model's output limit), the rest less headroom and the 15% pad on the estimate.
 */
export function summaryPromptChars(window: number, outputLimit?: number): number {
  if (window <= 0) return Infinity;
  const reply = Math.min(outputLimit && outputLimit > 0 ? outputLimit : Infinity, Math.max(replyFloor(window), Math.min(8_192, Math.floor(window / 4))));
  const tokens = Math.floor((Math.floor(window * (1 - WINDOW_HEADROOM)) - reply) / (1 + ESTIMATE_ERROR));
  return Math.max(0, Math.floor(tokens * CHARS_PER_TOKEN));
}

/**
 * The legacy reply budget, still used for Ollama (whose server ends the reply
 * where the window does) and for the auto-compact reserve: a quarter of the
 * window, within 1k..16k, never more than half of a tiny window.
 */
export function maxTokensFor(contextWindow: number): number {
  return Math.min(Math.max(1_024, Math.min(16_384, Math.floor(contextWindow / 4))), Math.floor(contextWindow / 2));
}
