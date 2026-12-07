import { describe, expect, test } from "bun:test";
import type { PermissionRequest, SessionSummary } from "../src/lib/protocol.ts";
import { deriveSessionStatus, indicatorKeepsColour, MAX_VISIBLE_AGENTS } from "../src/lib/session-status.ts";

function baseSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess-1",
    title: "Refactor router",
    cwd: "/work/teacode",
    createdAt: "2026-12-07T10:00:00.000Z",
    updatedAt: "2026-12-07T10:05:00.000Z",
    pinnedSections: [],
    activeAgents: [],
    delegateUnlocked: false,
    runningTools: 0,
    runningSubagents: 0,
    ...overrides,
  };
}

describe("deriveSessionStatus", () => {
  test("returns empty icons and indicators for a fresh idle session", () => {
    const view = deriveSessionStatus(baseSummary());
    expect(view.visibleAgents).toEqual([]);
    expect(view.overflowCount).toBe(0);
    expect(view.indicators).toEqual([]);
    expect(view.anyWorking).toBe(false);
    expect(view.tooltip).toBe("Idle");
  });

  test("uses daemon-provided agents with working throbber flags and brand keys", () => {
    const view = deriveSessionStatus(
      baseSummary({
        activeTurn: true,
        agents: [
          { kind: "main", provider: "claude-code", label: "Opus 4.5", working: true },
          { id: "sub-1", kind: "subagent", provider: "gemini", label: "Gemini 2.5 Pro", working: true },
          { id: "term-1", kind: "terminal", label: "Interactive terminal", working: true },
        ],
      }),
    );

    expect(view.visibleAgents.map((a) => [a.kind, a.brand, a.working])).toEqual([
      ["main", "claude", true],
      ["subagent", "gemini", true],
      ["terminal", "terminal", true],
    ]);
    expect(view.overflowCount).toBe(0);
    expect(view.anyWorking).toBe(true);
    expect(view.tooltip).toBe("Opus 4.5 & 1 subagent are working • 1 terminal running");
  });

  test("caps visible stack at MAX_VISIBLE_AGENTS and reports +N overflow", () => {
    const view = deriveSessionStatus(
      baseSummary({
        activeTurn: false,
        agents: [
          { id: "term-1", kind: "terminal", label: "Shell", working: true },
          { id: "sub-1", kind: "subagent", provider: "codex", label: "Codex", working: true },
          { id: "sub-2", kind: "subagent", provider: "openai", label: "GPT-5", working: true },
          { kind: "main", provider: "anthropic", label: "Sonnet 4.5", working: false },
          { id: "sub-3", kind: "subagent", provider: "deepseek", label: "DeepSeek", working: false },
        ],
      }),
    );

    expect(view.visibleAgents.length).toBe(MAX_VISIBLE_AGENTS);
    expect(view.overflowCount).toBe(2);
    // Main agent first, then working subagents before terminals/idle
    expect(view.visibleAgents.map((a) => a.kind)).toEqual(["main", "subagent", "subagent"]);
    // Main is idle: only the two working subagents and the working terminal are named.
    expect(view.tooltip).toBe("2 subagents are working • 1 terminal running");
  });

  test("falls back gracefully when summary.agents is omitted", () => {
    const view = deriveSessionStatus(
      baseSummary({
        activeAgents: [{ agent: "Claude", provider: "anthropic", model: "claude-opus-4-5" }],
        activeTurn: true,
        runningSubagents: 2,
      }),
    );

    expect(view.visibleAgents.length).toBe(3);
    expect(view.visibleAgents[0]).toMatchObject({
      kind: "main",
      provider: "anthropic",
      brand: "anthropic",
      working: true,
    });
    expect(view.visibleAgents[1]).toMatchObject({ kind: "subagent", working: true });
    expect(view.tooltip).toBe("Claude & 2 subagents are working");
  });

  test("orders contextual indicators by priority and suppresses unread on selected row", () => {
    const perm: PermissionRequest = {
      requestId: "req-1",
      sessionId: "sess-1",
      providerId: "claude-code",
      title: "Run tests",
      options: [],
      createdAt: "2026-12-07T10:05:00.000Z",
    };

    const summary = baseSummary({
      hasError: true,
      scheduledCount: 2,
      shared: true,
    });

    const unselected = deriveSessionStatus(summary, {
      permissions: [perm],
      unread: true,
      isSelected: false,
    });
    expect(unselected.indicators.map((i) => i.kind)).toEqual([
      "approval",
      "error",
      "unread",
      "scheduled",
      "shared",
    ]);
    expect(unselected.tooltip).toBe(
      "Needs your approval • Last turn failed • New replies • 2 messages scheduled • Shared with guests",
    );

    const selected = deriveSessionStatus(summary, {
      permissions: [perm],
      unread: true,
      isSelected: true,
    });
    expect(selected.indicators.map((i) => i.kind)).toEqual([
      "approval",
      "error",
      "scheduled",
      "shared",
    ]);
  });

  test("words working agents, terminals and singular counts as sentences", () => {
    const tooltip = (agents: SessionSummary["agents"], extra: Partial<SessionSummary> = {}) =>
      deriveSessionStatus(baseSummary({ agents, ...extra })).tooltip;

    expect(tooltip([{ kind: "main", provider: "claude-code", label: "Claude", working: true }])).toBe(
      "Claude is working",
    );
    expect(
      tooltip([
        { kind: "main", provider: "claude-code", label: "Claude", working: false },
        { id: "s1", kind: "subagent", label: "Sub", working: true },
      ]),
    ).toBe("1 subagent is working");
    expect(
      tooltip(
        [
          { kind: "main", provider: "claude-code", label: "Claude", working: true },
          { id: "s1", kind: "subagent", label: "Sub", working: true },
          { id: "s2", kind: "subagent", label: "Sub", working: true },
          { id: "t1", kind: "terminal", label: "Shell", working: true },
          { id: "t2", kind: "terminal", label: "Shell", working: true },
        ],
        { pendingApprovals: 1, scheduledCount: 1 },
      ),
    ).toBe(
      "Claude & 2 subagents are working • 2 terminals running • Needs your approval • 1 message scheduled",
    );
    expect(tooltip([{ kind: "main", provider: "claude-code", label: "Claude", working: false }])).toBe("Idle");
  });

  test("a row is quiet only when nothing is working and it is not selected", () => {
    const idleAgents: SessionSummary["agents"] = [
      { kind: "main", provider: "claude-code", label: "Claude", working: false },
      { id: "t1", kind: "terminal", label: "Shell", working: false },
    ];
    const quiet = deriveSessionStatus(baseSummary({ agents: idleAgents }));
    expect(quiet.isActive).toBe(false);
    expect(quiet.quiet).toBe(true);

    // Selected rows show colour even when idle.
    const selected = deriveSessionStatus(baseSummary({ agents: idleAgents }), { isSelected: true });
    expect(selected.quiet).toBe(false);

    // Anything working (main agent, subagent or terminal) makes the row active.
    const workingKinds: SessionSummary["agents"][] = [
      [{ kind: "main", provider: "claude-code", label: "Claude", working: true }],
      [...idleAgents, { id: "s1", kind: "subagent", label: "Sub", working: true }],
      [{ kind: "main", provider: "claude-code", label: "Claude", working: false }, { id: "t1", kind: "terminal", label: "Shell", working: true }],
    ];
    for (const agents of workingKinds) {
      const view = deriveSessionStatus(baseSummary({ agents }));
      expect(view.isActive).toBe(true);
      expect(view.quiet).toBe(false);
    }

    // Legacy summaries without `agents`: an active turn or running subagents count as working.
    expect(deriveSessionStatus(baseSummary({ activeTurn: true })).quiet).toBe(false);
    expect(deriveSessionStatus(baseSummary({ runningSubagents: 1 })).quiet).toBe(false);
    expect(deriveSessionStatus(baseSummary()).quiet).toBe(true);
  });

  test("only indicators that need the user keep colour on quiet rows", () => {
    expect(indicatorKeepsColour("approval")).toBe(true);
    expect(indicatorKeepsColour("error")).toBe(true);
    expect(indicatorKeepsColour("unread")).toBe(true);
    expect(indicatorKeepsColour("scheduled")).toBe(false);
    expect(indicatorKeepsColour("shared")).toBe(false);
  });

  test("an error the user has seen goes quiet; an approval never does", () => {
    expect(indicatorKeepsColour("error", true)).toBe(false);
    expect(indicatorKeepsColour("approval", true)).toBe(true);
    const fresh = deriveSessionStatus(baseSummary({ hasError: true }));
    expect(fresh.indicators.find((i) => i.kind === "error")?.acknowledged).toBe(false);
    const seen = deriveSessionStatus(baseSummary({ hasError: true }), { acknowledged: true });
    expect(seen.indicators.find((i) => i.kind === "error")?.acknowledged).toBe(true);
  });
});
