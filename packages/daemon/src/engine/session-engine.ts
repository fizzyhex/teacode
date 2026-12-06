import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseStreamingJson } from "@earendil-works/pi-ai";
import type {
  AgentRole,
  Author,
  BrowserTabInfo,
  ClientCapability,
  CacheStats,
  DaemonEvent,
  FileRef,
  MacroInfo,
  MediaAttachment,
  MediaAttachmentInput,
  MediaKind,
  Mention,
  ModelInfo,
  ModelTransport,
  QueueMode,
  QueuedMessage,
  ReasoningLevel,
  SessionDetail,
  SessionSummary,
  ToolRunInfo,
  TurnInfo,
  UsageLimit,
} from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import {
  getSessionTmpDir,
  resolveCwd,
  resolveSessionSectionFile,
  toDisplayPath,
} from "../storage/paths.ts";
import { SectionWatcher } from "../watcher/section-watcher.ts";
import { isNativeAgentTransport, ModelRegistry } from "../models/registry.ts";
import {
  findCapableModel,
  formatUnsupportedMediaHint,
  modelSupportsMedia,
} from "../models/modalities.ts";
import { isResearcherModelRef, resolveResearcherTarget } from "../models/researcher.ts";
import type { ResearchBackendKind, ToolResultMedia } from "../models/types.ts";
import { buildMessagesFromLog, buildToolDefinitions } from "../context/prompt-builder.ts";
import { MacroRegistry, type MacroDefinition } from "../context/macros.ts";
import { SKILL_INDEX_MACRO_ID, SkillRegistry } from "../context/skills.ts";
import { planCompaction, summarizeEntries } from "../context/compaction.ts";
import {
  browserHelpNote,
  browserUserNavigatedNote,
  delegateHelpNote,
  formatNote,
  interruptedToolsNote,
  sectionEditedNote,
  sectionPinnedNote,
  sectionUnpinnedNote,
  shellCompletedNote,
  tabHelpNote,
  userCheckboxToggledNote,
  userScriptRanNote,
  withFilePaths,
} from "../context/system-prompt.ts";
import { formatSize } from "../tools/file-tools.ts";
import { ShellManager } from "../tools/shell.ts";
import { resolveFilePath } from "../tools/file-tools.ts";
import { executeWebFetch, executeWebSearch } from "../tools/web-tools.ts";
import { executeWriteTool } from "../tools/write.ts";
import {
  ChatQueues,
  queueKey,
  toQueuedMessage,
  type ChatSendPayload,
  type QueuedSend,
} from "./chat-queue.ts";
import { ownerAuthor } from "../auth/principal.ts";

const MAX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024; // 20MB safety cap

export type EventListener = (event: DaemonEvent) => void;

export type UiCommandEvent = Extract<DaemonEvent, { type: "browser.command" | "tab.command" }>;

/**
 * Where UI commands (browser, tabs) run. The server implements this and sends
 * each command to exactly one connected client; the engine never broadcasts them.
 */
export interface UiCommandRouter {
  /** Send `event` to one capable executor. Returns its connection id, or null if none is connected. */
  dispatch(event: UiCommandEvent, capability: ClientCapability): string | null;
}

export interface ChatSendOptions extends ChatSendPayload {
  sessionId: string;
  subagentId?: string;
  /** Only matters while busy or the queue is non-empty/paused. Default "queue". */
  mode?: QueueMode;
  /** Defaults to the owner. */
  author?: Author;
}

export interface ChatSendResult {
  accepted: true;
  queued?: QueuedMessage;
}

interface AgentLoopOptions {
  primaryMention?: Mention;
  subagentId?: string;
  overrideModel?: ModelInfo;
  overrideReasoning?: ReasoningLevel;
  role?: AgentRole;
  researchBackend?: ResearchBackendKind;
}

const QUEUE_ITEM_GONE = "That message has already been sent or removed.";
const NOT_A_SECTION = "That isn't a section of this session.";

function sendPayload(opts: ChatSendPayload): ChatSendPayload {
  const payload: ChatSendPayload = { text: opts.text };
  if (opts.mentions?.length) payload.mentions = opts.mentions;
  if (opts.attachments?.length) payload.attachments = opts.attachments;
  if (opts.files?.length) payload.files = opts.files;
  if (opts.editedFiles?.length) payload.editedFiles = opts.editedFiles;
  if (opts.cwd !== undefined) payload.cwd = opts.cwd;
  return payload;
}

const NO_EXECUTOR: Record<ClientCapability, string> = {
  browser: "Open teacode on your desktop to use the browser.",
  tabs: "Open teacode on your desktop to use tabs.",
};

const MAX_TOOL_ITERATIONS = 16;

export class SessionEngine {
  readonly store: SessionStore;
  readonly registry: ModelRegistry;
  readonly macros: MacroRegistry;
  readonly skills: SkillRegistry;
  readonly shells: ShellManager;
  private readonly watcher: SectionWatcher;
  private readonly listeners = new Set<EventListener>();
  private readonly activeTurns = new Map<string, AbortController>();
  private readonly activeTurnInfo = new Map<string, TurnInfo>();
  private lastKnownUsageLimits: UsageLimit[] = [];
  private readonly activeSubagents = new Map<string, Set<string>>();
  private readonly activeModels = new Map<
    string,
    { model: ModelInfo; reasoning: ReasoningLevel; role?: AgentRole; researchBackend?: ResearchBackendKind }
  >();
  private readonly closedSubagents = new Set<string>();
  /** Media read via `tc read` or `tc browser capture` during a bash tool execution, keyed by parentToolId. */
  private readonly pendingToolMedia = new Map<string, ToolResultMedia[]>();
  /** Pending UI-executed commands (browser & tab), keyed by requestId. */
  private readonly pendingUiCommands = new Map<
    string,
    {
      resolve: (val: { ok: boolean; result?: unknown; error?: string }) => void;
      timer: ReturnType<typeof setTimeout>;
      executorId: string;
    }
  >();
  private uiRouter: UiCommandRouter | null = null;
  /** Waiting messages per session/subagent (see chat-queue.ts). */
  readonly queues: ChatQueues;
  /**
   * Turn keys reserved from the moment a turn is decided until it (and its
   * bookkeeping) finishes. With activeTurns this is what "busy" means; it
   * closes the gap where two sends could both start a loop.
   */
  private readonly busyKeys = new Set<string>();
  private shuttingDown = false;
  /** Debounce timestamps for user-driven browser navigation notes, keyed by tabId. */
  private readonly lastUserNavNoteAt = new Map<string, number>();

  constructor(opts: { store?: SessionStore; registry?: ModelRegistry; macros?: MacroRegistry; skills?: SkillRegistry } = {}) {
    this.store = opts.store ?? new SessionStore();
    this.registry = opts.registry ?? new ModelRegistry();
    // Provider install progress, model-catalog changes and approval prompts.
    this.registry.onEvent((event) => this.emit(event));
    this.macros = opts.macros ?? new MacroRegistry();
    this.skills = opts.skills ?? new SkillRegistry({ chatRoot: this.store.paths.chatRoot });
    this.queues = new ChatQueues(this.store.paths, (sessionId, queue) => {
      this.emit({ type: "queue.updated", sessionId, queue });
    });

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
          this.wakeAgent(sessionId);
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

  /** Where agents call back (`/api/*`) and the bearer token they must send. */
  setDaemonHttpUrl(url: string, token?: string): void {
    this.shells.setDaemonHttpUrl(url, token);
    this.registry.setDaemonHttpUrl(url, token);
  }

  async reportCliToolEvent(opts: {
    sessionId: string;
    subagentId?: string;
    parentToolId?: string;
    tool: string;
    title: string;
    status: "running" | "completed" | "failed";
    path?: string;
    absolutePath?: string;
    existed?: boolean;
    diff?: string;
    addedLines?: number;
    removedLines?: number;
    lineRange?: string;
    detail?: string;
    imagePath?: string;
    mediaPath?: string;
    mediaKind?: MediaKind;
    mimeType?: string;
    sizeBytes?: number;
    output?: string;
  }): Promise<{ info: ToolRunInfo; mediaSupported?: boolean; mediaHint?: string; note?: string }> {
    const id = `tc-${randomUUID().slice(0, 8)}`;
    const tmpDir = getSessionTmpDir(this.store.paths, opts.sessionId, opts.subagentId);
    await mkdir(tmpDir, { recursive: true });
    const logPath = join(tmpDir, `${id}.log`);
    const logDisplayPath = toDisplayPath(this.store.paths, logPath);
    if (opts.output) {
      await writeFile(logPath, opts.output, "utf8").catch(() => {});
    }

    let mediaSupported: boolean | undefined;
    let mediaHint: string | undefined;

    if (
      (opts.tool === "read" || opts.tool === "browser") &&
      opts.status === "completed" &&
      opts.mediaPath &&
      opts.mediaKind
    ) {
      const turnKey = opts.subagentId ? `${opts.sessionId}:${opts.subagentId}` : opts.sessionId;
      const activeModel = this.activeModels.get(turnKey)?.model;
      if (activeModel && !modelSupportsMedia(activeModel, opts.mediaKind)) {
        mediaSupported = false;
        const capableModel = findCapableModel(this.registry.list(), opts.mediaKind, activeModel);
        mediaHint = formatUnsupportedMediaHint({
          path: opts.path ?? opts.mediaPath,
          kind: opts.mediaKind,
          mimeType: opts.mimeType ?? "application/octet-stream",
          sizeBytes: opts.sizeBytes ?? 0,
          currentModel: activeModel,
          capableModel,
        });
      } else {
        mediaSupported = true;
        if (opts.parentToolId) {
          const list = this.pendingToolMedia.get(opts.parentToolId) ?? [];
          list.push({
            kind: opts.mediaKind,
            path: opts.mediaPath,
            mimeType: opts.mimeType ?? "application/octet-stream",
          });
          this.pendingToolMedia.set(opts.parentToolId, list);
        }
      }
    }

    const now = new Date().toISOString();
    const info: ToolRunInfo = {
      id,
      sessionId: opts.sessionId,
      tool: opts.tool,
      title: opts.title,
      status: opts.status,
      command: opts.path,
      logPath: logDisplayPath,
      imagePath: opts.imagePath,
      mediaPath: opts.mediaPath,
      mediaKind: opts.mediaKind,
      parentToolId: opts.parentToolId,
      path: opts.path,
      diff: opts.diff,
      addedLines: opts.addedLines,
      removedLines: opts.removedLines,
      lineRange: opts.lineRange,
      detail: opts.detail,
      exitCode: opts.status === "failed" ? 1 : 0,
      startedAt: now,
      finishedAt: now,
    };

    await this.store.appendLog(opts.sessionId, { type: "tool_state", tool: info }, opts.subagentId);
    this.emit({ type: "tool.finished", sessionId: opts.sessionId, tool: info, subagentId: opts.subagentId });
    let note: string | undefined;
    if (
      opts.status === "completed" &&
      (opts.tool === "edit" || (opts.tool === "write" && opts.existed))
    ) {
      const targetPath = opts.absolutePath ?? (opts.path ? resolveFilePath(opts.path) : undefined);
      if (targetPath) {
        const claimed = await this.store.claimResponseEditTip(
          opts.sessionId,
          targetPath,
          opts.subagentId,
        );
        if (claimed) note = claimed;
      }
    }

    return { info, mediaSupported, mediaHint, note };
  }

  async notifyAgent(opts: {
    sessionId: string;
    message: string;
    subagentId?: string;
    parentToolId?: string;
  }): Promise<void> {
    const preview = opts.message.split(/\r?\n/)[0]?.trim().slice(0, 80) || "Agent notification";
    await this.reportCliToolEvent({
      sessionId: opts.sessionId,
      subagentId: opts.subagentId,
      parentToolId: opts.parentToolId,
      tool: "notify",
      title: preview,
      status: "completed",
      detail: preview,
      output: opts.message,
    });
    await this.injectNote(opts.sessionId, formatNote(opts.message), opts.subagentId);
    this.wakeAgent(opts.sessionId, opts.subagentId);
  }

  async sendUserMessage(opts: {
    sessionId: string;
    content: string;
    subagentId?: string;
    parentToolId?: string;
  }): Promise<{ toolResultText: string; displayPath: string }> {
    const meta = await this.store.loadMeta(opts.sessionId);
    const agentId = meta?.activeAgents[0]?.agent ?? "Agent";
    const res = await executeWriteTool({
      store: this.store,
      sessionId: opts.sessionId,
      content: opts.content,
      agentId,
      subagentId: opts.subagentId,
    });
    this.emit({ type: "section.updated", sessionId: opts.sessionId, section: res.section });
    const preview = opts.content.split(/\r?\n/)[0]?.trim().slice(0, 80) || "Message sent to user";
    await this.reportCliToolEvent({
      sessionId: opts.sessionId,
      subagentId: opts.subagentId,
      parentToolId: opts.parentToolId,
      tool: "user_send",
      title: preview,
      status: "completed",
      path: res.section.displayPath,
      detail: `${opts.content.length} chars`,
      output: opts.content,
    });
    return { toolResultText: res.toolResultText, displayPath: res.section.displayPath };
  }

  async isResearcherTurn(sessionId: string, subagentId?: string): Promise<boolean> {
    const key = subagentId ? `${sessionId}:${subagentId}` : sessionId;
    if (this.activeModels.get(key)?.role === "researcher") {
      return true;
    }
    if (subagentId) {
      const subMeta = await this.store.loadSubagentMeta(sessionId, subagentId);
      if (subMeta?.role === "researcher") return true;
    }
    return false;
  }

  async runWebSearch(opts: {
    sessionId: string;
    query: string;
    limit?: number;
    subagentId?: string;
    parentToolId?: string;
  }): Promise<{ output: string; backend?: string; isError?: boolean; statusCode?: number }> {
    const allowed = await this.isResearcherTurn(opts.sessionId, opts.subagentId);
    if (!allowed) {
      return {
        output:
          "web_search is only available to researcher agents. Spawn one with `tc delegate --type researcher <prompt>`.",
        isError: true,
        statusCode: 403,
      };
    }

    const title = opts.query.trim().slice(0, 80) || "web_search";
    try {
      const res = await executeWebSearch({ query: opts.query, limit: opts.limit });
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "web_search",
        title,
        status: "completed",
        detail: res.backend,
        output: res.output,
      });
      return { output: res.output, backend: res.backend };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "web_search",
        title,
        status: "failed",
        detail: msg,
        output: msg,
      });
      return { output: msg, isError: true };
    }
  }

  async runWebFetch(opts: {
    sessionId: string;
    url: string;
    focus?: string;
    subagentId?: string;
    parentToolId?: string;
  }): Promise<{ output: string; backend?: string; isError?: boolean; statusCode?: number }> {
    const allowed = await this.isResearcherTurn(opts.sessionId, opts.subagentId);
    if (!allowed) {
      return {
        output:
          "web_fetch is only available to researcher agents. Spawn one with `tc delegate --type researcher <prompt>`.",
        isError: true,
        statusCode: 403,
      };
    }

    let title = opts.url.trim();
    try {
      const u = new URL(opts.url.trim());
      title = `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 80);
    } catch {
      title = opts.url.trim().slice(0, 80) || "web_fetch";
    }

    try {
      const res = await executeWebFetch({ url: opts.url, focus: opts.focus });
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "web_fetch",
        title,
        path: res.url,
        status: "completed",
        detail: opts.focus ? `${res.backend} (${opts.focus})` : res.backend,
        output: res.output,
      });
      return { output: res.output, backend: res.backend };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "web_fetch",
        title,
        path: opts.url,
        status: "failed",
        detail: msg,
        output: msg,
      });
      return { output: msg, isError: true };
    }
  }

  async runBashFromMcp(opts: {
    sessionId: string;
    command: string;
    yieldSeconds: number;
    title: string;
    subagentId?: string;
    agentRole?: AgentRole;
  }): Promise<{
    outputForAgent: string;
    isError: boolean;
    media?: Array<{ kind: MediaKind; mimeType: string; base64: string; uri: string }>;
  }> {
    const meta = await this.store.loadMeta(opts.sessionId);
    const isResearcher =
      opts.agentRole === "researcher" || (await this.isResearcherTurn(opts.sessionId, opts.subagentId));
    const res = await this.shells.runShell({
      sessionId: opts.sessionId,
      command: opts.command,
      yieldSeconds: Number.isFinite(opts.yieldSeconds) ? opts.yieldSeconds : 10,
      title: opts.title || "Run bash command",
      cwd: meta?.cwd,
      subagentId: opts.subagentId,
      agentRole: isResearcher ? "researcher" : "default",
    });

    const collected = this.pendingToolMedia.get(res.tool.id);
    this.pendingToolMedia.delete(res.tool.id);
    let encodedMedia:
      | Array<{ kind: MediaKind; mimeType: string; base64: string; uri: string }>
      | undefined;
    if (collected && collected.length > 0) {
      encodedMedia = [];
      for (const item of collected) {
        try {
          const buf = await readFile(item.path);
          if (buf.length > 0 && buf.length <= MAX_INLINE_MEDIA_BYTES) {
            encodedMedia.push({
              kind: item.kind,
              mimeType: item.mimeType,
              base64: buf.toString("base64"),
              uri: pathToFileURL(item.path).href,
            });
          }
        } catch {
          // Ignore unreadable media files
        }
      }
      if (encodedMedia.length === 0) encodedMedia = undefined;
    }

    return {
      outputForAgent: res.outputForAgent,
      isError: res.tool.status === "failed",
      media: encodedMedia,
    };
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
    const detail = await this.store.getSessionDetail(
      id,
      this.shells.getRunningCount(id),
      this.activeSubagents.get(id)?.size ?? 0,
      this.activeTurns.has(id),
      (shellId) => this.shells.isRunning(shellId),
    );
    if (!detail) return null;
    await this.queues.ensureLoaded(id);
    detail.queues = this.queues.states(id);
    const activeTurn = this.activeTurnInfo.get(id);
    if (activeTurn && !detail.turns.some((t) => t.id === activeTurn.id)) {
      detail.turns.push({ ...activeTurn });
    }
    for (const sub of detail.subagents) {
      const subTurn = this.activeTurnInfo.get(`${id}:${sub.id}`);
      if (subTurn && !sub.turns.some((t) => t.id === subTurn.id)) {
        sub.turns.push({ ...subTurn });
      }
    }
    return detail;
  }

  async deleteSession(id: string): Promise<void> {
    this.queues.dropSession(id);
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
    const sectionFile = resolveSessionSectionFile(this.store.paths, sessionId, sectionPath);
    if (!sectionFile) throw new Error(NOT_A_SECTION);
    const displayPath = toDisplayPath(this.store.paths, sectionFile);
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
    // Only this session's own section files, for owners too: never an arbitrary file.
    const sectionFile = resolveSessionSectionFile(this.store.paths, sessionId, sectionPath);
    if (!sectionFile) throw new Error(NOT_A_SECTION);
    const result = await this.store.toggleCheckbox(sectionFile, line, checked);
    if (!result) return false;
    const displayPath = toDisplayPath(this.store.paths, sectionFile);
    await this.injectNote(
      sessionId,
      userCheckboxToggledNote(displayPath, result.itemText, checked),
    );
    return true;
  }

  private resolveScriptPath(scriptPath: string): string {
    let resolvedScript = scriptPath.trim();
    if (/^file:\/\//i.test(resolvedScript)) {
      try {
        resolvedScript = fileURLToPath(resolvedScript);
      } catch {
        // Keep raw path if URL parsing fails
      }
    } else if (/^\/[a-zA-Z]:[\\/]/.test(resolvedScript)) {
      resolvedScript = resolvedScript.slice(1);
    }
    return resolvedScript;
  }

  private resolveScriptCommand(scriptPath: string, args: string[]): { cmd: string; argv: string[] } {
    const ext = extname(scriptPath).toLowerCase();
    switch (ext) {
      case ".py":
        return { cmd: process.platform === "win32" ? "python" : "python3", argv: [scriptPath, ...args] };
      case ".js":
      case ".mjs":
      case ".cjs":
      case ".ts":
        return { cmd: "bun", argv: [scriptPath, ...args] };
      case ".ps1":
        return {
          cmd: "powershell",
          argv: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...args],
        };
      case ".cmd":
      case ".bat":
        return { cmd: "cmd", argv: ["/c", scriptPath, ...args] };
      case ".rb":
        return { cmd: "ruby", argv: [scriptPath, ...args] };
      case ".pl":
        return { cmd: "perl", argv: [scriptPath, ...args] };
      default:
        return { cmd: "bash", argv: [scriptPath, ...args] };
    }
  }

  private formatScriptDisplay(scriptPath: string, args: string[]): string {
    const quote = (s: string) =>
      /[\s"'\\$`]/.test(s) ? `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : s;
    return [scriptPath, ...args.map(quote)].join(" ");
  }

  async runScriptAction(
    sessionId: string,
    scriptPath: string,
    opts?: { args?: string[]; inline?: boolean; recordNote?: boolean },
  ): Promise<{ ok: boolean; exitCode: number | null; stdout?: string; stderr?: string; durationMs?: number }> {
    const resolvedScript = this.resolveScriptPath(scriptPath);
    const args = opts?.args ?? [];
    const meta = await this.store.loadMeta(sessionId);
    const cwd = meta?.cwd || undefined;

    if (opts?.inline || args.length > 0) {
      const { cmd, argv } = this.resolveScriptCommand(resolvedScript, args);
      const started = Date.now();
      const result = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>(
        (resolve) => {
          const child = spawn(cmd, argv, {
            cwd,
            stdio: ["ignore", "pipe", "pipe"],
            windowsHide: true,
          });
          let stdout = "";
          let stderr = "";
          const cap = 4096;
          child.stdout?.on("data", (chunk: Buffer) => {
            if (stdout.length < cap) stdout += chunk.toString("utf8").slice(0, cap - stdout.length);
          });
          child.stderr?.on("data", (chunk: Buffer) => {
            if (stderr.length < cap) stderr += chunk.toString("utf8").slice(0, cap - stderr.length);
          });
          const timer = setTimeout(() => {
            child.kill();
            resolve({ exitCode: null, stdout, stderr: stderr || "Script timed out after 15s" });
          }, 15_000);
          child.on("error", (err) => {
            clearTimeout(timer);
            resolve({ exitCode: -1, stdout, stderr: err.message });
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ exitCode: code, stdout, stderr });
          });
        },
      );
      const durationMs = Date.now() - started;
      if (opts?.recordNote) {
        const display = this.formatScriptDisplay(resolvedScript, args);
        await this.injectNote(
          sessionId,
          userScriptRanNote(
            display,
            result.exitCode,
            result.exitCode !== 0 ? result.stderr.slice(0, 400) : undefined,
          ),
        );
      }
      return {
        ok: result.exitCode === 0,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs,
      };
    }

    const { cmd, argv } = this.resolveScriptCommand(resolvedScript, []);
    const shellCmd = `${cmd} ${argv.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(" ")}`;
    await this.shells.runShell({
      sessionId,
      command: shellCmd,
      yieldSeconds: 0,
      title: `Run ${resolvedScript}`,
      cwd,
    });
    return { ok: true, exitCode: 0 };
  }

  async recordScriptNoteAction(
    sessionId: string,
    scriptPath: string,
    args: string[],
    exitCode: number | null,
    stderr?: string,
  ): Promise<void> {
    const resolvedScript = this.resolveScriptPath(scriptPath);
    const display = this.formatScriptDisplay(resolvedScript, args);
    await this.injectNote(
      sessionId,
      userScriptRanNote(display, exitCode, exitCode !== 0 ? stderr?.slice(0, 400) : undefined),
    );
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

  private formatAttachmentsSection(attachments: MediaAttachment[]): string {
    if (attachments.length === 0) return "";
    const lines = attachments.map(
      (a) => `- ${a.name} (${a.mimeType}, ${formatSize(a.sizeBytes)}): ${a.path}`,
    );
    return `<attachments>\n${lines.join("\n")}\nUse \`tc read <path>\` to inspect attached media.\n</attachments>`;
  }

  // -------------------------------------------------------------------------
  // Sending, queueing and steering
  // -------------------------------------------------------------------------

  /**
   * Send a user message and wait for the turn it starts (if any) to finish.
   * While a turn is running, or messages are waiting, it is queued instead.
   */
  async sendMessage(opts: ChatSendOptions): Promise<ChatSendResult> {
    const { result, done } = await this.submitChat(opts);
    await done;
    return result;
  }

  /**
   * Decide what a `chat.send` does: run now when idle with an empty, unpaused
   * queue; otherwise steer into the running turn (where the transport can) or
   * queue. Returns once decided; `done` settles when the turn it started ends.
   */
  async submitChat(opts: ChatSendOptions): Promise<{ result: ChatSendResult; done: Promise<void> }> {
    const { sessionId, subagentId } = opts;
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    await this.queues.ensureLoaded(sessionId);
    const author = opts.author ?? ownerAuthor();
    const payload = sendPayload(opts);
    const key = queueKey(sessionId, subagentId);

    // Synchronous from here until the turn is reserved or the message queued,
    // so two sends can never both start a loop. A new message lifts a pause.
    this.queues.setPaused(sessionId, subagentId, false);
    if (!this.isBusy(key) && this.queues.size(sessionId, subagentId) === 0) {
      const done = this.holdTurn(sessionId, subagentId, () =>
        this.runUserMessages(sessionId, subagentId, [{ author, payload }]),
      );
      return { result: { accepted: true }, done };
    }

    const mode = opts.mode ?? "queue";
    if (mode === "steer" && (await this.tryNativeSteer(sessionId, subagentId, author, payload))) {
      return { result: { accepted: true }, done: Promise.resolve() };
    }
    const item = this.queues.enqueue(sessionId, subagentId, mode, author, payload);
    // Idle behind a paused queue: sending resumes it, oldest first.
    void this.drainQueue(sessionId, subagentId);
    return { result: { accepted: true, queued: toQueuedMessage(item) }, done: Promise.resolve() };
  }

  /** chat.stop: abort the turn and hold back anything still waiting. */
  stopChat(sessionId: string, subagentId?: string): boolean {
    if (this.queues.size(sessionId, subagentId) > 0) this.queues.setPaused(sessionId, subagentId, true);
    return this.stopSession(sessionId, subagentId);
  }

  async resumeQueue(sessionId: string, subagentId?: string): Promise<{ ok: true }> {
    await this.queues.ensureLoaded(sessionId);
    this.queues.setPaused(sessionId, subagentId, false);
    void this.drainQueue(sessionId, subagentId);
    return { ok: true };
  }

  /** Drop everything a (former) guest queued in this session. */
  async removeQueuedFromAuthor(sessionId: string, authorId: string): Promise<number> {
    await this.queues.ensureLoaded(sessionId);
    return this.queues.removeByAuthor(sessionId, authorId);
  }

  async getQueuedItem(sessionId: string, subagentId: string | undefined, itemId: string): Promise<QueuedSend | undefined> {
    await this.queues.ensureLoaded(sessionId);
    return this.queues.get(sessionId, subagentId, itemId);
  }

  async updateQueueItem(opts: {
    sessionId: string;
    subagentId?: string;
    itemId: string;
    text?: string;
    mode?: QueueMode;
  }): Promise<QueuedMessage> {
    await this.queues.ensureLoaded(opts.sessionId);
    const item = this.queues.update(opts.sessionId, opts.subagentId, opts.itemId, {
      text: opts.text,
      mode: opts.mode,
    });
    if (!item) throw new Error(QUEUE_ITEM_GONE);
    return toQueuedMessage(item);
  }

  async removeQueueItem(opts: { sessionId: string; subagentId?: string; itemId: string }): Promise<{ ok: true }> {
    await this.queues.ensureLoaded(opts.sessionId);
    if (!this.queues.remove(opts.sessionId, opts.subagentId, opts.itemId)) throw new Error(QUEUE_ITEM_GONE);
    return { ok: true };
  }

  async moveQueueItem(opts: {
    sessionId: string;
    subagentId?: string;
    itemId: string;
    index: number;
  }): Promise<{ ok: true }> {
    await this.queues.ensureLoaded(opts.sessionId);
    if (!this.queues.move(opts.sessionId, opts.subagentId, opts.itemId, opts.index)) {
      throw new Error(QUEUE_ITEM_GONE);
    }
    return { ok: true };
  }

  private isBusy(key: string): boolean {
    return this.busyKeys.has(key) || this.activeTurns.has(key);
  }

  /**
   * Reserve the turn key for `fn` (call only after checking `isBusy`, with no
   * await in between). When `fn` settles the key is released and the queue drains.
   */
  private holdTurn<T>(sessionId: string, subagentId: string | undefined, fn: () => Promise<T>): Promise<T> {
    const key = queueKey(sessionId, subagentId);
    this.busyKeys.add(key);
    return (async () => {
      try {
        return await fn();
      } finally {
        this.busyKeys.delete(key);
        void this.drainQueue(sessionId, subagentId);
      }
    })();
  }

  /** Let an idle agent react to something new in its log (a note, a finished job). */
  private wakeAgent(sessionId: string, subagentId?: string): void {
    if (this.isBusy(queueKey(sessionId, subagentId))) return;
    void this.holdTurn(sessionId, subagentId, () => this.runAgentLoop(sessionId, { subagentId })).catch(() => {});
  }

  /** Run what's next in the queue if the key is idle and the queue isn't paused. */
  private async drainQueue(sessionId: string, subagentId?: string): Promise<void> {
    if (this.shuttingDown || this.isBusy(queueKey(sessionId, subagentId))) return;
    const next = this.queues.takeNext(sessionId, subagentId);
    if (next.length === 0) return;
    await this.holdTurn(sessionId, subagentId, () => this.runUserMessages(sessionId, subagentId, next)).catch(
      () => {},
    );
  }

  /** Move waiting steer items into the log of the running turn, as steered user messages. */
  private async deliverSteers(sessionId: string, subagentId?: string): Promise<void> {
    if (this.queues.isPaused(sessionId, subagentId)) return;
    for (const item of this.queues.takeSteers(sessionId, subagentId)) {
      try {
        await this.prepareUserMessage(sessionId, subagentId, item.payload, item.author, true);
      } catch (err) {
        console.warn(`[teacode-daemon] could not deliver a steered message: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * Vendor agents run a whole turn in one long step, so the loop never reaches
   * its next iteration mid-turn. Where the transport takes input mid-turn
   * (Codex `turn/steer`), deliver there; otherwise the caller queues it.
   */
  private async tryNativeSteer(
    sessionId: string,
    subagentId: string | undefined,
    author: Author,
    payload: ChatSendPayload,
  ): Promise<boolean> {
    const key = queueKey(sessionId, subagentId);
    const active = this.activeModels.get(key);
    if (!active || !this.activeTurns.has(key) || !isNativeAgentTransport(active.model.transport)) return false;
    // Attachments and edit notes need the full send path; they wait for the next turn.
    if (payload.attachments?.length || payload.editedFiles?.length) return false;
    const text = withFilePaths(payload.text, payload.files ?? []);
    const delivered = await this.registry
      .steer(active.model, { sessionKey: key, role: active.role, text })
      .catch(() => false);
    if (!delivered) return false;
    await this.prepareUserMessage(sessionId, subagentId, payload, author, true);
    return true;
  }

  /** Append each message to the log, then run one turn for them all. */
  private async runUserMessages(
    sessionId: string,
    subagentId: string | undefined,
    items: Array<{ author: Author; payload: ChatSendPayload }>,
  ): Promise<void> {
    let runOpts: AgentLoopOptions | null = null;
    for (const item of items) {
      runOpts = await this.prepareUserMessage(sessionId, subagentId, item.payload, item.author, false);
    }
    if (!runOpts) return;
    if (!subagentId) {
      await this.runAgentLoop(sessionId, runOpts);
      return;
    }
    const subMeta = await this.store.loadSubagentMeta(sessionId, subagentId);
    if (subMeta) {
      subMeta.status = "running";
      subMeta.finishedAt = undefined;
      await this.store.saveSubagentMeta(subMeta);
    }
    await this.runAgentLoop(sessionId, runOpts);
    if (subMeta) {
      const latest = await this.store.loadSubagentMeta(sessionId, subagentId);
      if (latest && latest.status === "running") {
        latest.status = "completed";
        latest.finishedAt = new Date().toISOString();
        await this.store.saveSubagentMeta(latest);
      }
    }
  }

  /**
   * Record a user message: notes for edited files, attachments, macros, the
   * log entry and the `user.message` event. Returns how to run a turn for it.
   */
  private async prepareUserMessage(
    sessionId: string,
    subagentId: string | undefined,
    opts: ChatSendPayload,
    author: Author,
    steered: boolean,
  ): Promise<AgentLoopOptions> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    this.watcher.watchSession(sessionId);
    await this.registry.detect();
    const steeredFlag = steered ? true : undefined;

    // `@plan.md` names a file, not an agent: the agent reads its path.
    const files = opts.files && opts.files.length > 0 ? opts.files : undefined;
    const textForAgent = withFilePaths(opts.text, files ?? []);
    for (const edited of opts.editedFiles ?? []) {
      await this.injectNote(sessionId, sectionEditedNote(edited), subagentId);
    }

    const savedAttachments: MediaAttachment[] = [];
    if (opts.attachments && opts.attachments.length > 0) {
      for (const att of opts.attachments) {
        savedAttachments.push(await this.store.saveMediaAttachment(sessionId, att, subagentId));
      }
    }
    const attachmentsBlock = this.formatAttachmentsSection(savedAttachments);

    if (subagentId) {
      const subMeta = await this.store.loadSubagentMeta(sessionId, subagentId);
      const mergedMentions = this.mergeMentions(textForAgent, opts.mentions ?? []);
      const resolvedSub =
        (mergedMentions[0] ? this.registry.resolveMention(mergedMentions[0]) : null) ??
        (subMeta
          ? subMeta.role === "researcher"
            ? resolveResearcherTarget({
                detected: this.registry.list(),
                parentModel: this.activeModels.get(sessionId)?.model,
                requestedModel: subMeta.model,
                requestedEffort: subMeta.effort,
              })
            : this.resolveDelegateTarget(sessionId, subMeta.model, subMeta.effort)
          : null);
      const subUnavailable = resolvedSub ? this.registry.unavailableReason(resolvedSub.model) : null;
      if (subUnavailable) throw new Error(subUnavailable);
      let agentText = this.formatAgentFacingText(textForAgent, opts.mentions ?? [], mergedMentions);
      if (attachmentsBlock) {
        agentText = agentText ? `${agentText}\n\n${attachmentsBlock}` : attachmentsBlock;
      }
      const macroApplied = await this.applyMacros(
        sessionId,
        opts.text,
        agentText,
        resolvedSub?.model.transport,
        subagentId,
        meta.cwd,
      );
      agentText = macroApplied.agentText;
      const userEntry = await this.store.appendLog(
        sessionId,
        {
          type: "user",
          text: opts.text,
          agentText,
          mentions: mergedMentions,
          attachments: savedAttachments.length > 0 ? savedAttachments : undefined,
          files,
          injectedMacros: macroApplied.injectedMacros,
          sender: "user",
          author,
          steered: steeredFlag,
        },
        subagentId,
      );

      this.emit({
        type: "user.message",
        sessionId,
        subagentId,
        message: {
          id: userEntry.id,
          text: opts.text,
          mentions: mergedMentions,
          attachments: savedAttachments.length > 0 ? savedAttachments : undefined,
          files,
          timestamp: userEntry.timestamp,
          sender: "user",
          author,
          steered: steeredFlag,
        },
      });

      const subRole: AgentRole =
        subMeta?.role === "researcher" || resolvedSub?.model.role === "researcher"
          ? "researcher"
          : "default";

      return {
        subagentId,
        overrideModel: resolvedSub?.model,
        overrideReasoning: resolvedSub?.reasoning,
        role: subRole,
        researchBackend:
          resolvedSub && "backend" in resolvedSub
            ? (resolvedSub.backend as ResearchBackendKind)
            : undefined,
      };
    }

    if (opts.cwd !== undefined) {
      const trimmed = opts.cwd?.trim();
      meta.cwd = trimmed ? trimmed : undefined;
    }
    if (meta.title === "New Session" && opts.text.trim().length > 0) {
      meta.title = opts.text.trim().slice(0, 60);
    }

    // Merge explicit mentions + any `@Word` mentions in the text
    const mergedMentions = this.mergeMentions(textForAgent, opts.mentions ?? []);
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

    let agentText = this.formatAgentFacingText(textForAgent, opts.mentions ?? [], mergedMentions);
    if (attachmentsBlock) {
      agentText = agentText ? `${agentText}\n\n${attachmentsBlock}` : attachmentsBlock;
    }
    if (!meta.delegateTipSent && agentText.includes("<AGENT ")) {
      meta.delegateTipSent = true;
      agentText = `${agentText}\n\n${delegateHelpNote()}`;
    }

    // Inline tab/browser CLI help on first linked Tab ID (and surface linked browser URL/title)
    const linkedTabs = extractLinkedTabIds(opts.text);
    if (linkedTabs.length > 0) {
      if (!meta.tabTipSent) {
        meta.tabTipSent = true;
        agentText = `${agentText}\n\n${tabHelpNote()}`;
      }
      const linkedBrowsers = linkedTabs.filter((t) => t.kind === "browser");
      if (linkedBrowsers.length > 0) {
        const known = meta.browsers ?? [];
        const contextLines = linkedBrowsers.map((t) => {
          const info = known.find((b) => b.tabId === t.tabId || b.id === t.targetId);
          return info
            ? `Linked browser tab ${t.tabId}: "${info.title || "Browser"}" (${info.url || "about:blank"})`
            : `Linked browser tab ${t.tabId}`;
        });
        const contextBlock = contextLines.join("\n");
        if (!meta.browserTipSent) {
          meta.browserTipSent = true;
          agentText = `${agentText}\n\n${browserHelpNote(contextBlock)}`;
        } else {
          agentText = `${agentText}\n\n${formatNote(contextBlock)}`;
        }
      }
    }

    const primaryMention = mergedMentions[0] ?? meta.activeAgents[0];
    const resolvedPrimary = primaryMention
      ? this.registry.resolveMention(primaryMention)
      : this.registry.resolveMention();
    const unavailable = resolvedPrimary ? this.registry.unavailableReason(resolvedPrimary.model) : null;
    if (unavailable) throw new Error(unavailable);
    const macroApplied = await this.applyMacros(
      sessionId,
      opts.text,
      agentText,
      resolvedPrimary?.model.transport,
      undefined,
      meta.cwd,
    );
    agentText = macroApplied.agentText;

    await this.store.saveMeta(meta);
    const userEntry = await this.store.appendLog(sessionId, {
      type: "user",
      text: opts.text,
      agentText,
      mentions: mergedMentions,
      attachments: savedAttachments.length > 0 ? savedAttachments : undefined,
      files,
      injectedMacros: macroApplied.injectedMacros,
      sender: "user",
      author,
      steered: steeredFlag,
    });

    this.emit({
      type: "user.message",
      sessionId,
      message: {
        id: userEntry.id,
        text: opts.text,
        mentions: mergedMentions,
        attachments: savedAttachments.length > 0 ? savedAttachments : undefined,
        files,
        timestamp: userEntry.timestamp,
        sender: "user",
        author,
        steered: steeredFlag,
      },
    });

    this.emit({
      type: "session.updated",
      session: this.store.toSummary(
        meta,
        this.shells.getRunningCount(sessionId),
        this.activeSubagents.get(sessionId)?.size ?? 0,
        this.isBusy(sessionId),
      ),
    });

    return { primaryMention };
  }

  async listMacros(opts: { sessionId?: string; cwd?: string } = {}): Promise<MacroInfo[]> {
    let cwd = opts.cwd;
    if (!cwd && opts.sessionId) {
      const meta = await this.store.loadMeta(opts.sessionId);
      cwd = meta?.cwd;
    }
    const resolved = cwd ? resolveCwd(cwd) : undefined;
    const builtIns = this.macros.list();
    const skillMacros = await this.skills.listAsMacros(resolved);
    return [...builtIns, ...skillMacros];
  }

  async setSkillEnabled(opts: {
    skillId: string;
    enabled: boolean;
    sessionId?: string;
    cwd?: string;
  }): Promise<MacroInfo[]> {
    await this.skills.setEnabled(opts.skillId, opts.enabled);
    return this.listMacros({ sessionId: opts.sessionId, cwd: opts.cwd });
  }

  private async applyMacros(
    sessionId: string,
    rawText: string,
    agentText: string,
    transport?: ModelTransport,
    subagentId?: string,
    cwd?: string,
  ): Promise<{ agentText: string; injectedMacros?: string[] }> {
    const resolvedCwd = cwd ? resolveCwd(cwd) : undefined;
    const discoveredSkills = await this.skills.discover(resolvedCwd);
    const skillMacroDefs: MacroDefinition[] = discoveredSkills.map((skill) => ({
      id: skill.id,
      name: skill.id,
      aliases: [],
      description: skill.description,
      scope: "once-per-compaction",
      resolve: () => this.skills.formatSkillNote(skill),
    }));

    const alreadyInjected = await this.store.getInjectedMacrosSinceCompaction(sessionId, subagentId);
    const matchedMacros = this.macros.extractMacros(rawText, skillMacroDefs);

    let nextText =
      matchedMacros.length > 0 ? this.macros.stripMacroPrefixes(agentText, skillMacroDefs) : agentText;

    const notes: string[] = [];
    const newlyInjectedIds: string[] = [];

    if (matchedMacros.length > 0) {
      const resolved = await this.macros.resolveNotes(
        rawText,
        alreadyInjected,
        { sessionId, subagentId, transport },
        skillMacroDefs,
      );
      notes.push(...resolved.notes);
      newlyInjectedIds.push(...resolved.newlyInjectedIds);
    }

    // Context-efficient autonomous discovery: for main sessions, inject a compact
    // name + 1-line description index of enabled skills once per compaction.
    if (!subagentId && !alreadyInjected.has(SKILL_INDEX_MACRO_ID)) {
      const injectedNow = new Set(newlyInjectedIds);
      const enabledSkills = discoveredSkills.filter(
        (s) => s.enabled && !injectedNow.has(s.id) && !alreadyInjected.has(s.id),
      );
      const indexNote = this.skills.formatSkillIndexNote(enabledSkills);
      if (indexNote) {
        notes.push(indexNote);
        newlyInjectedIds.push(SKILL_INDEX_MACRO_ID);
      }
    }

    for (const note of notes) {
      nextText = nextText ? `${nextText}\n\n${note}` : note;
    }
    return {
      agentText: nextText,
      injectedMacros: newlyInjectedIds.length > 0 ? newlyInjectedIds : undefined,
    };
  }

  /**
   * Expands inline `@Agent` mentions into explicit `<AGENT model=..., effort=...>` tags
   * for the agent-facing prompt, while stripping a leading `@Agent` addressee prefix.
   */
  formatAgentFacingText(rawText: string, explicitMentions: Mention[], mergedMentions: Mention[]): string {
    const byAlias = new Map<string, Mention>();
    for (const m of [...mergedMentions, ...explicitMentions]) {
      byAlias.set(m.agent.toLowerCase(), m);
    }

    // Queue of explicit mentions in order (supports multiple mentions of the same alias with different picks)
    const mentionQueue = [...explicitMentions];
    const consumeMention = (alias: string): Mention | undefined => {
      const idx = mentionQueue.findIndex((m) => m.agent.toLowerCase() === alias.toLowerCase());
      if (idx !== -1) {
        return mentionQueue.splice(idx, 1)[0];
      }
      return byAlias.get(alias.toLowerCase());
    };

    const resolveTag = (alias: string, m: Mention | undefined): string | null => {
      const target = m ?? byAlias.get(alias.toLowerCase());
      if (!target) return null;
      const resolved = this.registry.resolveMention(target);
      const modelId = resolved?.model.id ?? target.model ?? target.agent;
      const effort = resolved?.reasoning ?? target.reasoning ?? "medium";
      return `<AGENT model=${modelId}, effort=${effort}>`;
    };

    let text = rawText;
    // Strip a leading `@Agent` (including `@Gemini Researcher` or `@Agent #N`) addressee prefix if followed by content
    const leading = /^\s*@([A-Za-z][A-Za-z0-9._-]*(?:\s+Researcher)?)(?:\s+#\d+)?(?:\s+([\s\S]+))$/i.exec(text);
    if (leading) {
      const leadAlias = leading[1]!;
      if (byAlias.has(leadAlias.toLowerCase())) {
        consumeMention(leadAlias);
        text = leading[2]!;
      }
    }

    // Expand remaining `@Agent` (including `@Gemini Researcher`, `@Agent #1`, `@Agent #2`) mentions into `<AGENT model=..., effort=...>`
    return text.replace(
      /(^|[\s(])@([A-Za-z][A-Za-z0-9._-]*(?:\s+Researcher)?)(?:\s+#\d+)?/gi,
      (full, prefix: string, alias: string) => {
        if (!byAlias.has(alias.toLowerCase())) return full;
        const consumed = consumeMention(alias);
        const tag = resolveTag(alias, consumed);
        return tag ? `${prefix}${tag}` : full;
      },
    );
  }

  stopSession(sessionId: string, subagentId?: string): boolean {
    const key = subagentId ? `${sessionId}:${subagentId}` : sessionId;
    const ctrl = this.activeTurns.get(key);
    this.registry.permissions.cancelSession(sessionId, subagentId);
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

  private async runAgentLoop(sessionId: string, opts: AgentLoopOptions = {}): Promise<string> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);

    await this.registry.detect();
    const turnKey = opts.subagentId ? `${sessionId}:${opts.subagentId}` : sessionId;
    const previousActive = this.activeModels.get(sessionId)?.model;

    let resolved = opts.overrideModel
      ? {
          model: opts.overrideModel,
          reasoning: opts.overrideReasoning ?? opts.overrideModel.defaultReasoning,
        }
      : this.registry.resolveMention(opts.primaryMention ?? meta.activeAgents[0]);

    let effectiveRole: AgentRole = opts.role ?? "default";
    let effectiveResearchBackend: ResearchBackendKind | undefined = opts.researchBackend;

    if (resolved && (resolved.model.role === "researcher" || effectiveRole === "researcher")) {
      effectiveRole = "researcher";
      if (resolved.model.role === "researcher" || !effectiveResearchBackend) {
        const resResearcher = resolveResearcherTarget({
          detected: this.registry.list(),
          parentModel: previousActive,
          requestedModel: resolved.model.id,
          requestedEffort: opts.overrideReasoning ?? opts.primaryMention?.reasoning,
        });
        if (resResearcher) {
          resolved = { model: resResearcher.model, reasoning: resResearcher.reasoning };
          effectiveResearchBackend = resResearcher.backend;
        }
      }
    }

    if (!resolved) {
      throw new Error(
        "No available models detected. Configure an API key (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY), log in to `agy`, or set up an agent from the model picker.",
      );
    }
    const unavailableReason = this.registry.unavailableReason(resolved.model);
    if (unavailableReason) throw new Error(unavailableReason);
    const nativeAgent = isNativeAgentTransport(resolved.model.transport);

    const abortController = new AbortController();
    this.activeTurns.set(turnKey, abortController);
    this.activeModels.set(turnKey, {
      ...resolved,
      role: effectiveRole,
      researchBackend: effectiveResearchBackend,
    });

    const turnId = randomUUID().slice(0, 8);
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const initialUsageLimits = (() => {
      const fromReg = this.registry.getUsageLimits(resolved.model);
      if (fromReg.length > 0) return fromReg;
      return this.lastKnownUsageLimits.length > 0 ? [...this.lastKnownUsageLimits] : [];
    })();
    this.activeTurnInfo.set(turnKey, {
      id: turnId,
      startedAt,
      subagentId: opts.subagentId,
    });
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
      startedAt,
      subagentId: opts.subagentId,
    });

    let lastCacheStats: CacheStats | undefined;
    let lastUsageLimits: UsageLimit[] | undefined;
    let totalTokensUsed = 0;
    let turnUsagePercent: number | undefined;
    let turnUsageLabel: string | undefined;
    let finalSummaryText = "";
    let turnError: string | undefined;

    try {
      for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
        if (abortController.signal.aborted) break;

        // Steered messages join the turn here, before the log is read for this step.
        await this.deliverSteers(sessionId, opts.subagentId);

        // Auto-compact if approaching context window (parent session only).
        // Vendor agents manage their own context, so TeaCode leaves theirs alone.
        if (!opts.subagentId && !nativeAgent) {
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
        const { systemPrompt, messages } = buildMessagesFromLog(logEntries, effectiveRole);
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
          sessionId,
          subagentId: opts.subagentId,
          role: effectiveRole,
          researchBackend: effectiveResearchBackend,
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
                path: chunk.path,
                diff: chunk.diff,
                addedLines: chunk.addedLines,
                removedLines: chunk.removedLines,
                detail: chunk.detail,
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
              if (chunk.path) ext.info.path = chunk.path;
              if (chunk.diff) {
                ext.info.diff = chunk.diff;
                ext.info.addedLines = chunk.addedLines;
                ext.info.removedLines = chunk.removedLines;
              }
              if (chunk.detail) ext.info.detail = chunk.detail;
              if (chunk.name && chunk.name !== ext.info.tool) ext.info.tool = chunk.name;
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
            const iterTokens =
              (chunk.cacheStats.inputTokens ?? 0) +
              (chunk.cacheStats.outputTokens ?? 0) +
              (chunk.cacheStats.cacheReadTokens ?? 0) +
              (chunk.cacheStats.cacheWriteTokens ?? 0);
            if (iterTokens > 0) {
              totalTokensUsed += iterTokens;
            }
            if (chunk.usageLimits && chunk.usageLimits.length > 0) {
              lastUsageLimits = chunk.usageLimits;
              const delta = this.computeUsageDelta(
                initialUsageLimits,
                chunk.usageLimits,
                resolved.model,
              );
              if (delta) {
                turnUsagePercent = delta.percent;
                turnUsageLabel = delta.label;
              }
              this.lastKnownUsageLimits = [...chunk.usageLimits];
            }
            const activeInfo = this.activeTurnInfo.get(turnKey);
            if (activeInfo) {
              if (totalTokensUsed > 0) activeInfo.tokensUsed = totalTokensUsed;
              if (turnUsagePercent !== undefined) activeInfo.usagePercent = turnUsagePercent;
              if (turnUsageLabel !== undefined) activeInfo.usageLabel = turnUsageLabel;
            }
            if (totalTokensUsed > 0 || turnUsagePercent !== undefined) {
              this.emit({
                type: "turn.usage",
                sessionId,
                turnId,
                tokensUsed: totalTokensUsed,
                usagePercent: turnUsagePercent,
                usageLabel: turnUsageLabel,
                subagentId: opts.subagentId,
              });
            }
          } else if (chunk.type === "error") {
            turnError = chunk.message;
          }
        }

        // Persist plain text fallback into its allocated markdown section
        let persistedPlainTextSection: ChatSection | null = null;
        if (plainTextSection && assistantText.trim().length > 0 && completedToolCalls.length === 0) {
          const section = await this.store.writeSection(sessionId, assistantText, {
            agentId: resolved.model.agentAlias,
            subagentId: opts.subagentId,
            preallocated: plainTextSection,
          });
          this.emit({ type: "section.updated", sessionId, section });
          finalSummaryText = assistantText;
          persistedPlainTextSection = section;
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

        if (persistedPlainTextSection) {
          const writeTip = await this.store.claimResponseWriteTip(
            sessionId,
            opts.subagentId,
            persistedPlainTextSection.displayPath,
          );
          if (writeTip) {
            await this.injectNote(sessionId, writeTip, opts.subagentId);
          }
        }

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
          } else if (call.name === "bash" || call.name === "shell") {
            const command = String(call.arguments.command ?? "");
            const yieldSec = Number(call.arguments.yield ?? 10);
            const title = String(call.arguments.title ?? "Run bash command");
            const res = await this.shells.runShell({
              sessionId,
              command,
              yieldSeconds: Number.isFinite(yieldSec) ? yieldSec : 10,
              title,
              cwd: freshMeta.cwd,
              subagentId: opts.subagentId,
              agentRole: effectiveRole,
            });
            const readMedia = this.pendingToolMedia.get(res.tool.id);
            this.pendingToolMedia.delete(res.tool.id);
            await this.store.appendLog(
              sessionId,
              {
                type: "tool_result",
                toolCallId: call.id,
                toolName: "bash",
                content: res.outputForAgent,
                isError: res.tool.status === "failed",
                logPath: res.logDisplayPath,
                media: readMedia && readMedia.length > 0 ? readMedia : undefined,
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
      if (this.activeTurns.get(turnKey) === abortController) this.activeTurns.delete(turnKey);
      this.activeTurnInfo.delete(turnKey);
      const finishedAtMs = Date.now();
      const finishedAt = new Date(finishedAtMs).toISOString();
      const durationMs = Math.max(0, finishedAtMs - startedAtMs);
      const tokensUsed = totalTokensUsed > 0 ? totalTokensUsed : undefined;

      await this.store
        .appendLog(
          sessionId,
          {
            type: "turn",
            turnId,
            startedAt,
            finishedAt,
            durationMs,
            tokensUsed,
            usagePercent: turnUsagePercent,
            usageLabel: turnUsageLabel,
          },
          opts.subagentId,
        )
        .catch(() => {});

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
        startedAt,
        finishedAt,
        durationMs,
        tokensUsed,
        usagePercent: turnUsagePercent,
        usageLabel: turnUsageLabel,
        cacheStats: lastCacheStats,
        usageLimits: lastUsageLimits,
        stopped: abortController.signal.aborted,
        error: turnError,
        subagentId: opts.subagentId,
      });
    }

    return finalSummaryText;
  }

  private computeUsageDelta(
    before: UsageLimit[],
    after: UsageLimit[],
    model: ModelInfo,
  ): { percent: number; label: string } | undefined {
    if (before.length === 0 || after.length === 0) return undefined;

    const candidates: Array<{ percent: number; label: string; score: number }> = [];
    const needles = [
      model.agentAlias.toLowerCase(),
      model.displayName.toLowerCase(),
      model.id.toLowerCase(),
      model.provider.toLowerCase(),
    ].filter(Boolean);

    for (const next of after) {
      const prev = before.find((b) => b.label.toLowerCase() === next.label.toLowerCase());
      if (!prev) continue;

      let delta: number | undefined;
      if (
        typeof prev.used === "number" &&
        typeof next.used === "number" &&
        typeof next.limit === "number" &&
        next.limit > 0
      ) {
        delta = ((next.used - prev.used) / next.limit) * 100;
      } else if (
        typeof prev.remainingPercent === "number" &&
        typeof next.remainingPercent === "number"
      ) {
        delta = prev.remainingPercent - next.remainingPercent;
      }

      if (delta === undefined || !Number.isFinite(delta) || delta <= 0) continue;

      const labelLower = next.label.toLowerCase();
      let score = 0;
      if (needles.some((n) => labelLower === n)) score = 2;
      else if (needles.some((n) => labelLower.includes(n) || n.includes(labelLower))) score = 1;

      candidates.push({
        percent: Math.round(delta * 100) / 100,
        label: next.label,
        score,
      });
    }

    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => b.score - a.score || b.percent - a.percent);
    return { percent: candidates[0]!.percent, label: candidates[0]!.label };
  }

  private resolveDelegateTarget(
    sessionId: string,
    requestedModel?: string,
    requestedEffort?: ReasoningLevel,
    parentSubagentId?: string,
  ): { model: ModelInfo; reasoning: ReasoningLevel } | null {
    const parentKey = parentSubagentId ? `${sessionId}:${parentSubagentId}` : sessionId;
    const parent = this.activeModels.get(parentKey);
    const detected = this.registry.list();

    let model: ModelInfo | undefined;
    const req = requestedModel?.trim();
    if (req) {
      // Exact match, provider/id match, or base-model + effort suffix match (e.g. gemini-4-neon + medium -> gemini-4-neon-medium)
      const desiredEffort = requestedEffort ?? "medium";
      model =
        detected.find(
          (m) =>
            m.id.toLowerCase() === req.toLowerCase() ||
            `${m.provider}/${m.id}`.toLowerCase() === req.toLowerCase(),
        ) ??
        detected.find((m) => m.id.toLowerCase() === `${req.toLowerCase()}-${desiredEffort}`) ??
        detected.find(
          (m) =>
            m.id.toLowerCase().startsWith(`${req.toLowerCase()}-`) ||
            m.agentAlias.toLowerCase() === req.toLowerCase() ||
            m.displayName.toLowerCase() === req.toLowerCase(),
        );
    } else {
      model = parent?.model ?? this.registry.resolveMention()?.model;
    }

    if (!model) return null;

    // Effort defaults to medium if available, else parent's effort (or model default)
    let reasoning: ReasoningLevel;
    if (requestedEffort) {
      reasoning = model.supportsReasoning ? requestedEffort : "none";
    } else if (model.supportsReasoning) {
      reasoning = "medium";
    } else {
      reasoning = parent?.reasoning ?? model.defaultReasoning;
    }

    return { model, reasoning };
  }

  async delegateSubagent(opts: {
    sessionId: string;
    prompt: string;
    type?: string;
    model?: string;
    effort?: string;
    title?: string;
    subagentId?: string;
    parentToolId?: string;
  }): Promise<{ content: string; subagentId?: string; isError?: boolean }> {
    await this.registry.detect();

    if (opts.subagentId && (await this.isResearcherTurn(opts.sessionId, opts.subagentId))) {
      return {
        content: "Delegate error: researcher subagents cannot spawn nested subagents.",
        isError: true,
      };
    }

    const validEfforts = new Set<ReasoningLevel>(["none", "low", "medium", "high", "xhigh"]);
    const parsedEffort =
      opts.effort && validEfforts.has(opts.effort.toLowerCase() as ReasoningLevel)
        ? (opts.effort.toLowerCase() as ReasoningLevel)
        : undefined;

    const requestedType = opts.type?.trim().toLowerCase();
    const role: AgentRole =
      requestedType === "researcher" || isResearcherModelRef(opts.model)
        ? "researcher"
        : "default";

    const parentKey = opts.subagentId ? `${opts.sessionId}:${opts.subagentId}` : opts.sessionId;
    const parent = this.activeModels.get(parentKey);

    let resolved: {
      model: ModelInfo;
      reasoning: ReasoningLevel;
      researchBackend?: ResearchBackendKind;
    } | null = null;

    if (role === "researcher") {
      const r = resolveResearcherTarget({
        detected: this.registry.list(),
        parentModel: parent?.model,
        requestedModel: opts.model,
        requestedEffort: parsedEffort,
      });
      if (r) {
        resolved = { model: r.model, reasoning: r.reasoning, researchBackend: r.backend };
      }
    } else {
      resolved = this.resolveDelegateTarget(
        opts.sessionId,
        opts.model,
        parsedEffort,
        opts.subagentId,
      );
    }

    if (!resolved) {
      return {
        content: `Delegate error: could not resolve model${opts.model ? ` "${opts.model}"` : ""}.`,
        isError: true,
      };
    }

    const subagentId = randomUUID().slice(0, 6);
    const subKey = `${opts.sessionId}:${subagentId}`;
    this.closedSubagents.delete(subKey);
    await this.store.createSubagentDir(opts.sessionId, subagentId);

    const firstLine = opts.prompt.split(/\r?\n/)[0]?.trim() || (role === "researcher" ? "Researcher" : "Subagent");
    const title = opts.title?.trim() || (firstLine.length > 44 ? `${firstLine.slice(0, 42)}…` : firstLine);
    const modelFull = `${resolved.model.provider}/${resolved.model.id}`;
    const now = new Date().toISOString();

    await this.store.saveSubagentMeta({
      id: subagentId,
      sessionId: opts.sessionId,
      title,
      model: modelFull,
      displayName: role === "researcher" ? `${resolved.model.displayName} (Researcher)` : resolved.model.displayName,
      effort: resolved.reasoning,
      role,
      prompt: opts.prompt,
      status: "running",
      createdAt: now,
    });

    let subs = this.activeSubagents.get(opts.sessionId);
    if (!subs) {
      subs = new Set();
      this.activeSubagents.set(opts.sessionId, subs);
    }
    subs.add(subagentId);

    this.emit({
      type: "subagent.spawned",
      sessionId: opts.sessionId,
      subagentId,
      title,
      model: modelFull,
      displayName: resolved.model.displayName,
      effort: resolved.reasoning,
      prompt: opts.prompt,
    });

    const promptEntry = await this.store.appendLog(
      opts.sessionId,
      {
        type: "user",
        text: opts.prompt,
        mentions: [],
        sender: "parent",
      },
      subagentId,
    );

    this.emit({
      type: "user.message",
      sessionId: opts.sessionId,
      subagentId,
      message: {
        id: promptEntry.id,
        text: opts.prompt,
        mentions: [],
        timestamp: promptEntry.timestamp,
        sender: "parent",
      },
    });

    const target = resolved;
    return this.holdTurn(opts.sessionId, subagentId, () =>
      this.finishDelegate(opts, { subagentId, subKey, title, resolved: target, role }),
    );
  }

  /** Run a freshly spawned subagent's first turn and report back to the parent. */
  private async finishDelegate(
    opts: { sessionId: string; subagentId?: string; parentToolId?: string },
    ctx: {
      subagentId: string;
      subKey: string;
      title: string;
      resolved: { model: ModelInfo; reasoning: ReasoningLevel; researchBackend?: ResearchBackendKind };
      role: AgentRole;
    },
  ): Promise<{ content: string; subagentId?: string; isError?: boolean }> {
    const { subagentId, subKey, title, resolved, role } = ctx;
    try {
      const summary = await this.runAgentLoop(opts.sessionId, {
        subagentId,
        overrideModel: resolved.model,
        overrideReasoning: resolved.reasoning,
        role,
        researchBackend: resolved.researchBackend,
      });

      const wasClosedByUser = this.closedSubagents.has(subKey);
      const subMeta = await this.store.loadSubagentMeta(opts.sessionId, subagentId);
      if (subMeta) {
        subMeta.status = wasClosedByUser ? "stopped" : "completed";
        subMeta.finishedAt = new Date().toISOString();
        await this.store.saveSubagentMeta(subMeta);
      }

      const resultText = wasClosedByUser
        ? `Subagent "${title}" (${subagentId}) was stopped because the user closed its tab.`
        : summary || `Subagent (${resolved.model.displayName}) finished with no written output.`;

      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "delegate",
        title,
        status: wasClosedByUser ? "failed" : "completed",
        path: subagentId,
        detail: `${resolved.model.id} (${resolved.reasoning})`,
        output: resultText,
      });

      if (!wasClosedByUser) {
        this.emit({
          type: "subagent.finished",
          sessionId: opts.sessionId,
          subagentId,
          summary,
        });
      }

      return { content: resultText, subagentId };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const subMeta = await this.store.loadSubagentMeta(opts.sessionId, subagentId);
      if (subMeta) {
        subMeta.status = "failed";
        subMeta.finishedAt = new Date().toISOString();
        await this.store.saveSubagentMeta(subMeta);
      }
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "delegate",
        title,
        status: "failed",
        path: subagentId,
        detail: msg,
        output: msg,
      });
      this.emit({
        type: "subagent.finished",
        sessionId: opts.sessionId,
        subagentId,
        summary: "",
        error: msg,
      });
      return { content: `Subagent failed: ${msg}`, subagentId, isError: true };
    } finally {
      this.activeSubagents.get(opts.sessionId)?.delete(subagentId);
    }
  }

  async closeSubagent(sessionId: string, subagentId: string): Promise<{ stopped: boolean }> {
    const subKey = `${sessionId}:${subagentId}`;
    this.closedSubagents.add(subKey);
    const wasRunning = this.stopSession(sessionId, subagentId);
    const subMeta = await this.store.loadSubagentMeta(sessionId, subagentId);
    const title = subMeta?.title ?? subagentId;

    if (subMeta && (wasRunning || subMeta.status === "running")) {
      subMeta.status = "stopped";
      subMeta.finishedAt = new Date().toISOString();
      await this.store.saveSubagentMeta(subMeta);
    }

    if (wasRunning) {
      this.emit({
        type: "subagent.finished",
        sessionId,
        subagentId,
        summary: "",
        stopped: true,
        closedByUser: true,
      });
      await this.injectNote(
        sessionId,
        formatNote(`Subagent "${title}" (${subagentId}) was stopped because the user closed its tab.`),
      );
      this.wakeAgent(sessionId);
    }

    return { stopped: wasRunning };
  }

  private async executeDelegate(
    sessionId: string,
    prompt: string,
    requestedModel: string,
    _activeAgents: Mention[],
  ): Promise<{ content: string; isError?: boolean }> {
    return this.delegateSubagent({
      sessionId,
      prompt,
      model: requestedModel || undefined,
    });
  }

  private mergeMentions(text: string, explicit: Mention[]): Mention[] {
    const map = new Map<string, Mention>();
    for (const m of explicit) {
      const base = m.agent.replace(/\s+#\d+$/, "");
      if (!map.has(base.toLowerCase())) {
        map.set(base.toLowerCase(), { ...m, agent: base });
      }
    }
    const regex = /(?:^|\s)@([A-Za-z][A-Za-z0-9._-]*(?:\s+Researcher)?)(?:\s+#\d+)?/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const agent = match[1]!;
      if (!map.has(agent.toLowerCase())) {
        map.set(agent.toLowerCase(), { agent });
      }
    }
    return Array.from(map.values());
  }

  // ---------------------------------------------------------------------------
  // Browser & Tab Commands (Daemon <-> GPUI UI Bridge)
  // ---------------------------------------------------------------------------

  /** Install the server's executor routing; without one, UI commands fail at once. */
  setUiCommandRouter(router: UiCommandRouter | null): void {
    this.uiRouter = router;
  }

  /**
   * A client's answer to a UI command. When `executorId` is given, only the
   * connection the command was sent to may answer it.
   */
  resolveUiCommand(
    requestId: string,
    payload: { ok: boolean; result?: unknown; error?: string },
    executorId?: string,
  ): boolean {
    const pending = this.pendingUiCommands.get(requestId);
    if (!pending) return false;
    if (executorId !== undefined && pending.executorId !== executorId) return false;
    clearTimeout(pending.timer);
    this.pendingUiCommands.delete(requestId);
    pending.resolve(payload);
    return true;
  }

  /** Fail every command in flight on an executor that went away. */
  failUiCommandsFor(executorId: string, error: string): void {
    for (const [requestId, pending] of this.pendingUiCommands) {
      if (pending.executorId !== executorId) continue;
      clearTimeout(pending.timer);
      this.pendingUiCommands.delete(requestId);
      pending.resolve({ ok: false, error });
    }
  }

  /** Send a UI command to exactly one executor (never broadcast) and wait for its answer. */
  private sendUiCommand(
    event: UiCommandEvent,
    timeoutMs: number,
  ): Promise<{ ok: boolean; result?: unknown; error?: string }> {
    const capability: ClientCapability = event.type === "browser.command" ? "browser" : "tabs";
    const executorId = this.uiRouter?.dispatch(event, capability) ?? null;
    if (!executorId) return Promise.resolve({ ok: false, error: NO_EXECUTOR[capability] });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingUiCommands.delete(event.requestId);
        resolve({
          ok: false,
          error: "The teacode desktop app didn't answer in time. Check that it's open and responsive, then try again.",
        });
      }, timeoutMs);
      this.pendingUiCommands.set(event.requestId, { resolve, timer, executorId });
    });
  }

  async handleBrowserOpened(sessionId: string, browser: BrowserTabInfo): Promise<void> {
    await this.store.upsertBrowserTab(sessionId, browser);
    this.emit({ type: "browser.updated", sessionId, browser });
  }

  async handleBrowserStateChanged(opts: {
    sessionId: string;
    browserId: string;
    url?: string;
    title?: string;
    width?: number | null;
    height?: number | null;
    paused?: boolean;
    userNavigated?: boolean;
  }): Promise<void> {
    const meta = await this.store.loadMeta(opts.sessionId);
    if (!meta) return;
    const existing = (meta.browsers ?? []).find(
      (b) => b.id === opts.browserId || b.tabId === opts.browserId,
    );
    const tabId = existing?.tabId ?? `${opts.sessionId}:browser:${opts.browserId}`;
    const prevUrl = existing?.url ?? "";
    const updated: BrowserTabInfo = {
      id: existing?.id ?? opts.browserId,
      tabId,
      sessionId: opts.sessionId,
      title: opts.title ?? existing?.title ?? "Browser",
      url: opts.url ?? existing?.url ?? "about:blank",
      width: opts.width === null ? undefined : (opts.width ?? existing?.width),
      height: opts.height === null ? undefined : (opts.height ?? existing?.height),
      ephemeral: existing?.ephemeral,
      paused: opts.paused ?? existing?.paused,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    await this.store.upsertBrowserTab(opts.sessionId, updated);
    this.emit({ type: "browser.updated", sessionId: opts.sessionId, browser: updated });

    if (opts.userNavigated && opts.url && opts.url !== prevUrl && opts.url !== "about:blank") {
      const now = Date.now();
      const last = this.lastUserNavNoteAt.get(tabId) ?? 0;
      if (now - last > 2000) {
        this.lastUserNavNoteAt.set(tabId, now);
        await this.injectNote(
          opts.sessionId,
          browserUserNavigatedNote(tabId, opts.url, opts.title),
        );
      }
    }
  }

  async handleBrowserClosed(sessionId: string, browserId: string): Promise<void> {
    const removed = await this.store.removeBrowserTab(sessionId, browserId);
    const tabId = removed?.tabId ?? `${sessionId}:browser:${browserId}`;
    this.emit({
      type: "browser.closed",
      sessionId,
      browserId: removed?.id ?? browserId,
      tabId,
    });
  }

  async runBrowserCommand(opts: {
    sessionId: string;
    subagentId?: string;
    parentToolId?: string;
    action: "new" | "page" | "exec" | "move" | "input" | "capture" | "resize" | "logs";
    tabId?: string;
    params?: Record<string, unknown>;
  }): Promise<{ ok: boolean; output: string; result?: unknown; isError?: boolean }> {
    const meta = await this.store.loadMeta(opts.sessionId);
    if (!meta) {
      return { ok: false, output: `Session ${opts.sessionId} not found`, isError: true };
    }

    let targetTabId = opts.tabId?.trim() || undefined;
    if (!targetTabId && opts.action !== "new") {
      const browsers = meta.browsers ?? [];
      if (browsers.length > 0) {
        targetTabId = browsers[browsers.length - 1]!.tabId;
      }
    }

    const params: Record<string, unknown> = { ...(opts.params ?? {}) };
    let timeoutMs = 30_000;

    if (opts.action === "capture") {
      const tmpDir = getSessionTmpDir(this.store.paths, opts.sessionId, opts.subagentId);
      await mkdir(tmpDir, { recursive: true });
      const isVideo = Boolean(params.video) || (typeof params.duration === "number" && params.duration > 0);
      const durationSec = typeof params.duration === "number" && params.duration > 0 ? params.duration : isVideo ? 3 : 0;
      if (isVideo) {
        params.video = true;
        params.duration = durationSec;
        timeoutMs = Math.max(30_000, Math.ceil((durationSec + 25) * 1000));
      }
      if (typeof params.outPath !== "string" || params.outPath.trim().length === 0) {
        const ext = isVideo ? "mp4" : "png";
        params.outPath = join(tmpDir, `browser-${randomUUID().slice(0, 8)}.${ext}`);
      } else {
        params.outPath = resolveFilePath(params.outPath);
      }
    }

    const requestId = `br-${randomUUID().slice(0, 10)}`;
    const uiRes = await this.sendUiCommand(
      {
        type: "browser.command",
        requestId,
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        action: opts.action,
        tabId: targetTabId,
        params,
      },
      timeoutMs,
    );

    if (!uiRes.ok) {
      const errMsg = uiRes.error || `Browser ${opts.action} failed`;
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "browser",
        title: `browser ${opts.action}`,
        status: "failed",
        detail: errMsg,
        output: errMsg,
      });
      return { ok: false, output: errMsg, isError: true };
    }

    const resObj =
      uiRes.result && typeof uiRes.result === "object"
        ? (uiRes.result as Record<string, unknown>)
        : {};

    // Keep persisted browser state in sync
    if (opts.action === "new" && typeof resObj.id === "string" && typeof resObj.tabId === "string") {
      const info: BrowserTabInfo = {
        id: resObj.id,
        tabId: resObj.tabId,
        sessionId: opts.sessionId,
        title: typeof resObj.title === "string" ? resObj.title : "Browser",
        url: typeof resObj.url === "string" ? resObj.url : "about:blank",
        width: typeof resObj.width === "number" ? resObj.width : undefined,
        height: typeof resObj.height === "number" ? resObj.height : undefined,
        ephemeral: Boolean(resObj.ephemeral),
        createdAt: new Date().toISOString(),
      };
      await this.store.upsertBrowserTab(opts.sessionId, info);
      this.emit({ type: "browser.updated", sessionId: opts.sessionId, browser: info });
    } else if (
      (opts.action === "page" || opts.action === "resize") &&
      typeof resObj.id === "string"
    ) {
      await this.handleBrowserStateChanged({
        sessionId: opts.sessionId,
        browserId: resObj.id,
        url: typeof resObj.url === "string" ? resObj.url : undefined,
        title: typeof resObj.title === "string" ? resObj.title : undefined,
        width:
          resObj.width === null
            ? null
            : typeof resObj.width === "number"
              ? resObj.width
              : undefined,
        height:
          resObj.height === null
            ? null
            : typeof resObj.height === "number"
              ? resObj.height
              : undefined,
        userNavigated: false,
      });
    }

    let output = typeof resObj.output === "string" ? resObj.output : JSON.stringify(resObj);
    let mediaPath: string | undefined;
    let mediaKind: MediaKind | undefined;
    let mimeType: string | undefined;
    let sizeBytes: number | undefined;

    if (opts.action === "capture" && typeof resObj.path === "string") {
      mediaPath = resObj.path;
      mediaKind = resObj.mediaKind === "video" ? "video" : "image";
      mimeType =
        typeof resObj.mimeType === "string"
          ? resObj.mimeType
          : mediaKind === "video"
            ? "video/mp4"
            : "image/png";
      try {
        const st = await stat(mediaPath);
        sizeBytes = st.size;
      } catch {
        sizeBytes = typeof resObj.sizeBytes === "number" ? resObj.sizeBytes : 0;
      }
    }

    const titleSummary =
      opts.action === "new"
        ? `browser new${typeof resObj.url === "string" && resObj.url !== "about:blank" ? ` ${resObj.url}` : ""}`
        : opts.action === "page"
          ? `browser page ${typeof resObj.url === "string" ? resObj.url : ""}`.trim()
          : opts.action === "capture"
            ? `browser capture${mediaKind === "video" ? " (video)" : ""}`
            : `browser ${opts.action}`;

    const reported = await this.reportCliToolEvent({
      sessionId: opts.sessionId,
      subagentId: opts.subagentId,
      parentToolId: opts.parentToolId,
      tool: "browser",
      title: titleSummary,
      status: "completed",
      path: mediaPath,
      imagePath: mediaKind === "image" ? mediaPath : undefined,
      mediaPath,
      mediaKind,
      mimeType,
      sizeBytes,
      detail:
        typeof resObj.detail === "string"
          ? resObj.detail
          : mediaPath && mimeType
            ? `${mimeType} (${formatSize(sizeBytes ?? 0)})`
            : typeof resObj.tabId === "string"
              ? resObj.tabId
              : targetTabId,
      output,
    });

    if (reported.mediaHint) {
      output = `${output}\n${reported.mediaHint}`;
    } else if (mediaPath && reported.mediaSupported) {
      output = `${output}\n[Captured ${mediaKind} attached directly to your context.]`;
    }

    return { ok: true, output, result: resObj };
  }

  async runTabCommand(opts: {
    sessionId: string;
    subagentId?: string;
    parentToolId?: string;
    action: "list" | "focus" | "close" | "open";
    tabId?: string;
    path?: string;
  }): Promise<{ ok: boolean; output: string; result?: unknown; isError?: boolean }> {
    const meta = await this.store.loadMeta(opts.sessionId);
    if (!meta) {
      return { ok: false, output: `Session ${opts.sessionId} not found`, isError: true };
    }

    const requestId = `tab-${randomUUID().slice(0, 10)}`;
    const uiRes = await this.sendUiCommand(
      {
        type: "tab.command",
        requestId,
        sessionId: opts.sessionId,
        action: opts.action,
        tabId: opts.tabId,
        path: opts.path,
      },
      10_000,
    );

    if (!uiRes.ok) {
      // Fallback for `tab list` if UI is disconnected: list daemon-known tabs
      if (opts.action === "list") {
        const subagents = await this.store.listSubagentDetails(
          opts.sessionId,
          await this.store.listSections(opts.sessionId, meta.pinnedSections),
        );
        const browsers = meta.browsers ?? [];
        const lines: string[] = [`- ${opts.sessionId}:chat (chat) "${meta.title}"`];
        for (const s of subagents) {
          lines.push(`- ${opts.sessionId}:sub:${s.id} (subagent, ${s.status}) "${s.title}"`);
        }
        for (const b of browsers) {
          lines.push(`- ${b.tabId} (browser) "${b.title}" — ${b.url}`);
        }
        const output = lines.join("\n");
        return { ok: true, output };
      }
      const errMsg = uiRes.error || `tab ${opts.action} failed`;
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "tab",
        title: `tab ${opts.action}`,
        status: "failed",
        detail: errMsg,
        output: errMsg,
      });
      return { ok: false, output: errMsg, isError: true };
    }

    if (opts.action === "close" && opts.tabId && opts.tabId.includes(":browser:")) {
      const browserId = opts.tabId.split(":browser:")[1];
      if (browserId) {
        await this.store.removeBrowserTab(opts.sessionId, browserId);
      }
    }

    const resObj =
      uiRes.result && typeof uiRes.result === "object"
        ? (uiRes.result as Record<string, unknown>)
        : {};
    const output = typeof resObj.output === "string" ? resObj.output : JSON.stringify(resObj);

    await this.reportCliToolEvent({
      sessionId: opts.sessionId,
      subagentId: opts.subagentId,
      parentToolId: opts.parentToolId,
      tool: "tab",
      title: opts.tabId
        ? `tab ${opts.action} ${opts.tabId}`
        : opts.path
          ? `tab ${opts.action} ${opts.path}`
          : `tab ${opts.action}`,
      status: "completed",
      detail: opts.tabId ?? opts.path,
      output,
    });

    return { ok: true, output, result: resObj };
  }

  async runSkillCommand(opts: {
    sessionId: string;
    subagentId?: string;
    parentToolId?: string;
    action: "read" | "list";
    name?: string;
  }): Promise<{ ok: boolean; output: string; isError?: boolean }> {
    const meta = await this.store.loadMeta(opts.sessionId);
    if (!meta) {
      return { ok: false, output: `Session ${opts.sessionId} not found`, isError: true };
    }
    const resolvedCwd = meta.cwd ? resolveCwd(meta.cwd) : undefined;

    if (opts.action === "list") {
      const skills = await this.skills.discover(resolvedCwd);
      const enabled = skills.filter((s) => s.enabled);
      const output =
        enabled.length === 0
          ? "No skills enabled for autonomous discovery."
          : enabled.map((s) => `- ${s.slug}: ${s.description}`).join("\n");
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "skill",
        title: "skill list",
        status: "completed",
        detail: `${enabled.length} enabled`,
        output,
      });
      return { ok: true, output };
    }

    const rawName = (opts.name ?? "").trim();
    if (!rawName) {
      return { ok: false, output: "Missing skill name. Usage: tc skill <name>", isError: true };
    }

    const toolId = `skill-${randomUUID().slice(0, 10)}`;
    const startedAt = new Date().toISOString();
    const runningInfo: ToolRunInfo = {
      id: toolId,
      sessionId: opts.sessionId,
      tool: "skill",
      title: `Read skill ${rawName.replace(/^skill:/i, "")}`,
      status: "running",
      parentToolId: opts.parentToolId,
      startedAt,
    };
    this.emit({
      type: "tool.started",
      sessionId: opts.sessionId,
      subagentId: opts.subagentId,
      tool: runningInfo,
    });

    const skill = await this.skills.findSkill(rawName, resolvedCwd);
    if (!skill) {
      const errMsg = `Skill not found: ${rawName}`;
      const failedInfo: ToolRunInfo = {
        ...runningInfo,
        status: "failed",
        detail: errMsg,
        exitCode: 1,
        finishedAt: new Date().toISOString(),
      };
      await this.store.appendLog(opts.sessionId, { type: "tool_state", tool: failedInfo }, opts.subagentId);
      this.emit({
        type: "tool.finished",
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        tool: failedInfo,
      });
      return { ok: false, output: errMsg, isError: true };
    }

    const content = await this.skills.loadSkillContent(skill);
    const output = `Skill: ${skill.slug}\nDirectory: ${skill.dirPath}\n\n${content}`;
    const doneInfo: ToolRunInfo = {
      ...runningInfo,
      title: `Read skill ${skill.slug}`,
      path: skill.filePath,
      status: "completed",
      detail: skill.source,
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    };
    await this.store.appendLog(opts.sessionId, { type: "tool_state", tool: doneInfo }, opts.subagentId);
    this.emit({
      type: "tool.finished",
      sessionId: opts.sessionId,
      subagentId: opts.subagentId,
      tool: doneInfo,
    });

    return { ok: true, output };
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const pending of this.pendingUiCommands.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "Daemon shutting down" });
    }
    this.pendingUiCommands.clear();
    for (const ctrl of this.activeTurns.values()) ctrl.abort();
    this.activeTurns.clear();
    this.shells.killAll();
    this.registry.shutdown();
    await this.watcher.closeAll();
  }
}

export interface LinkedTabRef {
  tabId: string;
  sessionId: string;
  kind: "chat" | "sub" | "term" | "browser";
  targetId?: string;
}

const TAB_ID_REGEX =
  /(?:^|[\s(`"'\[])([a-zA-Z0-9_-]+:(chat|(?:sub|term|browser):[a-zA-Z0-9_-]+))(?=$|[\s)`"'\].,;:!?])/g;

export function extractLinkedTabIds(text: string): LinkedTabRef[] {
  const seen = new Set<string>();
  const out: LinkedTabRef[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(TAB_ID_REGEX.source, "g");
  while ((match = re.exec(text)) !== null) {
    const tabId = match[1]!;
    if (seen.has(tabId)) continue;
    const parts = tabId.split(":");
    const sessionId = parts[0]!;
    const kind = parts[1] as LinkedTabRef["kind"];
    const targetId = parts[2];
    if (kind === "chat" || kind === "sub" || kind === "term" || kind === "browser") {
      seen.add(tabId);
      out.push({ tabId, sessionId, kind, targetId });
    }
  }
  return out;
}
