// How much of a transcript is in the page. A long session has thousands of
// messages and tool calls, and drawing them all takes a phone seconds, so its
// end is drawn first, then the rest in small steps while the page is idle. A
// very long one stops at a limit; what is before it is drawn as the reader
// scrolls up to it (components/Transcript.tsx).
//
// Where the page starts is kept as a time, not an index: replies arriving and
// a turn's tool calls folding away regroup the rows, but never move it.

/** A row group as the transcript has it (lib/turn-tools.ts FoldUnit), with its times. */
export type WindowUnit =
  | { kind: "item"; item: { sortKey: string; data?: unknown } }
  | { kind: "folded"; open: boolean; items: ReadonlyArray<{ sortKey: string }> };

/** Drawn at once when a session opens: a screenful, mostly (Transcript.tsx draws more if it isn't). */
export const FIRST_ROWS = 10;
/** Drawn in each idle step: small, so a tap never waits long behind one. */
export const IDLE_STEP_ROWS = 12;
/** Drawn each time the reader nears the start. */
export const STEP_ROWS = 40;
/** Idle steps stop here; an ordinary session is all in the page well before it. */
export const IDLE_ROWS = 400;
/** The start of the transcript: everything is in the page. */
export const WHOLE = "";

/** Characters of a reply that cost about as much to draw as a tool row. */
const ROW_CHARS = 1_500;

function cost(unit: WindowUnit): number {
  // Folded tool calls take no part: closed ones are drawn on their own budget (foldsFrom).
  if (unit.kind === "folded") return unit.open ? unit.items.length : 0;
  const content = (unit.item.data as { content?: unknown } | undefined)?.content;
  return 1 + (typeof content === "string" ? Math.floor(content.length / ROW_CHARS) : 0);
}

const startOf = (u: WindowUnit) => (u.kind === "folded" ? u.items[0]!.sortKey : u.item.sortKey);
const endOf = (u: WindowUnit) => (u.kind === "folded" ? u.items[u.items.length - 1]!.sortKey : u.item.sortKey);

/** The first unit in the page when it starts at `from`. */
export function firstShown(units: readonly WindowUnit[], from: string): number {
  if (from === WHOLE) return 0;
  // Units are in time order.
  let lo = 0;
  let hi = units.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (endOf(units[mid]!) >= from) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Where the page starts once at least `rows` more rows before `from` (null: from the end) are in it. */
export function startEarlier(units: readonly WindowUnit[], from: string | null, rows: number): string {
  let i = from === null ? units.length : firstShown(units, from);
  let spent = 0;
  while (i > 0 && spent < rows) spent += cost(units[--i]!);
  return i === 0 ? WHOLE : startOf(units[i]!);
}

/** Rows in the page when it starts at `from`. */
export function shownRows(units: readonly WindowUnit[], from: string): number {
  let n = 0;
  for (let i = firstShown(units, from); i < units.length; i++) n += cost(units[i]!);
  return n;
}

/** The first unit whose closed fold has its `tools` nearest the end in the page (hidden, for find in page). */
export function foldsFrom(units: readonly WindowUnit[], tools: number): number {
  let i = units.length;
  let spent = 0;
  while (i > 0 && spent < tools) {
    const u = units[--i]!;
    if (u.kind === "folded" && !u.open) spent += u.items.length;
  }
  return i;
}

// ---------------------------------------------------------------------------
// Where the reader was in each session
// ---------------------------------------------------------------------------

export interface ReadingPlace {
  /** Where the page started. */
  from: string;
  scrollTop: number;
}

const MAX_PLACES = 30;
const places = new Map<string, ReadingPlace>();

export const placeKey = (sessionId: string, subagentId: string | null) => `${sessionId}:${subagentId ?? ""}`;

export function readingPlace(key: string): ReadingPlace | null {
  return places.get(key) ?? null;
}

/** Remember where the reader is; null: at the end, where a session opens anyway. */
export function setReadingPlace(key: string, place: ReadingPlace | null): void {
  places.delete(key);
  if (!place) return;
  places.set(key, place);
  if (places.size > MAX_PLACES) places.delete(places.keys().next().value!);
}

export function clearReadingPlaces(): void {
  places.clear();
}
