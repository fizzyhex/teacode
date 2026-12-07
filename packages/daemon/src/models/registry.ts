import type {
  DaemonEvent,
  LicensingPreference,
  Mention,
  ModelInfo,
  ModelTransport,
  ReasoningLevel,
  UsageLimit,
} from "@teacode/protocol";
import { ProviderManager } from "../providers/manager.ts";
import {
  AgyAcpClient,
  AgyAcpProviderAdapter,
  ensureTeacodeLicensingAgyAgent,
  ensureTeacodeResearcherAgyAgent,
} from "./agy-acp.ts";
import { buildSyntheticLicensingModels } from "./licensing.ts";
import { PermissionBroker } from "./native/permissions.ts";
import { PiAiProviderAdapter } from "./pi-provider.ts";
import { buildSyntheticResearcherModels } from "./researcher.ts";
import type { ModelProviderAdapter, SteerRequest, StreamChunk, StreamRequest } from "./types.ts";

export interface ModelRegistryOptions {
  enableAgyProbe?: boolean;
  /** Vendor agent CLIs (Claude Code, Codex, ACP agents). Defaults to `enableAgyProbe`. */
  enableNativeProviders?: boolean;
  piAdapter?: PiAiProviderAdapter;
  customAdapters?: Map<string, ModelProviderAdapter>;
  providers?: ProviderManager;
}

/** Transports where a vendor agent runs its own tool loop and context management. */
export function isNativeAgentTransport(transport: ModelTransport): boolean {
  return transport === "acp" || transport === "claude-code" || transport === "codex-app-server";
}

async function* singleError(message: string): AsyncIterable<StreamChunk> {
  yield { type: "error", message };
}

/** How long the first model listing waits for native providers before answering with "checking" rows. */
const FIRST_DETECT_WAIT_MS = 12_000;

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
  private readonly agyLicensingClient: AgyAcpClient;
  private readonly agyAdapter: AgyAcpProviderAdapter;
  private readonly customAdapters: Map<string, ModelProviderAdapter>;
  private readonly enableAgyProbe: boolean;
  readonly permissions: PermissionBroker;
  readonly providers: ProviderManager | null;
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  /** Every model row, including placeholders for providers that need setup. */
  private all: ModelInfo[] = [];
  /** Saved concrete model & reasoning preference for the Licensing subagent. */
  private licensingPref: LicensingPreference | null = null;

  constructor(opts: ModelRegistryOptions = {}) {
    this.piAdapter = opts.piAdapter ?? new PiAiProviderAdapter();
    this.agyClient = new AgyAcpClient();
    this.agyResearcherClient = new AgyAcpClient(
      "agy",
      "teacode-researcher",
      ensureTeacodeResearcherAgyAgent,
    );
    this.agyLicensingClient = new AgyAcpClient(
      "agy",
      "teacode-licensing",
      ensureTeacodeLicensingAgyAgent,
    );
    this.agyAdapter = new AgyAcpProviderAdapter(
      this.agyClient,
      this.agyResearcherClient,
      this.agyLicensingClient,
    );
    this.customAdapters = opts.customAdapters ?? new Map();
    this.enableAgyProbe = opts.enableAgyProbe ?? true;
    this.permissions = new PermissionBroker();
    const native =
      (opts.enableNativeProviders ?? this.enableAgyProbe) && process.env.TEACODE_DISABLE_NATIVE_PROVIDERS !== "1";
    this.providers = opts.providers ?? (native ? new ProviderManager(this.permissions) : null);
    this.permissions.onEvent((e) => this.emit(e));
    this.providers?.onEvent((e) => this.emit(e));
    this.providers?.onModelsChanged(() => {
      this.rebuild();
      this.emit({ type: "models.updated", models: this.all });
    });
  }

  /** Provider, model-catalog and permission events for the RPC layer. */
  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: DaemonEvent): void {
    for (const l of this.listeners) {
      try {
        l(event);
      } catch {
        // Listener bugs must not break providers.
      }
    }
  }

  /** Concrete (pi-ai + AGY) models from the last detection. */
  private concrete: ModelInfo[] = [];

  getLicensingPref(): LicensingPreference | null {
    return this.licensingPref;
  }

  setLicensingPref(pref: LicensingPreference | null): void {
    this.licensingPref = pref;
    this.rebuild();
    this.emit({ type: "models.updated", models: this.all });
  }

  private rebuild(): void {
    const native = this.providers?.models() ?? [];
    const usableNative = native.filter((m) => !m.placeholder);
    // Synthetic Researcher and Licensing entries are built from detected models.
    const baseConcrete = this.concrete.filter((m) => m.role !== "researcher" && m.role !== "licensing");
    const licensingPool = [...baseConcrete, ...usableNative];
    this.detected = [
      ...baseConcrete,
      ...buildSyntheticResearcherModels(baseConcrete),
      ...buildSyntheticLicensingModels(licensingPool, this.licensingPref),
      ...usableNative,
    ];
    this.all = [...this.detected, ...native.filter((m) => m.placeholder)];
  }

  registerModels(models: ModelInfo[]): void {
    const map = new Map(this.concrete.map((m) => [`${m.provider}/${m.id}`, m]));
    for (const m of models) {
      map.set(`${m.provider}/${m.id}`, m);
    }
    this.concrete = Array.from(map.values());
    this.rebuild();
  }

  /**
   * Detects models across pi-ai, AGY and native agent CLIs. Returns every row
   * the picker should show, including placeholders for providers that still
   * need to be installed or signed in to.
   */
  async detect(refresh = false): Promise<ModelInfo[]> {
    if (this.all.length > 0 && !refresh) {
      return this.all;
    }
    const nativeReady = this.providers
      ? refresh
        ? this.providers.detectAll()
        : this.providers.ensureDetected()
      : Promise.resolve();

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

    this.concrete = found;
    // Wait briefly for native probes; slow ones report "checking" and update later via models.updated.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([nativeReady, new Promise((r) => (timer = setTimeout(r, FIRST_DETECT_WAIT_MS)))]);
    clearTimeout(timer);
    this.rebuild();
    return this.all;
  }

  /** Models that can take a turn right now (no setup placeholders). */
  list(): ModelInfo[] {
    return [...this.detected];
  }

  getUsageLimits(model?: ModelInfo): UsageLimit[] {
    if (model && isNativeAgentTransport(model.transport)) {
      return this.providers?.usageLimitsFor(model.provider) ?? [];
    }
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
    if (this.all.length === 0 && this.detected.length === 0) return null;

    if (!mention) {
      if (this.detected.length === 0) return null;
      const first = this.detected.find((m) => m.role !== "researcher") ?? this.detected[0]!;
      return { model: first, reasoning: this.clampReasoning(first) };
    }

    // Exact provider + model match
    if (mention.provider && mention.model) {
      const exact = this.searchable().find(
        (m) => m.provider === mention.provider && m.id === mention.model,
      );
      if (exact) {
        return { model: exact, reasoning: this.clampReasoning(exact, mention.reasoning) };
      }
    }

    // Exact model ID match
    if (mention.model) {
      const byId = this.searchable().find(
        (m) => m.id.toLowerCase() === mention.model!.toLowerCase(),
      );
      if (byId) {
        return { model: byId, reasoning: this.clampReasoning(byId, mention.reasoning) };
      }

      // Legacy collapsed AGY variant ID fallback (e.g. "claude-sonnet-5-5-low")
      const legacy = this.agyClient.resolveBaseModel(mention.model);
      if (legacy) {
        const base = this.searchable().find(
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
      this.searchable().find(
        (m) =>
          m.agentAlias.toLowerCase() === alias ||
          m.agentAlias.toLowerCase().replace(/[\s_-]+/g, " ") === aliasNorm ||
          m.displayName.toLowerCase() === alias,
      ) ??
      this.searchable().find(
        (m) =>
          m.role !== "researcher" &&
          (m.provider.toLowerCase() === alias || m.id.toLowerCase().includes(alias)),
      );
    if (byAlias) {
      return { model: byAlias, reasoning: this.clampReasoning(byAlias, mention.reasoning) };
    }

    return null;
  }

  /** Usable models first, then setup placeholders (so `@Codex` still resolves to explain itself). */
  private searchable(): ModelInfo[] {
    return this.all.length > 0 ? this.all : this.detected;
  }

  /** Why `model` can't take a turn yet (not installed, signed out…), or null if it can. */
  unavailableReason(model: ModelInfo): string | null {
    if (!model.placeholder) return null;
    return this.providers?.unavailableReason(model.provider) ?? `${model.displayName} isn't set up yet.`;
  }

  stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const custom = this.customAdapters.get(req.model.provider) ?? this.customAdapters.get("*");
    if (custom) return custom.stream(req);
    const reason = this.unavailableReason(req.model);
    if (reason) return singleError(reason);
    if (req.model.transport === "agy-acp") {
      return this.agyAdapter.stream(req);
    }
    if (isNativeAgentTransport(req.model.transport)) {
      const adapter = this.providers?.adapterFor(req.model.transport);
      return adapter ? adapter.stream(req) : singleError(`${req.model.displayName} is not available.`);
    }
    return this.piAdapter.stream(req);
  }

  private steerAdapter(model: ModelInfo): ModelProviderAdapter | null | undefined {
    const custom = this.customAdapters.get(model.provider) ?? this.customAdapters.get("*");
    return custom ?? (isNativeAgentTransport(model.transport) ? this.providers?.adapterFor(model.transport) : null);
  }

  /** Whether `model`'s transport can take input mid-turn at all. */
  canSteer(model: ModelInfo): boolean {
    return typeof this.steerAdapter(model)?.steer === "function";
  }

  /** Deliver input into a running turn where the transport supports it (see ModelProviderAdapter.steer). */
  async steer(model: ModelInfo, req: SteerRequest): Promise<boolean> {
    const adapter = this.steerAdapter(model);
    if (!adapter?.steer) return false;
    return adapter.steer(req);
  }

  /** Whether `model`'s transport can take input into its history between turns without running one. */
  canInject(model: ModelInfo): boolean {
    return typeof this.steerAdapter(model)?.inject === "function";
  }

  /** Add input to the agent's own history between turns (see ModelProviderAdapter.inject). */
  async inject(model: ModelInfo, req: SteerRequest): Promise<boolean> {
    const adapter = this.steerAdapter(model);
    if (!adapter?.inject) return false;
    return adapter.inject(req);
  }

  setDaemonHttpUrl(url: string, token?: string): void {
    this.agyAdapter.setDaemonHttpUrl(url, token);
    this.providers?.setDaemonHttpUrl(url, token);
  }

  shutdown(): void {
    this.agyClient.stop();
    this.agyResearcherClient.stop();
    this.providers?.shutdown();
  }
}
