/** A section file picked for a reply before its text is known. */
export interface SectionTarget {
  id: string;
  path: string;
  displayPath: string;
}

/**
 * The replies a turn has streamed to clients (`section.delta`) but not yet
 * written. However the turn ends (done, stopped, failed), what is left is
 * written, so no client is left holding a reply that never lands.
 */
export class OpenSections {
  private readonly open = new Map<string, { target: SectionTarget; text: string }>();

  /** The reply's text so far. */
  update(target: SectionTarget, text: string): void {
    this.open.set(target.id, { target, text });
  }

  /** Written: nothing left to settle. */
  settle(id: string): void {
    this.open.delete(id);
  }

  /** What is still open and has text, in the order it began; the set empties. */
  take(): Array<{ target: SectionTarget; text: string }> {
    const out = [...this.open.values()].filter((o) => o.text.trim().length > 0);
    this.open.clear();
    return out;
  }
}
