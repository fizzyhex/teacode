// Context usage (the composer's ring) and compaction (`/compact`, the
// transcript's in-progress divider) for the open session.
import { batch, signal } from "@preact/signals";
import type { CompactionInfo, ContextUsage, DaemonEvent, SessionDetail } from "../lib/protocol.ts";
import { activeSession, activeSubagentId, rpc, showToast } from "./store.ts";

export { clearKeepArg, formatTokens, parseClearCommand, parseCompactCommand, ringTone } from "../lib/context-usage.ts";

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
  } else if (event.type === "session.cleared") {
    if (event.sessionId === openId) void reloadClearedSession(event.sessionId, event.subagentId);
  } else if (event.type === "compaction.finished") {
    if (compactionInProgress.value?.sessionId === event.sessionId) compactionInProgress.value = null;
    if (event.sessionId === openId && event.note) showToast(event.note);
  }
}

/**
 * After a default `/clear` (or its Undo), from any client: reload the open
 * session so its old timeline goes. A main-conversation clear closes its
 * subagent tabs, so their view falls back to the main chat.
 */
async function reloadClearedSession(sessionId: string, subagentId?: string): Promise<void> {
  try {
    const detail = await rpc.call<SessionDetail>("session.get", { id: sessionId });
    if (activeSession.value?.id !== sessionId) return;
    batch(() => {
      activeSession.value = detail;
      const sub = activeSubagentId.value;
      if (!subagentId && sub && !detail.subagents.some((s) => s.id === sub)) activeSubagentId.value = null;
    });
    void loadContextUsage(sessionId);
  } catch {
    // The next open reloads it.
  }
}

/**
 * `/clear [keep]` on the active tab (a subagent's, else the main
 * conversation). Default: the conversation starts over and its transcript
 * goes (archived by the daemon); `keep`: only the model's context is cut,
 * at an inline divider. A toast offers Undo while nothing has followed.
 */
export async function runClear(keep = false): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  const subagentId = activeSubagentId.value ?? undefined;
  const target = { sessionId: session.id, ...(subagentId ? { subagentId } : {}) };
  try {
    const res = await rpc.call<{ compaction?: CompactionInfo; archiveId?: string; note?: string }>("context.clear", {
      ...target,
      ...(keep ? { keep: true } : {}),
    });
    const clearId = res?.compaction?.id ?? res?.archiveId;
    if (!clearId) {
      showToast(res?.note ?? "Nothing to clear.");
      return;
    }
    showToast(res.archiveId ? "Conversation cleared" : "Context cleared", {
      ms: 6000,
      action: {
        label: "Undo",
        run: () =>
          void rpc.call("context.restore", { ...target, clearId }).catch((err: unknown) => {
            showToast(err instanceof Error ? err.message : "Could not undo.");
          }),
      },
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not clear the context.");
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
