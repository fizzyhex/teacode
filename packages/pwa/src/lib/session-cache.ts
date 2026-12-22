// Sessions the user was just in, kept so going back shows them at once while
// `session.get` fetches the current one. Events for a session that isn't open
// don't reach this page, so what is kept here is only ever shown until the
// fresh detail lands (state/store.ts openSession). Memory only, and small:
// phones have little of it.

import type { SessionDetail, SessionSummary } from "./protocol.ts";

/** Sessions kept at most. */
export const MAX_KEPT_SESSIONS = 8;
/** Messages, replies and tool calls kept at most, over all of them: about four very long sessions. */
export const MAX_KEPT_ITEMS = 16_000;

function itemCount(d: SessionDetail): number {
  let n = d.messages.length + d.sections.length + d.tools.length;
  for (const s of d.subagents) n += s.messages.length + s.sections.length + s.tools.length;
  return n;
}

export class SessionCache {
  /** Least recently kept first. */
  private readonly kept = new Map<string, { detail: SessionDetail; items: number }>();
  private items = 0;

  constructor(
    private readonly maxSessions = MAX_KEPT_SESSIONS,
    private readonly maxItems = MAX_KEPT_ITEMS,
  ) {}

  get size(): number {
    return this.kept.size;
  }

  get(id: string): SessionDetail | null {
    return this.kept.get(id)?.detail ?? null;
  }

  put(detail: SessionDetail): void {
    this.drop(detail.id);
    const items = itemCount(detail);
    if (items > this.maxItems) return;
    this.kept.set(detail.id, { detail, items });
    this.items += items;
    for (const id of this.kept.keys()) {
      if (this.kept.size <= this.maxSessions && this.items <= this.maxItems) break;
      this.drop(id);
    }
  }

  drop(id: string): void {
    const old = this.kept.get(id);
    if (!old) return;
    this.items -= old.items;
    this.kept.delete(id);
  }

  clear(): void {
    this.kept.clear();
    this.items = 0;
  }
}

/**
 * `detail` with what the sessions list knows of it, which stays current while
 * it isn't open: its title, folder, whether a turn runs.
 */
export function withSummary(detail: SessionDetail, summary: SessionSummary | undefined): SessionDetail {
  if (!summary) return detail;
  return {
    ...detail,
    ...summary,
    // These leave the summary when they stop applying: a spread alone would keep the old ones.
    activeTurn: summary.activeTurn,
    pendingCwd: summary.pendingCwd,
    cwdAuto: summary.cwdAuto,
    approvalMode: summary.approvalMode,
    sandboxed: summary.sandboxed,
    adapters: summary.adapters,
  };
}

/** A session just created, as `session.get` would give it. */
export function emptyDetail(summary: SessionSummary): SessionDetail {
  return {
    ...summary,
    compactions: [],
    messages: [],
    sections: [],
    tools: [],
    turns: [],
    subagents: [],
    browsers: [],
    schedules: [],
    hasInterruptedWork: false,
  };
}

/** `next`, with the sessions that haven't changed since `before` as the same objects, so their rows aren't drawn again. */
export function keepSame(before: readonly SessionSummary[], next: SessionSummary[]): SessionSummary[] {
  if (before.length === 0) return next;
  const old = new Map(before.map((s) => [s.id, s]));
  return next.map((s) => {
    const was = old.get(s.id);
    return was && JSON.stringify(was) === JSON.stringify(s) ? was : s;
  });
}
