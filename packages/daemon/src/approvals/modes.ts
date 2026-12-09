import type { ApprovalMode, ApprovalsConfig, ModelInfo, ReviewerConfig } from "@teacode/protocol";
import { isNativeAgentTransport } from "../models/registry.ts";

/** teacode's own model loop (any `/v1`, pi-ai or remote model), as an approvals agent id. */
export const TEACODE_AGENT_ID = "teacode";

/** The approvals agent a model runs as: a vendor agent's provider id, else teacode's own loop. */
export function approvalAgentId(model: Pick<ModelInfo, "provider" | "transport"> | undefined | null): string {
  if (!model) return TEACODE_AGENT_ID;
  return isNativeAgentTransport(model.transport) ? model.provider : TEACODE_AGENT_ID;
}

export const DEFAULT_APPROVALS: ApprovalsConfig = {
  mode: "unrestricted",
  agentModes: {},
  reviewer: { engine: "own" },
  agentReviewers: {},
  protectedProcesses: [],
};

/** Global default, then the agent's, then the session's: the last one set wins. */
export function resolveMode(config: ApprovalsConfig, agentId: string, sessionMode?: ApprovalMode): ApprovalMode {
  return sessionMode ?? config.agentModes[agentId] ?? config.mode;
}

/** The same order for the reviewer. */
export function resolveReviewer(config: ApprovalsConfig, agentId: string, sessionReviewer?: ReviewerConfig): ReviewerConfig {
  return sessionReviewer ?? config.agentReviewers[agentId] ?? config.reviewer;
}

/** Agents with a reviewer of their own, and what it is called. */
export const OWN_REVIEWERS: Record<string, string> = {
  "claude-code": "Claude Code's classifier",
  codex: "Codex auto-review",
};

/**
 * Own reviewers that can't be given a model, and why: a model choice for that
 * agent is greyed out in the settings and this note explains it.
 */
export const OWN_REVIEWER_MODEL_NOTES: Record<string, string> = {
  codex:
    "Codex's guardian (approvals_reviewer = auto_review) has no setting or app-server field that takes a model, so it reviews with Codex's own model.",
};

/**
 * Who reviews in Auto review: the agent's own (when it has one and the
 * config doesn't ask for teacode's), else teacode's reviewer.
 */
export function reviewerEngine(agentId: string, reviewer: ReviewerConfig): "own" | "teacode" {
  return reviewer.engine === "own" && OWN_REVIEWERS[agentId] ? "own" : "teacode";
}

export const MODE_LABELS: Record<ApprovalMode, string> = {
  unrestricted: "Unrestricted",
  auto: "Auto review",
  manual: "Manual approvals",
};
