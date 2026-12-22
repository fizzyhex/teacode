import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  DaemonEvent,
  ModelInfo,
  ModelTransport,
  ProviderAuthMethod,
  ProviderInfo,
  ProviderInstallOption,
  ProviderInstallProgress,
  ProviderLogin,
  ProviderStatus,
  UsageLimit,
} from "@teacode/protocol";
import { AcpAgent, AcpProviderAdapter, AuthRequiredError } from "../models/native/acp.ts";
import { ClaudeCodeAdapter, claudeTranscriptTip, probeClaudeCode, readClaudeUsage } from "../models/native/claude-code.ts";
import { AgentCommandCatalog } from "../models/native/command-catalog.ts";
import { CodexAppServerAdapter } from "../models/native/codex.ts";
import { NativeSessionBindings, defaultBindingsFile, teacodeHome } from "../models/native/common.ts";
import type { PermissionBroker } from "../models/native/permissions.ts";
import type { ModelProviderAdapter } from "../models/types.ts";
import type { ClaudeSandboxHook, CodexSandboxHook } from "../sandbox/vendor-host.ts";
import { assertVendorSpawnAllowed } from "../vendor-guard.ts";
import { UsageTracker, agyUsage, claudeUsage, codexUsage, type UsageSource } from "./usage.ts";
import { PROVIDER_CATALOG, currentPlatformKey, type InstallSpec, type ProviderSpec } from "./catalog.ts";
import {
  InstallCancelledError,
  installForOrigin,
  installOrigin,
  npmGlobal,
  npmLatestVersion,
  resetNpmGlobalCache,
  runInstall,
  scriptArgv,
  scriptDisplay,
} from "./installers.ts";
import {
  compareVersions,
  expandHome,
  findInFolders,
  forgetPathListing,
  nodeVersion,
  readVersion,
  refreshSystemPath,
  resetNodeVersionCache,
  whichAll,
} from "./platform.ts";

const PROBE_TIMEOUT_MS = 60_000;
const LATEST_CHECK_TTL_MS = 6 * 60 * 60_000;
const PROGRESS_LOG_LINES = 8;

interface ProviderState {
  spec: ProviderSpec;
  status: ProviderStatus;
  statusDetail?: string;
  binaryPath?: string;
  /** How the found copy was installed (see `installOrigin`). */
  origin?: string;
  version?: string;
  latestVersion?: string;
  latestCheckedAt?: number;
  models: ModelInfo[];
  authMethods: ProviderAuthMethod[];
  terminalLogin?: string[];
  progress?: ProviderInstallProgress;
  install?: { spec: InstallSpec; option: ProviderInstallOption };
  installAbort?: AbortController;
  detecting?: Promise<void>;
}

function transportFor(spec: ProviderSpec): ModelTransport {
  switch (spec.protocol) {
    case "claude-code":
      return "claude-code";
    case "codex-app-server":
      return "codex-app-server";
    case "agy-acp":
      return "agy-acp";
    default:
      return "acp";
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function shellQuote(arg: string, shell: "bash" | "powershell"): string {
  if (/^[\w./:=@-]+$/.test(arg)) return arg;
  return shell === "powershell" ? `'${arg.replace(/'/g, "''")}'` : `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Owns every native agent provider: where its CLI lives, whether it is signed
 * in, which models it offers, how to install it, and the transport that
 * streams its turns. The registry asks it for models and adapters; the RPC
 * server forwards install/sign-in actions to it.
 */
export class ProviderManager {
  private readonly states = new Map<string, ProviderState>();
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  private readonly modelListeners = new Set<() => void>();
  private readonly agents = new Map<string, AcpAgent>();
  /** Vendor agents' slash commands and skills, by provider id. */
  readonly commands = new AgentCommandCatalog();
  readonly bindings: NativeSessionBindings;
  readonly acp: AcpProviderAdapter;
  private readonly claude: ClaudeCodeAdapter | null;
  private readonly codex: CodexAppServerAdapter | null;
  /** Each signed-in account's usage, for the providers that report it. */
  readonly usage: UsageTracker;
  private detectedOnce: Promise<void> | null = null;
  private progressTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    readonly permissions: PermissionBroker,
    opts: { catalog?: ProviderSpec[]; bindingsFile?: string } = {},
  ) {
    const catalog = opts.catalog ?? PROVIDER_CATALOG;
    for (const spec of catalog) {
      this.states.set(spec.id, { spec, status: "checking", models: [], authMethods: [] });
    }
    this.bindings = new NativeSessionBindings(opts.bindingsFile ?? defaultBindingsFile());
    const source = {
      binaryFor: (id: string) => this.binaryFor(id),
      agentFor: (id: string) => this.agentFor(id),
    };
    this.acp = new AcpProviderAdapter(source, permissions, this.bindings);
    const claudeSpec = catalog.find((s) => s.protocol === "claude-code");
    const codexSpec = catalog.find((s) => s.protocol === "codex-app-server");
    this.claude = claudeSpec ? new ClaudeCodeAdapter(claudeSpec, source, permissions, this.bindings, this.commands) : null;
    this.codex = codexSpec ? new CodexAppServerAdapter(codexSpec, source, permissions, this.bindings) : null;
    this.usage = new UsageTracker(
      (id) => this.usageSource(id),
      catalog.filter((s) => ["claude-code", "codex-app-server", "agy-acp"].includes(s.protocol)).map((s) => s.id),
      (usage) => this.emit({ type: "usage.updated", usage }),
    );
  }

  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setDaemonHttpUrl(url: string, token?: string): void {
    this.acp.setDaemonHttpUrl(url, token);
    this.claude?.setDaemonHttpUrl(url, token);
    this.codex?.setDaemonHttpUrl(url, token);
  }

  /** How vendor agents run in sandboxed sessions (sandbox/vendor-host.ts). */
  setVendorSandbox(hooks: (ClaudeSandboxHook & CodexSandboxHook) | null): void {
    this.claude?.setSandbox(hooks);
    this.codex?.setSandbox(hooks);
  }

  adapterFor(transport: ModelTransport): ModelProviderAdapter | null {
    if (transport === "acp") return this.acp;
    if (transport === "claude-code") return this.claude;
    if (transport === "codex-app-server") return this.codex;
    return null;
  }

  /** Prompt suggestions from vendor agents (Claude Code) for teacode main chats. */
  onPromptSuggestion(listener: (s: { sessionId: string; suggestion: string }) => void): () => void {
    return this.claude?.onSuggestion(listener) ?? (() => {});
  }

  /** Whether a client shows `sessionId`'s composer (agents only predict prompts then). */
  setPromptSuggestionsWanted(sessionId: string, wanted: boolean): void {
    this.claude?.setSuggestionsWanted(sessionId, wanted);
  }

  usageLimitsFor(providerId: string): UsageLimit[] {
    const spec = this.states.get(providerId)?.spec;
    if (spec?.protocol === "claude-code") return this.claude?.getUsageLimits() ?? [];
    if (spec?.protocol === "codex-app-server") return this.codex?.getUsageLimits() ?? [];
    return [];
  }

  private usageSource(id: string): UsageSource | null {
    const state = this.states.get(id);
    if (state?.status !== "ready" || !state.binaryPath) return null;
    const bin = state.binaryPath;
    switch (state.spec.protocol) {
      case "claude-code":
        return { read: async () => claudeUsage(await readClaudeUsage(bin)) };
      case "codex-app-server": {
        const codex = this.codex!;
        return {
          read: async () => codexUsage(await codex.readUsage()),
          consumeReset: (key, creditId) => codex.consumeUsageReset(key, creditId),
        };
      }
      case "agy-acp":
        return { read: async () => agyUsage(await readAgyUsage(bin)) };
      default:
        return null;
    }
  }

  /** Detects every provider once; later calls return the same promise. */
  ensureDetected(): Promise<void> {
    this.detectedOnce ??= this.detectAll();
    return this.detectedOnce;
  }

  async detectAll(): Promise<void> {
    await refreshSystemPath();
    await Promise.all([...this.states.keys()].map((id) => this.detect(id)));
  }

  /** Re-detects one provider: binary, version, sign-in and models. */
  detect(id: string): Promise<void> {
    const state = this.mustState(id);
    if (state.detecting) return state.detecting;
    state.detecting = this.runDetect(state).finally(() => {
      state.detecting = undefined;
    });
    return state.detecting;
  }

  /** Every copy of the CLI: PATH first (in order), then vendor folders. */
  private async candidates(spec: ProviderSpec): Promise<string[]> {
    const out: string[] = [];
    const seen = new Set<string>();
    const add = (p: string | null) => {
      if (!p) return;
      const key = process.platform === "win32" ? p.toLowerCase() : p;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(p);
    };
    for (const name of spec.binaries) for (const hit of await whichAll(name)) add(hit);
    for (const folder of spec.searchPaths ?? []) add(findInFolders(spec.binaries, [expandHome(folder)]));
    return out;
  }

  /** The copy to drive: the newest one, so an update never loses to a stale copy earlier on PATH. */
  private async locate(spec: ProviderSpec): Promise<{ path: string; version?: string } | null> {
    const paths = await this.candidates(spec);
    if (paths.length === 0) return null;
    if (paths.length === 1) return { path: paths[0]!, version: await readVersion(paths[0]!, spec.versionArgs) };
    const found = await Promise.all(paths.map(async (path) => ({ path, version: await readVersion(path, spec.versionArgs) })));
    return pickNewest(found);
  }

  private async runDetect(state: ProviderState): Promise<void> {
    const { spec } = state;
    const beforeModels = JSON.stringify(state.models.map((m) => m.id));
    state.install = await this.pickInstall(spec);
    if (state.status !== "installing") {
      state.status = "checking";
      state.statusDetail = undefined;
      this.emitProvider(state);
    }

    const found = await this.locate(spec);
    if (!found) {
      state.binaryPath = undefined;
      state.origin = undefined;
      state.version = undefined;
      state.models = [];
      state.status = state.install ? "not_installed" : "unsupported";
      state.statusDetail = state.install ? "Not installed" : `No installer for ${currentPlatformKey()}`;
      this.finishDetect(state, beforeModels);
      return;
    }
    state.binaryPath = found.path;
    state.version = found.version;
    state.origin = installOrigin(found.path, spec, (await npmGlobal())?.binDir);
    // Updates replace this copy, however it was installed.
    state.install = await this.pickInstall(spec, state.origin);
    this.agents.get(spec.id)?.setLaunch({ binaryPath: found.path, args: spec.acpArgs ?? [], env: spec.env });

    if (spec.minVersion && state.version && compareVersions(state.version, spec.minVersion) < 0) {
      state.models = [];
      state.status = "outdated";
      state.statusDetail = state.install
        ? `Version ${state.version} is older than ${spec.minVersion}, the first with chat support`
        : `Version ${state.version} is older than ${spec.minVersion}. It was installed with ${state.origin}; update it there, then check again`;
      this.finishDetect(state, beforeModels);
      return;
    }

    try {
      await withTimeout(this.probe(state), PROBE_TIMEOUT_MS, `${spec.displayName} check`);
    } catch (err) {
      state.models = [];
      if (err instanceof AuthRequiredError) {
        state.status = "needs_login";
        state.statusDetail = "Sign in to start chatting";
        const extra = err as AuthRequiredError & { authMethods?: ProviderAuthMethod[]; terminalLogin?: string[] };
        state.authMethods = extra.authMethods ?? [];
        state.terminalLogin = extra.terminalLogin;
      } else {
        state.status = "error";
        state.statusDetail = err instanceof Error ? err.message : String(err);
      }
    }
    this.finishDetect(state, beforeModels);
    void this.checkLatest(state);
  }

  private finishDetect(state: ProviderState, beforeModels: string): void {
    this.emitProvider(state);
    if (JSON.stringify(state.models.map((m) => m.id)) !== beforeModels) this.emitModels();
  }

  private async probe(state: ProviderState): Promise<void> {
    const { spec } = state;
    if (spec.protocol === "agy-acp") {
      // The registry's own AGY client lists Antigravity's models.
      state.status = "ready";
      state.statusDetail = undefined;
      state.models = [];
      return;
    }
    if (spec.protocol === "claude-code") {
      const res = await probeClaudeCode(spec, state.binaryPath!);
      state.version = res.version ?? state.version;
      if (!res.signedIn) throw new AuthRequiredError("Claude Code is signed out");
      if (res.commands.length > 0) this.commands.set(spec.id, res.commands);
      state.models = res.models;
      state.status = "ready";
      state.statusDetail = res.account?.plan ? `Signed in · ${res.account.plan}` : "Signed in";
      return;
    }
    if (spec.protocol === "codex-app-server") {
      const res = await this.codex!.probe();
      if (!res.signedIn) throw new AuthRequiredError("Codex is signed out");
      state.models = res.models;
      state.status = "ready";
      state.statusDetail = res.account?.plan ? `Signed in · ChatGPT ${res.account.plan}` : "Signed in";
      return;
    }
    const agent = this.agentFor(spec.id);
    const probeDir = join(teacodeHome(), "probe");
    mkdirSync(probeDir, { recursive: true });
    const res = await agent.probe(probeDir);
    state.models = res.models;
    state.authMethods = res.authMethods;
    state.terminalLogin = res.terminalLogin;
    state.version = state.version ?? res.version;
    state.status = "ready";
    state.statusDetail = undefined;
  }

  private async checkLatest(state: ProviderState): Promise<void> {
    if (state.origin !== "npm") return;
    const npm = state.spec.install.find((i) => i.kind === "npm");
    if (!npm || npm.kind !== "npm") return;
    if (state.latestCheckedAt && Date.now() - state.latestCheckedAt < LATEST_CHECK_TTL_MS) return;
    state.latestCheckedAt = Date.now();
    try {
      const latest = await npmLatestVersion(npm.package, AbortSignal.timeout(10_000));
      if (latest && latest !== state.latestVersion) {
        state.latestVersion = latest;
        this.emitProvider(state);
      }
    } catch {
      // Offline: no update hint.
    }
  }

  /**
   * The install to offer. With an existing copy (`origin`), only the method
   * that replaces it in place, so there is never a second copy; otherwise the
   * first global method that works here.
   */
  private async pickInstall(
    spec: ProviderSpec,
    origin?: string,
  ): Promise<{ spec: InstallSpec; option: ProviderInstallOption } | undefined> {
    const candidates = origin ? [installForOrigin(spec, origin)].filter((i): i is InstallSpec => !!i) : spec.install;
    let blocked: { spec: InstallSpec; option: ProviderInstallOption } | undefined;
    for (const install of candidates) {
      if (install.kind === "npm") {
        if (install.platforms && !install.platforms.includes(currentPlatformKey())) continue;
        const option: ProviderInstallOption = {
          kind: "npm",
          label: `npm · ${install.package}`,
          update: Boolean(origin),
          command: `npm install -g ${install.package}`,
        };
        const npm = await npmGlobal();
        const node = await nodeVersion();
        if (!npm || !node) {
          option.blockedBy = `Node.js${install.node ? ` ${install.node}+` : ""} with npm`;
        } else if (install.node && compareVersions(node, install.node) < 0) {
          option.blockedBy = `Node.js ${install.node}+ (found ${node})`;
        } else if (!npm.writable) {
          option.blockedBy = `write access to npm's global folder (${npm.prefix})`;
        }
        if (option.blockedBy) {
          blocked ??= { spec: install, option };
          continue;
        }
        return { spec: install, option };
      }
      if (scriptArgv(install)) {
        return {
          spec: install,
          option: { kind: "script", label: "Official installer", update: Boolean(origin), command: scriptDisplay(install) },
        };
      }
    }
    return blocked;
  }

  // ---------------------------------------------------------------------------
  // Install / sign in
  // ---------------------------------------------------------------------------

  async install(id: string): Promise<ProviderInfo> {
    const state = this.mustState(id);
    if (state.status === "installing") return this.info(state);
    state.install = await this.pickInstall(state.spec, state.binaryPath ? state.origin : undefined);
    if (!state.install) throw new Error(`${state.spec.displayName} can't be installed on ${currentPlatformKey()}`);
    if (state.install.option.blockedBy) throw new Error(`${state.spec.displayName} needs ${state.install.option.blockedBy}`);

    const abort = new AbortController();
    state.installAbort = abort;
    state.status = "installing";
    state.statusDetail = state.install.option.label;
    state.progress = { phase: "queued", log: [], startedAt: new Date().toISOString() };
    this.emitProvider(state);

    const progress = state.progress;
    const report = {
      update: (u: Partial<ProviderInstallProgress>) => {
        Object.assign(progress, Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined)));
        this.emitProgress(state);
      },
      log: (line: string) => {
        progress.log = [...progress.log, line].slice(-PROGRESS_LOG_LINES);
        this.emitProgress(state);
      },
    };

    void (async () => {
      try {
        const outcome = await runInstall(state.spec, state.install!.spec, abort.signal, report);
        progress.phase = "succeeded";
        progress.version = outcome.version ?? progress.version;
        progress.finishedAt = new Date().toISOString();
        progress.message = "Installed";
        state.status = "checking";
        this.emitProvider(state);
        // Stop any agent bound to an older binary before detection relaunches it.
        this.agents.get(id)?.stop();
        forgetPathListing();
        await this.detect(id);
        // detect() mutates state.status; re-read it rather than trusting narrowing.
        if ((state.status as ProviderStatus) === "not_installed") {
          state.status = "error";
          state.statusDetail = "The installer finished, but TeaCode can't find the CLI. Restart TeaCode to pick up PATH changes.";
          this.emitProvider(state);
        }
      } catch (err) {
        const cancelled = err instanceof InstallCancelledError || abort.signal.aborted;
        progress.phase = cancelled ? "cancelled" : "failed";
        progress.error = cancelled ? undefined : err instanceof Error ? err.message : String(err);
        progress.finishedAt = new Date().toISOString();
        state.status = "checking";
        this.emitProvider(state);
        forgetPathListing();
        await this.detect(id);
      } finally {
        state.installAbort = undefined;
        resetNodeVersionCache();
        resetNpmGlobalCache();
      }
    })();
    return this.info(state);
  }

  cancelInstall(id: string): boolean {
    const state = this.mustState(id);
    if (!state.installAbort) return false;
    state.installAbort.abort();
    return true;
  }

  /** Signs in through an ACP auth method the agent advertised (e.g. "Log in with Google"). */
  async authenticate(id: string, methodId: string): Promise<ProviderInfo> {
    const state = this.mustState(id);
    const agent = this.agentFor(id);
    state.statusDetail = "Waiting for sign-in to finish…";
    this.emitProvider(state);
    await agent.request("authenticate", { methodId }, 10 * 60_000);
    await this.detect(id);
    return this.info(state);
  }

  // ---------------------------------------------------------------------------
  // Queries
  // ---------------------------------------------------------------------------

  list(): ProviderInfo[] {
    return [...this.states.values()].map((s) => this.info(s));
  }

  get(id: string): ProviderInfo | undefined {
    const s = this.states.get(id);
    return s ? this.info(s) : undefined;
  }

  /** Ready providers' models, plus one placeholder row per provider that still needs setup. */
  models(): ModelInfo[] {
    const out: ModelInfo[] = [];
    for (const state of this.states.values()) {
      const { spec } = state;
      if (state.status === "ready" && spec.protocol === "agy-acp") continue;
      if (state.status === "ready" && state.models.length > 0) {
        out.push(...state.models);
        continue;
      }
      out.push({
        id: spec.id,
        provider: spec.id,
        transport: transportFor(spec),
        displayName: spec.displayName,
        agentAlias: spec.agentAlias,
        contextWindow: spec.contextWindow ?? 200_000,
        supportsReasoning: false,
        defaultReasoning: "none",
        supportedReasoningLevels: [],
        supportsPromptCache: false,
        placeholder: true,
        description: state.statusDetail ?? spec.description,
      });
    }
    return out;
  }

  binaryFor(id: string): string {
    const state = this.mustState(id);
    if (!state.binaryPath) throw new Error(`${state.spec.displayName} isn't installed. Use the setup card above the composer.`);
    return state.binaryPath;
  }

  agentFor(id: string): AcpAgent {
    const state = this.mustState(id);
    const binaryPath = this.binaryFor(id);
    let agent = this.agents.get(id);
    if (!agent) {
      agent = new AcpAgent(state.spec, { binaryPath, args: state.spec.acpArgs ?? [], env: state.spec.env });
      agent.onCommands = (commands) => this.commands.set(id, commands);
      this.agents.set(id, agent);
    } else {
      agent.setLaunch({ binaryPath, args: state.spec.acpArgs ?? [], env: state.spec.env });
    }
    return agent;
  }

  /** User-facing reason a provider can't take a turn right now, or null if it can. */
  unavailableReason(id: string): string | null {
    const state = this.states.get(id);
    if (!state) return null;
    const name = state.spec.displayName;
    switch (state.status) {
      case "ready":
        return null;
      case "checking":
        return `${name} is still being checked. Try again in a moment.`;
      case "installing":
        return `${name} is still installing.`;
      case "not_installed":
        return `${name} isn't installed yet. Install it from the card above the composer.`;
      case "needs_login":
        return `${name} needs you to sign in. Use the card above the composer.`;
      case "outdated":
        return `${state.statusDetail}. Update it from the card above the composer.`;
      case "unsupported":
        return `${name} isn't available on this platform.`;
      default:
        return `${name} isn't working: ${state.statusDetail ?? "unknown error"}`;
    }
  }

  /** After a `/clear`: every vendor agent starts its next turn for `sessionKey` fresh. */
  forgetSession(sessionKey: string): void {
    this.acp.forget(sessionKey);
    this.claude?.forget(sessionKey);
    this.codex?.forget(sessionKey);
    this.bindings.deleteSession(sessionKey);
  }

  /**
   * A teacode session was forked: each vendor conversation of `srcSessionKey`
   * gets a pending copy for `dstSessionKey`, made at the fork's first turn.
   * Claude Code's copy ends at the source's last message now; one that can't
   * be pinned is left out (the fork replays the transcript).
   */
  forkSession(srcSessionKey: string, dstSessionKey: string): number {
    return this.bindings.fork(srcSessionKey, dstSessionKey, (binding) => {
      if (this.states.get(binding.providerId)?.spec.protocol !== "claude-code") return {};
      const at = claudeTranscriptTip(binding.vendorSessionId);
      return at ? { forkAt: at } : null;
    });
  }

  shutdown(): void {
    this.usage.stop();
    for (const a of this.agents.values()) a.stop();
    this.claude?.shutdown();
    this.codex?.shutdown();
    for (const s of this.states.values()) s.installAbort?.abort();
  }

  private loginFor(state: ProviderState): ProviderLogin | undefined {
    const shell: ProviderLogin["shell"] = process.platform === "win32" ? "powershell" : "bash";
    const argv = state.terminalLogin ?? state.spec.login?.argv;
    if (!argv || argv.length === 0) return undefined;
    const [bin, ...rest] = argv;
    // Managed installs aren't on PATH: use the resolved binary.
    const exe = bin === state.spec.binaries[0] || state.spec.binaries.includes(bin!) ? (state.binaryPath ?? bin!) : bin!;
    const head = shell === "powershell" && /[\s'"]/.test(exe) ? `& ${shellQuote(exe, shell)}` : shellQuote(exe, shell);
    return {
      command: [head, ...rest.map((a) => shellQuote(a, shell))].join(" "),
      shell,
      hint: state.spec.login?.hint,
    };
  }

  private info(state: ProviderState): ProviderInfo {
    const { spec } = state;
    return {
      id: spec.id,
      displayName: spec.displayName,
      vendor: spec.vendor,
      description: spec.description,
      homepage: spec.homepage,
      logo: spec.logo,
      brandColor: spec.brandColor,
      agentAlias: spec.agentAlias,
      protocol: spec.protocol,
      status: state.status,
      statusDetail: state.statusDetail,
      version: state.version,
      minVersion: spec.minVersion,
      latestVersion:
        state.latestVersion && state.version && compareVersions(state.latestVersion, state.version) > 0 ? state.latestVersion : undefined,
      binaryPath: state.binaryPath,
      origin: state.origin,
      install: state.install?.option,
      login: state.binaryPath ? this.loginFor(state) : undefined,
      authMethods: state.authMethods.length > 0 ? state.authMethods : undefined,
      progress: state.progress,
      modelCount: state.models.length,
      usageLimits: this.usageLimitsFor(spec.id).length > 0 ? this.usageLimitsFor(spec.id) : undefined,
    };
  }

  private mustState(id: string): ProviderState {
    const s = this.states.get(id);
    if (!s) throw new Error(`Unknown provider: ${id}`);
    return s;
  }

  private emit(event: DaemonEvent): void {
    for (const l of this.listeners) l(event);
  }

  private emitProvider(state: ProviderState): void {
    const timer = this.progressTimers.get(state.spec.id);
    if (timer) {
      clearTimeout(timer);
      this.progressTimers.delete(state.spec.id);
    }
    this.emit({ type: "provider.updated", provider: this.info(state) });
  }

  /** Install progress is chatty; send at most ~8 updates a second. */
  private emitProgress(state: ProviderState): void {
    if (this.progressTimers.has(state.spec.id)) return;
    this.progressTimers.set(
      state.spec.id,
      setTimeout(() => {
        this.progressTimers.delete(state.spec.id);
        this.emit({ type: "provider.updated", provider: this.info(state) });
      }, 120),
    );
  }

  private emitModels(): void {
    for (const l of this.modelListeners) l();
  }

  /** Called when the set of native models changes (install, sign-in, probe). */
  onModelsChanged(listener: () => void): () => void {
    this.modelListeners.add(listener);
    return () => this.modelListeners.delete(listener);
  }
}

async function readAgyUsage(binaryPath: string): Promise<Record<string, unknown>> {
  const argv = [binaryPath, "usage", "--json"];
  assertVendorSpawnAllowed(argv);
  const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: 30_000 });
  return JSON.parse(await new Response(proc.stdout).text()) as Record<string, unknown>;
}

/** Newest copy that reports a version (PATH order breaks ties); else the first found. */
export function pickNewest(found: Array<{ path: string; version?: string }>): { path: string; version?: string } | null {
  let best: { path: string; version?: string } | null = null;
  for (const f of found) {
    if (!best) {
      best = f;
      continue;
    }
    if (f.version && (!best.version || compareVersions(f.version, best.version) > 0)) best = f;
  }
  return best;
}
