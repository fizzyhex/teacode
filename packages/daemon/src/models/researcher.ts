import type { ModelInfo, ReasoningLevel } from "@teacode/protocol";
import type { ResearchBackendKind } from "./types.ts";

export const GENERIC_RESEARCHER_ID = "researcher";
export const GEMINI_RESEARCHER_ID = "gemini-researcher";
export const PREFERRED_GEMINI_RESEARCHER_MODEL = "gemini-4-hydrogen-low";

export interface ResolvedResearcher {
  model: ModelInfo;
  reasoning: ReasoningLevel;
  role: "researcher";
  backend: ResearchBackendKind;
}

export function isGeminiModel(model?: Pick<ModelInfo, "id" | "provider" | "agentAlias"> | null): boolean {
  if (!model) return false;
  const text = `${model.provider}/${model.id} ${model.agentAlias}`.toLowerCase();
  return text.includes("gemini") || model.provider.toLowerCase() === "google" || model.provider.toLowerCase() === "google-vertex";
}

export function isClaudeModel(model?: Pick<ModelInfo, "id" | "provider" | "agentAlias"> | null): boolean {
  if (!model) return false;
  const text = `${model.provider}/${model.id} ${model.agentAlias}`.toLowerCase();
  return text.includes("claude") || model.provider.toLowerCase() === "anthropic";
}

export function isOpenAiOrCodexModel(model?: Pick<ModelInfo, "id" | "provider" | "agentAlias"> | null): boolean {
  if (!model) return false;
  const p = model.provider.toLowerCase();
  const id = model.id.toLowerCase();
  return (
    p === "openai" ||
    p === "openai-codex" ||
    p === "codex" ||
    p === "opencode" ||
    model.agentAlias.toLowerCase() === "gpt" ||
    id.includes("gpt") ||
    id.includes("codex") ||
    /\bo[134]\b/.test(id)
  );
}

/**
 * Returns true if a model ID / alias refers to a researcher profile
 * (e.g. `researcher`, `gemini-researcher`, `Gemini Researcher`).
 */
export function isResearcherModelRef(ref?: string | null): boolean {
  if (!ref) return false;
  const norm = ref.trim().toLowerCase().replace(/[\s_-]+/g, " ");
  return norm === "researcher" || norm.endsWith(" researcher") || norm.startsWith("researcher ");
}

/**
 * Creates synthetic researcher `ModelInfo` entries to surface in the model picker
 * alongside concrete detected models.
 */
export function buildSyntheticResearcherModels(concreteModels: ModelInfo[]): ModelInfo[] {
  if (concreteModels.length === 0) return [];

  const synthetic: ModelInfo[] = [];

  // 1. Generic contextual Researcher (resolves based on parent model at runtime)
  synthetic.push({
    id: GENERIC_RESEARCHER_ID,
    provider: "teacode",
    transport: "pi-ai",
    displayName: "Researcher (Contextual)",
    agentAlias: "Researcher",
    contextWindow: 1_000_000,
    supportsReasoning: true,
    defaultReasoning: "low",
    supportsPromptCache: true,
    role: "researcher",
  });

  // 2. Dedicated Gemini Researcher when AGY/Gemini models are present
  const hasAgyGemini = concreteModels.some(
    (m) => m.role !== "researcher" && m.role !== "licensing" && m.transport === "agy-acp" && isGeminiModel(m),
  );
  if (hasAgyGemini) {
    synthetic.push({
      id: GEMINI_RESEARCHER_ID,
      provider: "agy",
      transport: "agy-acp",
      displayName: "Gemini Researcher",
      agentAlias: "Gemini Researcher",
      contextWindow: 1_000_000,
      supportsReasoning: true,
      defaultReasoning: "low",
      supportsPromptCache: true,
      role: "researcher",
    });
  }

  return synthetic;
}

function inferBackendForModel(model: ModelInfo): ResearchBackendKind {
  if (model.transport === "agy-acp") {
    return "agy-native";
  }
  const provider = model.provider.toLowerCase();
  if (provider === "anthropic") {
    return "pi-native-anthropic";
  }
  if (provider === "openai" || provider === "openai-codex") {
    return "pi-native-openai";
  }
  return "donsetch";
}

function pickGeminiResearcherModel(concrete: ModelInfo[], parentModel?: ModelInfo): ModelInfo | undefined {
  const agyModels = concrete.filter((m) => m.transport === "agy-acp");
  return (
    agyModels.find((m) => m.id.toLowerCase() === PREFERRED_GEMINI_RESEARCHER_MODEL) ??
    agyModels.find((m) => m.id.toLowerCase().startsWith("gemini-4-hydrogen")) ??
    agyModels.find((m) => m.id.toLowerCase() === "gemini-4-carbon-low") ??
    agyModels.find((m) => isGeminiModel(m)) ??
    (parentModel && isGeminiModel(parentModel) ? parentModel : undefined) ??
    concrete.find((m) => isGeminiModel(m))
  );
}

function pickClaudeResearcherModel(concrete: ModelInfo[], parentModel?: ModelInfo): ModelInfo | undefined {
  const sameTransport = parentModel
    ? concrete.filter((m) => m.transport === parentModel.transport && isClaudeModel(m))
    : concrete.filter((m) => isClaudeModel(m));
  const pool = sameTransport.length > 0 ? sameTransport : concrete.filter((m) => isClaudeModel(m));

  return (
    pool.find((m) => m.id.toLowerCase().includes("haiku")) ??
    pool.find((m) => m.id.toLowerCase().includes("sonnet") && m.id.toLowerCase().endsWith("-low")) ??
    (parentModel && isClaudeModel(parentModel) ? parentModel : undefined) ??
    pool[0]
  );
}

function pickOpenAiResearcherModel(concrete: ModelInfo[], parentModel?: ModelInfo): ModelInfo | undefined {
  const sameTransport = parentModel
    ? concrete.filter((m) => m.transport === parentModel.transport && isOpenAiOrCodexModel(m))
    : concrete.filter((m) => isOpenAiOrCodexModel(m));
  const pool = sameTransport.length > 0 ? sameTransport : concrete.filter((m) => isOpenAiOrCodexModel(m));

  return (
    pool.find((m) => m.id.toLowerCase().includes("mini")) ??
    (parentModel && isOpenAiOrCodexModel(parentModel) ? parentModel : undefined) ??
    pool[0]
  );
}

/**
 * Contextually resolves a `researcher` target model, effort, and search backend.
 *
 * Resolution rules:
 * 1. Explicit `Gemini Researcher` (or Gemini parent) -> `gemini-4-hydrogen-low` on `agy-acp` (`agy-native`)
 * 2. Claude parent / explicit Claude researcher -> fast Claude model (`agy-native` or `pi-native-anthropic`)
 * 3. OpenAI / Codex / OpenCode parent -> fast OpenAI/Codex model (`pi-native-openai` or `donsetch`)
 * 4. Explicit concrete model override -> that model + inferred native or `donsetch` backend
 * 5. Fallback -> parent model (or first detected model) with `donsetch`
 */
export function resolveResearcherTarget(opts: {
  detected: ModelInfo[];
  parentModel?: ModelInfo;
  requestedModel?: string;
  requestedEffort?: ReasoningLevel;
}): ResolvedResearcher | null {
  const concrete = opts.detected.filter((m) => m.role !== "researcher" && m.role !== "licensing");
  if (concrete.length === 0) return null;

  const req = opts.requestedModel?.trim();
  const reqNorm = req?.toLowerCase().replace(/[\s_-]+/g, " ") ?? "";

  let chosen: ModelInfo | undefined;
  let defaultEffort: ReasoningLevel = "low";

  // 1. Explicit Gemini Researcher
  if (reqNorm === "gemini researcher" || req?.toLowerCase() === GEMINI_RESEARCHER_ID) {
    chosen = pickGeminiResearcherModel(concrete, opts.parentModel);
    defaultEffort = "low";
  }
  // 2. Explicit Claude Researcher
  else if (reqNorm === "claude researcher") {
    chosen = pickClaudeResearcherModel(concrete, opts.parentModel);
    defaultEffort = "low";
  }
  // 3. Explicit OpenAI / Codex Researcher
  else if (reqNorm === "openai researcher" || reqNorm === "codex researcher" || reqNorm === "gpt researcher") {
    chosen = pickOpenAiResearcherModel(concrete, opts.parentModel);
    defaultEffort = "low";
  }
  // 4. Explicit concrete model override (not generic "researcher")
  else if (req && reqNorm !== GENERIC_RESEARCHER_ID) {
    const desiredEffort = opts.requestedEffort ?? "low";
    chosen =
      concrete.find(
        (m) =>
          m.id.toLowerCase() === req.toLowerCase() ||
          `${m.provider}/${m.id}`.toLowerCase() === req.toLowerCase(),
      ) ??
      concrete.find((m) => m.id.toLowerCase() === `${req.toLowerCase()}-${desiredEffort}`) ??
      concrete.find(
        (m) =>
          m.id.toLowerCase().startsWith(`${req.toLowerCase()}-`) ||
          m.agentAlias.toLowerCase() === req.toLowerCase() ||
          m.displayName.toLowerCase() === req.toLowerCase(),
      );
  }

  // 5. Contextual resolution based on parent model
  if (!chosen) {
    const parent =
      opts.parentModel?.role === "researcher" || opts.parentModel?.role === "licensing"
        ? undefined
        : opts.parentModel;
    if (isGeminiModel(parent)) {
      chosen = pickGeminiResearcherModel(concrete, parent);
      defaultEffort = "low";
    } else if (isClaudeModel(parent)) {
      chosen = pickClaudeResearcherModel(concrete, parent);
      defaultEffort = "low";
    } else if (isOpenAiOrCodexModel(parent)) {
      chosen = pickOpenAiResearcherModel(concrete, parent);
      defaultEffort = "low";
    } else {
      chosen = parent ?? concrete[0];
      defaultEffort = chosen?.defaultReasoning ?? "medium";
    }
  }

  if (!chosen) return null;

  const reasoning: ReasoningLevel = opts.requestedEffort
    ? chosen.supportsReasoning
      ? opts.requestedEffort
      : "none"
    : chosen.supportsReasoning
      ? defaultEffort
      : "none";

  return {
    model: chosen,
    reasoning,
    role: "researcher",
    backend: inferBackendForModel(chosen),
  };
}
