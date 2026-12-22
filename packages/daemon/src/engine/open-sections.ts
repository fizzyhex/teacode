import type { ChatSection, SectionAuthor, SessionDetail } from "@teacode/protocol";

/** A section file picked for a reply before its text is known. */
export interface SectionTarget {
  id: string;
  path: string;
  displayPath: string;
}

/** A reply being streamed, as its `section.delta` events describe it. */
export interface OpenSection {
  target: SectionTarget;
  text: string;
  author: SectionAuthor;
  createdAt: string;
}

/**
 * The replies a turn has streamed to clients (`section.delta`) but not yet
 * written. However the turn ends (done, stopped, failed), what is left is
 * written, so no client is left holding a reply that never lands.
 */
export class OpenSections {
  private readonly open = new Map<string, OpenSection>();

  constructor(readonly subagentId?: string) {}

  /** The reply's text so far. Call with no await before its `section.delta`, so the two never disagree. */
  update(section: OpenSection): void {
    this.open.set(section.target.id, section);
  }

  /** Written: nothing left to settle. */
  settle(id: string): void {
    this.open.delete(id);
  }

  /** Every reply still open, in the order it began. */
  all(): OpenSection[] {
    return [...this.open.values()];
  }

  /** Write what is still open and has text (`write`), each staying readable here until it has landed; the set empties. */
  async settleAll(write: (section: OpenSection) => Promise<void>): Promise<void> {
    for (const section of this.all()) {
      if (section.text.trim()) await write(section).catch(() => {});
      this.open.delete(section.target.id);
    }
  }
}

/** The open replies of every running turn, by session: what a client opening one mid-reply has missed. */
export class LiveReplies {
  private readonly bySession = new Map<string, Set<OpenSections>>();

  /** Sessions with a turn registered. */
  get size(): number {
    return this.bySession.size;
  }

  /** A turn begins: its open replies, reachable until `end`. */
  begin(sessionId: string, subagentId?: string): OpenSections {
    const turn = new OpenSections(subagentId);
    const turns = this.bySession.get(sessionId);
    if (turns) turns.add(turn);
    else this.bySession.set(sessionId, new Set([turn]));
    return turn;
  }

  end(sessionId: string, turn: OpenSections): void {
    const turns = this.bySession.get(sessionId);
    if (turns?.delete(turn) && turns.size === 0) this.bySession.delete(sessionId);
  }

  /**
   * Put the replies being written into `detail`, or bring the ones put there
   * before up to now. One already on disk stays as it was read. Synchronous:
   * with no await before `detail` is sent, the next `section.delta` a client
   * gets continues exactly where the text here ends.
   */
  addTo(detail: SessionDetail): void {
    for (const turn of this.bySession.get(detail.id) ?? []) {
      const sections = sectionsOf(detail, turn.subagentId);
      if (!sections) continue;
      for (const { target, text, author, createdAt } of turn.all()) {
        const there = sections.find((s) => s.id === target.id);
        if (there && !there.streaming) continue;
        if (there) there.content = text;
        else {
          sections.push({
            ...target,
            content: text,
            pinned: false,
            agentId: author.agent,
            author,
            subagentId: turn.subagentId,
            createdAt,
            updatedAt: new Date().toISOString(),
            streaming: true,
          });
        }
      }
    }
  }
}

/** The replies of `detail`'s main conversation, or of one of its subagents. */
export function sectionsOf(detail: SessionDetail, subagentId: string | undefined): ChatSection[] | undefined {
  return subagentId ? detail.subagents.find((s) => s.id === subagentId)?.sections : detail.sections;
}
