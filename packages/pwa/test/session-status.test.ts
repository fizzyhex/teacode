import { describe, expect, test } from "bun:test";
import type { PermissionRequest, SessionSummary } from "../src/lib/protocol.ts";
import { deriveSessionStatus, MAX_VISIBLE_AGENTS } from "../src/lib/session-status.ts";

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
    expect(view.tooltip).toBe("");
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
    expect(view.tooltip).toBe(
      "Opus 4.5 · working · Gemini 2.5 Pro subagent · working · Interactive terminal · running",
    );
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
    expect(view.tooltip).toContain("Sonnet 4.5");
    expect(view.tooltip).toContain("3 subagents (2 working)");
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
    expect(view.tooltip).toBe("Claude · working · 2 subagents · working");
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
    expect(unselected.tooltip).toContain("Waiting for approval");
    expect(unselected.tooltip).toContain("Last turn failed");
    expect(unselected.tooltip).toContain("Unread reply");
    expect(unselected.tooltip).toContain("2 scheduled");
    expect(unselected.tooltip).toContain("Shared session");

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
});
