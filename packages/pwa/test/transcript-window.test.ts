import { afterEach, describe, expect, test } from "bun:test";
import {
  WHOLE,
  clearReadingPlaces,
  firstShown,
  foldsFrom,
  readingPlace,
  setReadingPlace,
  shownRows,
  startEarlier,
  type WindowUnit,
} from "../src/lib/transcript-window.ts";

const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const item = (n: number, content?: string): WindowUnit => ({ kind: "item", item: { sortKey: at(n), data: content === undefined ? {} : { content } } });
const fold = (open: boolean, ...ns: number[]): WindowUnit => ({ kind: "folded", open, items: ns.map((n) => ({ sortKey: at(n) })) });
const items = (n: number) => Array.from({ length: n }, (_, i) => item(i));

afterEach(() => clearReadingPlaces());

describe("the part of a transcript in the page", () => {
  test("starts with its end, and grows back to the whole", () => {
    const units = items(100);
    let from = startEarlier(units, null, 10);
    expect(firstShown(units, from)).toBe(90);
    from = startEarlier(units, from, 40);
    expect([firstShown(units, from), shownRows(units, from)]).toEqual([50, 50]);
    from = startEarlier(units, from, 50);
    expect([from, firstShown(units, from)]).toEqual([WHOLE, 0]);
  });

  test("a short session, or an empty one, is whole from the start and stays so as it grows", () => {
    expect(startEarlier(items(3), null, 10)).toBe(WHOLE);
    expect(startEarlier([], null, 10)).toBe(WHOLE);
    expect(firstShown(items(500), WHOLE)).toBe(0);
  });

  test("replies arriving don't move where it starts", () => {
    const from = startEarlier(items(100), null, 10);
    expect(firstShown(items(140), from)).toBe(90);
  });

  test("nor do a turn's tools folding away, even across the start", () => {
    const live = [...items(5), item(5), item(6), item(7), item(8)];
    const from = startEarlier(live, null, 2);
    expect(from).toBe(at(7));
    // 5 to 8 become one fold: it holds the start, so it is in.
    const ended = [...items(5), fold(false, 5, 6, 7, 8)];
    expect(firstShown(ended, from)).toBe(5);
  });

  test("long replies count for more, closed folds for nothing, open ones for their rows", () => {
    const units = [item(0), item(1), item(2, "x".repeat(15_000)), fold(false, 3, 4, 5), item(6)];
    expect(firstShown(units, startEarlier(units, null, 4))).toBe(2);
    expect(shownRows(units, WHOLE)).toBe(1 + 1 + 11 + 0 + 1);
    expect(shownRows([fold(true, 1, 2, 3)], WHOLE)).toBe(3);
  });

  test("rows at the same time as the start are all in", () => {
    const units = [item(1), item(2), item(2), item(2), item(3)];
    expect(firstShown(units, startEarlier(units, null, 2))).toBe(1);
  });

  test("closed folds are filled from the end", () => {
    const units = [fold(false, 1, 2), item(3), fold(false, 4, 5, 6), item(7), fold(true, 8), item(9)];
    expect([foldsFrom(units, 0), foldsFrom(units, 1), foldsFrom(units, 4), foldsFrom(units, 99)]).toEqual([6, 2, 0, 0]);
  });
});

describe("where the reader was", () => {
  test("is kept per session and subagent, and forgotten at the end", () => {
    setReadingPlace("a:", { from: WHOLE, scrollTop: 40 });
    setReadingPlace("a:sub", { from: at(3), scrollTop: 7 });
    expect([readingPlace("a:")?.scrollTop, readingPlace("a:sub")?.scrollTop, readingPlace("b:")]).toEqual([40, 7, null]);
    setReadingPlace("a:", null);
    expect(readingPlace("a:")).toBeNull();
  });

  test("only for the latest sessions", () => {
    for (let i = 0; i < 50; i++) setReadingPlace(`s${i}:`, { from: WHOLE, scrollTop: i });
    expect([readingPlace("s0:"), readingPlace("s49:")?.scrollTop]).toEqual([null, 49]);
  });
});
