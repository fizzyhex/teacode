import type { AgentRole } from "@teacode/protocol";
import { readSettings } from "../storage/settings.ts";
import { runMemoryCommand, type MemoryCommandResult } from "./memory-command.ts";
import { memoryEnabledFor } from "./memory-prompt.ts";
import {
  clip,
  INDEX_DESCRIPTION_MAX,
  INDEX_NOTE_MAX_CHARS,
  readScope,
  rebuildIndex,
  scopesFor,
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
export function formatMemoryIndexNote(scopes: MemoryScopes, sections: { project: MemoryRecord[]; global: MemoryRecord[] }): string {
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
      const line = `- ${r.name} [${r.type}]: ${clip(r.description, INDEX_DESCRIPTION_MAX)}`;
      if (size + line.length + 1 > INDEX_NOTE_MAX_CHARS) break outer;
      lines.push(line);
      size += line.length + 1;
      shown++;
    }
  }
  if (shown < total) lines.push(`… ${total - shown} more: \`tc memory list\``);
  return `<note>\n${lines.join("\n")}\n</note>`;
}

export class MemoryService {
  constructor(private readonly opts: { home: string; sessionsRoot?: () => string | undefined }) {}

  /** The owner's switch (settings.json `memory`). */
  settingOn(): boolean {
    return readSettings(this.opts.home).memory;
  }

  /** See memoryEnabledFor: the one gate. */
  enabledFor(opts: { role?: AgentRole; provider?: string; model?: string } = {}): boolean {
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
    return formatMemoryIndexNote(scopes, {
      project: scopes.project ? readScope(scopes.project.dir, "project") : [],
      global: readScope(scopes.global, "global"),
    });
  }

  run(args: string[], stdin: string | null, cwd?: string): MemoryCommandResult {
    return runMemoryCommand(args, stdin, { scopes: this.scopes(cwd), now: new Date() });
  }
}
