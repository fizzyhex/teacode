import type { AgentRole, ModelInfo } from "@teacode/protocol";
import { teacodeKeeps } from "../context/model-behavior.ts";

/**
 * The capability key of teacode's memory: the prompt section, the index note
 * and `tc memory`. Stock mode (per-model "the vendor already has this") keys
 * its switches by these names.
 */
export const MEMORY_CAPABILITY = "memory" as const;

/**
 * The one gate for memory: whether this agent gets the memory prompt section
 * (or the vendor line), the index note and a working `tc memory`. Off unless
 * the owner turned it on (Settings -> Devices -> This device -> Memory); only
 * the default role (not the researcher or licensing agents); and not for a
 * vendor agent in stock mode that keeps memory of its own (Claude Code, Gemini
 * CLI: `teacodeKeeps(model, "memory")`).
 */
export function memoryEnabledFor(opts: { settingOn: boolean; role?: AgentRole; model?: MemoryGateModel }): boolean {
  if (!opts.settingOn || (opts.role ?? "default") !== "default") return false;
  return !opts.model || teacodeKeeps(opts.model, MEMORY_CAPABILITY);
}

/** What the gate reads of a model: its provider and transport, and whether stock mode is on. */
export type MemoryGateModel = Pick<ModelInfo, "provider" | "transport" | "stock">;

export { MEMORY_PROMPT_SECTION, NATIVE_MEMORY_LINE } from "./memory-text.ts";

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
