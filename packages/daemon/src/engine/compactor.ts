/**
 * Compaction and context usage for a session's main conversation.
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
import type { CompactionInfo, ContextUsage, DaemonEvent, ModelInfo, ReasoningLevel } from "@teacode/protocol";
import type { SessionLogEntry, SessionStore } from "../storage/session-store.ts";
import { isNativeAgentTransport, type ModelRegistry } from "../models/registry.ts";
import type { StreamChunk } from "../models/types.ts";
import { activeContext, compactionInfoOf, isClearEntry, latestBoundaryIndex } from "../context/active-context.ts";
import { autoCompactPolicy } from "../context/auto-compact.ts";
import { activeEntries, planCompaction, summarizeEntries } from "../context/compaction.ts";
import { computeContextUsage } from "../context/context-usage.ts";
import { buildMessagesFromLog, buildToolDefinitions } from "../context/prompt-builder.ts";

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

export class SessionCompactor {
  private readonly running = new Set<string>();

  constructor(private readonly deps: CompactorDeps) {}

  isRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }

  /** How full the main conversation's context is, for `model` (the session's active agent). */
  async usage(sessionId: string, model: ModelInfo | null): Promise<ContextUsage | null> {
    const meta = await this.deps.store.loadMeta(sessionId);
    if (!meta) return null;
    return this.usageOf(sessionId, await this.deps.store.readLog(sessionId), model);
  }

  private usageOf(sessionId: string, entries: readonly SessionLogEntry[], model: ModelInfo | null): ContextUsage {
    const vendor = model ? isNativeAgentTransport(model.transport) : false;
    return computeContextUsage({
      sessionId,
      entries,
      model,
      vendor,
      systemPrompt: vendor ? undefined : buildMessagesFromLog([...entries]).systemPrompt,
      tools: vendor ? undefined : buildToolDefinitions(),
      openCodeReserve: this.servedOverV1(model),
      resendsThinking: this.resendsThinking(model),
    });
  }

  /** Earlier replies' thinking goes back to `model` (else it takes no room in the context). */
  private resendsThinking(model: ModelInfo | null): boolean {
    return model ? (this.deps.registry.resendsThinking?.(model) ?? true) : true;
  }

  /** The model sits on a `/v1` endpoint teacode sizes replies for (not Ollama, not a cloud model). */
  private servedOverV1(model: ModelInfo | null): boolean {
    return Boolean(model && this.deps.registry.openAICompat?.sizesReplies(model.provider));
  }

  async emitUsage(sessionId: string, model: ModelInfo | null): Promise<void> {
    const usage = await this.usage(sessionId, model).catch(() => null);
    if (usage) this.deps.emit({ type: "context.updated", sessionId, usage });
  }

  private async record(sessionId: string, entry: NewCompaction): Promise<CompactionInfo> {
    const saved = await this.deps.store.appendLog(sessionId, { ...entry, type: "compaction" } as never);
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
  ): Promise<CompactionResult> {
    const entries = await this.deps.store.readLog(sessionId);
    const before = this.usageOf(sessionId, entries, model);
    const policy = model ? autoCompactPolicy(model, undefined, { openCodeReserve: this.servedOverV1(model) }) : null;
    const plan =
      trigger === "manual" || force
        ? planCompaction(entries, before?.contextWindow ?? 128_000, {
            threshold: 0,
            keepRecentTokens: 4_000,
            resendsThinking: this.resendsThinking(model),
          })
        : planCompaction(entries, policy?.contextWindow ?? 128_000, {
            threshold: before.autoCompactAt ?? policy?.threshold,
            currentTokens: before.usedTokens,
            resendsThinking: this.resendsThinking(model),
            // Keep a quarter of the threshold verbatim at most, so small windows still shrink.
            keepRecentTokens: Math.min(20_000, Math.floor((before.autoCompactAt ?? policy?.threshold ?? 80_000) / 4)),
          });
    let toCompact = plan.entriesToCompact;
    if (toCompact.length === 0 && (trigger === "manual" || force)) {
      // Too little for the planner to cut cleanly: fold all but the last exchange.
      const active = activeEntries(entries);
      let cut = Math.max(0, active.length - 2);
      while (cut > 0 && active[cut]?.type === "tool_result") cut--;
      toCompact = active.slice(0, cut);
    }
    if (toCompact.length === 0 || (toCompact.length === 1 && toCompact[0]!.type === "compaction")) {
      const note = "Nothing to compact yet.";
      if (trigger === "manual") this.finished(sessionId, undefined, note);
      return { compactedEntries: 0, summary: "", note };
    }

    const summary = await summarizeEntries(toCompact, model, this.deps.registry, instructions);
    const last = toCompact[toCompact.length - 1]!;
    // A summary folded into the next one still points past everything it covered.
    const upTo = last.type === "compaction" ? last.compactedUpToId : last.id;
    const entry: NewCompaction = {
      type: "compaction",
      summary,
      compactedUpToId: upTo,
      compactedCount: toCompact.filter((e) => e.type !== "compaction").length,
      trigger,
      source: "teacode",
      tokensBefore: before.usedTokens,
      instructions: instructions?.trim() || undefined,
    };
    // The size it leaves, measured as the ring will measure it next.
    const pending = { ...entry, id: "pending", parentId: null, timestamp: new Date().toISOString() } as SessionLogEntry;
    entry.tokensAfter = this.usageOf(sessionId, [...entries, pending], model).usedTokens;
    const info = await this.record(sessionId, entry);
    this.finished(sessionId, info);
    await this.emitUsage(sessionId, model);
    return { compactedEntries: info.compactedCount, summary, compaction: info };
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
    const tokensBefore = subagentId ? undefined : this.usageOf(sessionId, entries, model).usedTokens;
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
  async compactAfterOverflow(sessionId: string, model: ModelInfo): Promise<boolean> {
    if (this.running.has(sessionId)) return false;
    const entries = await this.deps.store.readLog(sessionId);
    if (activeEntries(entries).length < 4 || latestBoundaryIndex(entries) === entries.length - 1) return false;
    this.running.add(sessionId);
    this.deps.emit({ type: "compaction.started", sessionId, startedAt: new Date().toISOString(), trigger: "auto" });
    try {
      const res = await this.compactOwn(sessionId, model, "auto", undefined, true);
      if (!res.compaction) this.finished(sessionId, undefined, res.note);
      return Boolean(res.compaction);
    } catch (err) {
      this.finished(sessionId, undefined, err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.running.delete(sessionId);
    }
  }

  /**
   * Before a step of teacode's own loop: compact when the context has reached
   * the model's threshold. Returns whether it did.
   */
  async autoCompact(sessionId: string, model: ModelInfo): Promise<boolean> {
    if (this.running.has(sessionId)) return false;
    const usage = await this.usage(sessionId, model);
    if (!usage || usage.autoCompactAt === null || usage.usedTokens < usage.autoCompactAt) return false;
    const entries = await this.deps.store.readLog(sessionId);
    // Only what's after the last boundary can be folded; a fresh summary alone can't shrink further.
    if (activeEntries(entries).length < 4 || latestBoundaryIndex(entries) === entries.length - 1) return false;
    this.running.add(sessionId);
    this.deps.emit({ type: "compaction.started", sessionId, startedAt: new Date().toISOString(), trigger: "auto" });
    try {
      const res = await this.compactOwn(sessionId, model, "auto");
      if (!res.compaction) this.finished(sessionId, undefined, res.note);
      return Boolean(res.compaction);
    } catch (err) {
      this.finished(sessionId, undefined, err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      this.running.delete(sessionId);
    }
  }
}
