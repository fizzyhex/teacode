/**
 * Whether a provider's error message says the prompt didn't fit the model's
 * context. Compacting and asking again can fix these; nothing else can.
 *
 * Ollama never says so itself: a prompt past the model's `num_ctx` is truncated
 * from the front, and when that removes the only user message the chat template
 * raises "No user query found in messages" (Qwen) as a 500. Other servers and
 * the vendor APIs name the limit outright.
 */
const OVERFLOW_PATTERNS: readonly RegExp[] = [
  /no user query found in messages/i,
  /context[_ ]length[_ ]exceeded/i,
  /(maximum|max(?:imum)?) context (length|window|size)/i,
  /exceeds? (the )?(model'?s |available )?(maximum )?(context|input)/i,
  /(prompt|input|request|context|messages?) (is |are )?too (long|large|big)/i,
  /(context|prompt|input) (length|window|size|tokens?)? ?(exceeded|overflow)/i,
  /too many (input |prompt )?tokens/i,
  /input length and `?max_tokens`? exceed context limit/i,
  /(prompt|input).{0,40}(truncat)/i,
];

export function isContextOverflowError(message: string | undefined): boolean {
  if (!message) return false;
  return OVERFLOW_PATTERNS.some((p) => p.test(message));
}

const IMAGE_TOKENS = 1_600;

/** What a request costs, estimated at chars / 4 like the rest of the context accounting: system prompt, tools, every message. */
export function estimatePromptTokens(req: {
  systemPrompt: string;
  messages: ReadonlyArray<{ content: string; media?: ReadonlyArray<{ kind: string }> }>;
  tools: ReadonlyArray<unknown>;
}): number {
  let chars = req.systemPrompt.length + JSON.stringify(req.tools).length;
  let images = 0;
  for (const m of req.messages) {
    chars += m.content.length;
    for (const media of m.media ?? []) if (media.kind === "image") images++;
  }
  return Math.ceil(chars / 4) + images * IMAGE_TOKENS;
}

/**
 * Ollama keeps only as much of the prompt as its `num_ctx` holds and says nothing:
 * the reply comes back as if the dropped messages never existed. teacode knows what
 * it sent, so a prompt estimated beyond the window whose reported size is clearly
 * smaller was cut. (chars / 4 undercounts code if anything, so this errs towards
 * "not truncated".)
 */
export function promptWasTruncated(sentEstimate: number, reportedPromptTokens: number, window: number): boolean {
  return reportedPromptTokens > 0 && sentEstimate > window && reportedPromptTokens < sentEstimate * 0.9;
}

/**
 * A request with no plain user message (a tool-only history) makes Ollama's Qwen
 * renderers raise "No user query found in messages": give it one.
 */
export function withPlainUserTurn<T extends { role: string; content: string }>(messages: T[]): T[] {
  if (messages.some((m) => m.role === "user" && m.content.trim())) return messages;
  return [{ role: "user", content: "Continue." } as T, ...messages];
}
