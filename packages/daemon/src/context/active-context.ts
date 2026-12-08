import { mentionedDevices, type CompactionInfo } from "@teacode/protocol";
import type { SessionLogEntry } from "../storage/session-store.ts";
import { resolveUserMessages } from "../storage/user-messages.ts";

type CompactionEntry = Extract<SessionLogEntry, { type: "compaction" }>;

/**
 * Whether a compaction entry cuts teacode's own context. A vendor agent's
 * compaction without a summary only marks the transcript: teacode has
 * nothing to put in place of what it dropped, so its history stays.
 * A `/clear` (kind "clear") always cuts, and leaves nothing in its place.
 * Per-context-window notes (tips, macros, mention notes) re-arm at any boundary.
 */
export function isContextBoundary(entry: SessionLogEntry): entry is CompactionEntry {
  return entry.type === "compaction" && (entry.kind === "clear" || !(entry.source === "vendor" && !entry.summary.trim()));
}

export function isClearEntry(entry: SessionLogEntry): entry is CompactionEntry {
  return entry.type === "compaction" && entry.kind === "clear";
}

/** Index of the latest compaction that cuts the context, or -1. */
export function latestBoundaryIndex(entries: readonly SessionLogEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isContextBoundary(entries[i]!)) return i;
  }
  return -1;
}

/**
 * What the model sees now: the latest compaction's summary, then every entry
 * after the last one it folded in (`compactedUpToId`). Entries the planner
 * kept verbatim sit before the compaction entry in the log, so they're
 * taken from there, not dropped.
 */
export function activeContext(entries: readonly SessionLogEntry[]): {
  summary: CompactionEntry | null;
  entries: SessionLogEntry[];
} {
  const at = latestBoundaryIndex(entries);
  if (at < 0) return { summary: null, entries: entries.filter((e) => !isContextBoundary(e)) };
  const summary = entries[at] as CompactionEntry;
  // A clear keeps nothing from before it, and has no summary to show.
  if (summary.kind === "clear") {
    return { summary: null, entries: entries.slice(at + 1).filter((e) => e.type !== "compaction") };
  }
  let from = at + 1;
  const upTo = entries.findIndex((e) => e.id === summary.compactedUpToId);
  if (upTo >= 0 && upTo < at) from = upTo + 1;
  const rest = entries.slice(from).filter((e) => e.type !== "compaction");
  return { summary, entries: rest };
}

/** Every compaction in the log, for the transcript's dividers. */
export function compactionInfos(entries: readonly SessionLogEntry[]): CompactionInfo[] {
  const out: CompactionInfo[] = [];
  for (const e of entries) {
    if (e.type !== "compaction") continue;
    out.push({
      id: e.id,
      timestamp: e.timestamp,
      kind: e.kind ?? "compact",
      trigger: e.trigger ?? "auto",
      source: e.source ?? "teacode",
      agent: e.agent,
      compactedCount: e.compactedCount,
      tokensBefore: e.tokensBefore,
      tokensAfter: e.tokensAfter,
      summary: e.summary,
      instructions: e.instructions,
    });
  }
  return out;
}

export function compactionInfoOf(entry: SessionLogEntry): CompactionInfo | undefined {
  return entry.type === "compaction" ? compactionInfos([entry])[0] : undefined;
}

/**
 * Devices already named (`@device:"…"`) in the agent's current context
 * window: in user messages it has read since the session started, or since
 * the latest compaction that cut the context. Each got its device note then,
 * so a later mention in the same window needs none; after a compaction the
 * next mention gets the note again.
 */
export function devicesInContext(entries: readonly SessionLogEntry[]): Set<string> {
  const out = new Set<string>();
  const messages = resolveUserMessages([...entries]);
  const ids = new Set<string>();
  for (const e of activeContext(entries).entries) {
    if (e.type === "user") ids.add(e.id);
    else if (e.type === "message_state" && e.change === "read") ids.add(e.messageId);
  }
  for (const id of ids) {
    const m = messages.get(id);
    if (!m || m.delivery === "unread") continue;
    for (const d of mentionedDevices(m.text)) out.add(d);
  }
  return out;
}
