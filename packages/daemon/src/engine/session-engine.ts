import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseStreamingJson } from "@earendil-works/pi-ai";
import type {
  CacheStats,
  DaemonEvent,
  Mention,
  ModelInfo,
  ReasoningLevel,
  SessionDetail,
  SessionSummary,
  ToolRunInfo,
  UsageLimit,
} from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { getSessionTmpDir, toDisplayPath } from "../storage/paths.ts";
import { SectionWatcher } from "../watcher/section-watcher.ts";
import { ModelRegistry } from "../models/registry.ts";
import { buildMessagesFromLog, buildToolDefinitions } from "../context/prompt-builder.ts";
import { planCompaction, summarizeEntries } from "../context/compaction.ts";
import {
  interruptedToolsNote,
  sectionPinnedNote,
  sectionUnpinnedNote,
  shellCompletedNote,
  userCheckboxToggledNote,
} from "../context/system-prompt.ts";
import { ShellManager } from "../tools/shell.ts";
import { executeWriteTool } from "../tools/write.ts";

export type EventListener = (event: DaemonEvent) => void;

const MAX_TOOL_ITERATIONS = 16;

export class SessionEngine {
  readonly store: SessionStore;
  readonly registry: ModelRegistry;
  readonly shells: ShellManager;
  private readonly watcher: SectionWatcher;
  private readonly listeners = new Set<EventListener>();
  private readonly activeTurns = new Map<string, AbortController>();
  private readonly activeSubagents = new Map<string, Set<string>>();

  constructor(opts: { store?: SessionStore; registry?: ModelRegistry } = {}) {
    this.store = opts.store ?? new SessionStore();
    this.registry = opts.registry ?? new ModelRegistry();

    this.shells = new ShellManager(this.store, {
      onStarted: (sessionId, tool, subagentId) => {
        this.emit({ type: "tool.started", sessionId, tool, subagentId });
      },
      onOutput: (sessionId, toolId, chunk, subagentId) => {
        this.emit({ type: "tool.output", sessionId, toolId, chunk, subagentId });
      },
      onBackgrounded: (sessionId, toolId, logPath, subagentId) => {
        this.emit({ type: "tool.backgrounded", sessionId, toolId, logPath, subagentId });
      },
      onFinished: async (sessionId, tool, preview, logDisplayPath, wasBackgrounded, subagentId) => {
        this.emit({ type: "tool.finished", sessionId, tool, subagentId });
        if (wasBackgrounded && !subagentId) {
          const note = shellCompletedNote(tool.title, tool.exitCode ?? null, preview, logDisplayPath);
          await this.injectNote(sessionId, note);
          // Wake idle agent to react to completed background shell
          if (!this.activeTurns.has(sessionId)) {
            void this.runAgentLoop(sessionId).catch(() => {});
          }
        }
      },
    });

    const pinnedCache = new Map<string, Set<string>>();
    this.watcher = new SectionWatcher(
      this.store.paths,
      (sessionId, filePath, displayPath) => {
        const set = pinnedCache.get(sessionId);
        return Boolean(set && (set.has(filePath) || set.has(displayPath)));
      },
      (sessionId, section) => {
        this.emit({ type: "section.updated", sessionId, section });
      },
    );
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: DaemonEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never let a misbehaving subscriber crash the daemon
      }
    }
  }

  // -------------------------------------------------------------------------
  // Session Lifecycle
  // -------------------------------------------------------------------------

  async createSession(opts: { cwd?: string; title?: string } = {}): Promise<SessionSummary> {
    const meta = await this.store.createSession(opts);
    this.watcher.watchSession(meta.id);
    const summary = this.store.toSummary(meta, 0, 0);
    this.emit({ type: "session.updated", session: summary });
    return summary;
  }

  async listSessions(query?: string): Promise<SessionSummary[]> {
    const list = await this.store.listSessions(query);
    return list.map((s) => ({
      ...s,
      runningTools: this.shells.getRunningCount(s.id),
      runningSubagents: this.activeSubagents.get(s.id)?.size ?? 0,
      activeTurn: this.activeTurns.has(s.id),
    }));
  }

  async getSession(id: string): Promise<SessionDetail | null> {
    this.watcher.watchSession(id);
    return this.store.getSessionDetail(
      id,
      this.shells.getRunningCount(id),
      this.activeSubagents.get(id)?.size ?? 0,
      this.activeTurns.has(id),
      (shellId) => this.shells.isRunning(shellId),
    );
  }

  async deleteSession(id: string): Promise<void> {
    this.stopSession(id);
    await this.watcher.unwatchSession(id);
    await this.store.deleteSession(id);
  }

  async resumeSession(id: string): Promise<SessionDetail | null> {
    this.watcher.watchSession(id);
    const { interruptedTools, wasInFlight } = await this.store.recoverInterruptedSession(id, {
      activeTurn: this.activeTurns.has(id),
      isShellRunning: (shellId) => this.shells.isRunning(shellId),
    });
    if (interruptedTools.length > 0) {
      const note = interruptedToolsNote(
        interruptedTools.map((t) => ({
          title: t.title,
          command: t.command,
          logPath: t.logPath,
        })),
      );
      await this.injectNote(id, note);
    } else if (wasInFlight) {
      await this.injectNote(
        id,
        "<note>\n Previous turn was interrupted before completion. Continue from where you left off if needed.\n</note>",
      );
    }
    return this.getSession(id);
  }

  // -------------------------------------------------------------------------
  // Notes, Pinning, Checkboxes, Script Actions
  // -------------------------------------------------------------------------

  async injectNote(sessionId: string, note: string, subagentId?: string): Promise<void> {
    await this.store.appendLog(sessionId, { type: "note", note }, subagentId);
    this.emit({ type: "note.injected", sessionId, note });
  }

  async pinSection(sessionId: string, sectionPath: string): Promise<void> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const displayPath = toDisplayPath(this.store.paths, sectionPath);
    if (!meta.pinnedSections.includes(displayPath)) {
      meta.pinnedSections.push(displayPath);
      await this.store.saveMeta(meta);
      await this.injectNote(sessionId, sectionPinnedNote(displayPath));
      this.emit({ type: "section.pinned", sessionId, sectionPath: displayPath, pinned: true });
      this.emit({
        type: "session.updated",
        session: this.store.toSummary(
          meta,
          this.shells.getRunningCount(sessionId),
          this.activeSubagents.get(sessionId)?.size ?? 0,
          this.activeTurns.has(sessionId),
        ),
      });
    }
  }

  async unpinSection(sessionId: string, sectionPath: string): Promise<void> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const displayPath = toDisplayPath(this.store.paths, sectionPath);
    const before = meta.pinnedSections.length;
    meta.pinnedSections = meta.pinnedSections.filter(
      (p) => p !== displayPath && p !== sectionPath,
    );
    if (meta.pinnedSections.length !== before) {
      await this.store.saveMeta(meta);
      await this.injectNote(sessionId, sectionUnpinnedNote(displayPath));
      this.emit({ type: "section.pinned", sessionId, sectionPath: displayPath, pinned: false });
      this.emit({
        type: "session.updated",
        session: this.store.toSummary(
          meta,
          this.shells.getRunningCount(sessionId),
          this.activeSubagents.get(sessionId)?.size ?? 0,
          this.activeTurns.has(sessionId),
        ),
      });
    }
  }

  async toggleCheckbox(
    sessionId: string,
    sectionPath: string,
    line: number,
    checked: boolean,
  ): Promise<boolean> {
    const result = await this.store.toggleCheckbox(sectionPath, line, checked);
    if (!result) return false;
    const displayPath = toDisplayPath(this.store.paths, sectionPath);
    await this.injectNote(
      sessionId,
      userCheckboxToggledNote(displayPath, result.itemText, checked),
    );
    return true;
  }

  async runScriptAction(sessionId: string, scriptPath: string): Promise<void> {
    const meta = await this.store.loadMeta(sessionId);
    await this.shells.runShell({
      sessionId,
      command: `bash "${scriptPath}"`,
      yieldSeconds: 0,
      title: `Run ${scriptPath}`,
      cwd: meta?.cwd,
    });
  }

  // -------------------------------------------------------------------------
  // Chat & Multi-Agent Loop
  // -------------------------------------------------------------------------

  async setSessionCwd(sessionId: string, cwd: string | null): Promise<SessionSummary> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const trimmed = cwd?.trim();
    meta.cwd = trimmed ? trimmed : undefined;
    await this.store.saveMeta(meta);
    const summary = this.store.toSummary(
      meta,
      this.shells.getRunningCount(sessionId),
      this.activeSubagents.get(sessionId)?.size ?? 0,
      this.activeTurns.has(sessionId),
    );
    this.emit({ type: "session.updated", session: summary });
    return summary;
  }

  async sendMessage(opts: {
    sessionId: string;
    text: string;
    mentions?: Mention[];
    cwd?: string | null;
  }): Promise<void> {
    const meta = await this.store.loadMeta(opts.sessionId);
    if (!meta) throw new Error(`Session ${opts.sessionId} not found`);
    this.watcher.watchSession(opts.sessionId);

    if (opts.cwd !== undefined) {
      const trimmed = opts.cwd?.trim();
      meta.cwd = trimmed ? trimmed : undefined;
    }
    if (meta.title === "New Session" && opts.text.trim().length > 0) {
      meta.title = opts.text.trim().slice(0, 60);
    }

    // Merge explicit mentions + any `@Word` mentions in the text
    const mergedMentions = this.mergeMentions(opts.text, opts.mentions ?? []);
    if (mergedMentions.length > 0) {
      const seen = new Set<string>();
      const ordered: Mention[] = [];
      for (const m of mergedMentions) {
        const key = m.agent.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          ordered.push(m);
        }
      }
      for (const a of meta.activeAgents) {
        const key = a.agent.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          ordered.push(a);
        }
      }
      meta.activeAgents = ordered;
    }

    // Unlock `delegate` permanently for this session once 2+ agents are mentioned
    if (meta.activeAgents.length >= 2 && !meta.delegateUnlocked) {
      meta.delegateUnlocked = true;
    }

    await this.store.saveMeta(meta);
    const userEntry = await this.store.appendLog(opts.sessionId, {
      type: "user",
      text: opts.text,
      mentions: mergedMentions,
    });

    this.emit({
      type: "user.message",
      sessionId: opts.sessionId,
      message: {
        id: userEntry.id,
        text: opts.text,
        mentions: mergedMentions,
        timestamp: userEntry.timestamp,
      },
    });

    this.emit({
      type: "session.updated",
      session: this.store.toSummary(
        meta,
        this.shells.getRunningCount(opts.sessionId),
        this.activeSubagents.get(opts.sessionId)?.size ?? 0,
        this.activeTurns.has(opts.sessionId),
      ),
    });

    const primaryMention = mergedMentions[0] ?? meta.activeAgents[0];
    await this.runAgentLoop(opts.sessionId, { primaryMention });
  }

  stopSession(sessionId: string, subagentId?: string): boolean {
    const key = subagentId ? `${sessionId}:${subagentId}` : sessionId;
    const ctrl = this.activeTurns.get(key);
    if (!ctrl) return false;
    ctrl.abort();
    this.activeTurns.delete(key);
    return true;
  }

  async compactSession(sessionId: string, instructions?: string): Promise<{
    compactedEntries: number;
    summary: string;
  }> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);

    const entries = await this.store.readLog(sessionId);
    const resolved = this.registry.resolveMention(meta.activeAgents[0]);
    const plan = planCompaction(entries, resolved?.model.contextWindow ?? 128_000, {
      reserveTokens: 0,
      keepRecentTokens: 4_000,
      instructions,
    });

    const toCompact =
      plan.entriesToCompact.length > 0
        ? plan.entriesToCompact
        : entries.filter((e) => e.type !== "tool_state").slice(0, -2);

    if (toCompact.length === 0) {
      return { compactedEntries: 0, summary: "" };
    }

    this.emit({ type: "compaction.started", sessionId });
    const summary = await summarizeEntries(
      toCompact,
      resolved?.model ?? null,
      this.registry,
      instructions,
    );
    await this.store.appendLog(sessionId, {
      type: "compaction",
      summary,
      compactedUpToId: toCompact[toCompact.length - 1]!.id,
      compactedCount: toCompact.length,
    });
    this.emit({
      type: "compaction.finished",
      sessionId,
      compactedEntries: toCompact.length,
      summaryPreview: summary.slice(0, 200),
    });

    return { compactedEntries: toCompact.length, summary };
  }

  private async runAgentLoop(
    sessionId: string,
    opts: {
      primaryMention?: Mention;
      subagentId?: string;
      overrideModel?: ModelInfo;
      overrideReasoning?: ReasoningLevel;
    } = {},
  ): Promise<string> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);

    await this.registry.detect();
    const resolved = opts.overrideModel
      ? {
          model: opts.overrideModel,
          reasoning: opts.overrideReasoning ?? opts.overrideModel.defaultReasoning,
        }
      : this.registry.resolveMention(opts.primaryMention ?? meta.activeAgents[0]);

    if (!resolved) {
      throw new Error(
        "No available models detected. Configure an API key (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY) or log in to `agy`.",
      );
    }

    const turnKey = opts.subagentId ? `${sessionId}:${opts.subagentId}` : sessionId;
    const abortController = new AbortController();
    this.activeTurns.set(turnKey, abortController);

    const turnId = randomUUID().slice(0, 8);
    if (!opts.subagentId) {
      meta.inFlightTurnId = turnId;
      await this.store.saveMeta(meta);
      this.emit({
        type: "session.updated",
        session: this.store.toSummary(
          meta,
          this.shells.getRunningCount(sessionId),
          this.activeSubagents.get(sessionId)?.size ?? 0,
          true,
        ),
      });
    }

    this.emit({
      type: "turn.started",
      sessionId,
      turnId,
      agent: resolved.model.agentAlias,
      model: `${resolved.model.provider}/${resolved.model.id}`,
      subagentId: opts.subagentId,
    });

    let lastCacheStats: CacheStats | undefined;
    let lastUsageLimits: UsageLimit[] | undefined;
    let finalSummaryText = "";
    let turnError: string | undefined;

    try {
      for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
        if (abortController.signal.aborted) break;

        // Auto-compact if approaching context window (parent session only)
        if (!opts.subagentId) {
          const currentLog = await this.store.readLog(sessionId);
          const plan = planCompaction(currentLog, resolved.model.contextWindow);
          if (plan.shouldCompact) {
            this.emit({ type: "compaction.started", sessionId });
            const summary = await summarizeEntries(
              plan.entriesToCompact,
              resolved.model,
              this.registry,
            );
            await this.store.appendLog(sessionId, {
              type: "compaction",
              summary,
              compactedUpToId: plan.entriesToCompact[plan.entriesToCompact.length - 1]!.id,
              compactedCount: plan.entriesToCompact.length,
            });
            this.emit({
              type: "compaction.finished",
              sessionId,
              compactedEntries: plan.entriesToCompact.length,
              summaryPreview: summary.slice(0, 200),
            });
          }
        }

        const logEntries = await this.store.readLog(sessionId, opts.subagentId);
        const { systemPrompt, messages } = buildMessagesFromLog(logEntries);
        const freshMeta = (await this.store.loadMeta(sessionId)) ?? meta;

        const tools = buildToolDefinitions();

        let assistantText = "";
        let assistantThinking = "";
        const completedToolCalls: Array<{
          id: string;
          name: string;
          arguments: Record<string, unknown>;
        }> = [];

        // Track live streaming of `write` tool calls so chat sections appear immediately
        const liveWriteState = new Map<
          string,
          {
            preallocated: { id: string; path: string; displayPath: string };
            rawArgs: string;
            emittedLen: number;
          }
        >();

        // Track plain text fallback section (e.g. from agy-acp)
        let plainTextSection: { id: string; path: string; displayPath: string } | null = null;

        // Track ACP-executed external tool calls so they stream into tool cards & terminal logs
        const externalTools = new Map<
          string,
          { info: ToolRunInfo; logPath: string; emittedOutputLen: number; finished: boolean }
        >();

        for await (const chunk of this.registry.stream({
          sessionKey: turnKey,
          model: resolved.model,
          systemPrompt,
          messages,
          tools,
          reasoning: resolved.reasoning,
          cwd: freshMeta.cwd,
          signal: abortController.signal,
        })) {
          if (abortController.signal.aborted) break;

          if (chunk.type === "thinking_delta") {
            assistantThinking += chunk.delta;
            this.emit({
              type: "thinking.delta",
              sessionId,
              turnId,
              delta: chunk.delta,
              subagentId: opts.subagentId,
            });
          } else if (chunk.type === "text_delta") {
            assistantText += chunk.delta;
            if (!plainTextSection) {
              plainTextSection = await this.store.allocateNextSectionPath(
                sessionId,
                opts.subagentId,
              );
            }
            this.emit({
              type: "section.delta",
              sessionId,
              sectionId: plainTextSection.id,
              displayPath: plainTextSection.displayPath,
              delta: chunk.delta,
              subagentId: opts.subagentId,
            });
          } else if (chunk.type === "tool_call_start") {
            if (chunk.name === "write") {
              const preallocated = await this.store.allocateNextSectionPath(
                sessionId,
                opts.subagentId,
              );
              liveWriteState.set(chunk.id, { preallocated, rawArgs: "", emittedLen: 0 });
            }
          } else if (chunk.type === "tool_call_delta") {
            const state = liveWriteState.get(chunk.id);
            if (state) {
              state.rawArgs += chunk.partialArgs;
              const parsed = parseStreamingJson(state.rawArgs) as { content?: unknown } | undefined;
              if (parsed && typeof parsed.content === "string" && parsed.content.length > state.emittedLen) {
                const delta = parsed.content.slice(state.emittedLen);
                state.emittedLen = parsed.content.length;
                this.emit({
                  type: "section.delta",
                  sessionId,
                  sectionId: state.preallocated.id,
                  displayPath: state.preallocated.displayPath,
                  delta,
                  subagentId: opts.subagentId,
                });
              }
            }
          } else if (chunk.type === "tool_call_done") {
            completedToolCalls.push({
              id: chunk.id,
              name: chunk.name,
              arguments: chunk.arguments,
            });
          } else if (chunk.type === "external_tool_update") {
            let ext = externalTools.get(chunk.id);
            const tmpDir = getSessionTmpDir(this.store.paths, sessionId, opts.subagentId);
            const safeId = chunk.id.replace(/[^a-zA-Z0-9._-]/g, "_");
            let resolvedImagePath = chunk.imagePath;
            if (!resolvedImagePath && chunk.imageData) {
              await mkdir(tmpDir, { recursive: true });
              const extMap: Record<string, string> = {
                "image/png": "png",
                "image/jpeg": "jpg",
                "image/jpg": "jpg",
                "image/gif": "gif",
                "image/webp": "webp",
                "image/bmp": "bmp",
                "image/svg+xml": "svg",
              };
              const fileExt = extMap[chunk.imageData.mimeType.toLowerCase()] ?? "png";
              const imgFile = join(tmpDir, `${safeId}.${fileExt}`);
              await writeFile(imgFile, Buffer.from(chunk.imageData.base64, "base64")).catch(() => {});
              resolvedImagePath = imgFile;
            }

            if (!ext) {
              await mkdir(tmpDir, { recursive: true });
              const logPath = join(tmpDir, `${safeId}.log`);
              const logDisplayPath = toDisplayPath(this.store.paths, logPath);
              const info: ToolRunInfo = {
                id: chunk.id,
                sessionId,
                tool: chunk.name,
                title: chunk.title,
                status: chunk.status,
                command: chunk.command,
                logPath: logDisplayPath,
                imagePath: resolvedImagePath,
                exitCode: chunk.exitCode,
                startedAt: new Date().toISOString(),
              };
              ext = { info, logPath, emittedOutputLen: 0, finished: false };
              externalTools.set(chunk.id, ext);
              await this.store.appendLog(sessionId, { type: "tool_state", tool: info }, opts.subagentId);
              this.emit({ type: "tool.started", sessionId, tool: info, subagentId: opts.subagentId });
            } else {
              ext.info.title = chunk.title || ext.info.title;
              if (chunk.command) ext.info.command = chunk.command;
              if (resolvedImagePath && !ext.info.imagePath) ext.info.imagePath = resolvedImagePath;
              if (chunk.exitCode !== undefined) ext.info.exitCode = chunk.exitCode;
            }

            if (chunk.output && chunk.output.length > ext.emittedOutputLen) {
              const delta = chunk.output.slice(ext.emittedOutputLen);
              ext.emittedOutputLen = chunk.output.length;
              await writeFile(ext.logPath, chunk.output, "utf8").catch(() => {});
              this.emit({
                type: "tool.output",
                sessionId,
                toolId: chunk.id,
                chunk: delta,
                subagentId: opts.subagentId,
              });
            }

            if ((chunk.status === "completed" || chunk.status === "failed") && !ext.finished) {
              ext.finished = true;
              ext.info = {
                ...ext.info,
                status: chunk.status,
                exitCode: chunk.exitCode ?? (chunk.status === "failed" ? 1 : 0),
                finishedAt: new Date().toISOString(),
              };
              if (chunk.output) {
                await writeFile(ext.logPath, chunk.output, "utf8").catch(() => {});
              }
              await this.store.appendLog(sessionId, { type: "tool_state", tool: ext.info }, opts.subagentId);
              this.emit({ type: "tool.finished", sessionId, tool: ext.info, subagentId: opts.subagentId });
            }
          } else if (chunk.type === "usage") {
            lastCacheStats = chunk.cacheStats;
            if (chunk.usageLimits) lastUsageLimits = chunk.usageLimits;
          } else if (chunk.type === "error") {
            turnError = chunk.message;
          }
        }

        // Persist plain text fallback into its allocated markdown section
        if (plainTextSection && assistantText.trim().length > 0 && completedToolCalls.length === 0) {
          const section = await this.store.writeSection(sessionId, assistantText, {
            agentId: resolved.model.agentAlias,
            subagentId: opts.subagentId,
            preallocated: plainTextSection,
          });
          this.emit({ type: "section.updated", sessionId, section });
          finalSummaryText = assistantText;
        }

        await this.store.appendLog(
          sessionId,
          {
            type: "assistant",
            agent: resolved.model.agentAlias,
            model: `${resolved.model.provider}/${resolved.model.id}`,
            text: assistantText,
            thinking: assistantThinking || undefined,
            toolCalls: completedToolCalls.length > 0 ? completedToolCalls : undefined,
            usage: lastCacheStats,
          },
          opts.subagentId,
        );

        if (completedToolCalls.length === 0 || turnError || abortController.signal.aborted) {
          break;
        }

        // Execute tool calls
        for (const call of completedToolCalls) {
          if (abortController.signal.aborted) break;

          if (call.name === "write") {
            const content = String(call.arguments.content ?? "");
            const preallocated = liveWriteState.get(call.id)?.preallocated;
            const res = await executeWriteTool({
              store: this.store,
              sessionId,
              content,
              agentId: resolved.model.agentAlias,
              subagentId: opts.subagentId,
              preallocated,
            });
            finalSummaryText = content;
            this.emit({ type: "section.updated", sessionId, section: res.section });
            await this.store.appendLog(
              sessionId,
              {
                type: "tool_result",
                toolCallId: call.id,
                toolName: "write",
                content: res.toolResultText,
              },
              opts.subagentId,
            );
          } else if (call.name === "shell") {
            const command = String(call.arguments.command ?? "");
            const yieldSec = Number(call.arguments.yield ?? 10);
            const title = String(call.arguments.title ?? "Run shell command");
            const res = await this.shells.runShell({
              sessionId,
              command,
              yieldSeconds: Number.isFinite(yieldSec) ? yieldSec : 10,
              title,
              cwd: freshMeta.cwd,
              subagentId: opts.subagentId,
            });
            await this.store.appendLog(
              sessionId,
              {
                type: "tool_result",
                toolCallId: call.id,
                toolName: "shell",
                content: res.outputForAgent,
                isError: res.tool.status === "failed",
                logPath: res.logDisplayPath,
              },
              opts.subagentId,
            );
          } else if (call.name === "delegate") {
            const prompt = String(call.arguments.prompt ?? "");
            const requestedModel = String(call.arguments.model ?? "");
            const delegateResult = await this.executeDelegate(
              sessionId,
              prompt,
              requestedModel,
              freshMeta.activeAgents,
            );
            await this.store.appendLog(
              sessionId,
              {
                type: "tool_result",
                toolCallId: call.id,
                toolName: "delegate",
                content: delegateResult.content,
                isError: delegateResult.isError,
              },
              opts.subagentId,
            );
          } else {
            await this.store.appendLog(
              sessionId,
              {
                type: "tool_result",
                toolCallId: call.id,
                toolName: call.name,
                content: `Unknown tool: ${call.name}`,
                isError: true,
              },
              opts.subagentId,
            );
          }
        }
      }
    } catch (err: unknown) {
      turnError = err instanceof Error ? err.message : String(err);
    } finally {
      this.activeTurns.delete(turnKey);
      if (!opts.subagentId) {
        const latestMeta = await this.store.loadMeta(sessionId);
        if (latestMeta) {
          latestMeta.inFlightTurnId = null;
          if (lastCacheStats) latestMeta.lastCacheStats = lastCacheStats;
          await this.store.saveMeta(latestMeta);
          this.emit({
            type: "session.updated",
            session: this.store.toSummary(
              latestMeta,
              this.shells.getRunningCount(sessionId),
              this.activeSubagents.get(sessionId)?.size ?? 0,
              false,
            ),
          });
        }
      }

      this.emit({
        type: "turn.finished",
        sessionId,
        turnId,
        cacheStats: lastCacheStats,
        usageLimits: lastUsageLimits,
        stopped: abortController.signal.aborted,
        error: turnError,
        subagentId: opts.subagentId,
      });
    }

    return finalSummaryText;
  }

  private async executeDelegate(
    sessionId: string,
    prompt: string,
    requestedModel: string,
    activeAgents: Mention[],
  ): Promise<{ content: string; isError?: boolean }> {
    const matchedMention = activeAgents.find(
      (a) =>
        a.agent.toLowerCase() === requestedModel.toLowerCase() ||
        a.model?.toLowerCase() === requestedModel.toLowerCase() ||
        `${a.provider}/${a.model}`.toLowerCase() === requestedModel.toLowerCase(),
    );

    if (!matchedMention) {
      const allowed = activeAgents.map((a) => a.model ?? a.agent).join(", ");
      return {
        content: `Delegate error: model "${requestedModel}" was not mentioned by the user. Allowed: ${allowed || "none"}`,
        isError: true,
      };
    }

    const resolved = this.registry.resolveMention(matchedMention);
    if (!resolved) {
      return {
        content: `Delegate error: could not resolve model for "${requestedModel}".`,
        isError: true,
      };
    }

    const subagentId = randomUUID().slice(0, 6);
    await this.store.createSubagentDir(sessionId, subagentId);

    let subs = this.activeSubagents.get(sessionId);
    if (!subs) {
      subs = new Set();
      this.activeSubagents.set(sessionId, subs);
    }
    subs.add(subagentId);

    this.emit({
      type: "subagent.spawned",
      sessionId,
      subagentId,
      model: `${resolved.model.provider}/${resolved.model.id}`,
      prompt,
    });

    await this.store.appendLog(
      sessionId,
      {
        type: "user",
        text: prompt,
        mentions: [matchedMention],
      },
      subagentId,
    );

    try {
      const summary = await this.runAgentLoop(sessionId, {
        subagentId,
        overrideModel: resolved.model,
        overrideReasoning: resolved.reasoning,
      });
      this.emit({
        type: "subagent.finished",
        sessionId,
        subagentId,
        summary,
      });
      return {
        content: summary || `Subagent (${resolved.model.displayName}) finished with no written output.`,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit({
        type: "subagent.finished",
        sessionId,
        subagentId,
        summary: "",
        error: msg,
      });
      return { content: `Subagent failed: ${msg}`, isError: true };
    } finally {
      this.activeSubagents.get(sessionId)?.delete(subagentId);
    }
  }

  private mergeMentions(text: string, explicit: Mention[]): Mention[] {
    const map = new Map<string, Mention>();
    for (const m of explicit) {
      map.set(m.agent.toLowerCase(), m);
    }
    const regex = /(?:^|\s)@([A-Za-z][A-Za-z0-9._-]*)/g;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const agent = match[1]!;
      if (!map.has(agent.toLowerCase())) {
        map.set(agent.toLowerCase(), { agent });
      }
    }
    return Array.from(map.values());
  }

  async shutdown(): Promise<void> {
    for (const ctrl of this.activeTurns.values()) ctrl.abort();
    this.activeTurns.clear();
    this.shells.killAll();
    this.registry.shutdown();
    await this.watcher.closeAll();
  }
}
