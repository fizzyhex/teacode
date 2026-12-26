/**
 * Compaction and context usage for a session's main conversation, and for the
 * subagents that run on teacode's own loop (each has a log and a context of its own).
 *
 *  - teacode's own loop: `planCompaction` picks what to fold, the model
 *    summarises it, and a `compaction` log entry cuts the context there.
 *    Auto-compaction fires at the model's threshold (context/auto-compact.ts),
 *    measured with the provider's last usage when there is one.
 *  - Vendor agents keep their own context: `/compact` runs the agent's own
 *    compaction (Claude Code `/compact`, Codex `thread/compact/start`), and
 *    any compaction they report mid-turn is logged so the transcript can mark it.
 *  - `/clear` (main conversation or a subagent): a `compaction` entry of kind
 *    "clear" with no summary, so the next turn starts with an empty
 *    conversation (system prompt and standing context stay). Vendor agents
 *    start a fresh native session at their next turn (resetNativeAfterClear),
 *    which leaves room to undo the clear until then.
 */
import type { AdapterScales, AgentRole, CompactionInfo, ContextUsage, DaemonEvent, ModelInfo, ReasoningLevel } from "@teacode/protocol";
import type { SessionLogEntry, SessionMeta, SessionStore } from "../storage/session-store.ts";
import { isNativeAgentTransport, type ModelRegistry } from "../models/registry.ts";
import type { StreamChunk, ThinkingReplay } from "../models/types.ts";
import { activeContext, compactionInfoOf, isClearEntry, latestBoundaryIndex } from "../context/active-context.ts";
import { autoCompactPolicy } from "../context/auto-compact.ts";
import { activeEntries, estimateEntryTokens, planCompaction, summarizeEntries } from "../context/compaction.ts";
import { sessionAdapters } from "./adapters.ts";
import { computeContextUsage, measuredOverEstimate } from "../context/context-usage.ts";
import { buildLicensingToolDefinitions, buildMessagesFromLog, buildToolDefinitions } from "../context/prompt-builder.ts";

export interface CompactionResult {
  compactedEntries: number;
  summary: string;
  /** The agent's own compaction ran (not teacode's summary). */
  native?: boolean;
  /** What happened, when it isn't simply "compacted". */
  note?: string;
  compaction?: CompactionInfo;
}

export interface ClearResult {
  /** `/clear keep`: the divider, absent when there was nothing to clear. */
  compaction?: CompactionInfo;
  /** Default `/clear`: where the old conversation was archived (the Undo's `clearId`). */
  archiveId?: string;
  note?: string;
}

export interface CompactorDeps {
  store: SessionStore;
  registry: ModelRegistry;
  emit(event: DaemonEvent): void;
}

type NewCompaction = Omit<Extract<SessionLogEntry, { type: "compaction" }>, "id" | "parentId" | "timestamp">;
type CompactionEntry = Extract<SessionLogEntry, { type: "compaction" }>;
/** What picks a session's main-chat system prompt (see systemPromptFor). */
type SurfaceOf = Pick<SessionMeta, "surface" | "prose">;

/** The subagent whose context is meant, and what picks its system prompt; left out for the main conversation. */
export interface SubagentScope extends SurfaceOf {
  subagentId: string;
  role: AgentRole;
}

/** An auto-compaction this soon after the previous one ... */
export const THRASH_WINDOW_MS = 60_000;
/** ... with the context still at this share of the size the previous one started from, freed almost nothing. */
export const THRASH_SHARE = 0.75;

/**
 * The previous compaction freed almost nothing: it was teacode's, it ran
 * within `THRASH_WINDOW_MS` of `now`, and the context is back at three
 * quarters or more of what it measured before it. Session c17193b2 compacted
 * from 29.7k to a reported 14.1k on a 32k window, but the next prompt measured
 * 25.2k (one dense tool result counted at a third of its cost), and it
 * compacted again 19 s later, folding just 2 entries.
 */
export function freedAlmostNothing(entries: readonly SessionLogEntry[], usedTokens: number, now = Date.now()): boolean {
  const at = latestBoundaryIndex(entries);
  if (at < 0) return false;
  const prev = entries[at] as CompactionEntry;
  if (prev.kind === "clear" || prev.source === "vendor" || !prev.tokensBefore) return false;
  const age = now - Date.parse(prev.timestamp);
  return age >= 0 && age < THRASH_WINDOW_MS && usedTokens >= prev.tokensBefore * THRASH_SHARE;
}

/** Entries a vendor compaction folded: the conversation since the previous compaction. */
function messagesSinceLastCompaction(entries: readonly SessionLogEntry[]): { count: number; lastId: string } {
  let from = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.type === "compaction") {
      from = i + 1;
      break;
    }
  }
  const counted = entries.slice(from).filter((e) => e.type === "user" || e.type === "assistant" || e.type === "tool_result" || e.type === "tool_state");
  return { count: counted.length, lastId: entries[entries.length - 1]?.id ?? "" };
}

/** The tools a turn of this role is given (see runAgentLoop). */
function toolsFor(role: AgentRole) {
  return role === "licensing" ? buildLicensingToolDefinitions() : buildToolDefinitions();
}

function compactionKey(sessionId: string, sub: SubagentScope | undefined): string {
  return sub ? `${sessionId}:${sub.subagentId}` : sessionId;
}

export class SessionCompactor {
  /** What is being compacted now: a session id, or `<session>:<subagent>`. */
  private readonly running = new Set<string>();

  constructor(private readonly deps: CompactorDeps) {}

  /** The session's surface and own writing guide, as a turn's StreamRequest carries them. */
  private async surfaceOf(sessionId: string): Promise<SurfaceOf> {
    const meta = await this.deps.store.loadMeta(sessionId);
    return {
      surface: meta?.surface,
      ...(meta?.surface === "discord" && meta.prose !== undefined ? { prose: meta.prose } : {}),
    };
  }

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  /** How full the main conversation's context is, for `model` (the session's active agent). */
  async usage(sessionId: string, model: ModelInfo | null): Promise<ContextUsage | null> {
    const meta = await this.deps.store.loadMeta(sessionId);
    if (!meta) return null;
    return this.usageOf(sessionId, await this.deps.store.readLog(sessionId), model, meta);
  }

  private usageOf(
    sessionId: string,
    entries: readonly SessionLogEntry[],
    model: ModelInfo | null,
    /** The session's surface (and own writing guide): its system prompt is the main chat's (see systemPromptFor). */
    surface: SurfaceOf | null | undefined,
    role: AgentRole = "default",
  ): ContextUsage {
    const vendor = model ? isNativeAgentTransport(model.transport) : false;
    return computeContextUsage({
      sessionId,
      entries,
      model,
      vendor,
      systemPrompt: vendor ? undefined : buildMessagesFromLog([...entries], role, { surface: surface?.surface, prose: surface?.prose }).systemPrompt,
      tools: vendor ? undefined : toolsFor(role),
      openCodeReserve: this.servedOverV1(model),
      resendsThinking: this.resendsThinking(model),
    });
  }

  /** Which earlier replies' thinking goes back to `model` (the rest takes no room in the context). */
  private resendsThinking(model: ModelInfo | null): ThinkingReplay {
    return model ? (this.deps.registry.resendsThinking?.(model) ?? true) : true;
  }

  /** The session's strengths for this model's adapters, so a summary is written by the model as it answers. */
  private async adaptersOf(sessionId: string, model: ModelInfo | null): Promise<AdapterScales | undefined> {
    if (!model?.adapters?.length) return undefined;
    return sessionAdapters((await this.deps.store.loadMeta(sessionId).catch(() => null))?.adapters, model);
  }

  /** The model sits on a `/v1` endpoint teacode sizes replies for (not Ollama, not a cloud model). */
  private servedOverV1(model: ModelInfo | null): boolean {
    return Boolean(model && this.deps.registry.openAICompat?.sizesReplies(model.provider));
  }

  async emitUsage(sessionId: string, model: ModelInfo | null): Promise<void> {
    const usage = await this.usage(sessionId, model).catch(() => null);
    if (usage) this.deps.emit({ type: "context.updated", sessionId, usage });
  }

  private async record(sessionId: string, entry: NewCompaction, subagentId?: string): Promise<CompactionInfo> {
    const saved = await this.deps.store.appendLog(sessionId, { ...entry, type: "compaction" } as never, subagentId);
    return compactionInfoOf(saved)!;
  }

  private finished(sessionId: string, info: CompactionInfo | undefined, note?: string): void {
    this.deps.emit({
      type: "compaction.finished",
      sessionId,
      compactedEntries: info?.compactedCount ?? 0,
      summaryPreview: info?.summary.slice(0, 200) ?? "",
      compaction: info,
      note,
    });
  }

  /**
   * teacode's own compaction: fold everything but the last few exchanges
   * (manual) or what the planner picked (auto) into a summary.
   */
  private async compactOwn(
    sessionId: string,
    model: ModelInfo | null,
    trigger: "manual" | "auto",
    instructions?: string,
    /** Plan as for a manual compaction (fold all but the recent turns) although the context is under its threshold. */
    force = false,
    /** The previous compaction freed almost nothing: keep less verbatim, and shorten kept tool results harder. */
    escalate = false,
    sub?: SubagentScope,
  ): Promise<CompactionResult> {
    const entries = await this.deps.store.readLog(sessionId, sub?.subagentId);
    const surface = sub ?? (await this.deps.store.loadMeta(sessionId));
    const before = this.usageOf(sessionId, entries, model, surface, sub?.role);
    const replay = this.resendsThinking(model);
    const policy = model ? autoCompactPolicy(model, undefined, { openCodeReserve: this.servedOverV1(model) }) : null;
    const threshold = before.autoCompactAt ?? policy?.threshold ?? 80_000;
    const plan =
      trigger === "manual" || force
        ? planCompaction(entries, before?.contextWindow ?? 128_000, {
            threshold: 0,
            keepRecentTokens: 4_000,
            resendsThinking: replay,
            // A kept result never takes more than an eighth of the threshold.
            maxKeptResultTokens: Math.floor(threshold / 8),
          })
        : planCompaction(entries, policy?.contextWindow ?? 128_000, {
            threshold: before.autoCompactAt ?? policy?.threshold,
            currentTokens: before.usedTokens,
            resendsThinking: replay,
            // Keep a quarter of the threshold verbatim at most, so small windows still shrink;
            // an eighth when the last compaction freed almost nothing.
            keepRecentTokens: Math.min(20_000, Math.floor(threshold / (escalate ? 8 : 4))),
            maxKeptResultTokens: Math.floor(threshold / (escalate ? 16 : 8)),
          });
    let toCompact = plan.entriesToCompact;
    if (toCompact.length === 0 && (trigger === "manual" || force)) {
      // Too little for the planner to cut cleanly: fold all but the last exchange.
      const active = activeEntries(entries);
      let cut = Math.max(0, active.length - 2);
      while (cut > 0 && active[cut]?.type === "tool_result") cut--;
      toCompact = active.slice(0, cut);
    }
    const keptIds = new Set(plan.entriesToKeep.map((e) => e.id));
    const prevSummary = activeContext(entries).summary;
    // Results an earlier compaction shortened stay short while they're kept.
    const trimmed = { ...Object.fromEntries(Object.entries(prevSummary?.trimmed ?? {}).filter(([id]) => keptIds.has(id))), ...plan.trimmed };
    const hasTrims = Object.keys(plan.trimmed).length > 0;
    const foldsNothing = toCompact.length === 0 || (toCompact.length === 1 && toCompact[0]!.type === "compaction");
    if (foldsNothing && !hasTrims) {
      const note = "Nothing to compact yet.";
      if (trigger === "manual") this.finished(sessionId, undefined, note);
      return { compactedEntries: 0, summary: "", note };
    }

    // Only kept results to shorten: the summary stays as it is.
    const summary =
      foldsNothing && prevSummary ? prevSummary.summary : await summarizeEntries(toCompact, model, this.deps.registry, instructions, await this.adaptersOf(sessionId, model));
    const last = toCompact[toCompact.length - 1];
    // A summary folded into the next one still points past everything it covered.
    const upTo = !last
      ? (prevSummary?.compactedUpToId ?? "")
      : last.type === "compaction"
        ? last.compactedUpToId
        : last.id;
    const entry: NewCompaction = {
      type: "compaction",
      summary,
      compactedUpToId: upTo,
      compactedCount: toCompact.filter((e) => e.type !== "compaction").length,
      trigger,
      source: "teacode",
      tokensBefore: before.usedTokens,
      instructions: instructions?.trim() || undefined,
      ...(Object.keys(trimmed).length > 0 ? { trimmed } : {}),
    };
    // The size it leaves, measured as the ring will measure it next: the
    // estimate, with what it keeps scaled by how far the last measurement ran
    // over the estimate (tool output that tokenizes denser than characters / 4).
    const pending = { ...entry, id: "pending", parentId: null, timestamp: new Date().toISOString() } as SessionLogEntry;
    const after = [...entries, pending];
    const ratio = measuredOverEstimate(entries, this.fixedTokens(model, entries, surface, sub?.role), replay);
    const keptEstimate = activeContext(after).entries.reduce((n, e) => n + estimateEntryTokens(e, replay), 0);
    entry.tokensAfter = Math.round(this.usageOf(sessionId, after, model, surface, sub?.role).usedTokens + (ratio - 1) * keptEstimate);
    const info = await this.record(sessionId, entry, sub?.subagentId);
    if (sub) {
      // The subagent's own transcript gets the divider. Not `compaction.finished`: that is the main
      // conversation's, and clients that don't know better would draw it there.
      this.deps.emit({ type: "context.cleared", sessionId, subagentId: sub.subagentId, compaction: info });
    } else {
      this.finished(sessionId, info);
      await this.emitUsage(sessionId, model);
    }
    return { compactedEntries: info.compactedCount, summary, compaction: info };
  }

  /** The system prompt and tool definitions teacode sends ahead of the messages (characters / 4), as `usageOf` counts them. */
  private fixedTokens(model: ModelInfo | null, entries: readonly SessionLogEntry[], surface: SurfaceOf | null | undefined, role: AgentRole = "default"): number {
    if (model && isNativeAgentTransport(model.transport)) return 0;
    const systemPrompt = buildMessagesFromLog([...entries], role, { surface: surface?.surface, prose: surface?.prose }).systemPrompt;
    return Math.ceil(systemPrompt.length / 4) + Math.ceil(JSON.stringify(toolsFor(role)).length / 4);
  }

  /** `compaction.run`: compact now, with the agent's own compaction for vendor agents. */
  async compactNow(opts: {
    sessionId: string;
    model: ModelInfo | null;
    reasoning?: ReasoningLevel;
    cwd?: string;
    instructions?: string;
    busy: boolean;
  }): Promise<CompactionResult> {
    const { sessionId, model } = opts;
    if (opts.busy) throw new Error("Wait for the turn to finish (or stop it) before compacting.");
    if (this.running.has(sessionId)) throw new Error("Already compacting this session.");
    this.running.add(sessionId);
    this.deps.emit({ type: "compaction.started", sessionId, startedAt: new Date().toISOString(), trigger: "manual" });
    try {
      if (model && isNativeAgentTransport(model.transport)) return await this.compactVendor(opts, model);
      return await this.compactOwn(sessionId, model, "manual", opts.instructions);
    } catch (err) {
      // The caller hears why from the RPC error; clients just end the in-progress divider.
      this.finished(sessionId, undefined);
      throw err;
    } finally {
      this.running.delete(sessionId);
    }
  }

  private async compactVendor(
    opts: { sessionId: string; reasoning?: ReasoningLevel; cwd?: string; instructions?: string },
    model: ModelInfo,
  ): Promise<CompactionResult> {
    const { sessionId } = opts;
    await this.resetNativeAfterClear(sessionId, undefined, sessionId);
    const entries = await this.deps.store.readLog(sessionId);
    const stream = this.deps.registry.compactNative(
      {
        sessionKey: sessionId,
        sessionId,
        role: "default",
        model,
        systemPrompt: "",
        messages: buildMessagesFromLog(entries).messages,
        tools: [],
        reasoning: opts.reasoning ?? model.defaultReasoning,
        cwd: opts.cwd,
        // As the main chat's turns send it, so the agent's process carries on as it is.
        ...(await this.surfaceOf(sessionId)),
      },
      opts.instructions,
    );
    if (!stream) {
      const note = `${model.displayName} manages its own context and has no compact command teacode can run.`;
      this.finished(sessionId, undefined, note);
      return { compactedEntries: 0, summary: "", native: true, note };
    }
    let info: CompactionInfo | undefined;
    let error: string | undefined;
    for await (const chunk of stream) {
      if (chunk.type === "compaction") {
        info = await this.recordVendor(sessionId, model, { ...chunk, trigger: "manual" }, opts.instructions, false);
      } else if (chunk.type === "error") {
        error = chunk.message;
      }
    }
    if (error && !info) throw new Error(error);
    if (!info) {
      const note = `${model.displayName} didn't report a compaction.`;
      this.finished(sessionId, undefined, note);
      return { compactedEntries: 0, summary: "", native: true, note };
    }
    const ignoredInstructions = opts.instructions?.trim() && model.transport === "codex-app-server";
    const note = ignoredInstructions ? "Codex compacts without instructions; they were left out." : undefined;
    this.finished(sessionId, info, note);
    await this.emitUsage(sessionId, model);
    return { compactedEntries: info.compactedCount, summary: info.summary, native: true, note, compaction: info };
  }

  /**
   * A vendor agent compacted its own context (mid-turn, or for `/compact`).
   * Logged as a vendor compaction: it marks the transcript, and cuts teacode's
   * copy of the context only when the agent shared its summary.
   */
  async recordVendor(
    sessionId: string,
    model: ModelInfo,
    chunk: Extract<StreamChunk, { type: "compaction" }>,
    instructions?: string,
    announce = true,
  ): Promise<CompactionInfo> {
    const entries = await this.deps.store.readLog(sessionId);
    const since = messagesSinceLastCompaction(entries);
    if (announce) {
      this.deps.emit({ type: "compaction.started", sessionId, startedAt: new Date().toISOString(), trigger: chunk.trigger });
    }
    const info = await this.record(sessionId, {
      type: "compaction",
      summary: chunk.summary?.trim() ?? "",
      compactedUpToId: since.lastId,
      compactedCount: since.count,
      trigger: chunk.trigger,
      source: "vendor",
      agent: model.displayName,
      tokensBefore: chunk.preTokens,
      tokensAfter: chunk.postTokens,
      instructions: instructions?.trim() || undefined,
    });
    if (announce) this.finished(sessionId, info);
    return info;
  }

  /**
   * `context.clear` (`/clear`): cut the context of the main conversation or a
   * subagent with an empty boundary. Refused while a turn runs there (as
   * `/compact` is): stop it first.
   */
  async clear(opts: { sessionId: string; subagentId?: string; model: ModelInfo | null; busy: boolean }): Promise<ClearResult> {
    const { sessionId, subagentId, model } = opts;
    if (opts.busy) throw new Error("Wait for the turn to finish (or stop it) before clearing.");
    if (!subagentId && this.running.has(sessionId)) throw new Error("Wait for the compaction to finish before clearing.");
    const entries = await this.deps.store.readLog(sessionId, subagentId);
    const { entries: active } = activeContext(entries);
    const conversation = active.filter(
      (e) => e.type === "user" || e.type === "assistant" || e.type === "tool_result" || e.type === "tool_state",
    );
    const at = latestBoundaryIndex(entries);
    const hasSummary = at >= 0 && !isClearEntry(entries[at]!);
    if (conversation.length === 0 && !hasSummary) return { note: "The context is already clear." };
    const tokensBefore = subagentId
      ? undefined
      : this.usageOf(sessionId, entries, model, await this.deps.store.loadMeta(sessionId)).usedTokens;
    const saved = await this.deps.store.appendLog(
      sessionId,
      {
        type: "compaction",
        kind: "clear",
        summary: "",
        compactedUpToId: entries[entries.length - 1]?.id ?? "",
        compactedCount: conversation.filter((e) => e.type === "user" || e.type === "assistant").length,
        trigger: "manual",
        source: "teacode",
        tokensBefore,
      } as never,
      subagentId,
    );
    const info = compactionInfoOf(saved)!;
    this.deps.emit({ type: "context.cleared", sessionId, ...(subagentId ? { subagentId } : {}), compaction: info });
    if (!subagentId) await this.emitUsage(sessionId, model);
    return { compaction: info };
  }

  /** `context.restore`: undo a `/clear` nothing has followed yet. */
  async restore(opts: { sessionId: string; subagentId?: string; clearId: string; model: ModelInfo | null; busy: boolean }): Promise<void> {
    const { sessionId, subagentId, clearId } = opts;
    if (opts.busy) throw new Error("Too late to undo: a turn is running.");
    const entries = await this.deps.store.readLog(sessionId, subagentId);
    const last = entries[entries.length - 1];
    if (!last || last.id !== clearId || !isClearEntry(last)) throw new Error("Too late to undo: the conversation has moved on.");
    if (!(await this.deps.store.removeLastLogEntry(sessionId, clearId, subagentId))) {
      throw new Error("Too late to undo: the conversation has moved on.");
    }
    this.deps.emit({ type: "context.restored", sessionId, ...(subagentId ? { subagentId } : {}), clearId });
    if (!subagentId) await this.emitUsage(sessionId, opts.model);
  }

  /**
   * Before a vendor agent's turn (or its own /compact): if a `/clear` came
   * since its native conversation was last reset, drop that conversation so
   * this turn starts fresh rather than resuming what the clear cut.
   */
  async resetNativeAfterClear(sessionId: string, subagentId: string | undefined, sessionKey: string): Promise<boolean> {
    const entries = await this.deps.store.readLog(sessionId, subagentId);
    let clearId: string | undefined;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (isClearEntry(entries[i]!)) {
        clearId = entries[i]!.id;
        break;
      }
    }
    if (!clearId) return false;
    const { store } = this.deps;
    const meta = subagentId ? await store.loadSubagentMeta(sessionId, subagentId) : await store.loadMeta(sessionId);
    if (!meta || meta.nativeClearId === clearId) return false;
    this.deps.registry.forgetNative(sessionKey);
    meta.nativeClearId = clearId;
    if (subagentId) await store.saveSubagentMeta(meta as Parameters<SessionStore["saveSubagentMeta"]>[0]);
    else await store.saveMeta(meta as Parameters<SessionStore["saveMeta"]>[0]);
    return true;
  }

  /**
   * The provider said the prompt didn't fit although the threshold hadn't been
   * reached (the window we hold is larger than the one it runs with): fold the
   * conversation now, so the turn can try again. False when there was nothing to fold.
   */
  async compactAfterOverflow(sessionId: string, model: ModelInfo, sub?: SubagentScope): Promise<boolean> {
    if (this.running.has(compactionKey(sessionId, sub))) return false;
    const entries = await this.deps.store.readLog(sessionId, sub?.subagentId);
    if (activeEntries(entries).length < 4 || latestBoundaryIndex(entries) === entries.length - 1) return false;
    return this.compactForTurn(sessionId, model, { force: true }, sub);
  }

  /**
   * Before a step of teacode's own loop: compact when the context has reached
   * the model's threshold. Returns whether it did.
   */
  async autoCompact(sessionId: string, model: ModelInfo, sub?: SubagentScope): Promise<boolean> {
    if (this.running.has(compactionKey(sessionId, sub))) return false;
    const surface = sub ?? (await this.deps.store.loadMeta(sessionId));
    if (!surface) return false;
    const entries = await this.deps.store.readLog(sessionId, sub?.subagentId);
    const usage = this.usageOf(sessionId, entries, model, surface, sub?.role);
    if (usage.autoCompactAt === null || usage.usedTokens < usage.autoCompactAt) return false;
    // Only what's after the last boundary can be folded; a fresh summary alone can't shrink further.
    if (activeEntries(entries).length < 4 || latestBoundaryIndex(entries) === entries.length - 1) return false;
    // Compacting again right after one that freed almost nothing would loop: trim harder instead.
    const escalate = freedAlmostNothing(entries, usage.usedTokens);
    return this.compactForTurn(sessionId, model, { escalate }, sub);
  }

  /** A compaction the running turn needs, not one the user asked for: whether it folded anything. */
  private async compactForTurn(
    sessionId: string,
    model: ModelInfo,
    how: { force?: boolean; escalate?: boolean },
    sub?: SubagentScope,
  ): Promise<boolean> {
    const key = compactionKey(sessionId, sub);
    // "Compacting…" and its ending are the main conversation's; a subagent just shows as working.
    const finished = (note?: string) => (sub ? undefined : this.finished(sessionId, undefined, note));
    this.running.add(key);
    if (!sub) this.deps.emit({ type: "compaction.started", sessionId, startedAt: new Date().toISOString(), trigger: "auto" });
    try {
      const res = await this.compactOwn(sessionId, model, "auto", undefined, how.force, how.escalate, sub);
      if (!res.compaction) finished(res.note);
      return Boolean(res.compaction);
    } catch (err) {
      finished(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.running.delete(key);
    }
  }
}
