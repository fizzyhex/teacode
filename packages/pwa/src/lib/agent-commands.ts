// Vendor agents' own slash commands (Claude Code's `/review`, skills, …) in the
// `/` picker, after teacode's. A catalog can hold a thousand entries, so each
// is lowered once when it arrives and the picker renders at most a page.

import type { AgentCommand, ModelInfo } from "./protocol.ts";

export interface CatalogEntry {
  command: AgentCommand;
  name: string;
  description: string;
}

export type AgentCommandCatalog = readonly CatalogEntry[];

/** Rows the picker renders at most. */
export const AGENT_COMMAND_CAP = 50;

export function buildCatalog(commands: readonly AgentCommand[]): AgentCommandCatalog {
  const seen = new Set<string>();
  const out: CatalogEntry[] = [];
  for (const command of commands) {
    const name = command.name.replace(/^\//, "").toLowerCase();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push({ command, name, description: (command.description ?? "").toLowerCase() });
  }
  return out;
}

/**
 * Catalog entries matching `query`, best first (name prefix, then name
 * substring, then description), skipping names teacode's own commands take.
 */
export function filterAgentCommands(
  catalog: AgentCommandCatalog,
  query: string,
  taken: readonly string[] = [],
  cap = AGENT_COMMAND_CAP,
): AgentCommand[] {
  const q = query.trim().toLowerCase();
  const takenSet = new Set(taken.map((t) => t.toLowerCase()));
  const buckets: AgentCommand[][] = [[], [], []];
  for (const e of catalog) {
    if (takenSet.has(e.name)) continue;
    let rank: number;
    if (!q || e.name.startsWith(q)) rank = 0;
    else if (e.name.includes(q)) rank = 1;
    else if (e.description.includes(q)) rank = 2;
    else continue;
    buckets[rank]!.push(e.command);
    // Prefix hits fill the page first: stop early once it can't change.
    if (rank === 0 && buckets[0]!.length >= cap) break;
  }
  return [...buckets[0]!, ...buckets[1]!, ...buckets[2]!].slice(0, cap);
}

/**
 * The provider whose commands the picker lists: the model the message goes
 * to, when it is a local vendor agent with a catalog (not a linked device's).
 */
export function commandProvider(
  target: Pick<ModelInfo, "provider"> | null | undefined,
  catalogs: Readonly<Record<string, AgentCommandCatalog>>,
): string | null {
  const p = target?.provider;
  if (!p || p.startsWith("remote:")) return null;
  return catalogs[p] && catalogs[p]!.length > 0 ? p : null;
}

/** What picking a command leaves in the composer: `/name ` with the caret after the space. */
export function commandInsert(command: AgentCommand): { text: string; cursor: number } {
  const text = `/${command.name.replace(/^\//, "")} `;
  return { text, cursor: text.length };
}
