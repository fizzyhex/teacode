import type { ClassifierCutoff, ReviewerConfig } from "@teacode/protocol";
import { isClaudeModel } from "./claude-launch.ts";
import { CLASSIFIER_CUTOFF_DATE, classifierCutoffLabel, classifierEnded } from "./cutoff-date.ts";

export { CLASSIFIER_CUTOFF_DATE, classifierCutoffLabel, classifierEnded };

/*
 * The date (cutoff-date.ts) is announced by Claude Code (`auto_mode_check_ends`).
 * The clients get its label in the approvals info. From the start of that day
 * (UTC) a Claude Code session whose classifier is set to a non-Claude model is
 * reviewed by teacode's own reviewer instead (see supersedeReviewer);
 * Anthropic's server-side check needs a Claude model.
 */

/** Claude Code's classifier is set to run on a model Claude can't serve itself (the agent's reviewer is its own, with a non-Claude model). */
export function usesNonClaudeClassifier(agentId: string, reviewer: ReviewerConfig): boolean {
  return agentId === "claude-code" && reviewer.engine === "own" && reviewer.model !== undefined && !isClaudeModel(reviewer.model);
}

/** The technical note, before and after the date. */
export function classifierCutoffNote(ended: boolean, label = classifierCutoffLabel()): string {
  return ended
    ? `Anthropic moved Claude Code's auto-mode check to its servers on ${label}, and the server-side check needs a Claude model, so Claude Code's own classifier can no longer run on another model. teacode's reviewer with Claude Code's rules reviews with the same model instead.`
    : `On ${label} Anthropic moves Claude Code's auto-mode check to its servers, and the server-side check needs a Claude model, so Claude Code's own classifier can't run on another model after that. From then teacode's reviewer with Claude Code's rules takes over with the same model.`;
}

/** What the approvals info says of Claude Code's classifier for a (resolved) reviewer. */
export function classifierCutoffInfo(inUse: boolean, now: number): ClassifierCutoff {
  const ended = classifierEnded(now);
  return { date: CLASSIFIER_CUTOFF_DATE, label: classifierCutoffLabel(), ended, inUse, note: classifierCutoffNote(ended) };
}

/**
 * The reviewer that applies at run time. After the cutoff, Claude Code's
 * classifier on a non-Claude model becomes teacode's reviewer with Claude
 * Code's rules and the same model. The saved settings are never rewritten:
 * this resolves per call, so the saved choice stays and shows as superseded.
 */
export function supersedeReviewer(agentId: string, reviewer: ReviewerConfig, now: number): { reviewer: ReviewerConfig; superseded: boolean } {
  if (!classifierEnded(now) || !usesNonClaudeClassifier(agentId, reviewer)) return { reviewer, superseded: false };
  return { reviewer: { engine: "teacode", model: reviewer.model, rules: "claude-code" }, superseded: true };
}

/** The one-line note for a superseded choice (the sheet's amber line), with the model's name. */
export function supersededNote(modelName: string | undefined): string {
  const model = modelName ? ` on ${modelName}` : "";
  return `Claude Code's classifier${model} ended ${classifierCutoffLabel()}: teacode's reviewer with Claude Code's rules reviews with ${modelName ?? "the same model"} instead.`;
}
