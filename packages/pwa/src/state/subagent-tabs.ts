import { signal } from "@preact/signals";
import type { DaemonEvent, SessionDetail, SubagentDetail } from "../lib/protocol.ts";

/**
 * Which subagent pills (the desktop's subagent tabs) this client shows.
 *
 * A subagent's pill closes by itself when the subagent hands back (finished,
 * failed or stopped), unless this client is looking at it then: the user is
 * reading it, and it stays open (switching away later doesn't close it, as
 * on the desktop). Its parent's card ("Open …") brings it back, as does
 * anything else that opens it. Subagents that had already finished when this client first sees
 * them (opening a session) start closed the same way: only running ones show.
 * Each client decides for itself: this is not `subagent.close`, which would
 * stop the subagent and hide it for every client.
 */
export const closedSubagentTabs = signal<ReadonlySet<string>>(new Set());

/** Subagents this client has seen, so a reload doesn't close what the user opened again. */
const known = new Set<string>();

const tabKey = (sessionId: string, subagentId: string) => `${sessionId}:${subagentId}`;

function close(keys: string[]): void {
  // peek: these run in effects, which mustn't depend on what they change.
  const closed = closedSubagentTabs.peek();
  const fresh = keys.filter((k) => !closed.has(k));
  if (fresh.length === 0) return;
  closedSubagentTabs.value = new Set([...closed, ...fresh]);
}

/** The session's pills: those not closed, and the one being viewed. */
export function openSubagentPills(session: SessionDetail, viewing: string | null): SubagentDetail[] {
  const closed = closedSubagentTabs.value;
  return session.subagents.filter((s) => s.id === viewing || !closed.has(tabKey(session.id, s.id)));
}

/** A session's detail as this client has it: subagents it sees for the first time start closed once finished. */
export function settleSubagentTabs(session: SessionDetail | null, viewing: string | null): void {
  if (!session) return;
  const closing: string[] = [];
  for (const sub of session.subagents) {
    const key = tabKey(session.id, sub.id);
    if (known.has(key)) continue;
    known.add(key);
    if (sub.status !== "running" && sub.id !== viewing) closing.push(key);
  }
  close(closing);
}

/** Subagent `subagentId` is being viewed: its pill is open (and stays open after). */
export function openSubagentTab(sessionId: string | undefined, subagentId: string | null): void {
  if (!sessionId || !subagentId) return;
  const key = tabKey(sessionId, subagentId);
  known.add(key);
  if (!closedSubagentTabs.peek().has(key)) return;
  const next = new Set(closedSubagentTabs.peek());
  next.delete(key);
  closedSubagentTabs.value = next;
}

/**
 * A daemon event for the pills: a subagent that starts shows, one that hands
 * back closes unless it's the one being viewed (`viewing`: the open session
 * and subagent).
 */
export function applySubagentTabsEvent(event: DaemonEvent, viewing: { sessionId?: string; subagentId: string | null }): void {
  if (event.type === "subagent.spawned") {
    openSubagentTab(event.sessionId, event.subagentId);
  } else if (event.type === "subagent.finished") {
    const key = tabKey(event.sessionId, event.subagentId);
    known.add(key);
    if (viewing.sessionId === event.sessionId && viewing.subagentId === event.subagentId) return;
    close([key]);
  }
}

/** Forget every pill's state (signing out; tests). */
export function resetSubagentTabs(): void {
  known.clear();
  closedSubagentTabs.value = new Set();
}
