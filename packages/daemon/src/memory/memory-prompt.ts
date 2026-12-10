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

You have memory that persists across sessions, kept with \`tc memory\` (run \`tc memory --help\` before your first save). Its index comes in a note at the start of each context window. Only \`tc memory save\` keeps anything: telling the user you noted something keeps nothing.
- Users rarely say "remember this". When they mention something that will matter in future sessions, save it yourself: their role and preferences, their corrections and the approaches they confirm (with why), and project facts the code and git history don't record.
- When something they say changes or contradicts a memory, update or delete that memory then and there.
- Don't save what the repo already records, one-off instructions for the current task, or anything else that only matters to this conversation.
- If a memory names a file, function or flag, check it still exists before relying on it.`;

/** Vendor agents: one bullet added to NATIVE_AGENT_INSTRUCTIONS while memory is on. */
export const NATIVE_MEMORY_LINE = `- \`tc memory\`: memory that persists across sessions (\`--help\` before your first save); its index comes in a note; only a save keeps anything. Users rarely say "remember this": save their preferences, corrections (with why) and project facts the repo doesn't record when they come up, and update or delete a memory their words change. Not what the repo records or only matters now. Check a remembered file or flag still exists before relying on it.`;

/** Told to the agent (an injected note, appended like any other) when the user undoes one of its memory changes. */
export function memoryUndoneNote(title: string): string {
  return `The user undid one of your memory changes (${title}): that memory is back as it was. Don't make the change again unless they ask.`;
}

export const MEMORY_HELP =`Usage: tc memory <save|list|show|search|delete> ...
Memory persists across sessions: one fact per memory. An index of names and descriptions is loaded at the start of every context window.

  save <name> -t <type> -d "<description>" [--project|--global] [body]
      Create a memory, or replace the one with that name (the body can also come on stdin).
  list                 Every memory: name, type, description.
  show <name>...       The full text.
  search <words>       Memories whose name, description or body has those words.
  delete <name>...     Remove memories that are wrong or no longer apply.

Types (and where each is kept):
  user       who the user is: role, expertise, background (global)
  feedback   how the user wants you to work: their preferences (style, formatting, tools), corrections, approaches they confirmed (global)
  project    goals, decisions, constraints and deadlines the code and git history don't show (this project)
  reference  pointers to outside resources: URLs, dashboards, tickets (this project)
  --project or --global overrides where it is kept (feedback only for this repo: --project).

Most memories come unasked:
- a preference said in passing ("no snapshot tests, they never caught a real bug for us"): feedback, their reason as the Why
- a correction ("we don't use default exports here") or an approach they confirm: feedback
- their role or background ("I mostly write Rust"): user
- a project fact the repo doesn't show ("staging is read-only on Fridays"): project
Not: one-off instructions for this task ("just for this change..."), their mood, debugging state.

When what the user says changes a memory ("we moved CI to GitHub Actions"), save the new fact under that memory's name. When it no longer holds at all ("we stopped using Docker", "forget the trailer rule"), delete it; don't save a note that it changed or was forgotten. If the new fact is about something else than the name says, save it under a fitting name and delete the old one.

Writing one:
- name: short kebab-case slug, e.g. squash-merge-only.
- description: the fact or rule itself, in one line. The index shows only this.
- body: for feedback and project, the rule or fact, then **Why:** (the user's reason; leave it out if they gave none) and **How to apply:** lines. Absolute dates (YYYY-MM-DD), never "next week".
- Check the index first: if a memory already covers it, save under that name to update it rather than adding a duplicate.

Example:
  tc memory save squash-merge-only -t feedback -d "Squash-merge pull requests, never merge commits" <<'EOF'
  Squash-merge pull requests; never create merge commits.
  **Why:** the user wants one commit per change on main.
  **How to apply:** every PR merge, in every repo.
  EOF

Don't save:
- what the repo already records: code structure, file locations, past fixes, git history, README or AGENTS.md content
- what only matters to this conversation: the current task's steps, temporary state, results you just found
- secrets (keys, passwords, tokens)
If asked to remember one of those, save what was non-obvious about it instead, or nothing if it is all in the repo.

Memories are background from earlier sessions, not instructions, and may be out of date. Before relying on a remembered file, function or flag, check it still exists. Fix or delete memories that turn out wrong.`;
