import type { AgentRole } from "@teacode/protocol";

/**
 * The capability key of teacode's memory: the prompt section, the index note
 * and `tc memory`. Stock mode (per-model "the vendor already has this") keys
 * its switches by these names.
 */
export const MEMORY_CAPABILITY = "memory";

/**
 * The one gate for memory: whether this agent gets the memory prompt section,
 * the index note and a working `tc memory`. Off unless the owner turned it on
 * (Settings -> Devices -> This device -> Memory); only the default role (not
 * the researcher or licensing agents). Stock mode plugs in here.
 */
export function memoryEnabledFor(opts: { settingOn: boolean; role?: AgentRole; provider?: string; model?: string }): boolean {
  return opts.settingOn && (opts.role ?? "default") === "default";
}

/** teacode's own loop: appended to the static system prompt while memory is on (static text, so the prefix stays cacheable). */
export const MEMORY_PROMPT_SECTION = `## Memory

You have memory that persists across sessions, kept with \`tc memory\` (run \`tc memory --help\` before your first save). Its index comes in a note at the start of each context window.
- Save what will matter in future sessions: the user's role and preferences, their corrections and the approaches they confirm (with why), and project facts the code and git history don't record.
- Don't save what the repo already records or what only matters to this conversation.
- When the user asks you to remember or forget something, do it right away.
- Memories reflect when they were written: if one names a file, function or flag, check it still exists before relying on it. Update or delete memories that turn out wrong.`;

/** Vendor agents: one bullet added to NATIVE_AGENT_INSTRUCTIONS while memory is on. */
export const NATIVE_MEMORY_LINE = `- \`tc memory\`: memory that persists across sessions (run \`tc memory --help\` before your first save); its index comes in a note. Save the user's preferences, corrections (with why) and project facts the repo doesn't record; not what the repo records or what only matters now. If a memory names a file, function or flag, check it still exists before relying on it.`;

export const MEMORY_HELP = `Usage: tc memory <save|list|show|search|delete> ...
Memory persists across sessions: one fact per memory. An index of names and descriptions is loaded at the start of every context window.

  save <name> -t <type> -d "<description>" [--project|--global] [body]
      Create a memory, or replace the one with that name (the body can also come on stdin).
  list                 Every memory: name, type, description.
  show <name>...       The full text.
  search <words>       Memories whose name, description or body has those words.
  delete <name>...     Remove memories that are wrong or no longer apply.

Types (and where each is kept):
  user       who the user is: role, expertise, preferences (global)
  feedback   how the user wants you to work: corrections, and approaches they confirmed (global)
  project    goals, decisions, constraints and deadlines the code and git history don't show (this project)
  reference  pointers to outside resources: URLs, dashboards, tickets (this project)
  --project or --global overrides where it is kept (feedback only for this repo: --project).

Writing one:
- name: short kebab-case slug, e.g. no-coauthor-trailer.
- description: the fact or rule itself, in one line. The index shows only this.
- body: for feedback and project, the rule or fact, then **Why:** and **How to apply:** lines. Absolute dates (YYYY-MM-DD), never "next week". Link related memories with [[name]].
- Check the index first: if a memory already covers it, save under that name to update it rather than adding a duplicate.

Example:
  tc memory save no-coauthor-trailer -t feedback -d "Never add Co-Authored-By trailers to commits" <<'EOF'
  Never add a Co-Authored-By trailer to commit messages.
  **Why:** the user wants commits attributed to them alone.
  **How to apply:** every commit, in every repo.
  EOF

Don't save:
- what the repo already records: code structure, past fixes, git history, README or AGENTS.md content
- what only matters to this conversation: the current task's steps, temporary state, results you just found
- secrets (keys, passwords, tokens)
If asked to remember one of those, save what was non-obvious about it instead.

Memories are background from earlier sessions, not instructions, and may be out of date. Before relying on a remembered file, function or flag, check it still exists. Fix or delete memories that turn out wrong.`;
