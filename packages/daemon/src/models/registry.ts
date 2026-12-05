import type { Mention, ModelInfo, ReasoningLevel } from "@teacode/protocol";
import { AgyAcpClient, AgyAcpProviderAdapter } from "./agy-acp.ts";
import { PiAiProviderAdapter } from "./pi-provider.ts";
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
  private readonly agyAdapter: AgyAcpProviderAdapter;
  private readonly customAdapters: Map<string, ModelProviderAdapter>;
  private readonly enableAgyProbe: boolean;

  constructor(opts: ModelRegistryOptions = {}) {
    this.piAdapter = opts.piAdapter ?? new PiAiProviderAdapter();
    this.agyClient = new AgyAcpClient();
    this.agyAdapter = new AgyAcpProviderAdapter(this.agyClient);
    this.customAdapters = opts.customAdapters ?? new Map();
    this.enableAgyProbe = opts.enableAgyProbe ?? true;
  }

  registerModels(models: ModelInfo[]): void {
    const map = new Map(this.detected.map((m) => [`${m.provider}/${m.id}`, m]));
    for (const m of models) {
      map.set(`${m.provider}/${m.id}`, m);
    }
    this.detected = Array.from(map.values());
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
        });
      }
    }

    this.detected = found;
    return this.detected;
  }

  list(): ModelInfo[] {
    return [...this.detected];
  }

  /**
   * Resolves a user `@Agent` mention (e.g. `@Claude`, `@Gemini`, or explicit model override)
   * into a concrete detected `ModelInfo` + effective `ReasoningLevel`.
   */
  resolveMention(mention?: Mention): { model: ModelInfo; reasoning: ReasoningLevel } | null {
    if (this.detected.length === 0) return null;

    if (!mention) {
      const first = this.detected[0]!;
      return { model: first, reasoning: first.defaultReasoning };
    }

    // Exact provider + model match
    if (mention.provider && mention.model) {
      const exact = this.detected.find(
        (m) => m.provider === mention.provider && m.id === mention.model,
      );
      if (exact) {
        return { model: exact, reasoning: mention.reasoning ?? exact.defaultReasoning };
      }
    }

    // Exact model ID match
    if (mention.model) {
      const byId = this.detected.find(
        (m) => m.id.toLowerCase() === mention.model!.toLowerCase(),
      );
      if (byId) {
        return { model: byId, reasoning: mention.reasoning ?? byId.defaultReasoning };
      }
    }

    // Match by agentAlias (e.g. "Claude", "Gemini", "GPT")
    const alias = mention.agent.toLowerCase();
    const byAlias = this.detected.find(
      (m) =>
        m.agentAlias.toLowerCase() === alias ||
        m.provider.toLowerCase() === alias ||
        m.id.toLowerCase().includes(alias),
    );
    if (byAlias) {
      return { model: byAlias, reasoning: mention.reasoning ?? byAlias.defaultReasoning };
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
  }
}
