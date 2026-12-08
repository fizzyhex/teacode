import { formatNote } from "../context/system-prompt.ts";

/**
 * A step that hit its token limit (`finish_reason: length`) before saying
 * anything usable: what text there is, is a scrap — empty, a few words, or
 * the start of a tool call the model never finished (`<tool_call>`,
 * `<function=bash>`, `{"name": …`) — or it ends in a tool call whose
 * arguments may be cut short. Saved, it would
 * stand as the final answer (session 8b7df391: a 1-token `<tool_call>`, twice).
 * The engine treats it like a prompt that didn't fit: compact and ask again,
 * or end the turn with an error that says what happened.
 *
 * pi coding-agent likewise refuses a length-stopped summary ("contains partial
 * text and must not become a session checkpoint"); Claude Code retries a
 * reply cut at max_tokens rather than keep it.
 */

/** Visible text up to this long, cut at the limit, carries nothing worth keeping. */
const SCRAP_CHARS = 80;

/** The opening of a tool call written as text (Qwen/Hermes, Llama, Mistral, DeepSeek templates, raw JSON). */
const TOOL_CALL_START = /^\s*(<[|｜]?\s*(tool[_▁ ]?calls?|function|python_tag)|\[TOOL_CALLS\]|\{\s*"(name|tool|function)"\s*:)/i;
/** A `<tool_call>` opened and never closed: the reply ran out while writing it. */
const UNCLOSED_TOOL_CALL = /<tool_call>(?![\s\S]*<\/tool_call>)/i;

export function isTruncatedStop(stopReason: string | undefined): boolean {
  return stopReason === "length" || stopReason === "max_tokens";
}

export function isDegenerateReply(step: {
  stopReason: string | undefined;
  text: string;
  /** Tool calls other than `write` that pi-ai closed (a cut one is closed with whatever arguments arrived). */
  toolCalls: number;
  /** `write` calls streamed (a long reply cut short is still kept, as before). */
  writes: number;
}): boolean {
  if (!isTruncatedStop(step.stopReason)) return false;
  if (step.writes > 0) return false;
  // A command cut off mid-way must not run (`rm -rf ./build/cache` cut to `rm -rf ./`).
  if (step.toolCalls > 0) return true;
  const text = step.text.trim();
  return text.length < SCRAP_CHARS || TOOL_CALL_START.test(text) || UNCLOSED_TOOL_CALL.test(text);
}

/** The turn's error when a cut-off reply could not be recovered by compacting. */
export function truncatedReplyError(model: string): string {
  return `${model} ran out of room for its reply (cut off at the token limit before it said anything usable). Compact the conversation or start a new one.`;
}

/** The one re-prompt after a cut-off reply when there was nothing to compact. */
export function cutOffNote(): string {
  return formatNote("Your last reply was cut off at the token limit before it finished. Continue, keeping your thinking and any command shorter.");
}
