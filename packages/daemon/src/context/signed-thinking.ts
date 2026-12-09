import type { SignedThinking } from "../models/types.ts";

/**
 * A reply's signed thinking blocks as the session log keeps them: none when
 * nothing was signed; a lone block that is the whole `thinking` text without
 * the text (the entry's `thinking` stands for it, so it isn't stored twice).
 */
export function storedThinkingBlocks(blocks: SignedThinking[] | undefined, thinking: string): SignedThinking[] | undefined {
  if (!blocks || !blocks.some((b) => b.signature.length > 0)) return undefined;
  const only = blocks.length === 1 ? blocks[0]! : undefined;
  if (only && !only.redacted && only.thinking === thinking) return [{ signature: only.signature }];
  return blocks;
}
