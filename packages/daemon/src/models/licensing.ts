import type { LicensingPreference, ModelInfo, ReasoningLevel } from "@teacode/protocol";
import { isClaudeModel, isGeminiModel, isOpenAiOrCodexModel } from "./researcher.ts";

export const LICENSING_MODEL_ID = "licensing";
export const PREFERRED_GEMINI_LICENSING_MODEL = "gemini-4-hydrogen-low";
export const DEFAULT_LICENSING_REASONING: ReasoningLevel = "low";

export interface ResolvedLicensing {
  model: ModelInfo;
  reasoning: ReasoningLevel;
  role: "licensing";
}

function isSyntheticRole(model: Pick<ModelInfo, "role">): boolean {
  return model.role === "researcher" || model.role === "licensing";
}

/**
 * Returns true if a model ID / alias refers to the Licensing subagent profile
 * (e.g. `licensing`, `Licensing`).
 */
export function isLicensingModelRef(ref?: string | null): boolean {
  if (!ref) return false;
  const norm = ref.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return norm === "licensing" || norm === "licensing agent";
}

function findConcreteModel(
  concrete: ModelInfo[],
  requestedModel: string,
  provider?: string,
  desiredEffort: ReasoningLevel = DEFAULT_LICENSING_REASONING,
): ModelInfo | undefined {
  const req = requestedModel.trim().toLowerCase();
  if (!req) return undefined;
  const pool = provider
    ? concrete.filter((m) => m.provider.toLowerCase() === provider.toLowerCase())
    : concrete;
  const search = (list: ModelInfo[]): ModelInfo | undefined =>
    list.find(
      (m) =>
        m.id.toLowerCase() === req ||
        `${m.provider}/${m.id}`.toLowerCase() === req,
    ) ??
    list.find((m) => m.id.toLowerCase() === `${req}-${desiredEffort}`) ??
    list.find(
      (m) =>
        m.id.toLowerCase().startsWith(`${req}-`) ||
        m.agentAlias.toLowerCase() === req ||
        m.displayName.toLowerCase() === req,
    );
  return search(pool) ?? (pool !== concrete ? search(concrete) : undefined);
}

function pickDefaultLicensingModel(concrete: ModelInfo[], parentModel?: ModelInfo): ModelInfo | undefined {
  // Prefer Gemini (especially fast AGY Gemini models), then OpenAI/non-Claude,
  // and only fall back to parent / Claude if nothing else is available.
  const agyModels = concrete.filter((m) => m.transport === "agy-acp");
  return (
    agyModels.find((m) => m.id.toLowerCase() === PREFERRED_GEMINI_LICENSING_MODEL) ??
    agyModels.find((m) => m.id.toLowerCase().startsWith("gemini-4-hydrogen")) ??
    agyModels.find((m) => m.id.toLowerCase() === "gemini-4-carbon-low") ??
    agyModels.find((m) => isGeminiModel(m)) ??
    concrete.find((m) => isGeminiModel(m)) ??
    concrete.find((m) => isOpenAiOrCodexModel(m)) ??
    concrete.find((m) => !isClaudeModel(m)) ??
    (parentModel && !isSyntheticRole(parentModel) ? parentModel : undefined) ??
    concrete[0]
  );
}

function clampReasoningForModel(model: ModelInfo, level: ReasoningLevel): ReasoningLevel {
  if (!model.supportsReasoning) return "none";
  const supported = model.supportedReasoningLevels;
  if (supported && supported.length > 0 && !supported.includes(level)) {
    return supported.includes(model.defaultReasoning) ? model.defaultReasoning : supported[0]!;
  }
  return level;
}

/**
 * Resolves the concrete model and reasoning level for a `licensing` subagent.
 *
 * Resolution rules:
 * 1. Explicit concrete model override (e.g. `--model <id>`)
 * 2. Saved user preference (`settings.licensing`)
 * 3. Auto default: prefer Gemini (`gemini-4-hydrogen-low` / first Gemini),
 *    then OpenAI / non-Claude, then parent or first detected model.
 * Default reasoning is `low` (clamped to model support).
 */
export function resolveLicensingTarget(opts: {
  detected: ModelInfo[];
  pref?: LicensingPreference | null;
  parentModel?: ModelInfo;
  requestedModel?: string;
  requestedEffort?: ReasoningLevel;
}): ResolvedLicensing | null {
  const concrete = opts.detected.filter((m) => !isSyntheticRole(m) && !m.placeholder);
  if (concrete.length === 0) return null;

  const req = opts.requestedModel?.trim();
  const desiredEffort = opts.requestedEffort ?? opts.pref?.reasoning ?? DEFAULT_LICENSING_REASONING;

  let chosen: ModelInfo | undefined;

  // 1. Explicit concrete model override (not generic "licensing")
  if (req && !isLicensingModelRef(req)) {
    chosen = findConcreteModel(concrete, req, undefined, desiredEffort);
  }

  // 2. Saved user preference
  if (!chosen && opts.pref?.model) {
    chosen = findConcreteModel(concrete, opts.pref.model, opts.pref.provider, desiredEffort);
  }

  // 3. Auto default (prefer Gemini / non-Claude)
  if (!chosen) {
    chosen = pickDefaultLicensingModel(concrete, opts.parentModel);
  }

  if (!chosen) return null;

  const reasoning = clampReasoningForModel(chosen, desiredEffort);
  return {
    model: chosen,
    reasoning,
    role: "licensing",
  };
}

/**
 * Creates the synthetic `Licensing` `ModelInfo` entry to surface in the model picker
 * alongside concrete detected models and `Researcher`.
 */
export function buildSyntheticLicensingModels(
  concreteModels: ModelInfo[],
  pref?: LicensingPreference | null,
): ModelInfo[] {
  const concrete = concreteModels.filter((m) => !isSyntheticRole(m) && !m.placeholder);
  if (concrete.length === 0) return [];

  const resolved = resolveLicensingTarget({ detected: concrete, pref });
  const targetLabel = resolved
    ? `${resolved.model.displayName}${resolved.reasoning !== "none" ? ` · ${resolved.reasoning}` : ""}`
    : "Auto";

  return [
    {
      id: LICENSING_MODEL_ID,
      provider: "teacode",
      transport: resolved?.model.transport ?? "pi-ai",
      displayName: "Licensing",
      agentAlias: "Licensing",
      contextWindow: resolved?.model.contextWindow ?? 1_000_000,
      supportsReasoning: true,
      defaultReasoning: resolved?.reasoning ?? DEFAULT_LICENSING_REASONING,
      supportsPromptCache: true,
      role: "licensing",
      description: `Workspace compliance sign-off (${targetLabel})`,
    },
  ];
}
