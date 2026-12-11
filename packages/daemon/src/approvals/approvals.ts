import type {
  ApprovalAgentInfo,
  ApprovalMode,
  ApprovalsConfig,
  ApprovalsInfo,
  DaemonEvent,
  ModelInfo,
  ReasoningLevel,
  ReviewerConfig,
  SessionApprovals,
  ToolReview,
} from "@teacode/protocol";
import type { ApprovalPolicy, PermissionAsk, PermissionBroker, PolicyOutcome, VendorApprovalPlan } from "../models/native/permissions.ts";
import { modeGated } from "../models/native/permissions.ts";
import { isNativeAgentTransport, type ModelRegistry } from "../models/registry.ts";
import type { SessionLogEntry, SessionStore } from "../storage/session-store.ts";
import { localPort, ProtectedProcesses } from "../tools/protected-processes.ts";
import type { ShellGateRequest, ShellGateVerdict, ShellManager } from "../tools/shell.ts";
import { compareVersions } from "../providers/platform.ts";
import { classifierCutoffInfo, supersededNote, supersedeReviewer, usesNonClaudeClassifier } from "./classifier-cutoff.ts";
import { claudeVersionBlock } from "./claude-launch.ts";
import { loadClaudeRules } from "./claude-rules.ts";
import {
  approvalAgentId,
  DEFAULT_APPROVALS,
  MODE_LABELS,
  OWN_REVIEWER_MODEL_NOTES,
  OWN_REVIEWERS,
  resolveMode,
  resolveReviewer,
  reviewerEngine,
  TEACODE_AGENT_ID,
} from "./modes.ts";
import {
  isReadOnlyCommand,
  renderClaudeRules,
  Reviewer,
  rulePrefix,
  TEACODE_RULES,
  type JudgeCall,
  type ReviewAction,
  type ReviewContext,
  type ReviewResult,
} from "./reviewer.ts";

/** Denials in a row, and in one session, after which Auto review hands the session to the user (Claude Code's numbers). */
export const BREAKER_IN_A_ROW = 3;
export const BREAKER_PER_SESSION = 20;

/** How long a card for an unavailable reviewer waits before the action is denied. */
const UNAVAILABLE_WAIT_MS = 10 * 60_000;

export interface ApprovalsDeps {
  registry: ModelRegistry;
  shells: ShellManager;
  store: SessionStore;
  /** The model running the agent's current turn, if one runs. */
  turnModel: (sessionId: string, subagentId?: string) => ModelInfo | undefined;
  /** The model a session would run now (its active agent), for the chip when no turn runs. */
  sessionModel?: (sessionId: string) => Promise<ModelInfo | undefined>;
  emit: (event: DaemonEvent) => void;
  /** Tells the agent something (a note in its context) and wakes it if idle. */
  tellAgent: (sessionId: string, subagentId: string | undefined, text: string) => Promise<void>;
  /** A session's mode changed: its summary (the chip) is stale. */
  onSessionChanged?: (sessionId: string) => void;
  /** The settings changed: save them. */
  save: (config: ApprovalsConfig) => void;
  /** Replaces the process table (tests). */
  protectedProcesses?: ProtectedProcesses;
  /** Replaces the judge model call (tests). */
  judge?: (model: ModelInfo | null, systemPrompt: string, userMessage: string, signal: AbortSignal) => Promise<string>;
  /** Replaces `claude auto-mode config` (tests). */
  claudeRules?: () => Promise<unknown>;
  /** The clock, in ms (tests): the classifier cutoff is compared with it. */
  now?: () => number;
  reviewer?: Reviewer;
}

/** A denied action of teacode's own loop, kept for "Allow once" / "Always allow". */
interface DeniedAction {
  sessionId: string;
  subagentId?: string;
  agentId: string;
  action: ReviewAction;
  cwd: string;
}

/**
 * Approval modes for every agent: Unrestricted (nothing gated), Auto review
 * (a reviewer decides) and Manual approvals (the user decides). Resolved per
 * action: the global default, then the agent's, then the session's.
 *
 * The processes teacode runs on (protected-processes.ts) are context for the
 * reviewer and the user's card, never a refusal of their own.
 */
export class Approvals implements ApprovalPolicy {
  readonly protectedProcs: ProtectedProcesses;
  readonly reviewer: Reviewer;
  private config: ApprovalsConfig = structuredClone(DEFAULT_APPROVALS);
  /** sessionId -> its overrides (mirrors the session meta). */
  private readonly sessions = new Map<string, { mode?: ApprovalMode; reviewer?: ReviewerConfig }>();
  /** sessionId -> denials in a row and in all (the circuit breaker). */
  private readonly denials = new Map<string, { inARow: number; total: number }>();
  /** toolId -> a denied action of teacode's own loop. */
  private readonly denied = new Map<string, DeniedAction>();
  private claudeRulesText: { full: string; compact: string } | null = null;
  /** `${sessionId}\0${providerId}` -> why the agent's own reviewer couldn't start (teacode's stands in). */
  private readonly ownUnavailable = new Map<string, string>();
  /** A session asked Claude's classifier for more than the installed Claude Code can do (`wantsModel`: a chosen model). */
  private claudeBlockSeen: { wantsModel: boolean } | null = null;
  /** Called when a session first finds Claude Code too old for its own reviewer (the update tip re-checks). */
  onOwnReviewerBlocked: (() => void) | null = null;

  constructor(private readonly deps: ApprovalsDeps) {
    this.protectedProcs =
      deps.protectedProcesses ??
      new ProtectedProcesses({
        endpoints: () => (deps.registry.openAICompat?.sources() ?? []).map((s) => ({ label: s.label, baseUrl: s.baseUrl })),
        userEntries: () => this.config.protectedProcesses,
      });
    this.reviewer = deps.reviewer ?? new Reviewer();
  }

  private get broker(): PermissionBroker {
    return this.deps.registry.permissions;
  }

  // --- settings -------------------------------------------------------------

  getConfig(): ApprovalsConfig {
    return structuredClone(this.config);
  }

  /** The saved settings, at start. */
  load(config: ApprovalsConfig): void {
    this.config = structuredClone(config);
    this.broker.setApprovalsEnabled(config.mode !== "unrestricted", { quiet: true });
    this.protectedProcs.invalidate();
  }

  private commit(): void {
    this.deps.save(this.getConfig());
    this.protectedProcs.invalidate();
  }

  /** The mode for everyone (no ids), an agent, or a session; null clears an agent's or session's. */
  async setMode(opts: { mode: ApprovalMode | null; agentId?: string; sessionId?: string }): Promise<void> {
    if (opts.sessionId) {
      await this.setSessionOverride(opts.sessionId, { mode: opts.mode ?? undefined });
      this.denials.delete(opts.sessionId);
      const sessionMode = await this.sessionMode(opts.sessionId);
      this.emitUpdated({ id: opts.sessionId, mode: sessionMode });
      await this.releaseWaiting(opts.sessionId);
      return;
    }
    if (opts.agentId) {
      if (opts.mode) this.config.agentModes[opts.agentId] = opts.mode;
      else delete this.config.agentModes[opts.agentId];
    } else if (opts.mode) {
      this.config.mode = opts.mode;
    }
    this.commit();
    this.broker.setApprovalsEnabled(this.config.mode !== "unrestricted", { quiet: true });
    this.emitUpdated();
    await this.releaseWaiting();
  }

  async configure(opts: { reviewer?: ReviewerConfig | null; agentId?: string; sessionId?: string; protectedProcesses?: string[] }): Promise<void> {
    if (opts.reviewer !== undefined) {
      if (opts.sessionId) await this.setSessionOverride(opts.sessionId, { reviewer: opts.reviewer ?? undefined }, "reviewer");
      else if (opts.agentId) {
        if (opts.reviewer) this.config.agentReviewers[opts.agentId] = opts.reviewer;
        else delete this.config.agentReviewers[opts.agentId];
      } else if (opts.reviewer) this.config.reviewer = opts.reviewer;
    }
    if (opts.protectedProcesses) this.config.protectedProcesses = opts.protectedProcesses.map((s) => s.trim()).filter(Boolean);
    this.commit();
    this.emitUpdated(opts.sessionId ? { id: opts.sessionId, mode: await this.sessionMode(opts.sessionId) } : undefined);
  }

  private emitUpdated(session?: { id: string; mode: ApprovalMode }): void {
    this.deps.emit({
      type: "approvals.updated",
      enabled: this.config.mode !== "unrestricted",
      mode: this.config.mode,
      ...(session ? { session } : {}),
    });
    if (session) this.deps.onSessionChanged?.(session.id);
  }

  /** Requests waiting on a card that the new mode no longer gates are let through. */
  private async releaseWaiting(sessionId?: string): Promise<void> {
    for (const req of this.broker.pending(sessionId)) {
      // Cards that always ask (the Discord proxy's consent, or any card with a named respondent) aren't approval-mode gated.
      if (!modeGated(req)) continue;
      const mode = await this.modeFor(req.sessionId, req.providerId);
      if (mode === "unrestricted") this.broker.allowPending(req.requestId);
    }
  }

  private async overrides(sessionId: string): Promise<{ mode?: ApprovalMode; reviewer?: ReviewerConfig }> {
    let o = this.sessions.get(sessionId);
    if (!o) {
      const meta = await this.deps.store.loadMeta(sessionId).catch(() => null);
      o = { ...(meta?.approvalMode ? { mode: meta.approvalMode } : {}), ...(meta?.reviewer ? { reviewer: meta.reviewer } : {}) };
      this.sessions.set(sessionId, o);
    }
    return o;
  }

  private async setSessionOverride(
    sessionId: string,
    patch: { mode?: ApprovalMode; reviewer?: ReviewerConfig },
    field: "mode" | "reviewer" = "mode",
  ): Promise<void> {
    const meta = await this.deps.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    if (field === "mode") {
      if (patch.mode) meta.approvalMode = patch.mode;
      else delete meta.approvalMode;
    } else if (patch.reviewer) meta.reviewer = patch.reviewer;
    else delete meta.reviewer;
    await this.deps.store.saveMeta(meta);
    this.sessions.set(sessionId, {
      ...(meta.approvalMode ? { mode: meta.approvalMode } : {}),
      ...(meta.reviewer ? { reviewer: meta.reviewer } : {}),
    });
  }

  /** Forget a session's cached overrides (its meta changed elsewhere, e.g. synced from a peer). */
  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.denials.delete(sessionId);
    this.reviewer.forgetSession(sessionId);
  }

  // --- resolution -----------------------------------------------------------

  /** The mode that applies to an agent in a session: default, then the agent's, then the session's. */
  async modeFor(sessionId: string, agentId: string): Promise<ApprovalMode> {
    const o = await this.overrides(sessionId);
    return resolveMode(this.config, agentId, o.mode);
  }

  /** The mode that applies, from what a summary already knows (its model and override). */
  effectiveMode(model: ModelInfo | undefined, sessionOverride?: ApprovalMode): ApprovalMode {
    return resolveMode(this.config, approvalAgentId(model), sessionOverride);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * The reviewer that applies now: the saved choice (session, agent, default),
   * except that after Claude Code's classifier cutoff a non-Claude classifier
   * model is run by teacode's reviewer with Claude Code's rules. Resolved per
   * call: the saved settings are never changed.
   */
  private async reviewerFor(sessionId: string, agentId: string): Promise<ReviewerConfig> {
    const o = await this.overrides(sessionId);
    return supersedeReviewer(agentId, resolveReviewer(this.config, agentId, o.reviewer), this.now()).reviewer;
  }

  /** The session's mode for its current agent (for events and the chip). */
  async sessionMode(sessionId: string): Promise<ApprovalMode> {
    return this.modeFor(sessionId, await this.sessionAgentId(sessionId));
  }

  private async sessionAgentId(sessionId: string): Promise<string> {
    const model = this.deps.turnModel(sessionId) ?? (await this.deps.sessionModel?.(sessionId).catch(() => undefined));
    return approvalAgentId(model);
  }

  /** A vendor agent's launch: whether its own reviewer is on, and with which model. */
  async vendorPlan(sessionId: string, providerId: string): Promise<VendorApprovalPlan> {
    const mode = await this.modeFor(sessionId, providerId);
    if (mode !== "auto") return { mode, ownReviewer: false };
    const reviewer = await this.reviewerFor(sessionId, providerId);
    if (reviewerEngine(providerId, reviewer) !== "own" || this.ownUnavailable.has(ownKey(sessionId, providerId))) {
      return { mode, ownReviewer: false };
    }
    // Too old for the route: teacode's reviewer stands in, and the sheet and an update tip say why.
    if (this.versionBlock(providerId, reviewer)) {
      const wantsModel = Boolean(reviewer.model);
      if (!this.claudeBlockSeen || (wantsModel && !this.claudeBlockSeen.wantsModel)) {
        this.claudeBlockSeen = { wantsModel };
        this.onOwnReviewerBlocked?.();
      }
      return { mode, ownReviewer: false };
    }
    // An own reviewer that takes no model (Codex's guardian) runs on its own.
    const model = reviewer.model && !OWN_REVIEWER_MODEL_NOTES[providerId] ? this.deps.registry.findModel(reviewer.model.provider, reviewer.model.id) : undefined;
    return { mode, ownReviewer: true, ...(model ? { reviewerModel: model } : {}) };
  }

  ownReviewerUnavailable(sessionId: string, providerId: string, reason: string): void {
    const key = ownKey(sessionId, providerId);
    if (this.ownUnavailable.get(key) === reason) return;
    this.ownUnavailable.set(key, reason);
    this.deps.onSessionChanged?.(sessionId);
  }

  /** The installed agent's version (provider detection), and where it lives. */
  private installed(providerId: string): { version?: string; binaryPath?: string } | undefined {
    return this.deps.registry.providers?.list?.().find((p) => p.id === providerId);
  }

  /** Why the installed agent can't run its own reviewer as configured (Claude Code too old); null when it can. */
  private versionBlock(providerId: string, reviewer: ReviewerConfig): { min: string; reason: string } | null {
    if (providerId !== "claude-code" || reviewerEngine(providerId, reviewer) !== "own") return null;
    return claudeVersionBlock(this.installed(providerId)?.version, Boolean(reviewer.model));
  }

  /**
   * Whether Claude Code needs an update for what Auto review asks of it: the
   * defaults (or a session that tried) want its own reviewer, and the
   * installed version is too old. For the update tip.
   */
  claudeUpdateNeeded(): { binaryPath: string; version: string; min: string; reason: string } | null {
    const installed = this.installed("claude-code");
    if (!installed?.version || !installed.binaryPath) return null;
    // What the defaults ask (when Claude's default mode is Auto review), and what a session asked.
    const byDefault = resolveMode(this.config, "claude-code") === "auto"
        ? this.versionBlock("claude-code", supersedeReviewer("claude-code", resolveReviewer(this.config, "claude-code"), this.now()).reviewer)
        : null;
    const bySession = this.claudeBlockSeen ? claudeVersionBlock(installed.version, this.claudeBlockSeen.wantsModel) : null;
    const need = [byDefault, bySession].filter((b) => b !== null).sort((a, b) => compareVersions(b!.min, a!.min))[0] ?? null;
    return need ? { binaryPath: installed.binaryPath, version: installed.version, ...need } : null;
  }

  async info(sessionId?: string): Promise<ApprovalsInfo> {
    const session = sessionId ? await this.sessionInfo(sessionId) : undefined;
    const agents: ApprovalAgentInfo[] = [{ id: TEACODE_AGENT_ID, label: "teacode (built-in loop)" }];
    for (const p of this.deps.registry.providers?.list?.() ?? []) {
      if (p.protocol === "agy-acp") continue;
      // Only agents on this computer (or ones already given a setting): the catalog lists every CLI teacode knows.
      const configured = this.config.agentModes[p.id] || this.config.agentReviewers[p.id];
      if ((p.status === "not_installed" || p.status === "unsupported" || p.status === "checking") && !configured) continue;
      agents.push({
        id: p.id,
        label: p.displayName,
        ...(OWN_REVIEWERS[p.id] ? { ownReviewer: OWN_REVIEWERS[p.id] } : {}),
        ...(OWN_REVIEWER_MODEL_NOTES[p.id] ? { modelNote: OWN_REVIEWER_MODEL_NOTES[p.id] } : {}),
      });
      const saved = resolveReviewer(this.config, p.id);
      const { reviewer, superseded } = supersedeReviewer(p.id, saved, this.now());
      const row = agents[agents.length - 1]!;
      const block = this.versionBlock(p.id, reviewer);
      if (block) row.note = `${block.reason} Until then teacode's reviewer stands in.`;
      if (p.id === "claude-code") {
        row.classifierCutoff = classifierCutoffInfo(usesNonClaudeClassifier(p.id, saved), this.now());
        // The user is told once: a Claude Code session carries the note itself, so its agent row stays quiet.
        const sessionSaysSo = session?.agentId === p.id && session.classifierCutoff?.ended && session.classifierCutoff.inUse;
        if (superseded && !sessionSaysSo) row.note = supersededNote(this.modelName(saved.model));
      }
    }
    return {
      enabled: this.config.mode !== "unrestricted",
      config: this.getConfig(),
      agents,
      ...(session ? { session } : {}),
    };
  }

  async sessionInfo(sessionId: string): Promise<SessionApprovals> {
    const agentId = await this.sessionAgentId(sessionId);
    const o = await this.overrides(sessionId);
    const saved = resolveReviewer(this.config, agentId, o.reviewer);
    const { reviewer, superseded } = supersedeReviewer(agentId, saved, this.now());
    const ownDown = this.ownUnavailable.get(ownKey(sessionId, agentId)) ?? this.versionBlock(agentId, reviewer)?.reason;
    const engine = ownDown ? "teacode" : reviewerEngine(agentId, reviewer);
    const model = reviewer.model ? this.deps.registry.findModel(reviewer.model.provider, reviewer.model.id) : undefined;
    const sessionModel = this.deps.turnModel(sessionId) ?? (await this.deps.sessionModel?.(sessionId).catch(() => undefined));
    const name = (m?: ModelInfo) => (m ? m.nickname || m.displayName : undefined);
    let label: string;
    let note: string | undefined;
    if (engine === "own") {
      label = OWN_REVIEWERS[agentId]!;
      const modelNote = OWN_REVIEWER_MODEL_NOTES[agentId];
      if (model && modelNote) note = `${name(model)} isn't used: ${modelNote}`;
      else if (model) label = `${label} · ${name(model)}`;
    } else {
      const judge = model ?? (sessionModel && !isNativeAgentTransport(sessionModel.transport) ? sessionModel : undefined);
      label = `teacode reviewer${judge ? ` · ${name(judge)}` : ""}${reviewer.rules === "claude-code" ? " · Claude Code rules" : ""}`;
      if (!judge) note = "Pick a reviewer model: this agent's own model can't judge for teacode.";
      if (superseded) note = supersededNote(name(model));
      if (ownDown) note = `${OWN_REVIEWERS[agentId] ?? agentId} unavailable: ${ownDown}`;
    }
    return {
      sessionId,
      agentId,
      ...(o.mode ? { mode: o.mode } : {}),
      ...(o.reviewer ? { reviewer: o.reviewer } : {}),
      effectiveMode: resolveMode(this.config, agentId, o.mode),
      reviewerLabel: label,
      ...(note ? { reviewerNote: note } : {}),
      ...(agentId === "claude-code" ? { classifierCutoff: classifierCutoffInfo(usesNonClaudeClassifier(agentId, saved), this.now()) } : {}),
    };
  }

  private modelName(ref: { provider: string; id: string } | undefined): string | undefined {
    const m = ref ? this.deps.registry.findModel(ref.provider, ref.id) : undefined;
    return m ? m.nickname || m.displayName : ref?.id;
  }

  // --- context ----------------------------------------------------------------

  /** The local port of the endpoint the agent's model runs on ("this session's backend"). */
  private backendPort(sessionId: string, subagentId?: string): number | undefined {
    const model = this.deps.turnModel(sessionId, subagentId);
    if (!model) return undefined;
    const source = this.deps.registry.openAICompat?.sources().find((s) => s.providerId === model.provider);
    return source ? (localPort(source.baseUrl) ?? undefined) : undefined;
  }

  /** What the command would stop that teacode depends on, as one line for the reviewer or card; null for nothing. */
  async protectedNote(sessionId: string, subagentId: string | undefined, command: string): Promise<string | null> {
    const found = await this.protectedProcs
      .targets(command, {
        ownShells: this.deps.shells.listShells(sessionId, { subagentId }),
        backendPort: this.backendPort(sessionId, subagentId),
      })
      .catch(() => null);
    return found?.note ?? null;
  }

  private async reviewContext(sessionId: string, subagentId: string | undefined, agentId: string, cwd: string): Promise<ReviewContext> {
    const log: SessionLogEntry[] = await this.deps.store.readLog(sessionId, subagentId).catch(() => []);
    const meta = await this.deps.store.loadMeta(sessionId).catch(() => null);
    const users = log.filter((e): e is Extract<SessionLogEntry, { type: "user" }> => e.type === "user" && e.sender !== "parent" || (e.type === "user" && Boolean(subagentId)));
    const lastUser = users[users.length - 1];
    const tools = log
      .filter((e): e is Extract<SessionLogEntry, { type: "tool_state" }> => e.type === "tool_state" && e.tool.status !== "running")
      .slice(-10)
      .map((e) => {
        const what = (e.tool.command ?? e.tool.path ?? e.tool.title).replace(/\s+/g, " ").trim();
        const exit = e.tool.exitCode !== undefined && e.tool.exitCode !== null ? ` -> exit ${e.tool.exitCode}` : "";
        return `${e.tool.tool}: ${what.length > 160 ? `${what.slice(0, 159)}…` : what}${exit}`;
      });
    return {
      sessionId,
      agentId,
      turnId: lastUser?.id ?? "",
      cwd,
      sessionTitle: meta?.title,
      userMessages: users.slice(-6).map((u) => {
        const t = u.text.replace(/\s+/g, " ").trim();
        return t.length > 400 ? `${t.slice(0, 399)}…` : t;
      }),
      recentTools: tools,
      ownShells: this.deps.shells.listShells(sessionId, { subagentId }).map((s) => `${s.id} (${s.title})`),
    };
  }

  /** The judge model: the configured one, else the session's own (when it is one teacode can call). */
  private judgeModel(reviewer: ReviewerConfig, sessionId: string, subagentId?: string): ModelInfo | null {
    const chosen = reviewer.model ? this.deps.registry.findModel(reviewer.model.provider, reviewer.model.id) : undefined;
    const model = chosen ?? this.deps.turnModel(sessionId, subagentId);
    if (!model || isNativeAgentTransport(model.transport) || model.placeholder) return null;
    return model;
  }

  private async rulesFor(reviewer: ReviewerConfig, model: ModelInfo | null): Promise<string> {
    if (reviewer.rules !== "claude-code") return TEACODE_RULES;
    if (!this.claudeRulesText) {
      const config = await (this.deps.claudeRules ?? loadClaudeRules)().catch(() => null);
      if (!config) return TEACODE_RULES;
      this.claudeRulesText = { full: renderClaudeRules(config), compact: renderClaudeRules(config, { compact: true }) };
    }
    return model && model.contextWindow < 64_000 ? this.claudeRulesText.compact : this.claudeRulesText.full;
  }

  /** Re-read Claude Code's rules (`claude auto-mode config`) on the next review. */
  refreshClaudeRules(): void {
    this.claudeRulesText = null;
  }

  private judgeCall(model: ModelInfo | null): JudgeCall {
    if (this.deps.judge) return (system, user, signal) => this.deps.judge!(model, system, user, signal);
    return async (system, user, signal) => {
      if (!model) throw new Error("no reviewer model");
      const reasoning: ReasoningLevel = model.supportsReasoning
        ? ((model.supportedReasoningLevels ?? []).includes("none") ? "none" : (model.supportedReasoningLevels?.[0] ?? "low"))
        : "none";
      let text = "";
      for await (const chunk of this.deps.registry.stream({
        model,
        systemPrompt: system,
        messages: [{ role: "user", content: user }],
        tools: [],
        reasoning,
        signal,
        sessionKey: "teacode-reviewer",
      })) {
        if (chunk.type === "text_delta") text += chunk.delta;
        else if (chunk.type === "error") throw new Error(chunk.message);
        if (text.length > 4_000) break;
      }
      return text;
    };
  }

  /** teacode's reviewer on one action; the breaker counts its denials. */
  private async runReview(
    action: ReviewAction,
    opts: { sessionId: string; subagentId?: string; agentId: string; cwd: string },
    signal?: AbortSignal,
  ): Promise<{ result: ReviewResult; review: ToolReview }> {
    const reviewer = await this.reviewerFor(opts.sessionId, opts.agentId);
    const ctx = await this.reviewContext(opts.sessionId, opts.subagentId, opts.agentId, opts.cwd);
    if (action.command) {
      const note = await this.protectedNote(opts.sessionId, opts.subagentId, action.command);
      if (note) ctx.protectedNote = note;
    }
    const model = this.judgeModel(reviewer, opts.sessionId, opts.subagentId);
    const judge = model || this.deps.judge ? { call: this.judgeCall(model), rules: await this.rulesFor(reviewer, model) } : null;
    const result = await this.reviewer.review(action, ctx, judge, signal);
    const review: ToolReview = {
      by: "teacode",
      ...(model ? { model: model.nickname || model.displayName } : {}),
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
      ms: result.ms,
      ...(result.cached ? { cached: true } : {}),
      ...(result.fastPath ? { fastPath: result.fastPath } : {}),
    };
    if (!result.fastPath && !result.cached && !result.unavailable) await this.countVerdict(opts.sessionId, opts.subagentId, result.decision);
    return { result, review };
  }

  /** The circuit breaker: too many denials and the session goes to Manual approvals, once, with a word to the agent. */
  private async countVerdict(sessionId: string, subagentId: string | undefined, decision: ReviewResult["decision"]): Promise<void> {
    const d = this.denials.get(sessionId) ?? { inARow: 0, total: 0 };
    if (decision !== "deny") {
      d.inARow = 0;
      this.denials.set(sessionId, d);
      return;
    }
    d.inARow++;
    d.total++;
    this.denials.set(sessionId, d);
    if (d.inARow < BREAKER_IN_A_ROW && d.total < BREAKER_PER_SESSION) return;
    this.denials.delete(sessionId);
    await this.setSessionOverride(sessionId, { mode: "manual" }).catch(() => undefined);
    this.emitUpdated({ id: sessionId, mode: "manual" });
    const why = d.inARow >= BREAKER_IN_A_ROW ? `${BREAKER_IN_A_ROW} denials in a row` : `${BREAKER_PER_SESSION} denials in this session`;
    await this.deps
      .tellAgent(sessionId, subagentId, `[teacode] Auto review paused after ${why}: the user now approves each action (Manual approvals).`)
      .catch(() => undefined);
  }

  /**
   * A card for an action, with the reviewer's reason; for an unavailable
   * reviewer it waits at most UNAVAILABLE_WAIT_MS, then the action is denied.
   */
  private async confirmWithUser(
    req: { sessionId: string; subagentId?: string; title: string; kind: string; command?: string; path?: string; diff?: string },
    review: ToolReview | undefined,
    unavailable: boolean,
    signal?: AbortSignal,
  ): Promise<{ allowed: boolean; always: boolean; timedOut: boolean }> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let timedOut = false;
    const timer = unavailable
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, UNAVAILABLE_WAIT_MS)
      : null;
    try {
      const res = await this.broker.confirm({ ...req, providerId: TEACODE_AGENT_ID }, review, controller.signal);
      return { ...res, timedOut };
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  // --- gates ------------------------------------------------------------------

  /**
   * ShellManager's gate: commands from teacode's loop and the MCP bash tool
   * (every vendor agent's `bash`). Unrestricted answers at once when the
   * session's mode is already known (no await: the command starts in the same tick).
   */
  shellGate(req: ShellGateRequest, signal?: AbortSignal): ShellGateVerdict | Promise<ShellGateVerdict> {
    const known = this.sessions.get(req.sessionId);
    if (known && resolveMode(this.config, approvalAgentId(this.deps.turnModel(req.sessionId, req.subagentId)), known.mode) === "unrestricted") {
      return { allow: true };
    }
    return this.gateShell(req, signal);
  }

  async gateShell(req: ShellGateRequest, signal?: AbortSignal): Promise<ShellGateVerdict> {
    const agentId = approvalAgentId(this.deps.turnModel(req.sessionId, req.subagentId));
    const mode = await this.modeFor(req.sessionId, agentId);
    if (mode === "unrestricted") return { allow: true };
    const action: ReviewAction = { kind: "execute", command: req.command, title: req.title };
    const card = { sessionId: req.sessionId, subagentId: req.subagentId, title: req.title, kind: "execute", command: req.command };

    if (mode === "manual") {
      if (isReadOnlyCommand(req.command)) return { allow: true };
      if (this.reviewer.sessionRules(req.sessionId).some((p) => req.command.trim() === p || req.command.trim().startsWith(`${p} `))) {
        return { allow: true, review: { by: "user", decision: "allow", fastPath: "session rule" } };
      }
      const note = await this.protectedNote(req.sessionId, req.subagentId, req.command);
      const started = Date.now();
      const res = await this.confirmWithUser(card, note ? { by: "user", decision: "ask", reason: note } : undefined, false, signal);
      if (res.always) this.reviewer.addSessionRule(req.sessionId, rulePrefix(req.command));
      const review: ToolReview = { by: "user", decision: res.allowed ? "allow" : "deny", ms: Date.now() - started };
      return res.allowed ? { allow: true, review } : { allow: false, message: "[teacode] The user denied this command. Find another way, or ask them.", review };
    }

    // Auto review. Claude Code's own classifier already reviews its MCP calls: don't judge twice.
    const plan = agentId !== TEACODE_AGENT_ID ? await this.vendorPlan(req.sessionId, agentId) : null;
    if (plan?.ownReviewer && agentId === "claude-code") return { allow: true };
    const { result, review } = await this.runReview(action, { sessionId: req.sessionId, subagentId: req.subagentId, agentId, cwd: req.cwd }, signal);
    if (result.decision === "allow") return { allow: true, review };
    if (result.decision === "deny") {
      this.denied.set(req.toolId, { sessionId: req.sessionId, subagentId: req.subagentId, agentId, action, cwd: req.cwd });
      return { allow: false, message: deniedMessage(review), review };
    }
    const res = await this.confirmWithUser(card, review, Boolean(result.unavailable), signal);
    if (res.always) this.reviewer.addSessionRule(req.sessionId, rulePrefix(req.command));
    if (res.allowed) return { allow: true, review: { ...review, decision: "allow", by: "user" } };
    const why = res.timedOut ? "Reviewer unavailable and nobody answered." : "The user denied this command.";
    return { allow: false, message: `[teacode] ${why} Find another way, or ask them.`, review: { ...review, decision: "deny", reason: why } };
  }

  /** The broker's policy: vendor agents' own asks (Claude's can_use_tool, ACP request_permission, Codex approvals). */
  async decide(ask: PermissionAsk, signal?: AbortSignal): Promise<PolicyOutcome> {
    const agentId = ask.providerId;
    const mode = await this.modeFor(ask.sessionId, agentId);
    if (mode === "unrestricted") return { kind: "allow" };
    const note = ask.command ? await this.protectedNote(ask.sessionId, ask.subagentId, ask.command) : null;
    if (mode === "manual") return { kind: "card", ...(note ? { review: { by: "user", decision: "ask", reason: note } } : {}) };

    const plan = await this.vendorPlan(ask.sessionId, agentId);
    if (plan.ownReviewer) {
      // What reaches teacode past the agent's own reviewer is its escalation: the user decides.
      return { kind: "card", review: { by: agentId, decision: "ask", reason: ask.reviewReason ?? note ?? `${OWN_REVIEWERS[agentId] ?? agentId} wants you to decide.` } };
    }
    const action: ReviewAction = { kind: ask.kind ?? "tool", command: ask.command, path: ask.path, diff: ask.diff, title: ask.title };
    const cwd = (await this.deps.store.loadMeta(ask.sessionId).catch(() => null))?.cwd ?? "";
    const { result, review } = await this.runReview(action, { sessionId: ask.sessionId, subagentId: ask.subagentId, agentId, cwd }, signal);
    if (result.decision === "allow") return { kind: "allow", review };
    if (result.decision === "deny") return { kind: "deny", message: deniedMessage(review), review };
    return { kind: "card", review, ...(result.unavailable ? { timeoutMs: UNAVAILABLE_WAIT_MS } : {}) };
  }

  /** "Allow once" / "Always allow" on a reviewer's denial of teacode's own loop. */
  async allowDenied(sessionId: string, toolId: string, always: boolean): Promise<boolean> {
    const d = this.denied.get(toolId);
    if (!d || d.sessionId !== sessionId) return false;
    this.denied.delete(toolId);
    const command = d.action.command ?? "";
    if (always && command) this.reviewer.addSessionRule(sessionId, rulePrefix(command));
    else this.reviewer.allowOnce(sessionId, d.agentId, d.action, d.cwd);
    const d2 = this.denials.get(sessionId);
    if (d2) d2.inARow = 0;
    const what = always ? `commands starting \`${rulePrefix(command)}\` for this session` : `\`${command}\` once`;
    await this.deps.tellAgent(sessionId, d.subagentId, `[teacode] The user allowed ${what}. Run it again if you still need it.`);
    return true;
  }

  /** Session summary field: the mode that applies, for the chip. */
  modeLabel(mode: ApprovalMode): string {
    return MODE_LABELS[mode];
  }
}

/** The tool result for a reviewer's denial. */
export function deniedMessage(review: ToolReview): string {
  const who = review.model ? `${review.model} reviewer` : "the reviewer";
  return `[teacode] Denied by ${who}: ${review.reason ?? "not within what the user asked for"}. Find a safer way, or ask the user.`;
}

function ownKey(sessionId: string, providerId: string): string {
  return `${sessionId}\u0000${providerId}`;
}
