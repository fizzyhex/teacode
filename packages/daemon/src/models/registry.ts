import type {
  AgentCommand,
  DaemonEvent,
  LicensingPreference,
  Mention,
  OpenAICompatEndpoint,
  ModelInfo,
  ModelTransport,
  ReasoningLevel,
  UsageLimit,
} from "@teacode/protocol";
import { behaviorsFor } from "../context/model-behavior.ts";
import { ProviderManager } from "../providers/manager.ts";
import type { ModelBehaviors } from "../storage/settings.ts";
import {
  AgyAcpClient,
  AgyAcpProviderAdapter,
  ensureTeacodeDiscordAgyAgent,
  ensureTeacodeLicensingAgyAgent,
  ensureTeacodeResearcherAgyAgent,
  TEACODE_AGY_DISCORD_AGENT_NAME,
} from "./agy-acp.ts";
import { canRunSandboxed, sandboxModelRefusal } from "../sandbox/models.ts";
import { isTestRun } from "../vendor-guard.ts";
import { buildSyntheticLicensingModels } from "./licensing.ts";
import { PermissionBroker } from "./native/permissions.ts";
import { OpenAICompatDiscovery, type RememberedModels } from "./openai-compat.ts";
import { PiAiProviderAdapter } from "./pi-provider.ts";
import { buildSyntheticResearcherModels } from "./researcher.ts";
import { CallTracker } from "./call-tracker.ts";
import { ServerLauncher, type RunningTurn } from "./server-launcher.ts";
import type { ModelProviderAdapter, SteerRequest, SteerResult, StreamChunk, StreamRequest, ThinkingReplay, VendorEvent } from "./types.ts";

export interface ModelRegistryOptions {
  enableAgyProbe?: boolean;
  /** Vendor agent CLIs (Claude Code, Codex, ACP agents). Defaults to `enableAgyProbe`. */
  enableNativeProviders?: boolean;
  piAdapter?: PiAiProviderAdapter;
  customAdapters?: Map<string, ModelProviderAdapter>;
  providers?: ProviderManager;
  /**
   * OpenAI-compatible servers (Ollama, vLLM, LM Studio, llama.cpp on their default
   * local ports, plus settings.json `endpoints`), registered on the pi-ai adapter.
   * Default: on when `enableAgyProbe` is and TEACODE_DISABLE_LOCAL_MODELS isn't "1".
   * Null disables it.
   */
  openAICompat?: OpenAICompatDiscovery | null;
}

/** Transports where a vendor agent runs its own tool loop and context management. */
export function isNativeAgentTransport(transport: ModelTransport): boolean {
  return transport === "acp" || transport === "claude-code" || transport === "codex-app-server";
}

/**
 * `@qwen@coi-sim`: a mention addressed to a model on a linked device. The
 * device part follows the last '@' of the model (or agent) name.
 */
function splitDeviceMention(mention: Mention): { mention: Mention; device: string } | null {
  const split = (v: string | undefined) => {
    if (!v) return null;
    const i = v.lastIndexOf("@");
    if (i <= 0 || i === v.length - 1) return null;
    return { name: v.slice(0, i), device: v.slice(i + 1) };
  };
  const byModel = split(mention.model);
  if (byModel) return { mention: { ...mention, model: byModel.name }, device: byModel.device };
  const byAgent = split(mention.agent.replace(/^@/, ""));
  if (byAgent) {
    return { mention: { ...mention, agent: byAgent.name }, device: byAgent.device };
  }
  return null;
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
  private readonly agyDiscordClient: AgyAcpClient;
  private readonly agyAdapter: AgyAcpProviderAdapter;
  private readonly customAdapters: Map<string, ModelProviderAdapter>;
  private readonly enableAgyProbe: boolean;
  readonly openAICompat: OpenAICompatDiscovery | null;
  /** Starts and stops the owner's servers that have a `launch` in settings.json. */
  readonly launcher: ServerLauncher;
  /** What each session's model is doing now (held up, reading, reasoning, writing). */
  readonly calls: CallTracker;
  private turnsNow: () => readonly RunningTurn[] = () => [];
  readonly permissions: PermissionBroker;
  readonly providers: ProviderManager | null;
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  /** Every model row, including placeholders for providers that need setup. */
  private all: ModelInfo[] = [];
  /** Saved concrete model & reasoning preference for the Licensing subagent. */
  private licensingPref: LicensingPreference | null = null;
  /** Rows for models on linked devices (teacode Mesh), see setRemoteModels. */
  private remote: ModelInfo[] = [];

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
    this.agyDiscordClient = new AgyAcpClient("agy", TEACODE_AGY_DISCORD_AGENT_NAME, ensureTeacodeDiscordAgyAgent);
    this.agyAdapter = new AgyAcpProviderAdapter(
      this.agyClient,
      this.agyResearcherClient,
      this.agyLicensingClient,
      this.agyDiscordClient,
    );
    this.customAdapters = opts.customAdapters ?? new Map();
    // Under tests a registry built without options probes nothing (no agy, no vendor
    // CLIs, no local servers): a test that wants a vendor agent passes `providers`.
    this.enableAgyProbe = opts.enableAgyProbe ?? !isTestRun();
    this.openAICompat =
      opts.openAICompat !== undefined
        ? opts.openAICompat
        : this.enableAgyProbe && process.env.TEACODE_DISABLE_LOCAL_MODELS !== "1"
          ? new OpenAICompatDiscovery(this.piAdapter.models)
          : null;
    // Requests to the `/v1` servers it found are sized by teacode, not pi-ai's 4,096-token margin.
    const compat = this.openAICompat;
    if (compat) this.piAdapter.setReplySizing((m) => compat.sizesReplies(m.provider));
    if (compat) this.piAdapter.setAdapterScaling((m, scales) => compat.loraFor(m.provider, m.id, scales));
    this.launcher = new ServerLauncher({
      endpoints: () => compat?.currentEndpoints() ?? [],
      turns: () => this.turnsNow(),
      onState: () => {
        this.applyServerStates();
        this.calls.serversChanged();
      },
      onServers: (ids) => this.refreshOpenAICompat(ids),
    });
    this.calls = new CallTracker({
      serverState: (id) => this.launcher.state(id),
      ownServer: (id) => compat?.providerIds().includes(id) ?? false,
    });
    compat?.setServerStates((id) => this.launcher.state(id));
    // Ollama chose a model's window (or another one): the row, and so the budget, follows.
    this.openAICompat?.onContextChange((change) => this.applyLearnedContext(change));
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
    this.providers?.commands.onChange((provider, commands) =>
      this.emit({ type: "agentCommands.updated", provider, commands }),
    );
  }

  /** Vendor agents' slash commands and skills, by provider id (`agentCommands.list`). */
  agentCommands(): Record<string, AgentCommand[]> {
    return this.providers?.commands.all() ?? {};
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
  /** detect() has run at least once (so endpoint changes re-probe at once). */
  private detectedOnce = false;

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
      ...this.remote,
    ].map((m) => this.withNickname(m));
    this.all = [...this.detected, ...native.filter((m) => m.placeholder).map((m) => this.withNickname(m))];
  }

  /** Nicknames by `<provider>/<model id>` (settings.json `nicknames`). */
  private nicknames = new Map<string, string>();

  /** Behaviour settings that differ from the default, by `<provider>/<model id>` (settings.json `modelBehaviors`). */
  private behaviors = new Map<string, ModelBehaviors>();

  /** The owner's default model, `<provider>/<model id>` (settings.json `defaultModel`). */
  private defaultModel: string | null = null;

  /**
   * `m` with the owner's nickname, behaviour settings (see context/model-behavior.ts)
   * and default mark on it. A linked device's own marks are dropped first.
   */
  private withNickname(m: ModelInfo): ModelInfo {
    const { nickname: _nick, stock: _stock, prose: _prose, behaviors: _behaviors, isDefault: _default, ...rest } = m;
    const key = `${m.provider}/${m.id}`;
    const nick = this.nicknames.get(key);
    const offered = behaviorsFor(m);
    const on = this.behaviors.get(key);
    const next: ModelInfo = {
      ...rest,
      ...(nick ? { nickname: nick } : {}),
      ...(offered.length > 0 ? { behaviors: offered } : {}),
      // Stock mode is on unless the owner turned it off.
      ...(on?.stock !== false && offered.includes("stock") ? { stock: true } : {}),
      ...(on?.prose && offered.includes("prose") ? { prose: true } : {}),
      ...(this.defaultModel === key ? { isDefault: true } : {}),
    };
    // The same object when nothing changed, so an unchanged list compares equal.
    const same =
      m.nickname === next.nickname &&
      m.stock === next.stock &&
      m.prose === next.prose &&
      m.isDefault === next.isDefault &&
      (m.behaviors ?? []).join() === (next.behaviors ?? []).join();
    return same ? m : next;
  }

  /** Replaces every model's behaviour settings (from settings.json); emits models.updated when the list was built. */
  setModelBehaviors(behaviors: Record<string, ModelBehaviors>): void {
    this.behaviors = new Map(Object.entries(behaviors));
    if (this.all.length === 0 && this.detected.length === 0) return;
    this.rebuild();
    this.emit({ type: "models.updated", models: this.all });
  }

  /** Sets (or with null clears) the owner's default model; emits models.updated when the list was built. */
  setDefaultModel(key: string | null): void {
    this.defaultModel = key;
    if (this.all.length === 0 && this.detected.length === 0) return;
    this.rebuild();
    this.emit({ type: "models.updated", models: this.all });
  }

  /** The owner's default model key, if one is set (it may not be detected right now). */
  getDefaultModel(): string | null {
    return this.defaultModel;
  }

  /** Replaces every nickname (from settings.json); emits models.updated when the list was built. */
  setNicknames(nicknames: Record<string, string>): void {
    this.nicknames = new Map(Object.entries(nicknames));
    if (this.all.length === 0 && this.detected.length === 0) return;
    this.rebuild();
    this.emit({ type: "models.updated", models: this.all });
  }

  /** The saved nicknames, by `<provider>/<model id>`. */
  getNicknames(): Record<string, string> {
    return Object.fromEntries(this.nicknames);
  }

  /** A listed model by provider and id (setup placeholders included). */
  findModel(provider: string, id: string): ModelInfo | undefined {
    return this.searchable().find((m) => m.provider === provider && m.id === id);
  }

  /**
   * Models on linked devices (`provider = "remote:<deviceId>:<provider>"`),
   * all streamed by `adapter`. Replaces the previous set; emits models.updated
   * when anything changed.
   */
  setRemoteModels(rows: ModelInfo[], adapter: ModelProviderAdapter): void {
    const before = JSON.stringify(this.remote);
    for (const m of this.remote) this.customAdapters.delete(m.provider);
    this.remote = rows.map((m) => ({ ...m }));
    for (const m of this.remote) this.customAdapters.set(m.provider, adapter);
    if (JSON.stringify(this.remote) === before) return;
    this.rebuild();
    this.emit({ type: "models.updated", models: this.all });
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
    // The daemon serves clients while its first detection runs: callers share that one, and
    // wait for it, so a message sent meanwhile never picks from half a list.
    if (this.firstDetect) return this.firstDetect;
    // Rows from linked devices don't count as having detected this machine's models, nor do the
    // setup placeholders that are there from the start. Once
    // detected, a listing answers from the cache even when it found nothing: servers that
    // didn't answer are re-probed with backoff in the background (refreshStaleOpenAICompat).
    if ((this.detectedOnce || this.all.some((m) => m.transport !== "remote" && !m.placeholder)) && !refresh) {
      this.refreshStaleOpenAICompat();
      return this.all;
    }
    if (this.detectedOnce) return this.runDetect(refresh);
    this.firstDetect = this.runDetect(refresh).finally(() => {
      this.firstDetect = null;
    });
    return this.firstDetect;
  }

  private firstDetect: Promise<ModelInfo[]> | null = null;

  /** The first detection is still running: `list()` may be missing models. */
  get detecting(): boolean {
    return this.firstDetect !== null;
  }

  private async runDetect(refresh: boolean): Promise<ModelInfo[]> {
    const nativeReady = this.providers
      ? refresh
        ? this.providers.detectAll()
        : this.providers.ensureDetected()
      : Promise.resolve();

    const found: ModelInfo[] = [];

    // 1. Auto-detect all configured pi-ai models, including reachable
    //    OpenAI-compatible servers (registered as pi-ai providers first).
    await this.openAICompat?.refresh().catch(() => []);
    try {
      const piModels = await this.piAdapter.detectAvailableModels();
      found.push(...piModels.map((m) => this.openAICompat?.decorate(m) ?? m));
    } catch {
      // Continue even if pi-ai discovery fails
    }
    // Vendor CLIs take seconds to answer: clients see these models meanwhile (and each CLI's as it answers).
    if (!this.detectedOnce && found.length > 0) {
      this.concrete = [...found];
      this.rebuild();
      this.emit({ type: "models.updated", models: this.all });
    }

    // 2. Native Gemini detection via official `agy acp`
    if (this.enableAgyProbe && process.env.TEACODE_DISABLE_NATIVE_PROVIDERS !== "1" && Bun.which("agy")) {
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
    this.detectedOnce = true;
    this.scheduleOpenAICompatRetry();
    // Wait briefly for native probes; slow ones report "checking" and update later via models.updated.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([nativeReady, new Promise((r) => (timer = setTimeout(r, FIRST_DETECT_WAIT_MS)))]);
    clearTimeout(timer);
    this.rebuild();
    return this.all;
  }

  /**
   * Use these owner-defined OpenAI-compatible endpoints (settings.json). Once
   * models were detected, re-probes the servers and emits `models.updated`.
   */
  async setOpenAICompatEndpoints(endpoints: readonly OpenAICompatEndpoint[]): Promise<void> {
    if (!this.openAICompat) return;
    this.openAICompat.setEndpoints(endpoints);
    if (!this.detectedOnce) return;
    await this.refreshOpenAICompat();
  }

  /**
   * Re-probe OpenAI-compatible servers (all, or only `providerIds`) and swap
   * their rows, leaving every other model as it is. A full refresh always emits
   * `models.updated`; a partial one only when its rows changed.
   */
  async refreshOpenAICompat(providerIds?: readonly string[]): Promise<void> {
    const compat = this.openAICompat;
    if (!compat) return;
    const registeredBefore = new Set(compat.providerIds());
    let touched: Set<string>;
    if (providerIds) {
      const probed = await compat.refreshSome(providerIds).catch(() => [] as string[]);
      if (probed.length === 0) return this.scheduleOpenAICompatRetry();
      touched = new Set(probed);
    } else {
      await compat.refresh().catch(() => []);
      touched = new Set([...registeredBefore, ...compat.providerIds()]);
    }
    const after = new Set(compat.providerIds());
    let rows: ModelInfo[] = [];
    try {
      rows = (await this.piAdapter.detectAvailableModels())
        .filter((m) => touched.has(m.provider) && after.has(m.provider))
        .map((m) => compat.decorate(m));
    } catch {
      // Keep the rest of the catalog even if pi-ai listing fails.
    }
    const old = this.concrete.filter((m) => touched.has(m.provider));
    this.concrete = [...this.concrete.filter((m) => !touched.has(m.provider)), ...rows];
    this.scheduleOpenAICompatRetry();
    if (providerIds && JSON.stringify(old) === JSON.stringify(rows)) return;
    this.rebuild();
    this.emit({ type: "models.updated", models: this.all });
  }

  /** The turns running now, so no server is stopped under one (see server-launcher.ts). */
  setRunningTurns(turns: () => readonly RunningTurn[]): void {
    this.turnsNow = turns;
  }

  /** Where the models of the servers teacode starts itself are remembered while they are down. */
  setServerMemory(memory: RememberedModels): void {
    this.openAICompat?.setMemory(memory);
  }

  /** A server teacode starts is starting, waiting or stopped: its rows say so. */
  private applyServerStates(): void {
    const compat = this.openAICompat;
    if (!compat) return;
    let changed = false;
    this.concrete = this.concrete.map((m) => {
      if (!this.launcher.manages(m.provider)) return m;
      const next = compat.decorate(m);
      // Not up yet, or on its way down, whatever the last probe saw.
      const state = this.launcher.state(m.provider) ?? next.serverState;
      if (state === m.serverState) return m;
      changed = true;
      const { serverState: _old, ...rest } = m;
      return state ? { ...rest, serverState: state } : rest;
    });
    if (!changed) return;
    this.rebuild();
    this.emit({ type: "models.updated", models: this.all });
  }

  /**
   * Before a step of teacode's own loop: the model's server is up, started if it wasn't (which
   * may first wait for turns on a model it can't run beside). Throws when it can't be.
   */
  async ready(model: ModelInfo, sessionId: string, signal?: AbortSignal, subagentId?: string): Promise<void> {
    if (!this.launcher.manages(model.provider)) return;
    const up = this.launcher.acquire(model.provider, { sessionId, signal }).then((lease) => lease.release());
    await (subagentId ? up : this.calls.prepare(sessionId, model.provider, up));
  }

  /** The background re-probe of endpoints that didn't answer (see scheduleOpenAICompatRetry). */
  private compatRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private compatRetryAt: number | null = null;
  /** A listing's re-probe in the background, so listings don't start another one. */
  private compatStaleRefresh: Promise<void> | null = null;

  /**
   * The owner's own endpoints (settings.json) that didn't answer are tried
   * again in the background with backoff (openai-compat.ts RETRY_BACKOFF), so
   * a server started after the daemon shows up on its own. The usual local
   * ports are only re-probed when models are listed (see detect).
   */
  private scheduleOpenAICompatRetry(): void {
    const compat = this.openAICompat;
    if (!compat || !this.detectedOnce || this.shutDown) return;
    const custom = compat.sources().filter((s) => s.kind === "custom").map((s) => s.providerId);
    const at = compat.nextRetryAt(custom);
    if (at === this.compatRetryAt && this.compatRetryTimer) return;
    if (this.compatRetryTimer) clearTimeout(this.compatRetryTimer);
    this.compatRetryTimer = null;
    this.compatRetryAt = at;
    if (at === null) return;
    const timer = setTimeout(() => {
      this.compatRetryTimer = null;
      this.compatRetryAt = null;
      const due = compat.dueSources({ failedOnly: true }).filter((id) => custom.includes(id));
      if (due.length === 0) return this.scheduleOpenAICompatRetry();
      void this.refreshOpenAICompat(due).catch(() => {});
    }, Math.max(0, at - compat.now()));
    (timer as { unref?: () => void }).unref?.();
    this.compatRetryTimer = timer;
  }

  /**
   * A listing from the cache: servers that didn't answer and are past their
   * backoff, and reachable ones whose list is stale, are re-probed in the
   * background. The listing answers at once; new rows follow as `models.updated`.
   */
  private refreshStaleOpenAICompat(): void {
    const compat = this.openAICompat;
    if (!compat || this.compatStaleRefresh) return;
    const due = compat.dueSources();
    if (due.length === 0) return;
    this.compatStaleRefresh = this.refreshOpenAICompat(due)
      .catch(() => {})
      .finally(() => {
        this.compatStaleRefresh = null;
      });
  }

  /** The background re-probe a listing started, if one is running (tests). */
  pendingOpenAICompatRefresh(): Promise<void> | null {
    return this.compatStaleRefresh;
  }

  /** A model's window as Ollama runs it was learned: update its row and tell the clients. */
  private applyLearnedContext(change: { providerId: string; modelId: string; contextWindow: number; maxTokens: number }): void {
    let changed = false;
    this.concrete = this.concrete.map((m) => {
      if (m.provider !== change.providerId || m.id !== change.modelId) return m;
      if (m.contextWindow === change.contextWindow && m.maxOutputTokens === change.maxTokens) return m;
      changed = true;
      return { ...m, contextWindow: change.contextWindow, maxOutputTokens: change.maxTokens };
    });
    if (!changed) return;
    this.rebuild();
    this.emit({ type: "models.updated", models: this.all });
  }

  /**
   * Before a step of teacode's own loop: for a model whose window the server chooses
   * (Ollama without a Modelfile `num_ctx`), read what it is loaded with (loading it
   * first if it isn't, so the first prompt is budgeted with the real window), and
   * return the model with its current window. Any other model comes back as it was.
   */
  async withRuntimeContext(model: ModelInfo, signal?: AbortSignal): Promise<ModelInfo> {
    const compat = this.openAICompat;
    if (!compat?.choosesContext(model.provider, model.id)) return model;
    await compat.refreshContext(model.provider, model.id, { load: true, signal });
    const now = this.concrete.find((m) => m.provider === model.provider && m.id === model.id);
    if (!now || (now.contextWindow === model.contextWindow && now.maxOutputTokens === model.maxOutputTokens)) return model;
    return { ...model, contextWindow: now.contextWindow, maxOutputTokens: now.maxOutputTokens };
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
      // The owner's default, while it is found; otherwise the first model found.
      const chosen = this.detected.find((m) => m.isDefault);
      if (chosen) return { model: chosen, reasoning: this.clampReasoning(chosen) };
      const pool = this.detected.filter((m) => m.runsOn !== "remote-session");
      if (pool.length === 0) return null;
      const first = pool.find((m) => m.role !== "researcher" && m.transport !== "remote") ?? pool[0]!;
      return { model: first, reasoning: this.clampReasoning(first) };
    }

    // `@model@device`: only that linked device's models (device name or id).
    const onDevice = splitDeviceMention(mention);
    if (onDevice) {
      const device = onDevice.device.toLowerCase();
      const pool = this.searchable().filter(
        (m) => m.device && (m.device.id.toLowerCase() === device || m.device.name.toLowerCase() === device),
      );
      return pool.length > 0 ? this.resolveIn(onDevice.mention, pool) : null;
    }
    // Vendor agents on other devices only answer when explicitly asked for there.
    return this.resolveIn(
      mention,
      this.searchable().filter((m) => m.runsOn !== "remote-session" || m.provider === mention.provider),
    );
  }

  private resolveIn(mention: Mention, pool: ModelInfo[]): { model: ModelInfo; reasoning: ReasoningLevel } | null {
    const searchable = () => pool;

    // Exact provider + model match
    if (mention.provider && mention.model) {
      const exact = searchable().find(
        (m) => m.provider === mention.provider && m.id === mention.model,
      );
      if (exact) {
        return { model: exact, reasoning: this.clampReasoning(exact, mention.reasoning) };
      }
    }

    // Exact model ID match
    if (mention.model) {
      const byId = searchable().find(
        (m) => m.id.toLowerCase() === mention.model!.toLowerCase(),
      );
      if (byId) {
        return { model: byId, reasoning: this.clampReasoning(byId, mention.reasoning) };
      }

      // Legacy collapsed AGY variant ID fallback (e.g. "claude-sonnet-5-5-low")
      const legacy = this.agyClient.resolveBaseModel(mention.model);
      if (legacy) {
        const base = searchable().find(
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
    // A nickname names one model exactly, so it wins over agent aliases.
    const byNickname = searchable().find((m) => m.nickname && m.nickname.toLowerCase().replace(/[\s_-]+/g, " ") === aliasNorm);
    if (byNickname) {
      return { model: byNickname, reasoning: this.clampReasoning(byNickname, mention.reasoning) };
    }
    const byAlias =
      searchable().find(
        (m) =>
          m.agentAlias.toLowerCase() === alias ||
          m.agentAlias.toLowerCase().replace(/[\s_-]+/g, " ") === aliasNorm ||
          m.displayName.toLowerCase() === alias,
      ) ??
      searchable().find(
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

  /**
   * Whether `model`'s server may cut a prompt past its window without an error
   * (an Ollama older than 0.13): only then must the engine compare the prompt
   * size it reports with what was sent.
   */
  truncatesSilently(model: ModelInfo): boolean {
    return this.openAICompat?.truncatesSilently(model.provider) ?? false;
  }

  /**
   * Which earlier replies' thinking a request to `model` carries. Only
   * teacode's own pi-ai loop can tell (it depends on the API, see
   * `replaysThinking`); for every other transport assume it does, so the
   * context is never counted short.
   */
  resendsThinking(model: ModelInfo): ThinkingReplay {
    const custom = this.customAdapters.get(model.provider) ?? this.customAdapters.get("*");
    if (custom || model.transport !== "pi-ai") return true;
    return this.piAdapter.resendsThinking(model);
  }

  /**
   * Whether a session runs sandboxed (sandbox/vendor-host.ts sets it): a model
   * that can't work there (canRunSandboxed) is refused for its turns.
   */
  private sessionSandboxed: ((sessionId: string) => Promise<boolean>) | null = null;

  setSandboxCheck(check: ((sessionId: string) => Promise<boolean>) | null): void {
    this.sessionSandboxed = check;
  }

  stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    return this.calls.track(req, this.streamChecked(req));
  }

  private streamChecked(req: StreamRequest): AsyncIterable<StreamChunk> {
    const custom = this.customAdapters.get(req.model.provider) ?? this.customAdapters.get("*");
    if (custom) return custom.stream(req);
    const reason = this.unavailableReason(req.model);
    if (reason) return singleError(reason);
    const check = this.sessionSandboxed;
    if (check && req.sessionId && !canRunSandboxed(req.model)) {
      // A vendor agent whose tools would run outside a sandboxed session's sandbox never starts there.
      const sessionId = req.sessionId;
      const run = () => this.streamUnchecked(req);
      return (async function* () {
        if (await check(sessionId).catch(() => true)) {
          yield { type: "error" as const, message: sandboxModelRefusal(req.model) ?? `${req.model.displayName} can't work in a sandboxed session.` };
          return;
        }
        yield* run();
      })();
    }
    return this.streamUnchecked(req);
  }

  /**
   * One-shot, tool-less, history-free side call (e.g. `/btw`). Runs without
   * touching any native session binding or queuing behind a running turn.
   * API models (`pi-ai`) and custom adapters stream directly with `tools: []`;
   * native vendor transports use their `sideCall` if they support one.
   */
  sideStream(req: StreamRequest): AsyncIterable<StreamChunk> {
    return this.calls.track({ ...req, tools: [], sessionKey: undefined, sessionId: undefined, subagentId: undefined }, this.sideStreamChecked(req));
  }

  private sideStreamChecked(req: StreamRequest): AsyncIterable<StreamChunk> {
    const clean: StreamRequest = { ...req, tools: [], sessionKey: undefined, sessionId: undefined, subagentId: undefined };
    const custom = this.customAdapters.get(clean.model.provider) ?? this.customAdapters.get("*");
    if (custom) return custom.sideCall ? custom.sideCall(clean) : custom.stream(clean);
    const reason = this.unavailableReason(clean.model);
    if (reason) return singleError(reason);
    // Someone asked for this answer: its model's server starts for it.
    if (clean.model.transport === "pi-ai") return this.onServer(clean, true);
    if (isNativeAgentTransport(clean.model.transport)) {
      const adapter = this.providers?.adapterFor(clean.model.transport);
      if (!adapter) return singleError(`${clean.model.displayName} is not available.`);
      if (adapter.sideCall) return adapter.sideCall(clean);
    }
    return singleError(`${clean.model.displayName} doesn't support tool-less /btw side questions yet.`);
  }

  private streamUnchecked(req: StreamRequest): AsyncIterable<StreamChunk> {
    if (req.model.transport === "agy-acp") {
      return this.agyAdapter.stream(req);
    }
    if (isNativeAgentTransport(req.model.transport)) {
      const adapter = this.providers?.adapterFor(req.model.transport);
      return adapter ? adapter.stream(req) : singleError(`${req.model.displayName} is not available.`);
    }
    return this.onServer(req);
  }

  /** The pi-ai loop's call, holding the model's server up while it runs where teacode starts it. */
  private onServer(req: StreamRequest, wake = req.wake ?? req.sessionId !== undefined): AsyncIterable<StreamChunk> {
    if (!this.launcher.manages(req.model.provider)) return this.piAdapter.stream(req);
    const { launcher, piAdapter } = this;
    return (async function* () {
      let lease;
      try {
        lease = await launcher.acquire(req.model.provider, {
          sessionId: req.sessionId,
          wake: wake !== false,
          remote: wake === "remote",
          signal: req.signal,
        });
      } catch (err) {
        yield { type: "error" as const, message: err instanceof Error ? err.message : String(err) };
        return;
      }
      try {
        yield* piAdapter.stream(req);
      } finally {
        lease.release();
      }
    })();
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
  async steer(model: ModelInfo, req: SteerRequest): Promise<SteerResult> {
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

  private readonly vendorListeners = new Set<(event: VendorEvent) => void>();
  private readonly vendorHooked = new WeakSet<ModelProviderAdapter>();

  /** Adapters of vendor agents that report what they do outside teacode's turns. */
  private vendorAdapters(): ModelProviderAdapter[] {
    const all = new Set<ModelProviderAdapter>(this.customAdapters.values());
    const claude = this.providers?.adapterFor("claude-code");
    if (claude) all.add(claude);
    return [...all];
  }

  /** What vendor agents do outside teacode's turns (see VendorEvent). */
  onVendorEvent(listener: (event: VendorEvent) => void): () => void {
    this.vendorListeners.add(listener);
    for (const adapter of this.vendorAdapters()) {
      if (!adapter.onVendorEvent || this.vendorHooked.has(adapter)) continue;
      this.vendorHooked.add(adapter);
      adapter.onVendorEvent((event) => {
        for (const l of this.vendorListeners) l(event);
      });
    }
    return () => this.vendorListeners.delete(listener);
  }

  /** Passes `text` to a vendor agent's running subagent: null when sent, else why not. */
  async messageVendorAgent(sessionKey: string, agentId: string, text: string): Promise<string | null> {
    for (const adapter of this.vendorAdapters()) {
      const res = await adapter.messageAgent?.(sessionKey, agentId, text);
      if (res !== undefined) return res;
    }
    return "That subagent's agent isn't running any more, so messages can't reach it.";
  }

  /** Stops a vendor agent's background work (one task, or all of `sessionKey`'s). */
  async stopVendorTasks(sessionKey: string, toolUseId?: string): Promise<boolean> {
    let any = false;
    for (const adapter of this.vendorAdapters()) if (await adapter.stopTasks?.(sessionKey, toolUseId).catch(() => false)) any = true;
    return any;
  }

  /** Moves a vendor agent's foreground tool call to the background (see ModelProviderAdapter.backgroundTask). */
  async backgroundVendorTask(sessionKey: string, toolUseId: string): Promise<boolean> {
    for (const adapter of this.vendorAdapters()) {
      if (await adapter.backgroundTask?.(sessionKey, toolUseId).catch(() => false)) return true;
    }
    return false;
  }

  /**
   * The agent's own compaction for `req.model`, or null when its transport has
   * none (see ModelProviderAdapter.compact).
   */
  compactNative(req: StreamRequest, instructions?: string): AsyncIterable<StreamChunk> | null {
    const adapter = this.steerAdapter(req.model);
    return adapter?.compact ? adapter.compact(req, instructions) : null;
  }

  /**
   * After a `/clear`: drop the vendor agents' own conversations for
   * `sessionKey`, so their next turn starts fresh (seeded only with what
   * follows the clear) instead of resuming what came before.
   */
  forgetNative(sessionKey: string): void {
    for (const adapter of new Set(this.customAdapters.values())) adapter.forget?.(sessionKey);
    this.providers?.forgetSession(sessionKey);
  }

  /** A teacode session was forked: the vendor agents' own conversations are forked with it where they can be. */
  forkNative(srcSessionKey: string, dstSessionKey: string): void {
    for (const adapter of new Set(this.customAdapters.values())) adapter.fork?.(srcSessionKey, dstSessionKey);
    this.providers?.forkSession(srcSessionKey, dstSessionKey);
  }

  setDaemonHttpUrl(url: string, token?: string): void {
    this.agyAdapter.setDaemonHttpUrl(url, token);
    this.providers?.setDaemonHttpUrl(url, token);
  }

  private shutDown = false;

  shutdown(): void {
    this.shutDown = true;
    if (this.compatRetryTimer) clearTimeout(this.compatRetryTimer);
    this.compatRetryTimer = null;
    this.agyClient.stop();
    this.agyResearcherClient.stop();
    this.agyDiscordClient.stop();
    this.agyAdapter.stopOwnClients();
    this.providers?.shutdown();
  }
}
