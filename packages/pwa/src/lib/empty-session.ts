import type { SessionDetail, SessionSummary } from "./protocol.ts";

/** What is known about a session the user is leaving. */
export interface EmptySessionFacts {
  id: string;
  /** This page created it (this run only: a reload forgets, so older sessions are never deleted). */
  createdHere: boolean;
  /** Only the owner may delete; a viewer or share-link guest never does. */
  owner: boolean;
  /** The composer holds text or a staged attachment. */
  hasComposerContent: boolean;
  /** The session's row in the list, if it is listed. */
  summary?: SessionSummary | null;
  /** Its open detail, or null when it never finished loading. */
  detail?: SessionDetail | null;
}

/** A linked device's session (`@<deviceId>/<id>`): that device's, never ours to delete. */
export function isPeerSessionId(id: string): boolean {
  return id.startsWith("@");
}

function busyOrHasTerminal(s: SessionSummary): boolean {
  return (
    Boolean(s.activeTurn) ||
    s.runningTools > 0 ||
    s.runningSubagents > 0 ||
    (s.scheduledCount ?? 0) > 0 ||
    (s.agents ?? []).some((a) => a.kind === "terminal" || a.working)
  );
}

/**
 * Whether leaving this session should delete it: the same rules as the
 * desktop app's `is_empty_session`, narrowed to sessions this page created.
 * Without a loaded detail it is empty only if this page created it.
 */
export function isEmptySession(f: EmptySessionFacts): boolean {
  if (!f.owner || !f.createdHere || isPeerSessionId(f.id)) return false;
  if (f.hasComposerContent) return false;
  if (f.summary && busyOrHasTerminal(f.summary)) return false;
  const d = f.detail;
  if (!d) return true;
  return (
    d.messages.length === 0 &&
    d.sections.length === 0 &&
    d.tools.length === 0 &&
    d.turns.length === 0 &&
    d.subagents.length === 0 &&
    d.browsers.length === 0 &&
    d.schedules.length === 0 &&
    !d.activeTurn &&
    !busyOrHasTerminal(d)
  );
}

/** Whether an open session shows the home view: nothing has been said or done in it yet. */
export function isHome(d: SessionDetail): boolean {
  return (
    d.messages.length === 0 &&
    d.sections.length === 0 &&
    d.tools.length === 0 &&
    d.turns.length === 0 &&
    d.subagents.length === 0 &&
    (d.asks?.length ?? 0) === 0 &&
    !d.activeTurn
  );
}
