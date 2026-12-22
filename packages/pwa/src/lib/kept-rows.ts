/**
 * Rows as they were last drawn. Preact skips an element it is handed again, so
 * a change to one session (or one more word of a reply) redraws that row alone,
 * not the hundreds around it.
 */
export class KeptRows<T> {
  private readonly kept = new Map<string, { shows: readonly unknown[]; row: T }>();

  /** `id`'s row: the kept one while everything it shows (`shows`) is the same, else a new one. */
  row(id: string, shows: readonly unknown[], draw: () => T): T {
    const old = this.kept.get(id);
    if (old && old.shows.length === shows.length && old.shows.every((v, i) => Object.is(v, shows[i]))) return old.row;
    const row = draw();
    // Rows long gone don't pile up.
    if (!old && this.kept.size >= 5_000) this.kept.clear();
    this.kept.set(id, { shows, row });
    return row;
  }
}
