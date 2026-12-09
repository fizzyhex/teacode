import type { ApprovalMode, ReviewerConfig, ToolReview } from "./protocol.ts";

/** The three modes, least to most checking (mirrors `ApprovalMode` in the desktop's protocol_approvals.rs). */
export const APPROVAL_MODES: ReadonlyArray<{ mode: ApprovalMode; label: string; short: string; blurb: string }> = [
  { mode: "unrestricted", label: "Unrestricted", short: "Unrestricted", blurb: "No checks. teacode's default." },
  { mode: "auto", label: "Auto review", short: "Auto", blurb: "A reviewer allows safe actions, asks you about the rest." },
  { mode: "manual", label: "Manual approvals", short: "Manual", blurb: "Every action waits for you." },
];

/** The mode's glyph, as on the desktop (Phosphor: lock-simple-open, shield-star, hand-palm). */
export function approvalModeIcon(mode: ApprovalMode): "lock-simple-open" | "shield-star" | "hand-palm" {
  if (mode === "auto") return "shield-star";
  if (mode === "manual") return "hand-palm";
  return "lock-simple-open";
}

export function approvalModeLabel(mode: ApprovalMode): string {
  return APPROVAL_MODES.find((m) => m.mode === mode)?.label ?? mode;
}

/** "Strata reviewer", "Claude Code's classifier"... (mirrors reviewerLabel in the daemon's permissions.ts). */
export function reviewerLabel(review: Pick<ToolReview, "by" | "model">): string {
  if (review.by === "teacode") return review.model ? `${review.model} reviewer` : "teacode reviewer";
  if (review.by === "claude-code") return "Claude Code's classifier";
  if (review.by === "codex") return "Codex auto-review";
  if (review.by === "user") return "You";
  return review.model ?? review.by;
}

/** "Strata reviewer · 210 ms", "· cached", "· read-only". */
export function reviewDetail(review: ToolReview): string {
  const parts = [reviewerLabel(review)];
  if (review.fastPath) parts.push(review.fastPath);
  else if (review.cached) parts.push("cached");
  else if (typeof review.ms === "number") parts.push(`${Math.round(review.ms)} ms`);
  return parts.join(" · ");
}

/** The hover / long-press line for a reviewed tool row. */
export function reviewSummary(review: ToolReview): string {
  const verb = review.decision === "allow" ? "Approved by" : review.decision === "deny" ? "Denied by" : "Asked you via";
  return `${verb} ${reviewDetail(review)}`;
}

/** A reviewer choice as one select value: "" (same as the level above), "own", "teacode" or "model:<provider>/<id>". */
export function reviewerChoice(config: ReviewerConfig | undefined): string {
  if (!config) return "";
  if (config.model) return `model:${config.model.provider}/${config.model.id}`;
  return config.engine;
}

/**
 * The reviewer config for a select value. A specific model keeps the agent's
 * own engine when it has one (Claude's classifier on that model), else teacode's.
 */
export function reviewerFromChoice(choice: string, hasOwn: boolean, rules?: ReviewerConfig["rules"]): ReviewerConfig | null {
  if (!choice) return null;
  const withRules = rules ? { rules } : {};
  if (choice === "own") return { engine: "own", ...withRules };
  if (choice === "teacode") return { engine: "teacode", ...withRules };
  const at = choice.indexOf("/");
  if (!choice.startsWith("model:") || at < 0) return null;
  const model = { provider: choice.slice("model:".length, at), id: choice.slice(at + 1) };
  return { engine: hasOwn ? "own" : "teacode", model, ...withRules };
}
