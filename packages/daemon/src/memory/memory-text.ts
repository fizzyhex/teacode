/**
 * The memory prompt texts, kept apart from memory-prompt.ts so the prompt
 * assembly (context/model-behavior.ts, prompt-builder.ts) can use them while
 * memory-prompt.ts's gate consults model-behavior.ts without an import cycle.
 */

/** teacode's own loop: appended to the static system prompt while memory is on (static text, so the prefix stays cacheable). */
export const MEMORY_PROMPT_SECTION = `## Memory

You have memory that persists across sessions, kept with \`tc memory\` (run \`tc memory --help\` before your first save). Its index comes in a note at the start of each context window. Only \`tc memory save\` keeps anything: telling the user you noted something keeps nothing.
- Users rarely say "remember this". When they mention something that will matter in future sessions, save it yourself: their role and preferences, their corrections and the approaches they confirm (with why), and project facts the code and git history don't record.
- When something they say changes or contradicts a memory, update or delete that memory then and there.
- Don't save what the repo already records, one-off instructions for the current task, or anything else that only matters to this conversation.
- If a memory names a file, function or flag, check it still exists before relying on it.`;

/** Vendor agents: one bullet added to NATIVE_AGENT_INSTRUCTIONS while memory is on. */
export const NATIVE_MEMORY_LINE = `- \`tc memory\`: memory that persists across sessions (\`--help\` before your first save); its index comes in a note; only a save keeps anything. Users rarely say "remember this": save their preferences, corrections (with why) and project facts the repo doesn't record when they come up, and update or delete a memory their words change. Not what the repo records or only matters now. Check a remembered file or flag still exists before relying on it.`;
