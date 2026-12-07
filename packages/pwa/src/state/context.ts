// Context usage (the composer's ring) and compaction (`/compact`, the
// transcript's in-progress divider) for the open session.
import { signal } from "@preact/signals";
import type { ContextUsage, DaemonEvent } from "../lib/protocol.ts";
import { activeSession, rpc, showToast } from "./store.ts";

export { formatTokens, parseCompactCommand, ringTone } from "../lib/context-usage.ts";

/** The open session's context usage, as the daemon last reported it. */
export const contextUsage = signal<ContextUsage | null>(null);
/** A compaction running in the open session: the transcript shows it where it will land. */
export const compactionInProgress = signal<{ sessionId: string; startedAt: string } | null>(null);

export async function loadContextUsage(sessionId: string): Promise<void> {
  try {
    const usage = await rpc.call<ContextUsage | null>("context.usage", { sessionId });
    if (activeSession.value?.id === sessionId) contextUsage.value = usage ?? null;
  } catch {
    // Older daemons: no ring.
    if (activeSession.value?.id === sessionId) contextUsage.value = null;
  }
}

/** Context and compaction events; the session's compactions list itself is the reducer's. */
export function applyContextEvent(event: DaemonEvent): void {
  const openId = activeSession.value?.id;
  if (event.type === "context.updated") {
    if (event.sessionId === openId) contextUsage.value = event.usage;
  } else if (event.type === "compaction.started") {
    if (event.sessionId === openId) {
      compactionInProgress.value = { sessionId: event.sessionId, startedAt: event.startedAt ?? new Date().toISOString() };
    }
  } else if (event.type === "compaction.finished") {
    if (compactionInProgress.value?.sessionId === event.sessionId) compactionInProgress.value = null;
    if (event.sessionId === openId && event.note) showToast(event.note);
  }
}

/** `/compact [instructions]`: teacode's compaction, or the vendor agent's own. */
export async function runCompaction(instructions?: string): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  const text = instructions?.trim();
  try {
    await rpc.call("compaction.run", { sessionId: session.id, ...(text ? { instructions: text } : {}) });
  } catch (err) {
    compactionInProgress.value = null;
    showToast(err instanceof Error ? err.message : "Could not compact.");
  }
}
