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
