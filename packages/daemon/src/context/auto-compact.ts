import type { ModelInfo } from "@teacode/protocol";
import { maxTokensFor } from "../models/reply-sizing.ts";

/**
 * When teacode's own loop compacts a session, per model.
 *
 * Orca (github.com/stablyai/orca @ 9a10e67b) keeps no threshold table of its
 * own: every agent it wraps compacts by its own rule, and Orca reads that
 * rule back — Claude Code's `get_context_usage` answer (`autoCompactThreshold`,
 * src/main/claude/context-usage/claude-context-usage.ts) and Codex's
 * `tokenUsage.modelContextWindow` with `last.totalTokens`
 * (src/main/codex/structured/journal/codex-context-usage.ts). It meters real
 * provider usage only (input + cache reads + cache writes), never a tokenizer
 * guess. teacode follows the same idea for its own loop: the thresholds below
 * mirror what each vendor's own agent does for that model family, the window
 * comes from the provider when it reports one, and the planner measures with
 * the provider's last usage before falling back to characters / 4.
 *
 * Default (any model not in the table), Claude Code's rule generalised:
 *   threshold = window − min(maxOutput, 20k, window/4) − min(13k, window/10)
 * i.e. leave room for one full reply plus a safety buffer. Never below half
 * the window, so small local models still get a useful run before compacting.
 */
export interface AutoCompactRule {
  /** Matched against `provider/id` (remote rows included: `remote:<device>:<provider>/<id>`). */
  match: RegExp;
  /** Compact at this fraction of the window instead of the default formula. */
  ratio?: number;
  /** Never let the context grow past this many tokens (long-context recall falls off). */
  cap?: number;
  /**
   * Also leave room for a full reply (the model's max output) and the safety
   * buffer: the ratio alone leaves too little on a small window, where the
   * prompt, the next tool result and the reply have to share a context the
   * server truncates silently when it overflows.
   */
  reserveReply?: boolean;
  why: string;
}

export const AUTO_COMPACT_RULES: readonly AutoCompactRule[] = [
  {
    // Codex sets auto_compact_token_limit to 90% of the window for its models.
    match: /\/(gpt-5|codex|o[134])(?:[.-]|$)/i,
    ratio: 0.9,
    why: "Codex compacts its GPT-5 family at 90% of the window",
  },
  {
    // 1M+ windows (Gemini, Claude [1m], GPT-4.1): recall degrades long before
    // the window fills, and a summary of 900k tokens is slow and costly.
    match: /\/(gemini|.*\[1m\]|gpt-4\.1)/i,
    cap: 400_000,
    why: "1M-token windows compact by 400k: recall and summary cost fall off past that",
  },
  {
    // Local models: small windows, slow prefill, and the reply must still fit.
    match: /(^|:)(ollama|vllm|lmstudio|llamacpp)\//i,
    ratio: 0.75,
    reserveReply: true,
    why: "local models keep a quarter of their small window for the reply",
  },
];

/** Claude Code's auto-compact buffer and output reserve (its default formula). */
const SAFETY_BUFFER = 13_000;
const MAX_OUTPUT_RESERVE = 20_000;

export interface AutoCompactPolicy {
  contextWindow: number;
  /** Compact once the context reaches this many tokens. */
  threshold: number;
  /** The table entry used, if any. */
  rule?: string;
}

export function autoCompactPolicy(
  model: Pick<ModelInfo, "provider" | "id" | "contextWindow" | "maxOutputTokens">,
  /** The window the provider reported on its last call, which wins over the catalogue's. */
  reportedWindow?: number,
): AutoCompactPolicy {
  const window = reportedWindow && reportedWindow > 0 ? reportedWindow : model.contextWindow > 0 ? model.contextWindow : 128_000;
  const key = `${model.provider}/${model.id}`;
  const rule = AUTO_COMPACT_RULES.find((r) => r.match.test(key));
  let threshold: number;
  if (rule?.ratio) {
    threshold = Math.floor(window * rule.ratio);
    if (rule.reserveReply && model.maxOutputTokens) {
      // A quarter of the window at most: a `/v1` server's output limit is half the window,
      // but each request's reply is fitted to the room left (reply-sizing.ts).
      const reply = Math.min(model.maxOutputTokens, maxTokensFor(window));
      threshold = Math.min(threshold, window - reply - Math.min(SAFETY_BUFFER, Math.floor(window / 10)));
      threshold = Math.max(threshold, Math.floor(window / 2));
    }
  } else {
    const outputReserve = Math.min(model.maxOutputTokens ?? MAX_OUTPUT_RESERVE, MAX_OUTPUT_RESERVE, Math.floor(window / 4));
    const buffer = Math.min(SAFETY_BUFFER, Math.floor(window / 10));
    threshold = Math.max(Math.floor(window / 2), window - outputReserve - buffer);
  }
  if (rule?.cap) threshold = Math.min(threshold, rule.cap);
  return { contextWindow: window, threshold, rule: rule?.why };
}
