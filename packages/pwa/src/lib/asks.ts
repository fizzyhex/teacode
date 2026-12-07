import type { AskAnswers, AskInfo, AskNotes, AskQuestion } from "./protocol.ts";

/** What the user has picked and typed for one question so far. */
export interface AskDraft {
  selected: string[];
  /** "Other" is picked; `other` is its text. */
  otherOn: boolean;
  other: string;
  notesOn: boolean;
  notes: string;
}

export const emptyDraft = (): AskDraft => ({ selected: [], otherOn: false, other: "", notesOn: false, notes: "" });

/** A draft with something to send: an option, or "Other" with text. */
export function draftAnswered(d: AskDraft | undefined): boolean {
  return Boolean(d && (d.selected.length > 0 || (d.otherOn && d.other.trim())));
}

/** Pick option `label` (or toggle it, multi-select); single-select drops "Other". */
export function pickOption(q: AskQuestion, d: AskDraft, label: string): AskDraft {
  if (q.multiSelect) {
    const on = d.selected.includes(label);
    return { ...d, selected: on ? d.selected.filter((l) => l !== label) : [...d.selected, label] };
  }
  return { ...d, selected: [label], otherOn: false };
}

/** Turn "Other" on (single-select: instead of an option) or off. */
export function toggleOther(q: AskQuestion, d: AskDraft): AskDraft {
  if (q.multiSelect) return { ...d, otherOn: !d.otherOn };
  return { ...d, otherOn: true, selected: [] };
}

/** The `ask.answer` params for these drafts, keyed by question text. */
export function draftsToAnswers(ask: AskInfo, drafts: Record<number, AskDraft>): { answers: AskAnswers; notes: AskNotes } {
  const answers: AskAnswers = {};
  const notes: AskNotes = {};
  ask.questions.forEach((q, i) => {
    const d = drafts[i];
    if (!d) return;
    const values = [...d.selected];
    if (d.otherOn && d.other.trim()) values.push(d.other.trim());
    answers[q.question] = values;
    if (d.notesOn && d.notes.trim()) notes[q.question] = d.notes.trim();
  });
  return { answers, notes };
}

/** Labels picked and any free text of an answered question. */
export function answerParts(q: AskQuestion, values: string[] | undefined): { labels: string[]; other?: string } {
  const labels: string[] = [];
  let other: string | undefined;
  for (const v of values ?? []) {
    if (q.options.some((o) => o.label === v)) labels.push(v);
    else if (v.trim()) other = v.trim();
  }
  return other !== undefined ? { labels, other } : { labels };
}

/** `Postgres`, `Auth, Search`, `Other: “fly.io”`. */
export function answerText(q: AskQuestion, values: string[] | undefined): string {
  const { labels, other } = answerParts(q, values);
  return [...labels, ...(other !== undefined ? [`“${other}”`] : [])].join(", ") || "—";
}

/** The collapsed card's line: `Database: Postgres · Features: Auth, Search`. */
export function askSummary(ask: AskInfo): string {
  if (ask.status === "dismissed") return ask.reason ? `Dismissed: ${ask.reason}` : "Dismissed without an answer";
  return ask.questions.map((q) => `${q.header}: ${answerText(q, ask.answers?.[q.question])}`).join(" · ");
}

/** Single-select questions with any preview show options beside the focused option's preview. */
export function hasSidePreview(q: AskQuestion): boolean {
  return !q.multiSelect && q.options.some((o) => Boolean(o.preview));
}
