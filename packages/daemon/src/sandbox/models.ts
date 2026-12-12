// Which models may answer in a sandboxed session (S2 asks, S3 decides for
// vendor agents). A sandboxed session's agents run every command inside its
// sandbox; a model whose own tools would run outside it can't be its
// responder, a `tc switch` target or a subagent.

import type { ModelInfo } from "@teacode/protocol";

/** Vendor agents (their own tool loop): set by the vendor sandbox support (S3). Unset: none can. */
let vendorCheck: ((model: ModelInfo) => boolean) | null = null;

/** S3: register which vendor agents run their tools sandboxed (Codex's native sandbox, Claude Code in srt). */
export function setVendorSandboxCheck(check: ((model: ModelInfo) => boolean) | null): void {
  vendorCheck = check;
}

function isVendorAgent(model: ModelInfo): boolean {
  return model.transport === "acp" || model.transport === "agy-acp" || model.transport === "claude-code" || model.transport === "codex-app-server";
}

/**
 * Whether `model` can work in a sandboxed session. The built-in loop can (its
 * only tools are teacode's: bash and `tc`, which the sandbox routes); a
 * vendor agent only once S3 says so; a vendor agent on another device never
 * (it works on that device's files, outside this sandbox).
 */
export function canRunSandboxed(model: ModelInfo): boolean {
  if (model.runsOn === "remote-session") return false;
  if (isVendorAgent(model)) return vendorCheck?.(model) ?? false;
  return true;
}

/** The refusal an agent reads when it names a model that can't run sandboxed. */
export function sandboxModelRefusal(model: ModelInfo): string | null {
  if (canRunSandboxed(model)) return null;
  return `${model.displayName} can't work in a sandboxed session (its own tools would run outside the sandbox). Pick a model that runs on teacode's own tools.`;
}
