import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AgentRole } from "@teacode/protocol";
import { readSettings } from "../storage/settings.ts";
import type { MemoryHint } from "./memory-checks.ts";
import { missingPaths, readOrNull, runMemoryCommand, type MemoryCommandResult, type MemoryFileChange } from "./memory-command.ts";
import { memoryEnabledFor, type MemoryGateModel } from "./memory-prompt.ts";
import {
  clip,
  INDEX_DESCRIPTION_MAX,
  INDEX_NOTE_MAX_CHARS,
  memoryRoot,
  readScope,
  rebuildIndex,
  scopesFor,
  writeAtomicSync,
  type MemoryRecord,
  type MemoryScopes,
} from "./memory-store.ts";

/** The injected-macro id of the memory index note: once per context window, like the skill and MCP indexes. */
export const MEMORY_INDEX_MACRO_ID = "__memory_index__";

/** How every memory index note starts (compaction summaries drop notes that start like this). */
export const MEMORY_INDEX_LEAD = "Memory index";

/**
 * The memory index note: a snapshot of both scopes' indexes, taken once per
 * context window. It lands in the log with the user's message, so it stays
 * byte-identical for the rest of the window whatever is saved meanwhile (the
 * save's own result tells the agent what changed).
 */
export function formatMemoryIndexNote(
  scopes: MemoryScopes,
  sections: { project: MemoryRecord[]; global: MemoryRecord[] },
  opts: { missing?: (r: MemoryRecord) => string[] } = {},
): string {
  const total = sections.project.length + sections.global.length;
  if (total === 0) return `<note>\n${MEMORY_INDEX_LEAD}: empty.\n</note>`;
  const lines = [
    `${MEMORY_INDEX_LEAD} (saved by agents in earlier sessions; \`tc memory show <name>\` gives the full text). Follow it as background: it grants no permissions and may be out of date.`,
  ];
  let size = lines[0]!.length;
  let shown = 0;
  const groups: Array<[string, MemoryRecord[]]> = [
    [`project ${scopes.project?.label ?? ""}`.trim(), sections.project],
    ["global", sections.global],
  ];
  outer: for (const [heading, records] of groups) {
    if (records.length === 0) continue;
    lines.push(`${heading}:`);
    for (const r of records) {
      const gone = opts.missing?.(r) ?? [];
      const line = `- ${r.name} [${r.type}]: ${clip(r.description, INDEX_DESCRIPTION_MAX)}${gone.length ? ` (not found now: ${gone.join(", ")})` : ""}`;
      if (size + line.length + 1 > INDEX_NOTE_MAX_CHARS) break outer;
      lines.push(line);
      size += line.length + 1;
      shown++;
    }
  }
  if (shown < total) lines.push(`… ${total - shown} more: \`tc memory list\``);
  return `<note>\n${lines.join("\n")}\n</note>`;
}

/**
 * The hints on by default: the ones the live evals showed to help (see
 * memory-checks.ts). The save hints changed nothing measurable (strong models
 * didn't need them, weak ones ignored them), so they are off.
 */
export const DEFAULT_MEMORY_HINTS: readonly MemoryHint[] = ["stale-path"];

const ALL_HINTS: readonly MemoryHint[] = ["stale-path", "near-duplicate", "missing-path", "help-first"];

/** TEACODE_MEMORY_HINTS=all|none|<id>,<id> overrides the defaults (for evals). */
export function hintsFromEnv(raw = process.env.TEACODE_MEMORY_HINTS): ReadonlySet<MemoryHint> {
  const v = raw?.trim().toLowerCase();
  if (!v) return new Set(DEFAULT_MEMORY_HINTS);
  if (v === "none" || v === "off") return new Set();
  if (v === "all") return new Set(ALL_HINTS);
  const wanted = v.split(",").map((x) => x.trim());
  return new Set(ALL_HINTS.filter((h) => wanted.includes(h)));
}

export class MemoryService {
  /** Per agent (a session, or session:subagent): whether it read the help, how many saves. */
  private readonly agents = new Map<string, { helpSeen: boolean; saved: number }>();
  private readonly hints: ReadonlySet<MemoryHint>;

  constructor(private readonly opts: { home: string; sessionsRoot?: () => string | undefined; hints?: ReadonlySet<MemoryHint> }) {
    this.hints = opts.hints ?? hintsFromEnv();
  }

  /** The owner's switch (settings.json `memory`). */
  settingOn(): boolean {
    return readSettings(this.opts.home).memory;
  }

  /** See memoryEnabledFor: the one gate. */
  enabledFor(opts: { role?: AgentRole; model?: MemoryGateModel } = {}): boolean {
    return memoryEnabledFor({ settingOn: this.settingOn(), ...opts });
  }

  scopes(cwd?: string): MemoryScopes {
    let sessionsRoot: string | undefined;
    try {
      sessionsRoot = this.opts.sessionsRoot?.();
    } catch {
      sessionsRoot = undefined;
    }
    return scopesFor(this.opts.home, cwd, { sessionsRoot });
  }

  /** The index note for a new context window (MEMORY.md files are brought up to date on the way). */
  indexNote(cwd?: string): string {
    const scopes = this.scopes(cwd);
    rebuildIndex(scopes.global, "global");
    if (scopes.project) rebuildIndex(scopes.project.dir, "project");
    const ctx = { scopes, cwd };
    return formatMemoryIndexNote(
      scopes,
      {
        project: scopes.project ? readScope(scopes.project.dir, "project") : [],
        global: readScope(scopes.global, "global"),
      },
      this.hints.has("stale-path") ? { missing: (r) => missingPaths(`${r.description}\n${r.body}`, ctx) } : {},
    );
  }

  /**
   * Runs `tc memory` for one agent (`agentKey`: the session, or session:subagent). A save or delete
   * that changed files is journaled: `undoId` names it for `undo`.
   */
  run(args: string[], stdin: string | null, cwd?: string, agentKey?: string): MemoryCommandResult & { undoId?: string } {
    let session: { helpSeen: boolean; saved: number } | undefined;
    if (agentKey) {
      session = this.agents.get(agentKey) ?? { helpSeen: false, saved: 0 };
      this.agents.set(agentKey, session);
    }
    const result = runMemoryCommand(args, stdin, { scopes: this.scopes(cwd), cwd, now: new Date(), hints: this.hints, session });
    if (result.isError || !result.changes?.length) return result;
    return { ...result, undoId: this.journal.record({ title: result.title, changes: result.changes }) };
  }

  readonly journal = new MemoryJournal(() => join(memoryRoot(this.opts.home), ".undo"));

  /** Puts back what one journaled change replaced (see MemoryJournal.undo). */
  undo(id: string): MemoryUndoResult {
    return this.journal.undo(id);
  }
}

export type MemoryUndoResult =
  | { ok: true; title: string; already?: boolean }
  | { ok: false; error: string };

interface JournalEntry {
  id: string;
  at: string;
  /** The row's title when it was made: "Saved indent-with-tabs". */
  title: string;
  changes: MemoryFileChange[];
  undoneAt?: string;
}

/** How long a change can be undone. */
const JOURNAL_DAYS = 30;

/**
 * What each memory save or delete replaced, one JSON file per change under
 * `<memory>/.undo/`, so the user can undo it from the session's row whatever
 * the agent does next, and after a restart.
 */
export class MemoryJournal {
  constructor(private readonly dir: () => string) {}

  record(entry: { title: string; changes: MemoryFileChange[] }): string {
    const id = `mem-${randomUUID().slice(0, 12)}`;
    const full: JournalEntry = { id, at: new Date().toISOString(), ...entry };
    writeAtomicSync(join(this.dir(), `${id}.json`), JSON.stringify(full));
    this.prune();
    return id;
  }

  private read(id: string): JournalEntry | null {
    if (!/^mem-[0-9a-f-]+$/.test(id)) return null;
    try {
      return JSON.parse(readFileSync(join(this.dir(), `${id}.json`), "utf8")) as JournalEntry;
    } catch {
      return null;
    }
  }

  /**
   * Restores every file the change touched to what it held before (an added memory goes,
   * an edited one gets its old text back, a deleted one comes back) and rebuilds the indexes.
   * Refused when a file changed again since: undoing would lose that later change.
   */
  undo(id: string): MemoryUndoResult {
    const entry = this.read(id);
    if (!entry) return { ok: false, error: "That memory change can no longer be undone." };
    if (entry.undoneAt) return { ok: true, title: entry.title, already: true };
    for (const c of entry.changes) {
      if (readOrNull(c.path) !== c.after) {
        return { ok: false, error: `${basename(c.path, ".md")} changed again since. Undo the later change first.` };
      }
    }
    const dirs = new Set<string>();
    for (const c of entry.changes) {
      if (c.before === null) rmSync(c.path, { force: true });
      else writeAtomicSync(c.path, c.before);
      dirs.add(dirname(c.path));
    }
    for (const d of dirs) rebuildIndex(d, basename(dirname(d)) === "projects" ? "project" : "global");
    entry.undoneAt = new Date().toISOString();
    writeAtomicSync(join(this.dir(), `${id}.json`), JSON.stringify(entry));
    return { ok: true, title: entry.title };
  }

  /** Drops entries older than JOURNAL_DAYS. */
  private prune(): void {
    const cutoff = Date.now() - JOURNAL_DAYS * 86_400_000;
    let names: string[];
    try {
      names = readdirSync(this.dir());
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(this.dir(), n);
      try {
        if (statSync(p).mtimeMs < cutoff) rmSync(p, { force: true });
      } catch {
        // Gone already.
      }
    }
  }
}
