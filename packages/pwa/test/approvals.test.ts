import { describe, expect, test } from "bun:test";
import { APPROVAL_MODES, reviewDetail, reviewerChoice, reviewerFromChoice, reviewerLabel, reviewSummary } from "../src/lib/approvals.ts";

describe("approval modes and review marks", () => {
  test("three modes, least to most checking, with the final names", () => {
    expect(APPROVAL_MODES.map((m) => m.label)).toEqual(["Unrestricted", "Auto review", "Manual approvals"]);
  });

  test("reviewer labels match the daemon's", () => {
    expect(reviewerLabel({ by: "teacode", model: "Strata" })).toBe("Strata reviewer");
    expect(reviewerLabel({ by: "teacode" })).toBe("teacode reviewer");
    expect(reviewerLabel({ by: "claude-code" })).toBe("Claude Code's classifier");
    expect(reviewerLabel({ by: "codex" })).toBe("Codex auto-review");
    expect(reviewerLabel({ by: "user" })).toBe("You");
  });

  test("the hover / long-press line", () => {
    expect(reviewSummary({ by: "teacode", model: "Strata", decision: "allow", ms: 210.4 })).toBe("Approved by Strata reviewer · 210 ms");
    expect(reviewSummary({ by: "teacode", decision: "allow", cached: true })).toBe("Approved by teacode reviewer · cached");
    expect(reviewSummary({ by: "teacode", decision: "allow", fastPath: "read-only" })).toBe("Approved by teacode reviewer · read-only");
    expect(reviewDetail({ by: "codex", decision: "deny", ms: 380 })).toBe("Codex auto-review · 380 ms");
  });

  test("reviewer choices round-trip", () => {
    expect(reviewerChoice(undefined)).toBe("");
    expect(reviewerFromChoice("", true)).toBeNull();
    expect(reviewerFromChoice("own", true, "claude-code")).toEqual({ engine: "own", rules: "claude-code" });
    const model = reviewerFromChoice("model:strata/qwen-27b", false)!;
    expect(model).toEqual({ engine: "teacode", model: { provider: "strata", id: "qwen-27b" } });
    expect(reviewerChoice(model)).toBe("model:strata/qwen-27b");
    // An agent with its own reviewer runs it on the chosen model (Claude's classifier).
    expect(reviewerFromChoice("model:anthropic/claude-haiku-5-5", true)?.engine).toBe("own");
  });
});
