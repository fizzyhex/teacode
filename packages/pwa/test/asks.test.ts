import { describe, expect, test } from "bun:test";
import {
  askSummary,
  draftAnswered,
  draftsToAnswers,
  emptyDraft,
  hasSidePreview,
  pickOption,
  toggleOther,
} from "../src/lib/asks.ts";
import type { AskInfo, AskQuestion, SessionDetail } from "../src/lib/protocol.ts";
import { applyDaemonEvent, type SessionViewPatch } from "../src/state/reducer.ts";

const single: AskQuestion = {
  question: "Which database?",
  header: "Database",
  multiSelect: false,
  options: [
    { label: "SQLite", description: "File", preview: "db.sqlite" },
    { label: "Postgres", description: "Server" },
  ],
};
const multi: AskQuestion = {
  question: "Which features?",
  header: "Features",
  multiSelect: true,
  options: [
    { label: "Tags", description: "" },
    { label: "Search", description: "" },
  ],
};
const ask: AskInfo = {
  id: "abcd23",
  sessionId: "s1",
  questions: [single, multi],
  status: "pending",
  background: false,
  createdAt: "2026-01-01T00:00:00Z",
  path: "~/.chat/s1/ask-abcd23.md",
};

describe("ask drafts", () => {
  test("single-select keeps one pick and Other replaces it; multi-select toggles", () => {
    let d = pickOption(single, emptyDraft(), "SQLite");
    d = pickOption(single, d, "Postgres");
    expect(d.selected).toEqual(["Postgres"]);
    d = toggleOther(single, d);
    expect(d.selected).toEqual([]);
    expect(draftAnswered(d)).toBe(false);
    expect(draftAnswered({ ...d, other: "MySQL" })).toBe(true);

    let m = pickOption(multi, emptyDraft(), "Tags");
    m = pickOption(multi, m, "Search");
    m = pickOption(multi, m, "Tags");
    m = toggleOther(multi, m);
    expect(m.selected).toEqual(["Search"]);
    expect(m.otherOn).toBe(true);
  });

  test("answers and notes are keyed by question text", () => {
    const { answers, notes } = draftsToAnswers(ask, {
      0: { ...emptyDraft(), selected: ["SQLite"], notesOn: true, notes: " local " },
      1: { ...emptyDraft(), selected: ["Tags"], otherOn: true, other: "Export" },
    });
    expect(answers).toEqual({ "Which database?": ["SQLite"], "Which features?": ["Tags", "Export"] });
    expect(notes).toEqual({ "Which database?": "local" });
  });

  test("summary line and the side-by-side preview rule", () => {
    expect(askSummary({ ...ask, status: "answered", answers: { "Which database?": ["SQLite"], "Which features?": ["Tags", "x"] } })).toBe(
      "Database: SQLite · Features: Tags, “x”",
    );
    expect(askSummary({ ...ask, status: "dismissed" })).toBe("Dismissed without an answer");
    expect(hasSidePreview(single)).toBe(true);
    expect(hasSidePreview({ ...single, multiSelect: true })).toBe(false);
    expect(hasSidePreview(multi)).toBe(false);
  });

  test("ask events update the open session's asks", () => {
    const session = { id: "s1", asks: [] } as unknown as SessionDetail;
    let state: SessionViewPatch = { session, sessions: [], permissions: [], thinkingByKey: {}, toolOutputs: {} };
    state = applyDaemonEvent(state, { type: "ask.created", sessionId: "s1", ask });
    state = applyDaemonEvent(state, { type: "ask.answered", sessionId: "s1", ask: { ...ask, status: "answered" } });
    state = applyDaemonEvent(state, { type: "ask.created", sessionId: "other", ask: { ...ask, id: "zzzz99" } });
    expect(state.session?.asks?.map((a) => [a.id, a.status])).toEqual([["abcd23", "answered"]]);
  });
});
