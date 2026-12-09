import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { writePrivateFileAtomic } from "../auth/tokens.ts";
import type { VendorApprovalPlan, VendorModelGateway } from "../models/native/permissions.ts";

/** How a Claude Code process starts for an approval plan. */
export interface ClaudeApprovalLaunch {
  /**
   * `--permission-mode`: "auto" runs Claude's own classifier; "default" sends
   * every ask to teacode; null leaves the user's own default (Unrestricted:
   * teacode allows whatever reaches it).
   */
  permissionMode: "auto" | "default" | null;
  /** Env for the teacode-owned `--settings` file (layered over the user's settings, never written into them). */
  env: Record<string, string>;
  /** The env as a key: a live process restarts when it changes (env can't change in place). */
  key: string;
  /** Why Claude's own reviewer can't be used as asked (teacode's reviewer stands in). */
  unavailable?: string;
}

/** A model Claude Code can call by its own id (a Claude model on the Anthropic API or Claude Code's own rows). */
export function isClaudeModel(model: Pick<ModelInfo, "provider" | "id">): boolean {
  return model.provider === "anthropic" || model.provider === "claude-code" || /^claude-/i.test(model.id);
}

/**
 * Auto review with Claude's own classifier: `--permission-mode auto`, and
 * for a chosen classifier model `CLAUDE_CODE_AUTO_MODE_MODEL`. A non-Claude
 * model is served to Claude through teacode's Anthropic gateway
 * (`ANTHROPIC_BASE_URL`, the model registered as Claude's custom option),
 * the documented route for Anthropic-compatible endpoints.
 */
export function claudeApprovalLaunch(plan: VendorApprovalPlan, gateway: VendorModelGateway | null): ClaudeApprovalLaunch {
  if (plan.mode === "unrestricted") return { permissionMode: null, env: {}, key: "" };
  if (!plan.ownReviewer) return { permissionMode: "default", env: {}, key: "" };
  const model = plan.reviewerModel;
  if (!model) return { permissionMode: "auto", env: {}, key: "" };
  if (isClaudeModel(model)) {
    const env = { CLAUDE_CODE_AUTO_MODE_MODEL: model.id };
    return { permissionMode: "auto", env, key: JSON.stringify(env) };
  }
  const base = gateway?.baseUrl();
  if (!gateway || !base) {
    return { permissionMode: "default", env: {}, key: "", unavailable: "teacode's Anthropic gateway isn't running" };
  }
  const alias = gateway.register(model);
  const env = {
    ANTHROPIC_BASE_URL: base,
    CLAUDE_CODE_AUTO_MODE_MODEL: alias,
    ANTHROPIC_CUSTOM_MODEL_OPTION: alias,
    ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: model.nickname || model.displayName,
    ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: `${model.displayName} via teacode`,
  };
  return { permissionMode: "auto", env, key: JSON.stringify(env) };
}

/** Writes the teacode-owned `--settings` file (0600); the caller deletes it when Claude exits. */
export function writeClaudeSettingsFile(env: Record<string, string>, dir = tmpdir()): string {
  const path = join(dir, `teacode-claude-settings-${randomBytes(8).toString("hex")}.json`);
  writePrivateFileAtomic(path, JSON.stringify({ env }));
  return path;
}
