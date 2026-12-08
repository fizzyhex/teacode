import { describe, expect, test } from "bun:test";
import { isEmptySession, isPeerSessionId, type EmptySessionFacts } from "../src/lib/empty-session.ts";
import type { SessionDetail, SessionSummary } from "../src/lib/protocol.ts";

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "s1",
    title: "",
    createdAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:00:00.000Z",
    pinnedSections: [],
    activeAgents: [],
    delegateUnlocked: false,
    runningTools: 0,
    runningSubagents: 0,
    ...overrides,
  };
}

function detail(overrides: Partial<SessionDetail> = {}): SessionDetail {
  return {
    ...summary(),
    compactions: [],
    messages: [],
    sections: [],
    tools: [],
    turns: [],
    subagents: [],
    browsers: [],
    schedules: [],
    hasInterruptedWork: false,
    ...overrides,
  } as SessionDetail;
}

function facts(overrides: Partial<EmptySessionFacts> = {}): EmptySessionFacts {
  return { id: "s1", createdHere: true, owner: true, hasComposerContent: false, summary: summary(), detail: detail(), ...overrides };
}

describe("isEmptySession", () => {
  test("a session this page created and never used is empty", () => {
    expect(isEmptySession(facts())).toBe(true);
  });

  test("an unloaded detail counts as empty only because this page created it", () => {
    expect(isEmptySession(facts({ detail: null }))).toBe(true);
    expect(isEmptySession(facts({ detail: null, createdHere: false }))).toBe(false);
  });

  test("never deletes what this page did not create, even when it is empty", () => {
    expect(isEmptySession(facts({ createdHere: false }))).toBe(false);
  });

  test("never deletes for a viewer or guest", () => {
    expect(isEmptySession(facts({ owner: false }))).toBe(false);
  });

  test("never deletes a peer session", () => {
    expect(isPeerSessionId("@dev-1/abc")).toBe(true);
    expect(isPeerSessionId("abc")).toBe(false);
    expect(isEmptySession(facts({ id: "@dev-1/abc" }))).toBe(false);
  });

  test("a draft or staged attachment keeps it", () => {
    expect(isEmptySession(facts({ hasComposerContent: true }))).toBe(false);
  });

  test("anything in the detail keeps it", () => {
    const keep: Partial<SessionDetail>[] = [
      { messages: [{ id: "m", text: "hi" } as never] },
      { sections: [{ id: "x" } as never] },
      { tools: [{ id: "t" } as never] },
      { turns: [{ id: "t" } as never] },
      { subagents: [{ id: "a" } as never] },
      { browsers: [{ id: "b" } as never] },
      { schedules: [{ items: [{}] } as never] },
      { activeTurn: true },
    ];
    for (const o of keep) expect(isEmptySession(facts({ detail: detail(o) }))).toBe(false);
  });

  test("a busy session or one with a terminal keeps it", () => {
    expect(isEmptySession(facts({ summary: summary({ activeTurn: true }) }))).toBe(false);
    expect(isEmptySession(facts({ summary: summary({ runningTools: 1 }) }))).toBe(false);
    expect(isEmptySession(facts({ summary: summary({ runningSubagents: 1 }) }))).toBe(false);
    expect(isEmptySession(facts({ summary: summary({ scheduledCount: 1 }) }))).toBe(false);
    expect(
      isEmptySession(facts({ summary: summary({ agents: [{ kind: "terminal", label: "Terminal", working: false }] }) })),
    ).toBe(false);
  });

  test("works without a list row", () => {
    expect(isEmptySession(facts({ summary: null }))).toBe(true);
  });
});
