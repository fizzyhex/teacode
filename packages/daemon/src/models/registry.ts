import type { Mention, ModelInfo, ReasoningLevel, UsageLimit } from "@teacode/protocol";
import {
  AgyAcpClient,
  AgyAcpProviderAdapter,
  ensureTeacodeResearcherAgyAgent,
} from "./agy-acp.ts";
import { PiAiProviderAdapter } from "./pi-provider.ts";
import { buildSyntheticResearcherModels } from "./researcher.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "./types.ts";

export interface ModelRegistryOptions {
  enableAgyProbe?: boolean;
  piAdapter?: PiAiProviderAdapter;
  customAdapters?: Map<string, ModelProviderAdapter>;
}

/**
 * Auto-detects available models across `pi-ai` providers and native `agy acp`,
 * resolves `@Agent` mentions (with optional inline model/reasoning tweaks),
 * and dispatches streams to the appropriate adapter.
 */
export class ModelRegistry {
  private detected: ModelInfo[] = [];
  private readonly piAdapter: PiAiProviderAdapter;
  private readonly agyClient: AgyAcpClient;
  private readonly agyResearcherClient: AgyAcpClient;
  private readonly agyAdapter: AgyAcpProviderAdapter;
  private readonly customAdapters: Map<string, ModelProviderAdapter>;
  private readonly enableAgyProbe: boolean;

  constructor(opts: ModelRegistryOptions = {}) {
    this.piAdapter = opts.piAdapter ?? new PiAiProviderAdapter();
    this.agyClient = new AgyAcpClient();
    this.agyResearcherClient = new AgyAcpClient(
      "agy",
      "teacode-researcher",
      ensureTeacodeResearcherAgyAgent,
    );
    this.agyAdapter = new AgyAcpProviderAdapter(this.agyClient, this.agyResearcherClient);
    this.customAdapters = opts.customAdapters ?? new Map();
    this.enableAgyProbe = opts.enableAgyProbe ?? true;
  }

  private withSyntheticResearchers(concrete: ModelInfo[]): ModelInfo[] {
    const base = concrete.filter((m) => m.role !== "researcher");
    return [...base, ...buildSyntheticResearcherModels(base)];
  }

  registerModels(models: ModelInfo[]): void {
    const map = new Map(
      this.detected
        .filter((m) => m.role !== "researcher")
        .map((m) => [`${m.provider}/${m.id}`, m]),
    );
    for (const m of models) {
      map.set(`${m.provider}/${m.id}`, m);
    }
    this.detected = this.withSyntheticResearchers(Array.from(map.values()));
  }

  async detect(refresh = false): Promise<ModelInfo[]> {
    if (this.detected.length > 0 && !refresh) {
      return this.detected;
    }

    const found: ModelInfo[] = [];

    // 1. Auto-detect all configured pi-ai models
    try {
      const piModels = await this.piAdapter.detectAvailableModels();
      found.push(...piModels);
    } catch {
      // Continue even if pi-ai discovery fails
    }

    // 2. Native Gemini detection via official `agy acp`
    if (this.enableAgyProbe && Bun.which("agy")) {
      try {
        const { models } = await this.agyClient.probeModels();
        if (models.length > 0) {
          found.push(...models);
        } else {
          found.push({
            id: "gemini-2.5-pro",
            provider: "agy",
            transport: "agy-acp",
            displayName: "Gemini (via AGY ACP)",
            agentAlias: "Gemini",
            contextWindow: 1_000_000,
            supportsReasoning: true,
            defaultReasoning: "medium",
            supportsPromptCache: true,
            inputModalities: ["text", "image", "audio", "video"],
          });
        }
      } catch {
        // agy is installed but not logged in or ACP probe timed out
        found.push({
          id: "gemini-default",
          provider: "agy",
          transport: "agy-acp",
          displayName: "Gemini (AGY ACP — login required)",
          agentAlias: "Gemini",
          contextWindow: 1_000_000,
          supportsReasoning: true,
          defaultReasoning: "medium",
          supportsPromptCache: true,
          inputModalities: ["text", "image", "audio", "video"],
        });
      }
    }

    this.detected = this.withSyntheticResearchers(found);
    return this.detected;
  }

  list(): ModelInfo[] {
    return [...this.detected];
  }

  getUsageLimits(model?: ModelInfo): UsageLimit[] {
    if (model?.transport === "agy-acp") {
      const live =
        model.role === "researcher"
          ? this.agyResearcherClient.getUsageLimits()
          : this.agyClient.getUsageLimits();
      if (live.length > 0) return live;
    }
    if (model?.usageLimits && model.usageLimits.length > 0) {
      return [...model.usageLimits];
    }
    return this.agyClient.getUsageLimits();
  }

  private clampReasoning(model: ModelInfo, requested?: ReasoningLevel): ReasoningLevel {
    if (!model.supportsReasoning) return "none";
    const level = requested ?? model.defaultReasoning;
    if (model.supportedReasoningLevels && model.supportedReasoningLevels.length > 0) {
      if (model.supportedReasoningLevels.includes(level)) return level;
      if (model.supportedReasoningLevels.includes(model.defaultReasoning)) return model.defaultReasoning;
      return model.supportedReasoningLevels[0]!;
    }
    return level;
  }

  /**
   * Resolves a user `@Agent` mention (e.g. `@Claude`, `@Gemini`, or explicit model override)
   * into a concrete detected `ModelInfo` + effective `ReasoningLevel`.
   */
  resolveMention(mention?: Mention): { model: ModelInfo; reasoning: ReasoningLevel } | null {
    if (this.detected.length === 0) return null;

    if (!mention) {
      const first = this.detected.find((m) => m.role !== "researcher") ?? this.detected[0]!;
      return { model: first, reasoning: this.clampReasoning(first) };
    }

    // Exact provider + model match
    if (mention.provider && mention.model) {
      const exact = this.detected.find(
        (m) => m.provider === mention.provider && m.id === mention.model,
      );
      if (exact) {
        return { model: exact, reasoning: this.clampReasoning(exact, mention.reasoning) };
      }
    }

    // Exact model ID match
    if (mention.model) {
      const byId = this.detected.find(
        (m) => m.id.toLowerCase() === mention.model!.toLowerCase(),
      );
      if (byId) {
        return { model: byId, reasoning: this.clampReasoning(byId, mention.reasoning) };
      }

      // Legacy collapsed AGY variant ID fallback (e.g. "claude-sonnet-5-5-low")
      const legacy = this.agyClient.resolveBaseModel(mention.model);
      if (legacy) {
        const base = this.detected.find(
          (m) => m.id.toLowerCase() === legacy.baseId.toLowerCase(),
        );
        if (base) {
          return {
            model: base,
            reasoning: this.clampReasoning(base, mention.reasoning ?? legacy.level),
          };
        }
      }
    }

    // Match by agentAlias (e.g. "Claude", "Gemini", "GPT", "Researcher", "Gemini Researcher")
    const alias = mention.agent.toLowerCase();
    const aliasNorm = alias.replace(/[\s_-]+/g, " ");
    const byAlias =
      this.detected.find(
        (m) =>
          m.agentAlias.toLowerCase() === alias ||
          m.agentAlias.toLowerCase().replace(/[\s_-]+/g, " ") === aliasNorm ||
          m.displayName.toLowerCase() === alias,
      ) ??
      this.detected.find(
        (m) =>
          m.role !== "researcher" &&
          (m.provider.toLowerCase() === alias || m.id.toLowerCase().includes(alias)),
      );
    if (byAlias) {
      return { model: byAlias, reasoning: this.clampReasoning(byAlias, mention.reasoning) };
    }

    return null;
  }

  stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const custom = this.customAdapters.get(req.model.provider) ?? this.customAdapters.get("*");
    if (custom) return custom.stream(req);
    if (req.model.transport === "agy-acp") {
      return this.agyAdapter.stream(req);
    }
    return this.piAdapter.stream(req);
  }

  setDaemonHttpUrl(url: string): void {
    this.agyAdapter.setDaemonHttpUrl(url);
  }

  shutdown(): void {
    this.agyClient.stop();
    this.agyResearcherClient.stop();
  }
}
