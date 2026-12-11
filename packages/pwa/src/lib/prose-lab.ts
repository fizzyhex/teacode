// The prose lab's conversation (state/prose-lab.ts keeps it, ProseLab.tsx shows
// it): user messages, each answered by one or more variants (a regenerate adds
// one). A variant remembers what it answered (`basis`): when an earlier message
// or answer changes, it no longer fits the conversation and shows as stale.
import type { ReasoningLevel } from "./composer.ts";
import type { ProseLabPreview } from "./protocol.ts";

export interface LabTool {
  id: string;
  title: string;
  status: string;
}

export interface LabVariant {
  id: string;
  /** The hidden session it ran in (discarded with the conversation). */
  sessionId: string;
  turnId?: string;
  model: { provider: string; id: string; label: string; reasoning?: ReasoningLevel };
  /** The guide it was written by: a short hash, and whether that text was the saved file's. */
  prose: { tag: string; saved: boolean };
  createdAt: string;
  status: "running" | "done" | "error";
  /** Streamed so far while it runs; the turn's markdown once done. */
  text: string;
  /** Tool runs seen while it ran (the preview's list replaces them once done). */
  tools: LabTool[];
  preview?: ProseLabPreview;
  error?: string;
  /** The conversation it answered (basisOf): it is stale once that changes. */
  basis: string;
}

export interface LabTurn {
  id: string;
  user: string;
  variants: LabVariant[];
  /** The variant the conversation goes on with. */
  selected: number;
}

/** A short, stable tag for a text (FNV-1a, 6 hex digits). */
export function proseTag(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0").slice(0, 6);
}

export function selectedVariant(turn: LabTurn): LabVariant | undefined {
  return turn.variants[turn.selected];
}

/** The earlier exchanges a run of turn `i` goes on from; null while one of them has no finished answer. */
export function historyBefore(turns: readonly LabTurn[], i: number): { user: string; assistant: string }[] | null {
  const out: { user: string; assistant: string }[] = [];
  for (const t of turns.slice(0, i)) {
    const v = selectedVariant(t);
    if (!v || v.status !== "done") return null;
    out.push({ user: t.user, assistant: v.text });
  }
  return out;
}

/** What an answer to turn `i` answers: the exchanges before it (as selected now) and its message. */
export function basisOf(turns: readonly LabTurn[], i: number): string {
  const parts = turns.slice(0, i).map((t) => [t.user, selectedVariant(t)?.text ?? ""]);
  return proseTag(JSON.stringify([parts, turns[i]?.user ?? ""]));
}

/** Turn `i`'s selected answer was written for a conversation that has changed since. */
export function isStale(turns: readonly LabTurn[], i: number): boolean {
  const v = turns[i] ? selectedVariant(turns[i]!) : undefined;
  return Boolean(v && v.status !== "running" && v.basis !== basisOf(turns, i));
}

/** The conversation as kept between visits: finished state only (a run cut off by leaving shows as interrupted). */
export function serializeTurns(turns: readonly LabTurn[]): string {
  return JSON.stringify(
    turns.map((t) => ({
      ...t,
      variants: t.variants.map((v) =>
        v.status === "running" ? { ...v, status: "error", error: "Interrupted: the page closed while it ran.", tools: [] } : { ...v, tools: [] },
      ),
    })),
  );
}

export function parseTurns(raw: string | null): LabTurn[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (t): t is LabTurn =>
        Boolean(t) && typeof t === "object" && typeof (t as LabTurn).user === "string" && Array.isArray((t as LabTurn).variants),
    );
  } catch {
    return [];
  }
}

/** Every lab session the conversation holds (to discard). */
export function labSessionIds(turns: readonly LabTurn[]): string[] {
  return turns.flatMap((t) => t.variants.map((v) => v.sessionId));
}

/** A new run's session id, as the daemon makes them (8 hex digits). */
export function newRunId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
