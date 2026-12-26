import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// Subpath, not the root: the root's `export *` skips this module's init in `bun build --compile`.
import { parseStreamingJson } from "@earendil-works/pi-ai/utils/json-parse";
import type {
  AdapterScales,
  AgentRole,
  Author,
  BrowserTabInfo,
  ChatSection,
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
  ReasoningLevel,
  ScheduledMessage,
  ScheduleTrigger,
  SectionAuthor,
  SessionAgentSummary,
  SessionDetail,
  SessionSummary,
  SubagentDetail,
  ToolRunInfo,
  TurnInfo,
  UsageLimit,
  UserMessage,
} from "@teacode/protocol";
import { instanceLabel, isPeerSessionRef, mentionedDevices, parseModelHandle, pillLabel, scanAgentHandles } from "@teacode/protocol";
import { SessionStore, markTipSent, newSessionId, tipSentInWindow, type SessionLogEntry, type SessionMeta, type SubagentMeta, type UnreadPayload } from "../storage/session-store.ts";
import { absoluteSessionsRoot, createLazyFolder, defaultSessionsRoot, removeEmptyFolder } from "../storage/session-folder.ts";
import {
  activitySince,
  isFriendAuthor,
  resolveUserMessages,
  sinceThenNote,
  toUserMessage,
  unreadMessages,
  type ResolvedUserMessage,
  type UnreadScope,
} from "../storage/user-messages.ts";
import { endOfTurnDelivery, frameNoFollowUp } from "./no-follow-up.ts";
import {
  getSessionTmpDir,
  isSafeId,
  resolveCwd,
  resolveSessionSectionFile,
  getSessionChatDir,
  toDisplayPath,
} from "../storage/paths.ts";
import { SectionWatcher } from "../watcher/section-watcher.ts";
import { isNativeAgentTransport, ModelRegistry } from "../models/registry.ts";
import {
  findCapableModel,
  formatUnsupportedMediaHint,
  modelSupportsMedia,
} from "../models/modalities.ts";
import { isLicensingModelRef, resolveLicensingTarget } from "../models/licensing.ts";
import { isResearcherModelRef, resolveResearcherTarget } from "../models/researcher.ts";
import type { CanonicalMessage, ExternalToolChunk, ResearchBackendKind, SignedThinking, SteerResult, ToolResultMedia, VendorEvent } from "../models/types.ts";
import { describePreparedImage, prepareImageForModel } from "../models/image-prep.ts";
import { buildLicensingToolDefinitions, buildMessagesFromLog, buildToolDefinitions } from "../context/prompt-builder.ts";
import { activeContext } from "../context/active-context.ts";
import { MacroRegistry, type MacroDefinition } from "../context/macros.ts";
import { estimatePromptTokens, isContextOverflowError, promptWasTruncated } from "../context/context-overflow.ts";
import { cutOffNote, isDegenerateReply, truncatedReplyError } from "./degenerate-reply.ts";
import { toolOutputLimits } from "../context/tool-output.ts";
import { storedThinkingBlocks } from "../context/signed-thinking.ts";
import { SKILL_INDEX_MACRO_ID, SkillRegistry } from "../context/skills.ts";
import { defaultHubInert, McpHub } from "../mcp/mcp-hub.ts";
import { memoryUndoneNote } from "../memory/memory-prompt.ts";
import { MEMORY_INDEX_MACRO_ID, MemoryService } from "../memory/memory-service.ts";
import { teacodeHome } from "../models/native/common.ts";
import { readSettings } from "../storage/settings.ts";
import { OpenverseClient } from "../magic-images/openverse.ts";
import { hasMagicImageSyntax, magicImagesFailureNote, resolveMagicImages } from "../magic-images/resolver.ts";
import { detectWebSearchAvailability } from "../dependencies/dependencies.ts";
import { locateAgentBrowser } from "../browser/agent-browser.ts";
import { sessionAdapters, withAdapters } from "./adapters.ts";
import { SessionCompactor, type ClearResult, type CompactionResult, type SubagentScope } from "./compactor.ts";
import { subagentDescendants } from "./subagent-tree.ts";
import {
  backgroundedTaskLine,
  browserHelpNote,
  browserUserNavigatedNote,
  delegateHelpNote,
  deviceMentionNote,
  formatNote,
  handoverNote,
  interruptedStepLine,
  interruptedToolsNote,
  licensingClearanceNote,
  mentionNote,
  modelRef,
  researchWrapUpNote,
  secondAnswerNote,
  type MentionedInstance,
  type MentionedModel,
  type SessionSurface,
  onDiscord,
  sectionEditedNote,
  sectionPinnedNote,
  sectionUnpinnedNote,
  shellCompletedNote,
  stepLimitNote,
  tabHelpNote,
  thinkingOnlyNote,
  unseenUrlsNote,
  userCheckboxToggledNote,
  userScriptRanNote,
  withFilePaths,
} from "../context/system-prompt.ts";
import { teacodeKeeps, withProse } from "../context/model-behavior.ts";
import { formatSize } from "../tools/file-tools.ts";
import { bunScriptCommand } from "../runtime.ts";
import { resolveBashExecutable, ShellManager } from "../tools/shell.ts";
import type { ShellDirs } from "../sandbox/agent-paths.ts";
import { SandboxService, type SandboxServiceDeps } from "../sandbox/service.ts";
import { classifySandboxUrl, sandboxPathRefusal, systemResolver, vetHost, type HostResolver } from "../sandbox/limits.ts";
import { pinForRead } from "../sandbox/safe-read.ts";
import { sandboxModelRefusal } from "../sandbox/models.ts";
import { attachVendorSandboxes, type VendorSandboxes } from "../sandbox/vendor-host.ts";
import { AgentTokens } from "../auth/agent-tokens.ts";
import { parseYieldArg } from "../tools/bash-tool-schema.ts";
import { resolveFilePath } from "../tools/file-tools.ts";
import { executeWebFetch, executeWebSearch, type SearxngResponse } from "../tools/web-tools.ts";
import { WebEvidenceStore } from "../tools/web-evidence.ts";
import { FaviconService, urlHost } from "../tools/favicons.ts";
import { searchResultHosts } from "../sandbox/service.ts";
import { executeReadFile } from "../tools/file-tools.ts";
import { executeWriteTool } from "../tools/write.ts";
import {
  Schedules,
  scheduleKey,
  toScheduledMessage,
  type ChatSendPayload,
  type ScheduledSend,
} from "./schedules.ts";
import { ownerAuthor } from "../auth/principal.ts";
import { SwitchTickets } from "./switch-tickets.ts";
import { PromptSuggestions } from "./prompt-suggestions.ts";
import { expandModelHandles, sessionTitleFrom, withExplicitReasoning } from "./model-handles.ts";
import { deviceNoteBody, type DeviceDirectory } from "../mesh/device-notes.ts";
import { devicesInContext } from "../context/active-context.ts";
import { getProviderSpec } from "../providers/catalog.ts";
import { AskService, askReadyNote, claudeAnswers } from "./asks.ts";
import { maxTurnSteps, stepLimitMarker } from "./turn-steps.ts";
import { TurnPerfMeter } from "./turn-perf.ts";
import { LiveReplies, OpenSections, sectionsOf } from "./open-sections.ts";
import { StepWriter, type ExternalToolRun } from "./step-writer.ts";
import { labelStepReplies } from "../storage/step-replies.ts";
import { displayNameForModelId } from "../models/openai-compat.ts";
import { parseAskQuestions, type AskInfo } from "@teacode/protocol";
import type { VendorQuestion } from "../models/native/permissions.ts";
import { Approvals } from "../approvals/approvals.ts";
import { chooseBrowserBackend } from "../browser/backend.ts";
import { defaultHeadlessBrowsers, type HeadlessBrowsers } from "../browser/headless.ts";
import { AnthropicGateway } from "../approvals/anthropic-gateway.ts";
import type { ApprovalsConfig, SiteVia, ToolSite } from "@teacode/protocol";

const MAX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024; // 20MB safety cap

export type EventListener = (event: DaemonEvent) => void;

/** See SessionEngine.setContextNoteProvider: a note for this message, and a once-per-window tip. */
export type ContextNoteProvider = (ctx: {
  sessionId: string;
  author: Author;
}) => Promise<{ note?: string; tip?: string } | null>;

/**
 * A client's limit on which models a message's author may reach (see
 * SessionEngine.setModelPolicy). Returns the refusal text, or null when `model` is fine.
 * `for`: a message the author wrote, or an agent acting on a turn they prompted (`tc delegate`, `tc switch`).
 */
export type ModelPolicy = (ctx: {
  sessionId: string;
  author: Author;
  model: ModelInfo;
  for: "message" | "agent";
}) => string | null;

/** A message was refused by the model policy (see SessionEngine.setModelPolicy). */
export class ModelPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelPolicyError";
  }
}

/**
 * A `steerOnly` send found nothing to steer: no turn running on its key
 * ("idle"), or it named a subagent instance ("subagent"). Nothing was written.
 */
export class SteerRefusedError extends Error {
  constructor(readonly reason: "idle" | "subagent") {
    super(reason === "idle" ? "No turn is running to steer." : "A steer can't be routed to a subagent.");
    this.name = "SteerRefusedError";
  }
}

export type UiCommandEvent = Extract<DaemonEvent, { type: "browser.command" | "tab.command" }>;

/**
 * Where UI commands (browser, tabs) run. The server implements this and sends
 * each command to exactly one connected client; the engine never broadcasts them.
 */
export interface UiCommandRouter {
  /** Send `event` to one capable executor. Returns its connection id, or null if none is connected. */
  dispatch(event: UiCommandEvent, capability: ClientCapability): string | null;
  /** Whether a connected executor could run a command needing `capability`. */
  canDispatch?(capability: ClientCapability): boolean;
}

export interface ChatSendOptions extends ChatSendPayload {
  sessionId: string;
  subagentId?: string;
  /** Schedule it instead of sending now. */
  schedule?: ScheduleTrigger;
  /** Defaults to the owner. */
  author?: Author;
  /** Send without follow-up: never starts or steers a turn (see no-follow-up.ts). */
  noFollowUp?: boolean;
  /**
   * Only join a turn that is running on the key now (a friend's message into an
   * unsandboxed session): refused with SteerRefusedError when none is, or when
   * the text routes it to a subagent. Never starts a turn later either: still
   * unread when the turn ends, it's read as a note (see readUnread).
   */
  steerOnly?: boolean;
  /**
   * A friend's message (Discord guest): the engine decides, in the same
   * synchronous section as its busy check, from whether the session is
   * sandboxed then: sandboxed, a plain send; not, `steerOnly`.
   */
  friendGate?: boolean;
  /**
   * The reasoning level for the turn this message starts, that turn only (the
   * session's agents keep theirs): a voice call's level. Ignored when it joins
   * a running turn, or for a model that doesn't reason.
   */
  effort?: ReasoningLevel;
}

export interface ChatSendResult {
  accepted: true;
  /** The transcript message, when sent (now or as an unread steer). */
  messageId?: string;
  scheduled?: ScheduledMessage;
}

/**
 * A scheduled message fired on its own (time trigger or turn end), not by
 * someone pressing Send now. Internal; the push notifier subscribes with
 * `SessionEngine.onScheduleFired`.
 */
export interface ScheduleFiredEvent {
  sessionId: string;
  subagentId?: string;
  item: ScheduledMessage;
  /** The transcript message it became. */
  messageId?: string;
}

interface AgentLoopOptions {
  primaryMention?: Mention;
  subagentId?: string;
  overrideModel?: ModelInfo;
  overrideReasoning?: ReasoningLevel;
  role?: AgentRole;
  researchBackend?: ResearchBackendKind;
  /** Cleaned user prompt to pre-clear via the Licensing subagent before the main turn starts. */
  licensingPrompt?: string;
  /** Override surface for a subagent run (e.g. `/btw` writes with the Discord writing guide). */
  overrideSurface?: SessionSurface;
  /** Show the turn a vendor agent started by itself (see VendorEvent "self_turn"): nothing is sent to it. */
  vendorAttach?: boolean;
}

/** A subagent's turn ended on an error, perhaps after it had written something. */
class SubagentTurnError extends Error {
  constructor(
    message: string,
    readonly partial: string,
  ) {
    super(message);
  }
}

/** What the parent agent reads when a subagent's turn failed. */
function subagentFailure(error: string, subagentId: string, partial = ""): string {
  const wrote = partial.trim() ? `\n\nWhat it had written by then:\n${partial.trim()}` : "";
  return `Subagent failed: ${error}${wrote}\n\nIts work so far is kept. To have it carry on: tc delegate --to ${subagentId} "<message>"`;
}

/** A vendor agent's own subagent (Claude Code's Agent tool), mirrored as a teacode subagent. */
interface VendorAgentState {
  /** The vendor's id for it (the Agent call's id). */
  agentId: string;
  sessionId: string;
  /** The teacode agent whose vendor process runs it, and that process's turn key. */
  ownerSubagentId?: string;
  sessionKey: string;
  taskId: string;
  subagentId: string;
  writer: StepWriter;
  openSections: OpenSections;
  model: ModelInfo;
  /** The model it runs on, as the vendor names it (from its messages). */
  modelName?: string;
  turnId: string;
  startedAt: string;
  finished: boolean;
}

/** Sending into a Claude subagent that already ended. */
/** The latest sessions clients are told about when a new default model ends every pick. */
const RESET_ANNOUNCED_SESSIONS = 200;
const VENDOR_SUBAGENT_FINISHED = "This Claude subagent has finished, so messages can't reach it any more. Write to the main chat instead.";

const SCHEDULE_ITEM_GONE = "That scheduled message has already been sent or removed.";
const MESSAGE_GONE = "That message no longer exists.";
const MESSAGE_READ = "The agent has already read that message.";
const MESSAGE_QUEUED = "The agent already has that message: it reads it at its next step.";
const NO_FOLLOW_UP_SEND_NOW = "That message was sent without follow-up; send a new message to get a reply.";
/** How often to look for a usage reset time that isn't known yet. */
const USAGE_POLL_MS = 60_000;
/** setTimeout's ceiling (about 24.8 days); later times are re-armed on the way. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How long an interrupted vendor turn gets to wind down before the next one starts. */
const INTERRUPT_GRACE_MS = 15_000;
const NOT_A_SECTION = "That isn't a section of this session.";

/**
 * A mirrored Claude subagent that ended (no Claude process runs it) with
 * nothing in it at all: no prompt, title, type, message, reply or tool. A long
 * tool call's heartbeat opened these by mistake (see ClaudeCodeAdapter.onAgentMessage).
 */
function isVendorGhost(sub: SubagentDetail): boolean {
  return (
    Boolean(sub.vendor) &&
    sub.status !== "running" &&
    !sub.prompt &&
    (!sub.title || sub.title === "Subagent") &&
    !sub.agentType &&
    sub.messages.length === 0 &&
    sub.sections.length === 0 &&
    sub.tools.length === 0
  );
}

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

/**
 * Whether a file path an agent's `tc` call sent is absolute (or `~`-based).
 * `tc` resolves paths against the agent's shell; the daemon's own folder is
 * the wrong base, so a relative path is refused rather than guessed at.
 */
function isAgentPathAbsolute(path: string): boolean {
  return isAbsolute(path) || /^~([\\/]|$)/.test(path);
}
/** Marks the MCP tools index note as delivered (once per compaction, like the skills index). */
const MCP_INDEX_MACRO_ID = "__mcp_index__";

/** What a sandboxed session's `tc browser` says. */
export const SANDBOX_BROWSER_REFUSAL = "The browser isn't available in a sandboxed session; use web fetch instead.";

export class SessionEngine {
  readonly store: SessionStore;
  readonly registry: ModelRegistry;
  readonly macros: MacroRegistry;
  readonly skills: SkillRegistry;
  /** MCP servers every agent reaches through the teacode MCP server and `tc mcp`. */
  readonly mcp: McpHub;
  /** Agent memory across sessions (`tc memory`, the index note; see memory/). */
  readonly memory: MemoryService;
  /** Per-device Openverse client for `![caption](✨words)` magic images. */
  readonly magicImages: OpenverseClient;
  /** Favicons of the sites tool cards name (tools/favicons.ts), for the apps' chips and Discord's stand-ins. */
  readonly favicons: FaviconService;
  private readonly resolvingMagicPaths = new Set<string>();
  readonly shells: ShellManager;
  /** Sandboxed sessions (sandbox/): their workers, network grants and kept write grants. */
  readonly sandbox: SandboxService;
  /** How a sandboxed session's web fetches and pages resolve host names before vetting them (tests replace it). */
  sandboxResolver: HostResolver = systemResolver;
  /** Vendor agents' sandboxes (Claude Code's srt hosts). */
  readonly vendorSandboxes: VendorSandboxes;
  /** Per-session tokens agents' shells call `/api/*` with (auth/agent-tokens.ts). */
  readonly agentTokens = new AgentTokens();
  private daemonHttpUrl: string | undefined;
  /** Approval modes and reviewers (see approvals/). */
  readonly approvals: Approvals;
  /** teacode's models as Anthropic models for Claude Code's classifier (served at `/anthropic/<secret>/`). */
  readonly anthropicGateway: AnthropicGateway;
  /** Where the approval settings are saved (the server's settings.json). */
  onApprovalsSaved: ((config: ApprovalsConfig) => void) | null = null;
  private readonly watcher: SectionWatcher;
  private readonly listeners = new Set<EventListener>();
  private readonly activeTurns = new Map<string, AbortController>();
  private readonly activeTurnInfo = new Map<string, TurnInfo>();
  private lastKnownUsageLimits: UsageLimit[] = [];
  /** Usage limits each model last reported in a turn (`provider/id`), for usageReset schedules. */
  private readonly reportedUsageLimits = new Map<string, UsageLimit[]>();
  private readonly activeSubagents = new Map<string, Set<string>>();
  private readonly activeModels = new Map<
    string,
    { model: ModelInfo; reasoning: ReasoningLevel; role?: AgentRole; researchBackend?: ResearchBackendKind }
  >();
  /** Sessions whose latest turn or subagent ended in an error (cleared on next turn). */
  private readonly sessionErrors = new Map<string, boolean>();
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
  /** Whether `tc web_search` has a backend and `tc browser` can run here (unavailable ones are left out of the prompt). */
  private capabilities = async (): Promise<{ webSearch: boolean; browser: boolean }> => ({
    webSearch: detectWebSearchAvailability(readSettings(teacodeHome()).webSearch).available,
    browser: (this.uiRouter?.canDispatch?.("browser") ?? false) || Boolean(await locateAgentBrowser(teacodeHome())),
  });
  /** Scheduled messages per session/subagent (see schedules.ts). */
  readonly schedules: Schedules;
  /** Compaction and context usage (engine/compactor.ts). */
  readonly compactor: SessionCompactor;
  /** Sessions' headless browsers: `tc browser` where the desktop can't serve it (browser/headless.ts). */
  readonly headless: HeadlessBrowsers;
  /** Resolves once every session's schedules are loaded and the timer is armed. */
  readonly schedulesReady: Promise<void>;
  private schedulerTimer: ReturnType<typeof setTimeout> | null = null;
  private schedulerAt = Infinity;
  private readonly scheduleFiredListeners = new Set<(event: ScheduleFiredEvent) => void>();
  /** Keys whose turn the user stopped: unread messages wait until they send, send now or resume. */
  private readonly stoppedKeys = new Set<string>();
  /** Keys whose vendor turn is being interrupted to deliver unread messages. */
  private readonly interrupting = new Set<string>();
  /** Lines (send-now notes) to put in front of the next message the key's agent reads. */
  private readonly pendingReadNotes = new Map<string, string[]>();
  /**
   * Messages handed to an agent that queued them for its next step (a Claude
   * Code steer), by message id: settled when it takes them in. A `queued`
   * message not here is left from before a restart (see readUnread).
   */
  private readonly queuedSteers = new Set<string>();
  private readonly messageLocks = new Map<string, Promise<void>>();
  /** Bumped when something may be waiting for a key, so a turn ending in a race still picks it up. */
  private readonly keyGenerations = new Map<string, number>();
  /** Vendor tool runs of each running turn, for the interrupt note. */
  private readonly turnTools = new Map<string, Map<string, ExternalToolRun>>();
  /** The step streaming now, by turn key: a tool teacode runs for the agent ends the text before it. */
  private readonly stepWriters = new Map<string, StepWriter>();
  /**
   * Turn keys reserved from the moment a turn is decided until it (and its
   * bookkeeping) finishes. With activeTurns this is what "busy" means; it
   * closes the gap where two sends could both start a loop.
   */
  private readonly busyKeys = new Set<string>();
  /**
   * A drain holds the key while it looks for waiting work; settles once it
   * either starts a turn or lets the key go. A send arriving meanwhile waits for
   * that decision instead of mistaking the idle key for a running turn.
   */
  private readonly drainProbes = new Map<string, Promise<void>>();
  private shuttingDown = false;
  /** Debounce timestamps for user-driven browser navigation notes, keyed by tabId. */
  private readonly lastUserNavNoteAt = new Map<string, number>();
  /** `tc switch` tickets (see switch-tickets.ts). */
  readonly switchTickets = new SwitchTickets();
  /** Agents' questions to the user (`tc ask`, see asks.ts). */
  readonly asks: AskService;
  /** Agents' guesses at the next prompt, for empty composers (see prompt-suggestions.ts). */
  readonly promptSuggestions: PromptSuggestions;
  /** Whether a message's author may still drive the session (owner, or a chat/drive guest of it). */
  private authorCanChat: (author: Author, sessionId: string) => boolean = (author) => author.kind === "owner";
  /** Which models an author may reach (the Discord adapter limits its guests to the owner's list). */
  private modelPolicy: ModelPolicy | null = null;
  /** Each session's latest author of a message that starts or steers its turns: who an agent's `tc delegate` and `tc switch` act for. */
  private readonly prompters = new Map<string, Author>();
  /** Extra context for a message (the Discord adapter: where it came from, and its tip). */
  private contextNoteProvider: ContextNoteProvider | null = null;
  /** The note for a prose lab run's messages, in place of contextNoteProvider's (discord/prose-lab.ts). */
  private labContextNoteProvider: ContextNoteProvider | null = null;
  /** Prose lab sessions: hidden from every list, mirror and notification (see isLabSession). */
  private readonly labSessions = new Set<string>();
  private deviceDirectory: DeviceDirectory | null = null;
  /** A `tc switch` waiting for the current turn to end, by session. */
  private readonly pendingHandovers = new Map<
    string,
    { target: Mention; from: string; fromMention?: Mention; text: string; author: Author }
  >();
  /** Each subagent's latest reply, by turn key, for `tc delegate --to`. */
  private readonly lastSubagentReplies = new Map<string, string>();
  /** Why each subagent's latest turn failed, by turn key (absent when it ended well): its parent is told. */
  private readonly subagentErrors = new Map<string, string>();
  /** Turns vendor agents started by themselves that wait to be shown, by turn key. */
  private readonly vendorTurns = new Map<string, { model: ModelInfo; count: number }>();
  /** Vendor tool cards of earlier turns whose background work still runs, by tool id. */
  private readonly vendorCarried = new Map<string, { sessionId: string; subagentId?: string; sessionKey: string; run: ExternalToolRun }>();
  /** Vendor agents' own subagents, by the vendor's id for them. */
  private readonly vendorAgents = new Map<string, VendorAgentState>();
  /** Replies being written now, for a client that opens a session mid-reply (see getSession). */
  readonly liveReplies = new LiveReplies();
  /** Vendor events are handled one at a time, in the order they came. */
  private vendorEventChain: Promise<void> = Promise.resolve();
  /** `tc switch --background`: models to answer the latest message too, in order, by session. */
  private readonly pendingSecondAnswers = new Map<string, { target: Mention; from: string; text: string }[]>();

  constructor(
    opts: {
      store?: SessionStore;
      registry?: ModelRegistry;
      macros?: MacroRegistry;
      skills?: SkillRegistry;
      mcp?: McpHub;
      /** Overrides for the sandbox core (tests: a fake worker, availability, staging). */
      sandbox?: Partial<SandboxServiceDeps>;
      memory?: MemoryService;
      /** Override Openverse client for tests. */
      magicImages?: OpenverseClient;
      favicons?: FaviconService;
      /** The headless browsers (tests: a fake launcher). */
      headless?: HeadlessBrowsers;
      /** Which optional tools this device has, for the prompt (tests: fixed, so prompts don't depend on the machine). */
      capabilities?: () => Promise<{ webSearch: boolean; browser: boolean }>;
    } = {},
  ) {
    if (opts.capabilities) this.capabilities = opts.capabilities;
    this.headless = opts.headless ?? defaultHeadlessBrowsers(teacodeHome());
    this.store = opts.store ?? new SessionStore();
    this.memory =
      opts.memory ?? new MemoryService({ home: teacodeHome(), sessionsRoot: () => absoluteSessionsRoot(defaultSessionsRoot()) });
    this.magicImages = opts.magicImages ?? new OpenverseClient({ home: teacodeHome() });
    this.favicons = opts.favicons ?? new FaviconService({ dir: join(teacodeHome(), "favicons"), resolve: (h) => this.sandboxResolver(h) });
    this.store.setSectionTransform((sessionId, content, transformOpts) =>
      this.resolveSectionMagicImages(sessionId, content, transformOpts.subagentId),
    );
    this.registry = opts.registry ?? new ModelRegistry();
    // Provider install progress, model-catalog changes and approval prompts.
    this.registry.setRunningTurns(() =>
      [...this.activeTurns.keys()].flatMap((key) => {
        const provider = this.activeModels.get(key)?.model.provider;
        return provider ? [{ sessionId: key.split(":")[0]!, provider }] : [];
      }),
    );
    this.registry.onEvent((event) => {
      this.emit(event);
      // Usage limits may have changed: a usageReset time may be known now.
      if (event.type === "provider.updated" || event.type === "models.updated") this.refreshUsageResets();
      if (event.type === "permission.requested" || event.type === "permission.resolved") {
        void this.emitSessionUpdated(event.sessionId);
      }
    });
    this.macros = opts.macros ?? new MacroRegistry();
    this.skills = opts.skills ?? new SkillRegistry({ chatRoot: this.store.paths.chatRoot });
    this.mcp =
      opts.mcp ??
      new McpHub({
        home: teacodeHome(),
        chatRoot: this.store.paths.chatRoot,
        onUpdated: (servers) => this.emit({ type: "mcp.updated", servers }),
        inert: defaultHubInert(),
      });
    this.compactor = new SessionCompactor({ store: this.store, registry: this.registry, emit: (e) => this.emit(e) });
    this.schedules = new Schedules(this.store.paths, (sessionId, schedule) => {
      this.bump(scheduleKey(sessionId, schedule.subagentId));
      this.emit({ type: "schedule.updated", sessionId, schedule });
      void this.emitSessionUpdated(sessionId);
      this.armScheduler();
    });
    this.schedulesReady = this.schedules.loadAll().then(() => this.armScheduler());
    this.asks = new AskService(this.store.paths, {
      emit: (event) => {
        this.emit(event);
        if ("sessionId" in event) void this.emitSessionUpdated(event.sessionId);
      },
      onResolved: (ask, waited) => this.onAskResolved(ask, waited),
    });
    this.registry.permissions.questionHandler = (question, signal) => this.askFromVendor(question, signal);
    this.promptSuggestions = new PromptSuggestions(
      (event) => this.emit(event),
      (sessionId, wanted) => this.registry.providers?.setPromptSuggestionsWanted(sessionId, wanted),
    );
    this.registry.providers?.onPromptSuggestion(({ sessionId, suggestion }) =>
      this.promptSuggestions.offer(sessionId, suggestion),
    );
    // Vendor agents between teacode's turns: turns they start themselves, background work, their own subagents.
    this.registry.onVendorEvent((event) => {
      this.vendorEventChain = this.vendorEventChain.then(() => this.onVendorEvent(event)).catch(() => {});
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
      onFinished: async (sessionId, tool, preview, logDisplayPath, wasBackgrounded, subagentId, ending) => {
        this.emit({ type: "tool.finished", sessionId, tool, subagentId });
        if (wasBackgrounded) {
          // To whichever agent ran it: a subagent was told it'd be notified too.
          const note = shellCompletedNote(tool.title, tool.exitCode ?? null, preview, logDisplayPath, ending);
          await this.injectNote(sessionId, note, subagentId);
          // Wake idle agent to react to completed background shell
          this.wakeAgent(sessionId, subagentId);
        }
      },
    });

    this.sandbox = new SandboxService({
      store: this.store,
      home: teacodeHome(),
      isTurnRunning: (sessionId) => this.isTurnRunning(sessionId),
      stopTurns: (sessionId) => this.stopAllTurns(sessionId),
      fork: async (sessionId, forkOpts) => (await this.forkSession(sessionId, { ...forkOpts, sandboxed: true })).id,
      sessionChanged: (sessionId) => void this.emitSessionUpdated(sessionId),
      daemonUrl: () => this.daemonHttpUrl,
      resolveHost: (host) => this.sandboxResolver(host),
      shell: () => {
        const shell = resolveBashExecutable();
        return shell.kind === "bash" ? shell.binary : null;
      },
      ...opts.sandbox,
    });
    this.shells.setSandbox(this.sandbox);
    // Friends' messages waiting in a session that just left the sandbox may only steer from now on.
    this.store.onSandboxOff((sessionId) => void this.markFriendsSteerOnly(sessionId).catch(() => {}));
    // Vendor agents in sandboxed sessions: Claude Code inside srt, the rest refused.
    this.vendorSandboxes = attachVendorSandboxes({
      sandbox: this.sandbox,
      registry: this.registry,
      agentToken: (sessionId) => this.agentTokens.issue(sessionId, { sandboxed: true }),
    });
    this.shells.setSessionTokens((sessionId, tokenOpts) => this.agentTokens.issue(sessionId, tokenOpts));
    // Kept write grants of sessions deleted while the daemon was down, and expired network grants.
    void this.sandbox.sweepOnStart();

    const turnKeyOf = (sessionId: string, subagentId?: string) => (subagentId ? `${sessionId}:${subagentId}` : sessionId);
    this.approvals = new Approvals({
      registry: this.registry,
      shells: this.shells,
      store: this.store,
      turnModel: (sessionId, subagentId) => this.activeModels.get(turnKeyOf(sessionId, subagentId))?.model,
      sessionModel: async (sessionId) => {
        const meta = await this.store.loadMeta(sessionId);
        return meta ? this.registry.resolveMention(meta.activeAgents[0])?.model : undefined;
      },
      emit: (event) => this.emit(event),
      tellAgent: async (sessionId, subagentId, text) => {
        await this.injectNote(sessionId, text, subagentId);
        this.wakeAgent(sessionId, subagentId);
      },
      save: (config) => this.onApprovalsSaved?.(config),
      onSessionChanged: (sessionId) => void this.emitSessionUpdated(sessionId),
    });
    this.shells.setGate((req) => this.approvals.shellGate(req, this.activeTurns.get(turnKeyOf(req.sessionId, req.subagentId))?.signal));
    this.registry.permissions.policy = this.approvals;
    this.anthropicGateway = new AnthropicGateway({ stream: (req) => this.registry.stream(req) });
    this.registry.permissions.modelGateway = this.anthropicGateway;

    const pinnedCache = new Map<string, Set<string>>();
    this.watcher = new SectionWatcher(
      this.store.paths,
      (sessionId, filePath, displayPath) => {
        const set = pinnedCache.get(sessionId);
        return Boolean(set && (set.has(filePath) || set.has(displayPath)));
      },
      (sessionId, section) => {
        // Resolve magic images added via `tc edit` / file edits on response files.
        const handleSection = async () => {
          let current = section;
          if (
            this.magicImagesEnabled() &&
            hasMagicImageSyntax(current.content) &&
            !this.resolvingMagicPaths.has(current.path)
          ) {
            this.resolvingMagicPaths.add(current.path);
            try {
              const resolved = await this.resolveSectionMagicImages(sessionId, current.content, current.subagentId);
              if (resolved !== current.content) {
                await writeFile(current.path, resolved, "utf8");
                current = { ...current, content: resolved, updatedAt: new Date().toISOString() };
              }
            } catch {
              // Keep original content on unexpected error
            } finally {
              this.resolvingMagicPaths.delete(current.path);
            }
          }
          // The file alone doesn't say who wrote it: the log does.
          const author = await this.store
            .sectionAuthor(sessionId, current.id, current.subagentId)
            .catch(() => undefined);
          // The notice of a reply's last write can come after a `/clear`: it mustn't bring the reply back.
          if (await this.store.isSectionHidden(sessionId, current.id, current.subagentId).catch(() => false)) return;
          this.emit({
            type: "section.updated",
            sessionId,
            section: author ? { ...current, agentId: author.agent, author } : current,
          });
        };
        void handleSection();
      },
    );
  }

  magicImagesEnabled(): boolean {
    return this.magicImages.getSettings().enabled === true;
  }

  private async resolveSectionMagicImages(
    sessionId: string,
    content: string,
    subagentId?: string,
  ): Promise<string> {
    if (!this.magicImagesEnabled() || !hasMagicImageSyntax(content)) return content;
    const sessionChatDir = getSessionChatDir(this.store.paths, sessionId);
    const displayPrefix = `~/.chat/${sessionId}`;
    const result = await resolveMagicImages(content, {
      client: this.magicImages,
      sessionChatDir,
      displayPrefix,
    });
    if (result.resolvedCount > 0 || result.failures.length > 0) {
      await this.store
        .appendLog(
          sessionId,
          {
            type: "magic_images",
            resolved: result.resolvedCount,
            failed: result.failures.length,
            apiCalls: result.apiCalls,
            cacheHits: result.cacheHits,
            durationMs: result.durationMs,
          } as never,
          subagentId,
        )
        .catch(() => {});
    }
    const failNote = magicImagesFailureNote(result.failures);
    if (failNote) {
      await this.injectNote(sessionId, formatNote(failNote), subagentId).catch(() => {});
    }
    return result.content;
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** What device mentions are told about (the mesh's view; set by the server). */
  setDeviceDirectory(dir: DeviceDirectory | null): void {
    this.deviceDirectory = dir;
  }

  /** A device's pill label: this device's or a peer's name, else its id. */
  deviceLabelOf(deviceId: string): string {
    const dir = this.deviceDirectory;
    if (!dir) return deviceId;
    const self = dir.self();
    if (self.deviceId === deviceId) return self.name;
    return dir.peers().find((p) => p.deviceId === deviceId)?.name || deviceId;
  }

  /**
   * The note for devices a message names that the agent's context window
   * hasn't heard of yet (see devicesInContext); null when there are none.
   * Built from this daemon's view, which is the agent's: a peer session's
   * message is composed on the peer.
   */
  private async deviceNoteFor(
    sessionId: string,
    subagentId: string | undefined,
    devices: readonly { deviceId: string; label: string }[],
  ): Promise<string | null> {
    if (devices.length === 0) return null;
    const known = devicesInContext(await this.store.readLog(sessionId, subagentId));
    const fresh = devices.filter((d) => !known.has(d.deviceId));
    if (fresh.length === 0) return null;
    const dir: DeviceDirectory = this.deviceDirectory ?? {
      self: () => ({ deviceId: "", name: "", os: process.platform }),
      peers: () => [],
      modelCount: () => 0,
      mcpServers: () => [],
    };
    const body = deviceNoteBody(dir, fresh, Date.now());
    return body ? deviceMentionNote(body) : null;
  }

  /** The server's check of a message author's current access (tickets act with it). */
  setAuthorAccessCheck(check: (author: Author, sessionId: string) => boolean): void {
    this.authorCanChat = check;
  }

  /**
   * Whether `author` may drive the session now (`tc switch` tickets, hand-back
   * tickets): their access, and a friend only while the session is sandboxed
   * (outside it a friend may only steer the running turn).
   */
  private authorMayDrive(author: Author, sessionId: string): boolean {
    if (isFriendAuthor(author) && !this.sandboxedNow(sessionId)) return false;
    return this.authorCanChat(author, sessionId);
  }

  /** Where sandboxedNow reads from instead of the session metas (tests: a fake sandbox). */
  private sandboxState: { sandboxedNow(sessionId: string): boolean | undefined } | null = null;

  /**
   * Read whether sessions are sandboxed from `state` instead of their metas
   * (a test's fake sandbox; it calls sandboxTurnedOff itself). Null: the metas.
   */
  setSandboxState(state: { sandboxedNow(sessionId: string): boolean | undefined } | null): void {
    this.sandboxState = state;
  }

  /**
   * Whether the session is sandboxed now, without an await (the meta as last
   * loaded or saved; unknown counts as not, failing closed for friends).
   */
  private sandboxedNow(sessionId: string): boolean {
    return (this.sandboxState ?? this.store).sandboxedNow(sessionId) === true;
  }

  /** The session left the sandbox (the meta save says so itself; a fake sandbox calls this). */
  sandboxTurnedOff(sessionId: string): Promise<void> {
    return this.markFriendsSteerOnly(sessionId);
  }

  /**
   * The session left the sandbox: every friend's message still unread there (main
   * chat and subagents) is marked steer-only, so none of them starts a turn
   * outside it (they're read as notes, or steer a turn already running).
   * readUnread treats them so even before the mark lands.
   */
  private async markFriendsSteerOnly(sessionId: string): Promise<void> {
    const subagents = await this.store.listSubagentMetas(sessionId).catch(() => []);
    for (const subagentId of [undefined, ...subagents.map((s) => s.id)]) {
      await this.withMessageLock(scheduleKey(sessionId, subagentId), async () => {
        const entries = await this.store.readLog(sessionId, subagentId).catch(() => []);
        for (const m of unreadMessages(entries)) {
          if (m.steerOnly || m.noFollowUp || !isFriendAuthor(m.entry.author)) continue;
          await this.store.appendLog(sessionId, { type: "message_state", messageId: m.entry.id, change: "steerOnly" }, subagentId);
        }
      });
    }
  }

  /**
   * Limit the models an author may reach: a message of theirs that addresses a
   * model outside the policy is refused (ModelPolicyError) before it is
   * recorded, and `tc delegate` / `tc switch` on a turn they prompted can't
   * reach one either (the agent gets the refusal as the tool's error).
   */
  setModelPolicy(policy: ModelPolicy | null): void {
    this.modelPolicy = policy;
  }

  /** The refusal for `author` using `model`, or null. */
  private modelRefusal(sessionId: string, author: Author, model: ModelInfo, why: "message" | "agent"): string | null {
    return this.modelPolicy?.({ sessionId, author, model, for: why }) ?? null;
  }

  /**
   * Who the session's running turn acts for: its latest message author, else
   * (after a restart) the last one in its log. Null: none known (the owner's).
   */
  private async promptingAuthor(sessionId: string): Promise<Author | null> {
    const known = this.prompters.get(sessionId);
    if (known) return known;
    const entries = await this.store.readLog(sessionId).catch(() => []);
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!;
      if (e.type !== "user" || e.noFollowUp || e.sender === "parent") continue;
      return e.author ?? null;
    }
    return null;
  }

  /** The refusal for the agent on the session's turn reaching `model`, or null (see setModelPolicy). */
  private async agentModelRefusal(sessionId: string, model: ModelInfo): Promise<string | null> {
    if (!this.modelPolicy) return null;
    const author = await this.promptingAuthor(sessionId);
    return author ? this.modelRefusal(sessionId, author, model, "agent") : null;
  }

  /** Throws ModelPolicyError when a message names (as who answers) a model its author may not reach. */
  private async enforceModelPolicy(opts: ChatSendOptions, author: Author): Promise<void> {
    if (!this.modelPolicy || opts.noFollowUp) return;
    const handles = expandModelHandles(opts.text, (p, id) => this.registry.findModel(p, id));
    const merged = this.mergeMentions(opts.text, opts.mentions ?? []);
    const { addressed } = this.splitMentions(handles.routing, merged);
    let named = false;
    for (const mention of addressed) {
      const resolved = this.registry.resolveMention(mention);
      if (!resolved) continue;
      named = true;
      const refusal = this.modelRefusal(opts.sessionId, author, resolved.model, "message");
      if (refusal) throw new ModelPolicyError(refusal);
    }
    if (named) return;
    // No model named: the session's responder answers. A subagent tab keeps its own model.
    if (opts.subagentId) return;
    const meta = await this.store.loadMeta(opts.sessionId);
    const resolved = this.registry.resolveMention(meta?.activeAgents[0]);
    const refusal = resolved ? this.modelRefusal(opts.sessionId, author, resolved.model, "message") : null;
    if (refusal) throw new ModelPolicyError(refusal);
  }

  /**
   * A note added to each message the main agent reads (and a tip, once per
   * context window), e.g. where a Discord message came from. Keep both short
   * and stable: they sit in the prompt.
   */
  setContextNoteProvider(provider: ContextNoteProvider | null): void {
    this.contextNoteProvider = provider;
  }

  /** The context note for prose lab sessions' messages (no Discord channel stands behind them). */
  setLabContextNoteProvider(provider: ContextNoteProvider | null): void {
    this.labContextNoteProvider = provider;
  }

  /** Mark `sessionId` as a prose lab run (its meta says `lab: true`); deleting it forgets it. */
  markLabSession(sessionId: string): void {
    this.labSessions.add(sessionId);
  }

  /**
   * A prose lab run: only the lab page sees it. Clients that list sessions,
   * mirror them to Discord or notify about them leave its events alone.
   */
  isLabSession(sessionId: string): boolean {
    return this.labSessions.has(sessionId);
  }

  /** Where agents call back (`/api/*`) and the bearer token they must send. */
  setDaemonHttpUrl(url: string, token?: string): void {
    this.daemonHttpUrl = url;
    this.shells.setDaemonHttpUrl(url, token);
    this.registry.setDaemonHttpUrl(url, token);
    this.anthropicGateway.setDaemonUrl(url);
  }

  /**
   * A sandboxed session's folders, where daemon-side tools may read and write
   * for it (see sandbox/limits.ts). Null: the session runs unsandboxed and
   * `force` (a sandboxed shell's token) isn't set.
   */
  /** A sandboxed session's shell folders (sandbox/agent-paths.ts); undefined when it isn't sandboxed. */
  async shellDirs(sessionId: string): Promise<ShellDirs | undefined> {
    const meta = await this.store.loadMeta(sessionId).catch(() => null);
    return meta ? this.sandbox.shellDirs(meta) : undefined;
  }

  async sandboxRoots(sessionId: string, force = false): Promise<string[] | null> {
    const meta = await this.store.loadMeta(sessionId).catch(() => null);
    if (!meta) return force ? [] : null;
    if (!force && !meta.sandbox?.enabled) return null;
    return this.sandbox.sessionRoots(meta);
  }

  /** Why the daemon won't open `path` for a sandboxed session; null when it may (or the session isn't sandboxed). */
  async sandboxPathRefusal(sessionId: string, path: string, what?: string, force = false): Promise<string | null> {
    const roots = await this.sandboxRoots(sessionId, force);
    if (!roots) return null;
    return sandboxPathRefusal(path, roots, what);
  }

  /**
   * Why a sandboxed session's browser or web fetch may not load `url`; null
   * when it may. Hosts go through the sandbox's network policy (default
   * allowlist, folder and turn grants, else a person is asked).
   */
  async sandboxUrlRefusal(sessionId: string, url: string, opts: { allowBlank: boolean; force?: boolean }): Promise<string | null> {
    return (await this.sandboxUrlCheck(sessionId, url, opts)).refusal;
  }

  /**
   * sandboxUrlRefusal, and when it may load: how its host was approved (the
   * default list, a search's results, or a person). No `via`: not sandboxed, or a blank page.
   */
  async sandboxUrlCheck(
    sessionId: string,
    url: string,
    opts: { allowBlank: boolean; force?: boolean },
  ): Promise<{ refusal: string | null; via?: SiteVia; by?: string }> {
    if (!opts.force && !(await this.sandbox.isSandboxed(sessionId))) return { refusal: null };
    const verdict = classifySandboxUrl(url, { allowBlank: opts.allowBlank });
    if (!verdict.ok) return { refusal: verdict.reason };
    if (verdict.blank) return { refusal: null };
    // A name that resolves to this machine or a private network is refused before anyone is
    // asked, and before any grant counts (a search can return such a name too).
    // (Web fetches also connect to the vetted address itself: runWebFetch's `pin`.)
    const vetted = await vetHost(verdict.host, this.sandboxResolver);
    if (!vetted.ok) return { refusal: `Not opened: ${vetted.reason}` };
    const answer = await this.sandbox.checkNetwork(sessionId, verdict.host, verdict.port);
    if (!answer.allow) return { refusal: `Not opened: ${answer.reason}.` };
    return answer.by ? { refusal: null, via: answer.via, by: answer.by } : { refusal: null, via: answer.via };
  }

  /** Why a sandboxed session can't hand work to `model`; null when it can (or the session isn't sandboxed). */
  private async sandboxModelRefusalFor(sessionId: string, model: ModelInfo, force = false): Promise<string | null> {
    if (!force && !(await this.sandbox.isSandboxed(sessionId))) return null;
    return sandboxModelRefusal(model);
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
    memoryUndo?: ToolRunInfo["memoryUndo"];
    /** The sites the call opened or a search returned (favicon chips; see ToolRunInfo.sites). */
    sites?: ToolSite[];
  }): Promise<{ info: ToolRunInfo; mediaSupported?: boolean; mediaHint?: string; note?: string }> {
    await this.closeStepText(opts.sessionId, opts.subagentId);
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
      ...(opts.memoryUndo ? { memoryUndo: opts.memoryUndo } : {}),
      ...(opts.sites?.length ? { sites: opts.sites } : {}),
    };
    // Their icons are fetched now (only ever for sites a card names), for the chips and Discord.
    if (opts.sites?.length) this.favicons.allow(opts.sites.map((s) => s.host));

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

  // --- `tc ask` -----------------------------------------------------------------

  /** Who is asking, for the card: the model running that key's turn ("Claude Code"). */
  askingAgentLabel(sessionId: string, subagentId?: string): string | undefined {
    const active = this.activeModels.get(scheduleKey(sessionId, subagentId));
    return active ? this.modelLabel(active.model) : undefined;
  }

  /** Nobody was blocked on the ask (`--needed-to-continue=false`, a restart): tell the agent with a note. */
  private async onAskResolved(ask: AskInfo, waited: boolean): Promise<void> {
    if (waited) return;
    await this.injectNote(ask.sessionId, askReadyNote(ask), ask.subagentId);
    this.wakeAgent(ask.sessionId, ask.subagentId);
  }

  /** Claude's own AskUserQuestion, shown as an ask card and answered the way Claude expects. */
  private async askFromVendor(
    question: VendorQuestion,
    signal?: AbortSignal,
  ): Promise<{ answers: Record<string, string> } | { dismissed: string } | { aborted: true }> {
    const parsed = parseAskQuestions(question.input);
    if (!parsed.ok) throw new Error(parsed.errors.join("\n"));
    const ask = await this.asks.create({
      sessionId: question.sessionId,
      subagentId: question.subagentId,
      questions: parsed.questions,
      agent: getProviderSpec(question.providerId)?.displayName ?? this.askingAgentLabel(question.sessionId, question.subagentId),
    });
    let current: AskInfo | null = ask;
    while (current?.status === "pending" && !signal?.aborted) {
      current = await this.asks.wait(ask.sessionId, ask.id, 60_000, signal);
    }
    if (current?.status === "answered") return { answers: claudeAnswers(current) };
    if (current?.status === "dismissed") {
      return { dismissed: `The user dismissed the questions without answering${current.reason ? `: ${current.reason}` : "."}` };
    }
    return { aborted: true };
  }

  // --- `tc switch` -------------------------------------------------------------

  /** "Claude Code" for a vendor agent, the model's own name otherwise. */
  private modelLabel(model: ModelInfo): string {
    return getProviderSpec(model.provider)?.displayName ?? model.displayName;
  }

  /**
   * A model's name in switch notes and handovers, specific enough to tell two
   * models of one agent apart: "Sonnet 5.5 (Claude Code)", "Qwen 9B · box".
   */
  private handoffLabel(model: ModelInfo): string {
    const name = pillLabel(model);
    const agent = getProviderSpec(model.provider)?.displayName;
    return agent && !name.toLowerCase().includes(agent.toLowerCase()) ? `${name} (${agent})` : name;
  }

  /**
   * The first mention the message starts with, plus models picked without
   * being typed (`addressed`: they answer, as before), and the rest (`named`:
   * models the user only talks about or names after the first, offered to the
   * agent through a note).
   */
  private splitMentions(text: string, merged: Mention[]): { addressed: Mention[]; named: Mention[] } {
    const byAlias = new Map(merged.map((m) => [m.agent.toLowerCase(), m] as const));
    const typed = new Set<string>();
    const anywhere = /(?:^|\s)@([A-Za-z][A-Za-z0-9._-]*(?:\s+Researcher)?)/gi;
    for (let m = anywhere.exec(text); m; m = anywhere.exec(text)) typed.add(m[1]!.toLowerCase());

    const lead = /^\s*@([A-Za-z][A-Za-z0-9._-]*(?:\s+Researcher)?)(?:\s+#\d+)?[,:]?(?=\s|$)/i.exec(text);
    const first = lead ? byAlias.get(lead[1]!.toLowerCase()) : undefined;
    const picked = merged.filter((m) => !typed.has(m.agent.toLowerCase()) && m !== first);
    const addressed = [...(first ? [first] : []), ...picked];
    return { addressed, named: merged.filter((m) => !addressed.includes(m)) };
  }

  /**
   * The note for everyone a message names besides whoever answers it (see
   * mentionNote): each other model with a single-use `tc switch` ticket (when
   * the author may drive the session, and only in the main chat), and the
   * session's subagent instances it names. Null when there is nothing to offer.
   */
  private async mentionNoteFor(
    sessionId: string,
    opts: {
      models: Mention[];
      instances: { subagentId: string; label: string }[];
      current: { model: ModelInfo; reasoning: ReasoningLevel } | null | undefined;
      author: Author;
      originText: string;
      /** The subagent tab the message went to: no tickets, and it isn't offered itself. */
      subagentId?: string;
    },
  ): Promise<string | null> {
    const canSwitch = !opts.subagentId && this.authorMayDrive(opts.author, sessionId);
    const group = this.switchTickets.newGroup();
    const seen = new Set<string>();
    const models: MentionedModel[] = [];
    for (const mention of opts.models) {
      const resolved = this.registry.resolveMention(mention);
      if (!resolved || this.registry.unavailableReason(resolved.model)) continue;
      const key = `${resolved.model.provider}/${resolved.model.id}/${resolved.reasoning}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const current = opts.current;
      if (
        current &&
        current.model.provider === resolved.model.provider &&
        current.model.id === resolved.model.id &&
        current.reasoning === resolved.reasoning
      ) {
        continue; // the agent already answering
      }
      const label = this.handoffLabel(resolved.model);
      const ticket = canSwitch
        ? this.switchTickets.mint({
            sessionId,
            target: {
              agent: mention.agent,
              provider: resolved.model.provider,
              model: resolved.model.id,
              reasoning: resolved.reasoning,
            },
            targetLabel: label,
            originText: opts.originText,
            author: opts.author,
            group,
            kind: "mention",
          }).id
        : undefined;
      models.push({ label, ticket, ref: modelRef(resolved.model, resolved.reasoning) });
    }

    const instances: MentionedInstance[] = [];
    if (opts.instances.length > 0) {
      const metas = await this.store.listSubagentMetas(sessionId);
      for (const { subagentId, label } of opts.instances) {
        if (subagentId === opts.subagentId || instances.some((i) => i.id === subagentId)) continue;
        const meta = metas.find((m) => m.id === subagentId);
        if (!meta) continue;
        instances.push({ label, id: subagentId, status: meta.status, title: meta.title });
      }
    }
    return mentionNote(models, instances);
  }

  /**
   * `tc switch <ticket>`: make the ticket's model the session's responder.
   * It answers the user's message once the current turn ends (at once if
   * none is running), told who handed over and how to hand back.
   *
   * `background`: the ticket's model only answers the message too, in a turn
   * of its own right after the current one. Two turns never run at once on
   * one chat (one turn key, one vendor session, one section author at a time),
   * so the second answer queues behind the first instead of running alongside.
   */
  async switchResponder(opts: {
    sessionId: string;
    ticket: string;
    subagentId?: string;
    /** `--background`: the ticket's model answers too, after this turn, and the responder stays. */
    background?: boolean;
    /** The caller's token is a sandboxed shell's (limits apply even if the session's sandbox was turned off). */
    sandboxed?: boolean;
  }): Promise<{ ok: boolean; content: string }> {
    const fail = (content: string) => ({ ok: false, content });
    if (opts.subagentId) return fail("tc switch only works for the main chat's agent.");
    const ticketId = opts.ticket.trim();
    if (!ticketId) return fail("Missing ticket. Usage: tc switch <ticket>");
    const meta = await this.store.loadMeta(opts.sessionId);
    if (!meta) return fail(`Session ${opts.sessionId} not found.`);

    // Checks that don't use the ticket up come first.
    const peek = this.switchTickets.get(ticketId);
    let target: { model: ModelInfo; reasoning: ReasoningLevel } | null = null;
    if (peek && peek.sessionId === opts.sessionId && peek.state === "open") {
      if (!this.authorMayDrive(peek.author, opts.sessionId)) {
        return fail(`Ticket ${peek.id} can't be used: whoever wrote that message can no longer chat here.`);
      }
      target = this.registry.resolveMention(peek.target);
      const unavailable = target ? this.registry.unavailableReason(target.model) : `${peek.targetLabel} isn't available.`;
      if (unavailable) return fail(unavailable);
      const refused = target ? await this.agentModelRefusal(opts.sessionId, target.model) : null;
      if (refused) return fail(refused);
    }
    // A sandboxed session's responder must work inside its sandbox too.
    {
      const peeked = peek && peek.sessionId === opts.sessionId ? this.registry.resolveMention(peek.target) : null;
      const refused = peeked ? await this.sandboxModelRefusalFor(opts.sessionId, peeked.model, opts.sandboxed) : null;
      if (refused) return fail(refused);
    }
    const running = this.activeModels.get(opts.sessionId);
    const from =
      (this.activeTurns.has(opts.sessionId) && running ? running : null) ??
      this.registry.resolveMention(meta.activeAgents[0]);
    if (
      target &&
      from &&
      from.model.provider === target.model.provider &&
      from.model.id === target.model.id &&
      from.reasoning === target.reasoning
    ) {
      return fail(`${peek!.targetLabel} is already answering.`);
    }

    // A background switch leaves the message's other tickets open: the user may want several answers.
    const taken = this.switchTickets.take(ticketId, opts.sessionId, { keepGroup: opts.background });
    if (!taken.ok) return fail(taken.error);
    const ticket = taken.ticket;

    const fromLabel = from ? this.handoffLabel(from.model) : "The previous agent";
    if (opts.background) {
      const queue = this.pendingSecondAnswers.get(opts.sessionId) ?? [];
      queue.push({ target: ticket.target, from: fromLabel, text: ticket.originText });
      this.pendingSecondAnswers.set(opts.sessionId, queue);
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        tool: "handover",
        title: `${fromLabel} asked ${ticket.targetLabel} to answer too`,
        status: "completed",
      });
      this.bump(opts.sessionId);
      this.drain(opts.sessionId);
      return {
        ok: true,
        content: `${ticket.targetLabel} will also answer the user's message, in its own reply, after your turn. Keep answering as usual.`,
      };
    }
    const fromMention: Mention | undefined = from
      ? {
          agent:
            meta.activeAgents[0] && this.registry.resolveMention(meta.activeAgents[0])?.model.id === from.model.id
              ? meta.activeAgents[0].agent
              : from.model.agentAlias,
          provider: from.model.provider,
          model: from.model.id,
          reasoning: from.reasoning,
        }
      : undefined;

    const seen = new Set<string>();
    this.store.pickAgents(
      meta,
      [ticket.target, ...meta.activeAgents].filter((m) => {
        const k = m.agent.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      }),
    );
    await this.store.saveMeta(meta);
    this.emit({
      type: "session.updated",
      session: this.enrichSummary(this.store.toSummary(meta, 0, 0), this.isBusy(opts.sessionId)),
    });

    await this.reportCliToolEvent({
      sessionId: opts.sessionId,
      tool: "handover",
      title: `${fromLabel} handed over to ${ticket.targetLabel}`,
      status: "completed",
    });

    // The hand-back ticket is minted when the new turn starts, after any
    // newer user message is read (which would end it).
    this.pendingHandovers.set(opts.sessionId, {
      target: ticket.target,
      from: fromLabel,
      fromMention,
      text: ticket.originText,
      author: ticket.author,
    });
    this.bump(opts.sessionId);
    this.drain(opts.sessionId);
    return {
      ok: true,
      content: `Handed over to ${ticket.targetLabel}. End your turn now without answering; ${ticket.targetLabel} will answer the user's message.`,
    };
  }

  /**
   * Start the next second answer a `tc switch --background` asked for: a note
   * quoting the message, then a turn for that model alone (the responder stays).
   */
  private async takeSecondAnswer(sessionId: string): Promise<AgentLoopOptions | null> {
    const queue = this.pendingSecondAnswers.get(sessionId);
    const next = queue?.shift();
    if (!queue?.length) this.pendingSecondAnswers.delete(sessionId);
    if (!next) return null;
    const target = this.registry.resolveMention(next.target);
    if (!target || this.registry.unavailableReason(target.model)) return this.takeSecondAnswer(sessionId);
    await this.injectNote(sessionId, secondAnswerNote({ from: next.from, text: next.text }));
    return { primaryMention: next.target };
  }

  /** Start the turn a `tc switch` asked for: the hand-back note first, then the new responder. */
  private async takePendingHandover(sessionId: string): Promise<AgentLoopOptions | null> {
    const data = this.pendingHandovers.get(sessionId);
    if (!data) return null;
    this.pendingHandovers.delete(sessionId);
    const handBack =
      data.fromMention && this.authorMayDrive(data.author, sessionId)
        ? this.switchTickets.mint({
          sessionId,
          target: data.fromMention,
          targetLabel: data.from,
          originText: data.text,
          author: data.author,
          group: this.switchTickets.newGroup(),
          kind: "handback",
        })
      : undefined;
    await this.injectNote(
      sessionId,
      handoverNote({
        from: data.from,
        text: data.text,
        handBackTicket: handBack?.id,
      }),
    );
    return { primaryMention: data.target };
  }

  /**
   * Who is writing a section in this chat (or subagent) right now: the model
   * running its turn, else (main chat) whoever answers next.
   */
  private async currentSectionAuthor(sessionId: string, subagentId?: string): Promise<SectionAuthor | undefined> {
    const running = this.activeModels.get(scheduleKey(sessionId, subagentId));
    if (running) return sectionAuthorOf(running);
    if (subagentId) return undefined; // a subagent only writes while its turn runs
    const meta = await this.store.loadMeta(sessionId);
    const resolved = this.registry.resolveMention(meta?.activeAgents[0]);
    return resolved ? sectionAuthorOf(resolved) : undefined;
  }

  async sendUserMessage(opts: {
    sessionId: string;
    content: string;
    subagentId?: string;
    parentToolId?: string;
  }): Promise<{ toolResultText: string; displayPath: string }> {
    const res = await executeWriteTool({
      store: this.store,
      sessionId: opts.sessionId,
      content: opts.content,
      author: await this.currentSectionAuthor(opts.sessionId, opts.subagentId),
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

  async isLicensingTurn(sessionId: string, subagentId?: string): Promise<boolean> {
    const key = subagentId ? `${sessionId}:${subagentId}` : sessionId;
    if (this.activeModels.get(key)?.role === "licensing") {
      return true;
    }
    if (subagentId) {
      const subMeta = await this.store.loadSubagentMeta(sessionId, subagentId);
      if (subMeta?.role === "licensing") return true;
    }
    return false;
  }

  private readonly webEvidence = new WebEvidenceStore();
  private peerWebSearch: ((deviceId: string, query: string, limit?: number) => Promise<unknown>) | null = null;

  /** Registers the mesh RPC hook for querying a linked peer's shared SearXNG instance. */
  setPeerWebSearch(fn: ((deviceId: string, query: string, limit?: number) => Promise<unknown>) | null): void {
    this.peerWebSearch = fn;
  }

  async runWebSearch(opts: {
    sessionId: string;
    query: string;
    limit?: number;
    subagentId?: string;
    parentToolId?: string;
  }): Promise<{ output: string; backend?: string; isError?: boolean; statusCode?: number }> {
    const query = opts.query.trim();
    const limit =
      typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit > 0
        ? Math.min(Math.floor(opts.limit), 20)
        : 8;
    const title = query.slice(0, 80) || "web_search";

    const ws = readSettings(teacodeHome()).webSearch;
    if (ws?.backend !== "none") {
      const cached = this.webEvidence.getCachedSearch(opts.sessionId, query, limit);
      if (cached) {
        await this.reportCliToolEvent({
          sessionId: opts.sessionId,
          subagentId: opts.subagentId,
          parentToolId: opts.parentToolId,
          tool: "web_search",
          title,
          status: "completed",
          detail: cached.backend,
          output: cached.output,
          sites: await this.searchSites(opts.sessionId, cached.urls),
        });
        return { output: cached.output, backend: cached.backend };
      }
    }

    const peerId = ws?.peerId;
    const peerSearch =
      peerId && this.peerWebSearch
        ? async (q: string, lim: number) => (await this.peerWebSearch!(peerId, q, lim)) as SearxngResponse
        : undefined;
    try {
      const res = await executeWebSearch({
        query,
        limit,
        backend: ws?.backend,
        searxngUrl: ws?.searxngUrl,
        peerSearch,
        registerUrl: (u) => this.webEvidence.registerUrl(opts.sessionId, u),
      });
      this.webEvidence.putSearch(opts.sessionId, query, limit, res.output, res.backend, Date.now(), res.urls);
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "web_search",
        title,
        status: "completed",
        detail: res.backend,
        output: res.output,
        sites: await this.searchSites(opts.sessionId, res.urls),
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

  /**
   * A search's result hosts as chips. In a sandboxed session they are also its
   * search grants for the rest of the turn ("Open sites from web results
   * without asking"): only here, from the daemon's own search backend's results.
   */
  private async searchSites(sessionId: string, urls: readonly string[]): Promise<ToolSite[]> {
    const hosts = [...new Set(searchResultHosts(urls).map((h) => h.host))];
    if (!(await this.sandbox.isSandboxed(sessionId))) return hosts.map((host) => ({ host }));
    const granted = new Set(this.sandbox.grantSearchResults(sessionId, urls));
    return hosts.map((host) => (granted.has(host) ? { host, via: "search" as const } : { host }));
  }

  async runWebFetch(opts: {
    sessionId: string;
    url: string;
    focus?: string;
    subagentId?: string;
    parentToolId?: string;
    sandboxed?: boolean;
  }): Promise<{ output: string; backend?: string; isError?: boolean; statusCode?: number }> {
    let targetUrl = opts.url.trim();
    if (/^\[?w\d+\]?$/i.test(targetUrl)) {
      const resolvedRef = this.webEvidence.resolveRef(opts.sessionId, targetUrl);
      if (!resolvedRef) {
        return {
          output: `Unknown web reference "${targetUrl}". Run \`tc web_search\` first or pass a full http(s) URL.`,
          isError: true,
        };
      }
      targetUrl = resolvedRef;
    }

    const firstCheck = await this.sandboxUrlCheck(opts.sessionId, targetUrl, { allowBlank: false, force: opts.sandboxed });
    if (firstCheck.refusal) return { output: firstCheck.refusal, isError: true, statusCode: 403 };
    // The site it ends up on (redirects included) and how that was approved, for the card's chip.
    let lastHost = urlHost(targetUrl);
    let lastVia = firstCheck.via;
    let lastBy = firstCheck.by;
    const siteOf = (finalUrl?: string): ToolSite[] => {
      const host = (finalUrl && urlHost(finalUrl)) || lastHost;
      if (!host) return [];
      if (!lastVia || host !== lastHost) return [{ host }];
      return [lastBy ? { host, via: lastVia, by: lastBy } : { host, via: lastVia }];
    };

    let title = targetUrl;
    try {
      const u = new URL(targetUrl);
      title = `${u.hostname}${u.pathname === "/" ? "" : u.pathname}`.slice(0, 80);
    } catch {
      title = targetUrl.slice(0, 80) || "web_fetch";
    }

    const cached = this.webEvidence.getCachedPage(opts.sessionId, targetUrl, { focus: opts.focus });
    if (cached) {
      await this.reportCliToolEvent({
        sessionId: opts.sessionId,
        subagentId: opts.subagentId,
        parentToolId: opts.parentToolId,
        tool: "web_fetch",
        title,
        path: cached.url,
        status: "completed",
        detail: opts.focus ? `${cached.backend} (${opts.focus})` : cached.backend,
        output: cached.output,
        sites: siteOf(),
      });
      return { output: cached.output, backend: cached.backend };
    }

    try {
      const sandboxed = opts.sandboxed || (await this.sandbox.isSandboxed(opts.sessionId));
      const res = await executeWebFetch({
        url: targetUrl,
        focus: opts.focus,
        ...(sandboxed
          ? {
              checkUrl: async (next: string) => {
                const check = await this.sandboxUrlCheck(opts.sessionId, next, { allowBlank: false, force: true });
                if (!check.refusal) {
                  lastHost = urlHost(next);
                  lastVia = check.via;
                  lastBy = check.by;
                }
                return check.refusal;
              },
              // Each hop connects to the address it was vetted at (no DNS rebinding in between).
              pin: (host: string) => vetHost(host, this.sandboxResolver),
            }
          : {}),
      });
      this.webEvidence.putPage(opts.sessionId, targetUrl, res.url, res.rawMarkdown ?? res.output, res.backend);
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
        sites: siteOf(res.url),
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
        path: targetUrl,
        status: "failed",
        detail: msg,
        output: msg,
      });
      return { output: msg, isError: true };
    }
  }

  /**
   * A tool teacode runs for a vendor agent (its MCP bash, a `tc` command)
   * starts: what the agent said before it is a reply of its own, before it,
   * even when the agent's stream hasn't said so yet.
   */
  private async closeStepText(sessionId: string, subagentId?: string): Promise<void> {
    const writer = this.stepWriters.get(subagentId ? `${sessionId}:${subagentId}` : sessionId);
    await writer?.closeText().catch(() => {});
  }

  async runBashFromMcp(opts: {
    sessionId: string;
    command: string;
    /** Missing: the default wait (see ShellManager.runShell). */
    yieldSeconds?: number;
    background?: boolean;
    title: string;
    subagentId?: string;
    agentRole?: AgentRole;
    /** The MCP bash server's id for the call, so a cancelled call stops its shell. */
    callId?: string;
  }): Promise<{
    outputForAgent: string;
    isError: boolean;
    media?: Array<{ kind: MediaKind; mimeType: string; base64: string; uri: string }>;
  }> {
    await this.closeStepText(opts.sessionId, opts.subagentId);
    const meta = await this.store.loadMeta(opts.sessionId);
    const isResearcher =
      opts.agentRole === "researcher" || (await this.isResearcherTurn(opts.sessionId, opts.subagentId));
    const res = await this.shells.runShell({
      sessionId: opts.sessionId,
      command: opts.command,
      yieldSeconds: opts.yieldSeconds,
      background: opts.background === true,
      title: opts.title || "Run bash command",
      cwd: meta?.cwd,
      subagentId: opts.subagentId,
      agentRole: isResearcher ? "researcher" : "default",
      callId: opts.callId,
    });

    const collected = this.pendingToolMedia.get(res.tool.id);
    this.pendingToolMedia.delete(res.tool.id);
    let encodedMedia:
      | Array<{ kind: MediaKind; mimeType: string; base64: string; uri: string }>
      | undefined;
    const notes: string[] = [];
    if (collected && collected.length > 0) {
      encodedMedia = [];
      for (const item of collected) {
        try {
          if (item.kind === "image") {
            // Downscale big images so the agent gets a model-sized image, not a multi-MB photo.
            const prepared = await prepareImageForModel(item.path, item.mimeType);
            if (prepared) {
              encodedMedia.push({
                kind: "image",
                mimeType: prepared.mimeType,
                base64: Buffer.from(prepared.bytes).toString("base64"),
                uri: pathToFileURL(item.path).href,
              });
              if (!prepared.original) notes.push(`[Image sent as ${describePreparedImage(prepared)}]`);
            }
            continue;
          }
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
      outputForAgent: notes.length > 0 ? `${res.outputForAgent}\n${notes.join("\n")}` : res.outputForAgent,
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

  async createSession(
    opts: {
      cwd?: string;
      title?: string;
      /** The new session's id (the prose lab's client picks its runs'); must be free. */
      id?: string;
      /** A prose lab run (discord/prose-lab.ts): a hidden Discord session written by `prose`. */
      lab?: { prose: string };
    } = {},
  ): Promise<SessionSummary> {
    const meta = await this.store.createSession(opts);
    if (opts.lab) {
      // Marked before anything is announced, so no client ever lists it.
      this.labSessions.add(meta.id);
      Object.assign(meta, { lab: true, surface: "discord", prose: opts.lab.prose } satisfies Partial<typeof meta>);
      await this.store.saveMeta(meta);
    }
    this.watcher.watchSession(meta.id);
    const summary = this.enrichSummary(this.store.toSummary(meta, 0, 0));
    this.emit({ type: "session.updated", session: summary });
    return summary;
  }

  /**
   * A new session that starts as a copy of `sessionId` and carries on on its
   * own (see `SessionStore.forkSession` for what is copied). A running turn is
   * left out: the fork ends at the last finished one. The vendor agents'
   * conversations are forked with it where they can be; otherwise the fork's
   * first turn replays the transcript. Announced like a new session.
   */
  async forkSession(sessionId: string, opts: { title?: string; sandboxed?: boolean } = {}): Promise<SessionSummary> {
    if (isPeerSessionRef(sessionId)) {
      throw new Error("That session is on another device: only sessions on this device can be forked here.");
    }
    const src = isSafeId(sessionId) ? await this.store.loadMeta(sessionId) : null;
    if (!src) throw new Error(`Session ${sessionId} not found`);
    const inFlight = this.activeTurns.has(sessionId) || Boolean(src.inFlightTurnId);
    const { meta } = await this.store.forkSession(sessionId, newSessionId(), { title: opts.title, cutInFlight: inFlight });
    // Mid-turn, the vendor's conversation already holds part of the running turn.
    // A sandboxed fork replays instead: a vendor's own conversation would carry
    // on outside the sandbox (S3 decides how vendors run sandboxed).
    if (!inFlight && !opts.sandboxed) this.registry.forkNative(sessionId, meta.id);
    this.watcher.watchSession(meta.id);
    const summary = this.enrichSummary(this.store.toSummary(meta, 0, 0));
    this.emit({ type: "session.updated", session: summary });
    return summary;
  }

  async listSessions(query?: string): Promise<SessionSummary[]> {
    const list = await this.store.listSessions(query);
    return list.map((s) => this.enrichSummary(s));
  }

  /**
   * The owner's default model as saved (settings.json). With a new `since`, every session goes
   * back to it: open clients hear so for the latest sessions, older ones show it once opened.
   */
  setDefaultModel(key: string | null, since: string | undefined): void {
    const reset = since !== this.store.picksSince;
    // Before models.updated goes out: whoever reacts to it finds the picks ended.
    this.store.picksSince = since;
    this.registry.setDefaultModel(key);
    if (!reset) return;
    void this.listSessions()
      .then((list) => {
        for (const session of list.slice(0, RESET_ANNOUNCED_SESSIONS)) this.emit({ type: "session.updated", session });
      })
      .catch(() => {});
  }

  private resolveMentionAgent(mention: Mention): { provider?: string; label: string } {
    const models = this.registry.list();
    if (mention.model) {
      const slash = mention.model.indexOf("/");
      const provHint = mention.provider ?? (slash > 0 ? mention.model.slice(0, slash) : undefined);
      const idHint = slash > 0 ? mention.model.slice(slash + 1) : mention.model;
      const found = models.find(
        (m) =>
          (provHint ? m.provider === provHint && (m.id === idHint || m.id === mention.model) : false) ||
          m.id === mention.model ||
          m.id === idHint,
      );
      if (found) return { provider: found.provider, label: found.displayName };
      if (provHint) return { provider: provHint, label: mention.agent || idHint };
    }
    if (mention.provider) {
      return { provider: mention.provider, label: mention.agent || mention.provider };
    }
    const lower = mention.agent.trim().toLowerCase();
    const byAlias = models.find((m) => m.agentAlias.toLowerCase() === lower);
    if (byAlias) return { provider: byAlias.provider, label: byAlias.displayName };
    return { label: mention.agent };
  }

  private enrichSummary(base: SessionSummary, activeTurnOverride?: boolean): SessionSummary {
    const sessionId = base.id;
    const runningTools = this.shells.getRunningCount(sessionId);
    const activeSubs = this.activeSubagents.get(sessionId);
    const runningSubagents = activeSubs?.size ?? 0;
    const activeTurn = activeTurnOverride ?? this.activeTurns.has(sessionId);

    const agents: SessionAgentSummary[] = [];
    const mainModel = this.activeModels.get(sessionId)?.model;
    if (mainModel) {
      agents.push({
        kind: "main",
        provider: mainModel.provider,
        label: mainModel.displayName,
        working: activeTurn,
      });
    } else if (base.activeAgents.length > 0) {
      const resolved = this.resolveMentionAgent(base.activeAgents[0]!);
      agents.push({
        kind: "main",
        provider: resolved.provider,
        label: resolved.label,
        working: activeTurn,
      });
    } else if (activeTurn) {
      agents.push({
        kind: "main",
        label: "Agent",
        working: true,
      });
    }

    if (activeSubs) {
      for (const subId of activeSubs) {
        const subKey = `${sessionId}:${subId}`;
        const subModel = this.activeModels.get(subKey)?.model;
        agents.push({
          id: subId,
          kind: "subagent",
          provider: subModel?.provider,
          label: subModel?.displayName ?? "Subagent",
          working: true,
        });
      }
    }

    for (const term of this.shells.getInteractiveTerminals(sessionId)) {
      agents.push({
        id: term.id,
        kind: "terminal",
        label: term.title,
        working: true,
      });
    }

    const pendingApprovals = this.registry.permissions.pending(sessionId).length;
    const approvalMode = this.approvals.effectiveMode(
      mainModel ?? (base.activeAgents[0] ? this.registry.resolveMention(base.activeAgents[0])?.model : undefined),
      base.approvalMode,
    );
    const pendingAsks = this.asks.pendingCount(sessionId);
    const scheduledCount = this.schedules
      .states(sessionId)
      .reduce((acc, st) => acc + st.items.length, 0);
    const hasError = this.sessionErrors.get(sessionId) === true;

    return {
      ...base,
      runningTools,
      runningSubagents,
      activeTurn,
      ...(agents.length > 0 ? { agents } : {}),
      ...(pendingApprovals > 0 ? { pendingApprovals } : {}),
      approvalMode: approvalMode === "unrestricted" ? undefined : approvalMode,
      ...(pendingAsks > 0 ? { pendingAsks } : {}),
      ...(scheduledCount > 0 ? { scheduledCount } : {}),
      ...(hasError ? { hasError: true } : {}),
    };
  }

  /** Re-emits `session.updated` for `sessionId` so sidebar clients refresh live status. */
  async emitSessionUpdated(sessionId: string): Promise<void> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) return;
    this.emit({
      type: "session.updated",
      session: this.enrichSummary(this.store.toSummary(meta, 0, 0)),
    });
  }

  /**
   * A session as it is on disk and in memory. `openReplies` adds the replies
   * being written right now, for a client that appends the `section.delta`s
   * that follow to them (the desktop doesn't: it draws a reply it finds here
   * as finished). Others get replies once they have landed.
   */
  async getSession(id: string, opts: { openReplies?: boolean } = {}): Promise<SessionDetail | null> {
    // A reply that lands while the files are read may be missing from both what was read and what is still open.
    const landed: ChatSection[] = [];
    const off = this.onEvent((e) => {
      if (e.type === "section.updated" && e.sessionId === id) landed.push(e.section);
    });
    try {
      const detail = await this.readSession(id);
      if (!detail) return null;
      for (const section of landed) {
        const sections = sectionsOf(detail, section.subagentId);
        const there = sections?.find((s) => s.id === section.id);
        if (there) there.content = section.content;
        // Not in what was read: it landed after that, or a `/clear` took it out.
        else if (sections && !(await this.store.isSectionHidden(id, section.id, section.subagentId))) sections.push(section);
      }
      if (opts.openReplies) this.liveReplies.addTo(detail);
      return detail;
    } finally {
      off();
    }
  }

  private async readSession(id: string): Promise<SessionDetail | null> {
    this.watcher.watchSession(id);
    const detail = await this.store.getSessionDetail(
      id,
      this.shells.getRunningCount(id),
      this.activeSubagents.get(id)?.size ?? 0,
      this.activeTurns.has(id),
      (shellId) => this.shells.isRunning(shellId) || this.vendorCarried.has(shellId),
    );
    if (!detail) return null;
    const findModel = (provider: string, modelId: string) => this.registry.findModel(provider, modelId);
    labelStepReplies(detail.sections, findModel, displayNameForModelId);
    for (const sub of detail.subagents) labelStepReplies(sub.sections, findModel, displayNameForModelId);
    await this.schedules.ensureLoaded(id);
    detail.schedules = this.schedules.states(id);
    detail.asks = await this.asksSinceClear(id, await this.asks.list(id));
    const activeTurn = this.activeTurnInfo.get(id);
    if (activeTurn && !detail.turns.some((t) => t.id === activeTurn.id)) {
      detail.turns.push({ ...activeTurn });
    }
    for (const sub of detail.subagents) {
      const subTurn = this.activeTurnInfo.get(`${id}:${sub.id}`);
      if (subTurn && !sub.turns.some((t) => t.id === subTurn.id)) {
        sub.turns.push({ ...subTurn });
      }
      if (sub.vendor && sub.status === "running") {
        // A Claude subagent no Claude process runs any more (the daemon restarted): it ended there.
        const live = [...this.vendorAgents.values()].find((a) => a.sessionId === id && a.subagentId === sub.id);
        if (!live || live.finished) sub.status = "stopped";
        else if (!sub.turns.some((t) => t.id === live.turnId)) sub.turns.push({ id: live.turnId, startedAt: live.startedAt });
      }
    }
    // Ended Claude "subagents" with nothing in them: what a long tool call's
    // heartbeat once opened by mistake. They're no subagents: left out, and the
    // cards that pointed at them open nothing.
    const ghosts = new Set(detail.subagents.filter(isVendorGhost).map((sub) => sub.id));
    if (ghosts.size > 0) {
      detail.subagents = detail.subagents.filter((sub) => !ghosts.has(sub.id));
      const unlink = (tools: ToolRunInfo[]) => {
        for (const t of tools) if (t.path && ghosts.has(t.path) && t.tool !== "delegate") delete t.path;
      };
      unlink(detail.tools);
      for (const sub of detail.subagents) unlink(sub.tools);
    }
    return detail;
  }

  async deleteSession(id: string): Promise<void> {
    this.schedules.dropSession(id);
    this.armScheduler();
    this.stopSession(id);
    // Its agents' tokens stop working at once.
    this.agentTokens.revoke(id);
    await this.watcher.unwatchSession(id);
    const autoCwd = (await this.store.loadMeta(id))?.autoCwd;
    // Its sandbox worker stops, and srt's kept write grants on its folders go.
    await this.sandbox.onSessionDeleted(id);
    await this.store.deleteSession(id);
    // The folder made for the session goes too, but only when nothing was put in it.
    if (autoCwd) await removeEmptyFolder(autoCwd);
    this.asks.drop(id);
    this.prompters.delete(id);
    // Its headless browser closes with it.
    await this.headless.close(id).catch(() => {});
    this.emit({ type: "session.deleted", sessionId: id });
    this.labSessions.delete(id);
  }

  async resumeSession(id: string): Promise<SessionDetail | null> {
    this.watcher.watchSession(id);
    const { interruptedTools, wasInFlight } = await this.store.recoverInterruptedSession(id, {
      activeTurn: this.activeTurns.has(id),
      isShellRunning: (shellId) => this.shells.isRunning(shellId) || this.vendorCarried.has(shellId),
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

  /**
   * Run a `/btw` side question with full agent tools, sandbox, and permissions,
   * keeping its history in a hidden side subagent (`sub-btw-*`) separate from
   * the main session's `session.jsonl`.
   *
   * - Sees the main conversation as read-only context (seeded once on creation).
   * - Never queues behind or interrupts a running main turn.
   * - Follow Up refinements pass `subagentId` to continue the same side history.
   * - When `sessionId` is null (channel has no session yet), falls back to a
   *   direct tool-less `sideStream` call so no stray session is created.
   */
  async runSideQuestion(opts: {
    sessionId: string | null;
    subagentId?: string | null;
    model: ModelInfo;
    reasoning?: ReasoningLevel;
    question: string;
    followUp?: string;
    surface?: SessionSurface;
    onProgress?: (state: { label?: string; sites: string[]; toolCalls: number }) => void;
    signal?: AbortSignal;
  }): Promise<{
    text: string;
    model: ModelInfo;
    subagentId: string | null;
    turnId: string | null;
    durationMs: number;
    toolCalls: number;
    sites: string[];
  }> {
    const reasoning = opts.reasoning ?? opts.model.defaultReasoning;
    const startedAt = Date.now();

    if (!opts.sessionId) {
      // No session in this channel yet: direct side call without creating a stray session.
      const surface = opts.surface ?? "discord";
      const systemPrompt = buildMessagesFromLog([], "default", { surface }).systemPrompt;
      const sidePrompt = [
        "<side_question>",
        "This is a /btw side question asked outside any main conversation. Answer directly and concisely.",
        "</side_question>",
        "",
        opts.followUp ?? opts.question,
      ].join("\n");
      let text = "";
      for await (const chunk of this.registry.sideStream({
        model: opts.model,
        systemPrompt,
        messages: [{ role: "user", content: sidePrompt }],
        tools: [],
        reasoning,
        surface,
        signal: opts.signal,
      })) {
        if (chunk.type === "text_delta") text += chunk.delta;
        else if (chunk.type === "text_break" && text.trim()) text += "\n\n";
        else if (chunk.type === "error") throw new Error(chunk.message);
      }
      const trimmed = text.trim();
      if (!trimmed) throw new Error("No answer was returned.");
      return {
        text: trimmed,
        model: opts.model,
        subagentId: null,
        turnId: null,
        durationMs: Math.max(0, Date.now() - startedAt),
        toolCalls: 0,
        sites: [],
      };
    }

    const sessionId = opts.sessionId;
    const meta = await this.store.loadMeta(sessionId).catch(() => null);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const surface = opts.surface ?? meta.surface ?? "discord";

    let subagentId = opts.subagentId ?? null;
    const existingMeta = subagentId ? await this.store.loadSubagentMeta(sessionId, subagentId).catch(() => null) : null;
    if (!subagentId || !existingMeta) {
      subagentId = `btw-${randomUUID().slice(0, 8)}`;
      await this.store.createSubagentDir(sessionId, subagentId);
      const parentEntries = await this.store.readLog(sessionId).catch(() => []);
      const active = activeContext(parentEntries);
      const seedEntries = [...(active.summary ? [active.summary] : []), ...active.entries];
      await this.store.seedSubagentLog(sessionId, subagentId, seedEntries);
      const firstLine = opts.question.split(/\r?\n/)[0]?.trim() || "btw";
      await this.store.saveSubagentMeta({
        id: subagentId,
        sessionId,
        kind: "btw",
        title: `btw: ${firstLine.length > 40 ? `${firstLine.slice(0, 39)}…` : firstLine}`,
        model: `${opts.model.provider}/${opts.model.id}`,
        displayName: opts.model.displayName,
        effort: reasoning,
        role: "default",
        prompt: opts.question,
        status: "running",
        createdAt: new Date().toISOString(),
      });
      const agentText = [
        "<side_question>",
        "This is a /btw side question asked outside the main conversation. You can see the conversation above for context and use your normal tools if needed to answer accurately. Keep your answer focused on this side question; this exchange stays separate from the main conversation unless the user shares it.",
        "</side_question>",
        "",
        opts.question,
      ].join("\n");
      await this.store.appendLog(
        sessionId,
        { type: "user", text: opts.question, agentText, mentions: [], sender: "user" },
        subagentId,
      );
    } else if (opts.followUp) {
      existingMeta.status = "running";
      await this.store.saveSubagentMeta(existingMeta);
      await this.store.appendLog(
        sessionId,
        { type: "user", text: opts.followUp, agentText: opts.followUp, mentions: [], sender: "user" },
        subagentId,
      );
    }

    const activeSubId = subagentId;
    let turnId: string | null = null;
    let latestLabel: string | undefined;
    const toolIds = new Set<string>();
    const sites: string[] = [];
    const off = this.onEvent((e) => {
      if (!("sessionId" in e) || e.sessionId !== sessionId) return;
      if (!("subagentId" in e) || e.subagentId !== activeSubId) return;
      if (e.type === "turn.started") {
        turnId = e.turnId;
      } else if (e.type === "tool.started") {
        latestLabel = e.tool.title || e.tool.tool;
        toolIds.add(e.tool.id);
        opts.onProgress?.({ label: latestLabel, sites: [...sites], toolCalls: toolIds.size });
      } else if (e.type === "tool.finished") {
        toolIds.add(e.tool.id);
        // Extract viewed hosts lazily if web_fetch / browser ran
        const cmd = e.tool.command ?? "";
        const urls = cmd.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
        let changed = false;
        for (const u of urls) {
          try {
            const host = new URL(u).hostname.replace(/^www\./, "");
            if (host && !sites.includes(host)) {
              sites.push(host);
              changed = true;
            }
          } catch {
            // ignore malformed urls
          }
        }
        if (changed) opts.onProgress?.({ label: latestLabel, sites: [...sites], toolCalls: toolIds.size });
      }
    });

    try {
      const summary = await this.holdTurn(sessionId, activeSubId, () =>
        this.runAgentLoop(sessionId, {
          subagentId: activeSubId,
          overrideModel: opts.model,
          overrideReasoning: reasoning,
          role: "default",
          overrideSurface: surface,
        }),
      );
      const subMeta = await this.store.loadSubagentMeta(sessionId, activeSubId).catch(() => null);
      if (subMeta) {
        subMeta.status = "completed";
        subMeta.finishedAt = new Date().toISOString();
        await this.store.saveSubagentMeta(subMeta);
      }
      const trimmed = summary.trim();
      if (!trimmed) throw new Error("No answer was returned.");
      return {
        text: trimmed,
        model: opts.model,
        subagentId: activeSubId,
        turnId,
        durationMs: Math.max(0, Date.now() - startedAt),
        toolCalls: toolIds.size,
        sites,
      };
    } catch (err) {
      const subMeta = await this.store.loadSubagentMeta(sessionId, activeSubId).catch(() => null);
      if (subMeta) {
        subMeta.status = "failed";
        subMeta.finishedAt = new Date().toISOString();
        await this.store.saveSubagentMeta(subMeta);
      }
      throw err;
    } finally {
      off();
    }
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
        session: this.enrichSummary(this.store.toSummary(meta, 0, 0)),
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
        session: this.enrichSummary(this.store.toSummary(meta, 0, 0)),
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
      case ".ts": {
        // A compiled daemon on a machine without bun runs scripts itself.
        const bun = bunScriptCommand();
        return { cmd: bun.cmd, argv: [...bun.prefix, scriptPath, ...args] };
      }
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
    // A sandboxed session's scripts run in its sandbox: through its shells, never a bare spawn.
    const sandboxed = meta?.sandbox?.enabled === true;

    if ((opts?.inline || args.length > 0) && !sandboxed) {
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

    const { cmd, argv } = this.resolveScriptCommand(resolvedScript, sandboxed ? args : []);
    const shellCmd = `${cmd} ${argv.map((a) => `"${a.replace(/"/g, '\\"')}"`).join(" ")}`;
    await this.shells.runShell({
      sessionId,
      command: shellCmd,
      yieldSeconds: 0,
      background: true,
      title: `Run ${resolvedScript}`,
      cwd,
      ungated: true,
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
    // No folder means the home folder, written `~` so it stays apart from a session that has
    // not got its default folder yet.
    meta.cwd = cwd?.trim() || "~";
    meta.cwdPending = false;
    await this.store.saveMeta(meta);
    await this.sandbox.onCwdChanged(sessionId);
    const summary = this.enrichSummary(this.store.toSummary(meta, 0, 0));
    this.emit({ type: "session.updated", session: summary });
    return summary;
  }

  /** How strongly `model`'s adapters apply in the session, from its next model call on (`session.setAdapters`). */
  async setSessionAdapters(sessionId: string, model: { provider: string; id: string }, scales: AdapterScales): Promise<SessionSummary> {
    const info = this.registry.list().find((m) => m.provider === model.provider && m.id === model.id);
    if (!info) throw new Error(`Model ${model.provider}/${model.id} isn't available`);
    if (!info.adapters?.length) throw new Error(`${info.displayName} has no adapters`);
    const meta = await this.store.setAdapters(sessionId, (now) => withAdapters(now, info, scales));
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const summary = this.enrichSummary(this.store.toSummary(meta, 0, 0), this.isBusy(sessionId));
    this.emit({ type: "session.updated", session: summary });
    return summary;
  }

  /**
   * A new session's default folder, made now: `<sessionsRoot>/<date>-<words of the
   * first message>-<id>` (just `<id>` without words), set as the session's cwd. No-op
   * for a session that has a folder, or didn't start out lazy. Returns the meta.
   */
  async ensureSessionFolder(sessionId: string, firstMessage = ""): Promise<SessionMeta> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    if (!meta.cwdPending) return meta;
    const made = await createLazyFolder(this.store.sessionsRoot(), sessionId, firstMessage);
    meta.cwd = made.path;
    meta.cwdPending = false;
    // Only a folder we made is ours to take away again.
    if (made.created) meta.autoCwd = made.path;
    await this.store.saveMeta(meta);
    this.emit({ type: "session.updated", session: this.enrichSummary(this.store.toSummary(meta, 0, 0), this.isBusy(sessionId)) });
    return meta;
  }

  /**
   * A user-set name: kept against automatic titling. Blank resets to
   * automatic (from the first message, or "New Session" while there is none).
   */
  async renameSession(sessionId: string, title: string): Promise<SessionSummary> {
    const meta = await this.store.renameSession(sessionId, title, async () => {
      const first = (await this.store.readLog(sessionId)).find((e) => e.type === "user" && e.sender !== "parent");
      const text = first && first.type === "user" ? first.text : "";
      return (text.trim() && sessionTitleFrom(text, (p, id) => this.registry.findModel(p, id), undefined, (id) => this.deviceLabelOf(id))) || "New Session";
    });
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const summary = this.enrichSummary(this.store.toSummary(meta, 0, 0));
    this.emit({ type: "session.updated", session: summary });
    return summary;
  }

  /**
   * Where the session's replies are read (`"discord"`: posted to Discord), or
   * undefined for teacode alone. The main chat's next turn writes for it: the
   * built-in loop picks the matching system prompt, vendor agents add the
   * matching instructions (see systemPromptFor, nativeAgentInstructions).
   */
  async setSessionSurface(sessionId: string, surface: SessionSurface | undefined): Promise<void> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    if (meta.surface === surface) return;
    if (surface) meta.surface = surface;
    else delete meta.surface;
    await this.store.saveMeta(meta);
    // The system prompt counts toward the context: show its new size.
    await this.compactor.emitUsage(sessionId, this.contextAgent(sessionId, meta.activeAgents[0])?.model ?? null).catch(() => {});
  }

  private formatAttachmentsSection(attachments: MediaAttachment[], readable?: Map<string, string>): string {
    if (attachments.length === 0) return "";
    const lines = attachments.map(
      (a) => `- ${a.name} (${a.mimeType}, ${formatSize(a.sizeBytes)}): ${readable?.get(a.path) ?? a.path}`,
    );
    return `<attachments>\n${lines.join("\n")}\nUse \`tc read <path>\` to inspect attached media.\n</attachments>`;
  }

  // -------------------------------------------------------------------------
  // Sending, steering and scheduled messages
  // -------------------------------------------------------------------------
  //
  // A send while the key is idle starts a turn. A send while it is busy is a
  // steer: it lands in the transcript unread and the agent reads it at its next
  // step (the built-in loop), at once (Codex `turn/steer`), or when the turn
  // ends (other vendor agents: unread messages then start the next turn
  // together). The log keeps both orders: the user entry sits where it was
  // sent, its `read` entry where the agent read it.

  /**
   * Send a user message and wait for the turn it starts (if any) to finish.
   * While a turn is running it lands unread instead.
   */
  async sendMessage(opts: ChatSendOptions): Promise<ChatSendResult> {
    const { result, done } = await this.submitChat(opts);
    await done;
    return result;
  }

  /**
   * Decide what a `chat.send` does: schedule it, run it now when the key is
   * idle, or record it as an unread steer. Returns once decided; `done`
   * settles when the turn it started ends.
   *
   * `fired`: sent by a schedule rather than by someone just now, so it doesn't
   * count as the user taking over after a stop.
   */
  async submitChat(
    opts: ChatSendOptions,
    fired = false,
    /** `parent`: a parent agent wrote it (`tc delegate --to`). */
    internal: { sender?: "parent" } = {},
  ): Promise<{ result: ChatSendResult; done: Promise<void> }> {
    const given = opts.subagentId;
    opts = await this.routeToInstance(opts);
    if (opts.steerOnly && opts.subagentId !== given) throw new SteerRefusedError("subagent");
    const { sessionId, subagentId } = opts;
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const subMeta = subagentId ? await this.store.loadSubagentMeta(sessionId, subagentId) : null;
    if (subagentId && !subMeta) {
      throw new Error("That subagent isn't part of this session.");
    }
    await this.schedules.ensureLoaded(sessionId);
    const author = opts.author ?? ownerAuthor();
    // A vendor agent's own subagent: the message goes to it through its agent (no turn of teacode's).
    if (subMeta?.vendor) return this.submitToVendorSubagent(opts, subMeta, author, sendPayload(opts));
    await this.enforceModelPolicy(opts, author);
    const payload = sendPayload(opts);

    if (opts.steerOnly) return this.submitSteerOnly(opts, author, payload);
    if (opts.friendGate) return this.submitFriend(opts, given, author, payload);

    if (opts.schedule) {
      if (opts.noFollowUp) throw new Error("A message sent without follow-up can't be scheduled.");
      const scheduled = await this.scheduleMessage(sessionId, subagentId, author, payload, opts.schedule);
      return { result: { accepted: true, scheduled }, done: Promise.resolve() };
    }

    if (opts.noFollowUp) {
      // Busy or idle, it only waits: no turn, no steer, and it doesn't lift a stop.
      const { entry } = await this.prepareUserMessage(sessionId, subagentId, payload, author, "unread", { noFollowUp: true });
      return { result: { accepted: true, messageId: entry.id }, done: Promise.resolve() };
    }

    const key = scheduleKey(sessionId, subagentId);
    if (!fired) this.userTookOver(sessionId, subagentId);

    // A drain that is only checking for waiting work (right after a turn ends)
    // isn't a running turn: wait for it to decide, or this send would become a steer.
    for (let probe = this.drainProbes.get(key); probe; probe = this.drainProbes.get(key)) await probe;
    return this.startOrSteer(opts, author, payload, internal);
  }

  /**
   * Run it now when the key is idle, else record it as an unread steer. Call
   * with no await since the caller's last look at the drain probes.
   */
  private async startOrSteer(
    opts: ChatSendOptions,
    author: Author,
    payload: ChatSendPayload,
    internal: { sender?: "parent" },
  ): Promise<{ result: ChatSendResult; done: Promise<void> }> {
    const { sessionId, subagentId } = opts;
    const key = scheduleKey(sessionId, subagentId);
    // Synchronous from the busy check until the key is reserved, so two sends
    // can never both start a loop.
    if (!this.isBusy(key)) {
      let gotId!: (id: string) => void;
      let failed!: (err: unknown) => void;
      const messageId = new Promise<string>((resolve, reject) => {
        gotId = resolve;
        failed = reject;
      });
      const done = this.holdTurn(sessionId, subagentId, async () => {
        try {
          await this.startTurn(sessionId, subagentId, { author, payload, sender: internal.sender, effort: opts.effort }, gotId);
        } catch (err) {
          failed(err);
          throw err;
        }
        return true;
      });
      const turn = done.then(() => {});
      turn.catch(() => {});
      return { result: { accepted: true, messageId: await messageId }, done: turn };
    }

    const { entry } = await this.prepareUserMessage(sessionId, subagentId, payload, author, "unread", { sender: internal.sender });
    this.endWaitsForMessage(sessionId, subagentId);
    await this.tryNativeSteer(sessionId, subagentId);
    // The turn may have ended while it was being recorded.
    this.drain(sessionId, subagentId);
    return { result: { accepted: true, messageId: entry.id }, done: Promise.resolve() };
  }

  /**
   * A `steerOnly` send: written unread (marked steerOnly) only while a turn runs
   * on its exact key, else refused. It doesn't lift a stop (no turn runs under
   * one anyway). If the turn ends between the check and the write, the mark
   * still keeps it from starting a turn: it waits as a note.
   */
  private async submitSteerOnly(
    opts: ChatSendOptions,
    author: Author,
    payload: ChatSendPayload,
  ): Promise<{ result: ChatSendResult; done: Promise<void> }> {
    const { sessionId, subagentId } = opts;
    if (opts.schedule) throw new SteerRefusedError("idle");
    const key = scheduleKey(sessionId, subagentId);
    // A drain only checking for waiting work isn't a running turn: let it decide first.
    for (let probe = this.drainProbes.get(key); probe; probe = this.drainProbes.get(key)) await probe;
    return this.steerOnlyNow(opts, author, payload);
  }

  /**
   * A friend's message (`friendGate`): whether the session is sandboxed is read
   * in the same synchronous section as the busy check (and the key's
   * reservation), so a sandbox turned off in between can't let it start an
   * unsandboxed turn. Not sandboxed: a `steerOnly` send. Sandboxed: a plain one.
   */
  private async submitFriend(
    opts: ChatSendOptions,
    given: string | undefined,
    author: Author,
    payload: ChatSendPayload,
  ): Promise<{ result: ChatSendResult; done: Promise<void> }> {
    const { sessionId, subagentId } = opts;
    // A scheduled message fires later, as a turn of its own, whatever the sandbox is then.
    if (opts.schedule) throw new Error("A friend's message can't be scheduled.");
    const key = scheduleKey(sessionId, subagentId);
    for (let probe = this.drainProbes.get(key); probe; probe = this.drainProbes.get(key)) await probe;
    // No await from here to the busy check (in steerOnlyNow or startOrSteer).
    if (!this.sandboxedNow(sessionId)) {
      if (subagentId !== given) throw new SteerRefusedError("subagent");
      return this.steerOnlyNow(opts, author, payload);
    }
    if (opts.noFollowUp) {
      const { entry } = await this.prepareUserMessage(sessionId, subagentId, payload, author, "unread", { noFollowUp: true });
      return { result: { accepted: true, messageId: entry.id }, done: Promise.resolve() };
    }
    this.userTookOver(sessionId, subagentId);
    return this.startOrSteer(opts, author, payload, {});
  }

  /** The busy check and write of a steer-only send (no await since the drain probes). */
  private async steerOnlyNow(
    opts: ChatSendOptions,
    author: Author,
    payload: ChatSendPayload,
  ): Promise<{ result: ChatSendResult; done: Promise<void> }> {
    const { sessionId, subagentId } = opts;
    if (!this.isBusy(scheduleKey(sessionId, subagentId))) throw new SteerRefusedError("idle");
    const { entry } = await this.prepareUserMessage(sessionId, subagentId, payload, author, "unread", {
      ...(opts.noFollowUp ? { noFollowUp: true } : { steerOnly: true }),
    });
    if (!opts.noFollowUp) {
      this.endWaitsForMessage(sessionId, subagentId);
      await this.tryNativeSteer(sessionId, subagentId);
    }
    return { result: { accepted: true, messageId: entry.id }, done: Promise.resolve() };
  }

  /**
   * A message that starts with a subagent instance (`@agent:"sub-<id>" …`)
   * goes to that subagent, as if sent from its tab, without the handle. A
   * gone subagent, or one named later in the message, leaves it where it is.
   */
  private async routeToInstance(opts: ChatSendOptions): Promise<ChatSendOptions> {
    const first = scanAgentHandles(opts.text)[0];
    if (!first || opts.text.slice(0, first.start).trim() !== "") return opts;
    if (first.subagentId === opts.subagentId) return opts;
    const rest = opts.text.slice(first.end).replace(/^[,:]?\s*/, "");
    if (!rest.trim()) return opts;
    if (!(await this.store.loadSubagentMeta(opts.sessionId, first.subagentId))) return opts;
    return { ...opts, subagentId: first.subagentId, text: rest };
  }

  /** chat.stop: abort the turn and hold back turnEnd messages and unread steers. */
  stopChat(sessionId: string, subagentId?: string): boolean {
    const key = scheduleKey(sessionId, subagentId);
    if (this.isBusy(key)) this.stoppedKeys.add(key);
    this.interrupting.delete(key);
    this.pendingReadNotes.delete(key);
    this.schedules.setPaused(sessionId, subagentId, true);
    // A vendor agent's background work (its background commands and subagents) stops with it.
    const vendorWork = this.hasVendorWork(key);
    if (vendorWork) void this.registry.stopVendorTasks(key);
    return this.stopSession(sessionId, subagentId) || vendorWork;
  }

  /** Whether the vendor agent of turn key `key` still has background work running. */
  private hasVendorWork(key: string): boolean {
    for (const a of this.vendorAgents.values()) if (!a.finished && a.sessionKey === key) return true;
    for (const c of this.vendorCarried.values()) if (c.sessionKey === key) return true;
    return false;
  }

  /** Someone sent a message, sent one now or resumed: whatever a stop held back may go again. */
  private userTookOver(sessionId: string, subagentId?: string): void {
    this.stoppedKeys.delete(scheduleKey(sessionId, subagentId));
    this.schedules.setPaused(sessionId, subagentId, false);
  }

  /** Register for scheduled messages that fire on their own (push notifications). */
  onScheduleFired(listener: (event: ScheduleFiredEvent) => void): () => void {
    this.scheduleFiredListeners.add(listener);
    return () => this.scheduleFiredListeners.delete(listener);
  }

  private emitScheduleFired(event: ScheduleFiredEvent): void {
    for (const listener of this.scheduleFiredListeners) {
      try {
        listener(event);
      } catch {
        // A subscriber must not break sending.
      }
    }
  }

  // --- Unread messages -------------------------------------------------------

  async findUserMessage(
    sessionId: string,
    subagentId: string | undefined,
    messageId: string,
  ): Promise<ResolvedUserMessage | undefined> {
    const msg = resolveUserMessages(await this.store.readLog(sessionId, subagentId)).get(messageId);
    return msg && !msg.retracted ? msg : undefined;
  }

  private async requireUnread(sessionId: string, subagentId: string | undefined, messageId: string) {
    const msg = await this.findUserMessage(sessionId, subagentId, messageId);
    if (!msg) throw new Error(MESSAGE_GONE);
    if (msg.delivery === "queued") throw new Error(MESSAGE_QUEUED);
    if (msg.delivery !== "unread") throw new Error(MESSAGE_READ);
    return msg;
  }

  /** message.edit: change an unread message's words in place. */
  async editMessage(opts: { sessionId: string; subagentId?: string; messageId: string; text: string }): Promise<UserMessage> {
    const { sessionId, subagentId, messageId, text } = opts;
    return this.withMessageLock(scheduleKey(sessionId, subagentId), async () => {
      const msg = await this.requireUnread(sessionId, subagentId, messageId);
      const mentions = this.mergeMentions(withFilePaths(text, msg.entry.files ?? []), msg.entry.pending?.mentions ?? []);
      await this.store.appendLog(sessionId, { type: "message_state", messageId, change: "edit", text, mentions }, subagentId);
      const message = toUserMessage({ ...msg, text, mentions });
      this.emit({ type: "message.updated", sessionId, subagentId, messageId, message });
      return message;
    });
  }

  /** message.retract: take an unread message back out of the transcript. */
  async retractMessage(opts: { sessionId: string; subagentId?: string; messageId: string }): Promise<{ ok: true }> {
    const { sessionId, subagentId, messageId } = opts;
    return this.withMessageLock(scheduleKey(sessionId, subagentId), async () => {
      await this.requireUnread(sessionId, subagentId, messageId);
      await this.store.appendLog(sessionId, { type: "message_state", messageId, change: "retract" }, subagentId);
      this.emit({ type: "message.updated", sessionId, subagentId, messageId });
      return { ok: true as const };
    });
  }

  /**
   * message.sendNow: get unread messages to the agent without waiting for its
   * next step. The built-in loop moves running shells to the background; Codex
   * and Claude Code take a steer (nothing running is cut short); other vendor
   * agents are interrupted and continue with it.
   */
  async sendMessageNow(opts: { sessionId: string; subagentId?: string; messageId: string }): Promise<{ ok: true }> {
    const { sessionId, subagentId, messageId } = opts;
    const key = scheduleKey(sessionId, subagentId);
    const msg = await this.requireUnread(sessionId, subagentId, messageId);
    if (msg.noFollowUp) throw new Error(NO_FOLLOW_UP_SEND_NOW);
    // Interrupting (or draining) for it could start a turn it may not start.
    if (msg.steerOnly || (isFriendAuthor(msg.entry.author) && !this.sandboxedNow(sessionId))) throw new Error("A friend's steer into an unsandboxed session can't be sent now: the running turn reads it at its next step.");
    this.stoppedKeys.delete(key);
    const active = this.activeModels.get(key);
    const ctrl = this.activeTurns.get(key);
    if (!this.isBusy(key) || !ctrl || !active) {
      // Idle (or between turns): the next turn starts with it.
      this.drain(sessionId, subagentId);
      return { ok: true };
    }
    if (active.model.transport === "pi-ai" || active.model.runsOn === "remote-stream") {
      const moved = this.shells.moveToBackground(sessionId, subagentId);
      this.addReadNotes(key, moved.map((s) => backgroundedTaskLine(s.id, s.title, s.logDisplayPath)));
      // The loop reads it at the start of its next step.
      return { ok: true };
    }
    if (await this.tryNativeSteer(sessionId, subagentId)) return { ok: true };
    this.addReadNotes(key, [interruptedStepLine(this.describeRunning(key))]);
    this.interrupting.add(key);
    ctrl.abort();
    return { ok: true };
  }

  private addReadNotes(key: string, lines: string[]): void {
    if (lines.length === 0) return;
    this.pendingReadNotes.set(key, [...(this.pendingReadNotes.get(key) ?? []), ...lines]);
  }

  /** The built-in loop runs this agent's turn: it reads unread messages at its next step. */
  private readsAtNextStep(key: string): boolean {
    const model = this.activeModels.get(key)?.model;
    return this.isBusy(key) && (model?.transport === "pi-ai" || model?.runsOn === "remote-stream");
  }

  /** A message just arrived: the agent's `tc wait` ends, where that gets it read (its next step, or a vendor's steer). */
  private endWaitsForMessage(sessionId: string, subagentId: string | undefined): void {
    const key = scheduleKey(sessionId, subagentId);
    const active = this.activeModels.get(key);
    if (this.readsAtNextStep(key) || (active && this.registry.canSteer(active.model))) this.shells.endWaits(sessionId, subagentId);
  }

  /** Whether a message the running turn will read at its next step is waiting (`tc wait` ends for it). */
  async hasMessageWaiting(sessionId: string, subagentId?: string): Promise<boolean> {
    if (!this.readsAtNextStep(scheduleKey(sessionId, subagentId))) return false;
    const entries = await this.store.readLog(sessionId, subagentId).catch(() => []);
    return unreadMessages(entries, "followUp", { inTurn: true, friendsSteerOnly: !this.sandboxedNow(sessionId) }).length > 0;
  }

  /** What a vendor agent was doing, for the interrupt note: running tool titles, or its reply. */
  private describeRunning(key: string): string {
    const running = [...(this.turnTools.get(key)?.values() ?? [])].filter((t) => !t.finished).map((t) => t.info.title);
    return running.length > 0 ? running.join(", ") : "writing a reply";
  }

  /** Serialize reads, edits and retractions of a key's unread messages. */
  private async withMessageLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.messageLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const chained = prev.then(() => mine);
    this.messageLocks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.messageLocks.get(key) === chained) this.messageLocks.delete(key);
    }
  }

  /**
   * Deliver every unread message of the key into the agent's context, oldest
   * first: a short note in front when the agent did things since it was
   * written (and any send-now notes), a `read` entry, `message.updated`.
   * With `deliver`, each is handed to the agent first and stays unread if
   * that fails; where the agent queues it for its next step it is `queued`
   * until it takes it in (then `read`), or unread again if it never does
   * (see settleQueued). Returns how to run a turn for the last plain one read (null
   * when none was: ones sent without follow-up never start a turn).
   *
   * `scope` picks which unread messages (see UnreadScope); `needsFollowUp`
   * reads nothing unless a plain one is waiting (a turn is about to start for
   * it); `nativeDelivered` marks the reads as already in the vendor's history.
   */
  private async readUnread(
    sessionId: string,
    subagentId: string | undefined,
    opts: {
      deliver?: (agentText: string) => Promise<SteerResult>;
      scope?: UnreadScope;
      needsFollowUp?: boolean;
      nativeDelivered?: boolean;
      /** Read into a running turn (its loop, a native steer): steer-only messages steer it. Else they're notes. */
      inTurn?: boolean;
    } = {},
  ): Promise<AgentLoopOptions | null> {
    const { deliver, scope = "all" } = opts;
    const key = scheduleKey(sessionId, subagentId);
    return this.withMessageLock(key, async () => {
      let entries = await this.store.readLog(sessionId, subagentId);
      // Queued by an agent process that is gone (the daemon restarted): it never took them in.
      const stale = [...resolveUserMessages(entries).values()].filter((m) => m.delivery === "queued" && !m.retracted && !this.queuedSteers.has(m.entry.id));
      if (stale.length > 0) {
        for (const m of stale) await this.unqueue(sessionId, subagentId, m);
        entries = await this.store.readLog(sessionId, subagentId);
      }
      // Outside the sandbox a friend's message is steer-only, marked or not (the mark may
      // still be on its way after the sandbox was turned off; see markFriendsSteerOnly).
      const friendsSteerOnly = !this.sandboxedNow(sessionId);
      const unread = unreadMessages(entries, scope, { inTurn: opts.inTurn === true, friendsSteerOnly });
      // A steer-only message outside a turn is a note: it never starts one.
      const asNote = (m: (typeof unread)[number]) => m.noFollowUp || (m.steerOnly && !opts.inTurn);
      if (unread.length === 0 || (opts.needsFollowUp && unread.every(asNote))) {
        if (scope !== "noFollowUp") this.pendingReadNotes.delete(key);
        return null;
      }
      let runOpts: AgentLoopOptions | null = null;
      for (const msg of unread) {
        const note = asNote(msg);
        const pending = msg.entry.pending ?? {};
        const composed = await this.composeForAgent(
          sessionId,
          subagentId,
          {
            text: msg.text,
            mentions: pending.mentions ?? [],
            files: msg.entry.files,
            attachments: msg.entry.attachments,
            editedFiles: pending.editedFiles,
            cwd: pending.cwd,
            author: msg.entry.author ?? ownerAuthor(),
            asNote: note,
            steer: msg.steerOnly,
          },
          { startsTurn: false },
        );
        // Send-now notes belong with a plain message, not with a note.
        const lines = note ? [] : [...(this.pendingReadNotes.get(key) ?? [])];
        const since = sinceThenNote(activitySince(entries, msg.index));
        if (since) lines.push(since);
        const body = note ? frameNoFollowUp(composed.agentText) : composed.agentText;
        const agentText = [lines.length > 0 ? formatNote(lines.join("\n")) : "", ...composed.notes, body]
          .filter(Boolean)
          .join("\n\n");
        const delivered = deliver ? await deliver(agentText) : true;
        if (!delivered) break;
        if (!note) this.pendingReadNotes.delete(key);
        if (delivered !== true) {
          // The agent holds it for its next step: read once it takes it in.
          this.queuedSteers.add(msg.entry.id);
          await this.store.appendLog(sessionId, { type: "message_state", messageId: msg.entry.id, change: "queued" }, subagentId);
          this.emit({ type: "message.updated", sessionId, subagentId, messageId: msg.entry.id, message: toUserMessage({ ...msg, delivery: "queued" }) });
          void delivered.taken
            .catch(() => false)
            .then((taken) => this.settleQueued(sessionId, subagentId, msg.entry.id, taken, { agentText, injectedMacros: composed.injectedMacros }));
          continue;
        }
        const read = await this.store.appendLog(
          sessionId,
          {
            type: "message_state",
            messageId: msg.entry.id,
            change: "read",
            agentText,
            injectedMacros: composed.injectedMacros,
            ...(opts.nativeDelivered ? { nativeDelivered: true } : {}),
          },
          subagentId,
        );
        this.emit({
          type: "message.updated",
          sessionId,
          subagentId,
          messageId: msg.entry.id,
          message: toUserMessage({ ...msg, delivery: "read", readAt: read.timestamp }),
        });
        // A steer-only message never says how a turn runs (nor starts a `$licensing` check).
        if (!note && !msg.steerOnly) runOpts = composed.runOpts;
      }
      return runOpts;
    });
  }

  /**
   * A queued message's fate: read (with the text it was handed over as) once
   * the agent took it in, else unread again, for its next turn (a stop
   * cancelled it, or its process ended before it got there).
   */
  private async settleQueued(
    sessionId: string,
    subagentId: string | undefined,
    messageId: string,
    taken: boolean,
    read: { agentText: string; injectedMacros?: string[] },
  ): Promise<void> {
    const key = scheduleKey(sessionId, subagentId);
    const unqueued = await this.withMessageLock(key, async () => {
      this.queuedSteers.delete(messageId);
      const msg = resolveUserMessages(await this.store.readLog(sessionId, subagentId).catch(() => [])).get(messageId);
      if (!msg || msg.retracted || msg.delivery !== "queued") return false;
      if (!taken) {
        await this.unqueue(sessionId, subagentId, msg);
        return true;
      }
      const entry = await this.store.appendLog(sessionId, { type: "message_state", messageId, change: "read", agentText: read.agentText, injectedMacros: read.injectedMacros }, subagentId);
      this.emit({ type: "message.updated", sessionId, subagentId, messageId, message: toUserMessage({ ...msg, delivery: "read", readAt: entry.timestamp }) });
      return false;
    }).catch(() => false);
    // Unread again with the key idle (its process ended): the next turn takes it. After a stop it waits.
    if (unqueued && !this.stoppedKeys.has(key)) this.drain(sessionId, subagentId);
  }

  /** A queued message the agent never took in: unread again (the lock must be held). */
  private async unqueue(sessionId: string, subagentId: string | undefined, msg: ResolvedUserMessage): Promise<void> {
    this.queuedSteers.delete(msg.entry.id);
    await this.store.appendLog(sessionId, { type: "message_state", messageId: msg.entry.id, change: "unqueued" }, subagentId);
    this.emit({ type: "message.updated", sessionId, subagentId, messageId: msg.entry.id, message: toUserMessage({ ...msg, delivery: "unread" }) });
  }

  /**
   * Vendor agents run a whole turn in one long step, so the loop never reaches
   * its next step mid-turn. Where the transport takes input mid-turn (Codex
   * `turn/steer`, a message into Claude Code's running turn), deliver unread
   * messages there now. True when none are left.
   */
  private async tryNativeSteer(sessionId: string, subagentId: string | undefined): Promise<boolean> {
    const key = scheduleKey(sessionId, subagentId);
    const active = this.activeModels.get(key);
    if (!active || !this.activeTurns.has(key) || (active.model.transport === "pi-ai" || active.model.runsOn === "remote-stream")) return false;
    if (this.stoppedKeys.has(key) || !this.registry.canSteer(active.model)) return false;
    let delivered = true;
    await this.readUnread(sessionId, subagentId, {
      // Messages sent without follow-up never steer.
      scope: "followUp",
      inTurn: true,
      deliver: async (text) => {
        if (!this.activeTurns.has(key)) return (delivered = false);
        const result = await this.registry
          .steer(active.model, { sessionKey: key, role: active.role, text })
          .catch(() => false as const);
        delivered = result !== false;
        return result;
      },
    });
    return delivered;
  }

  /**
   * A turn ended cleanly: hand over messages sent without follow-up where the
   * agent can take them without replying (see endOfTurnDelivery). Elsewhere
   * they wait for the start of the next turn.
   */
  private async readNoFollowUpAtTurnEnd(
    sessionId: string,
    subagentId: string | undefined,
    model: ModelInfo,
    role: AgentRole,
  ): Promise<void> {
    const key = scheduleKey(sessionId, subagentId);
    const how = endOfTurnDelivery(model, this.registry.canInject(model));
    if (how === "history") {
      await this.readUnread(sessionId, subagentId, { scope: "noFollowUp" });
    } else if (how === "inject") {
      await this.readUnread(sessionId, subagentId, {
        scope: "noFollowUp",
        nativeDelivered: true,
        deliver: (text) => this.registry.inject(model, { sessionKey: key, role, text }).catch(() => false),
      });
    }
  }

  // --- Turns -----------------------------------------------------------------

  private isBusy(key: string): boolean {
    return this.busyKeys.has(key) || this.activeTurns.has(key);
  }

  /** Something new may be waiting for the key (an unread message, a schedule change). */
  private bump(key: string): void {
    this.keyGenerations.set(key, (this.keyGenerations.get(key) ?? 0) + 1);
  }

  /**
   * Reserve the turn key for `fn` (call only after checking `isBusy`, with no
   * await in between). When `fn` settles the key is released and, if it ran
   * something or something arrived meanwhile, whatever waits comes next.
   */
  private holdTurn<T>(
    sessionId: string,
    subagentId: string | undefined,
    fn: () => Promise<T>,
    ranSomething: (result: T) => boolean = () => true,
  ): Promise<T> {
    const key = scheduleKey(sessionId, subagentId);
    this.busyKeys.add(key);
    const generation = this.keyGenerations.get(key) ?? 0;
    return (async () => {
      let ran = false;
      try {
        const result = await fn();
        ran = ranSomething(result);
        return result;
      } finally {
        this.busyKeys.delete(key);
        if (ran || (this.keyGenerations.get(key) ?? 0) !== generation) this.drain(sessionId, subagentId);
      }
    })();
  }

  /** Let an idle agent react to something new in its log (a note, a finished job). */
  private wakeAgent(sessionId: string, subagentId?: string): void {
    if (this.isBusy(scheduleKey(sessionId, subagentId))) return;
    void this.holdTurn(sessionId, subagentId, () => this.runAgentLoop(sessionId, { subagentId })).catch(() => {});
  }

  /**
   * When the key is idle: unread messages start the next turn together (unless
   * a stop holds them back); otherwise the next turnEnd message fires.
   */
  private drain(sessionId: string, subagentId?: string): void {
    const key = scheduleKey(sessionId, subagentId);
    if (this.shuttingDown || this.isBusy(key)) return;
    let settle!: () => void;
    const probe = new Promise<void>((resolve) => (settle = resolve));
    this.drainProbes.set(key, probe);
    const decided = () => {
      if (this.drainProbes.get(key) === probe) this.drainProbes.delete(key);
      settle();
    };
    void this.holdTurn(
      sessionId,
      subagentId,
      async () => {
        if (await this.startTurn(sessionId, subagentId, undefined, undefined, decided)) return true;
        // A turn the vendor agent started by itself while this one ran.
        if (this.vendorTurns.has(key)) {
          decided();
          await this.runVendorTurn(sessionId, subagentId);
          return true;
        }
        const item = this.schedules.takeNextTurnEnd(sessionId, subagentId);
        if (!item) return false;
        await this.startTurn(
          sessionId,
          subagentId,
          { author: item.author, payload: item.payload },
          (messageId) => this.emitScheduleFired({ sessionId, subagentId, item: toScheduledMessage(item), messageId }),
          decided,
        );
        return true;
      },
      (ran) => ran,
    )
      .catch(() => {})
      // Nothing ran: the key is free again (holdTurn released it first).
      .finally(decided);
  }

  /**
   * Start a turn (the key must be held): unread messages first, in send order
   * (unless a stop holds them back), then `first` if given. False when there
   * was nothing to run. Messages sent without follow-up are read with the rest
   * but never start a turn on their own.
   */
  private async startTurn(
    sessionId: string,
    subagentId: string | undefined,
    first?: { author: Author; payload: ChatSendPayload; sender?: "parent"; effort?: ReasoningLevel },
    onMessageId?: (id: string) => void,
    /** Called once a turn is certain to run, just before it starts. */
    onRunning?: () => void,
  ): Promise<boolean> {
    const key = scheduleKey(sessionId, subagentId);
    let runOpts = this.stoppedKeys.has(key) ? null : await this.readUnread(sessionId, subagentId, { needsFollowUp: !first });
    if (!subagentId && this.pendingHandovers.has(sessionId)) {
      // A stop drops it: the switch already made the new model the responder.
      const handover = this.stoppedKeys.has(key)
        ? (this.pendingHandovers.delete(sessionId), null)
        : await this.takePendingHandover(sessionId);
      // A message read just now that names who answers wins; otherwise the new responder takes it.
      runOpts = runOpts ?? handover;
    }
    if (!subagentId && !runOpts && !first) {
      // A stop drops them, like a handover.
      if (this.stoppedKeys.has(key)) this.pendingSecondAnswers.delete(sessionId);
      else runOpts = await this.takeSecondAnswer(sessionId);
    }
    if (first) {
      const prepared = await this.prepareUserMessage(sessionId, subagentId, first.payload, first.author, "start", { sender: first.sender });
      onMessageId?.(prepared.entry.id);
      runOpts = prepared.runOpts;
      // This turn's level only: the mention it runs with is a copy.
      if (first.effort && runOpts?.primaryMention && !runOpts.overrideModel) {
        runOpts = { ...runOpts, primaryMention: { ...runOpts.primaryMention, reasoning: first.effort } };
      }
    }
    if (!runOpts) return false;
    onRunning?.();
    await this.runTurn(sessionId, subagentId, runOpts);
    return true;
  }

  /** Run one turn, keeping a subagent's status in step. */
  private async runTurn(sessionId: string, subagentId: string | undefined, runOpts: AgentLoopOptions): Promise<void> {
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
        latest.status = this.subagentErrors.has(`${sessionId}:${subagentId}`) ? "failed" : "completed";
        latest.finishedAt = new Date().toISOString();
        await this.store.saveSubagentMeta(latest);
      }
    }
  }

  // --- Scheduled messages ------------------------------------------------------

  private async scheduleMessage(
    sessionId: string,
    subagentId: string | undefined,
    author: Author,
    payload: ChatSendPayload,
    trigger: ScheduleTrigger,
  ): Promise<ScheduledMessage> {
    const timing = await this.timingFor(sessionId, subagentId, trigger);
    const item = this.schedules.add(sessionId, subagentId, { author, trigger, payload, ...timing });
    // turnEnd while idle: there is no turn to wait for.
    if (trigger.kind === "turnEnd") this.drain(sessionId, subagentId);
    return toScheduledMessage(item);
  }

  /** fireAt (and, for usageReset, whose limits to watch) for a trigger set now. */
  private async timingFor(
    sessionId: string,
    subagentId: string | undefined,
    trigger: ScheduleTrigger,
  ): Promise<{ fireAt?: string; usageAgent?: Mention }> {
    const now = Date.now();
    if (trigger.kind === "turnEnd") return {};
    if (trigger.kind === "delay") return { fireAt: new Date(now + trigger.minutes * 60_000).toISOString() };
    if (trigger.kind === "at") {
      const at = Date.parse(trigger.at);
      if (!Number.isFinite(at)) throw new Error("That time isn't a valid date and time.");
      return { fireAt: new Date(Math.max(at, now)).toISOString() };
    }
    const usageAgent = await this.usageAgentFor(sessionId, subagentId, trigger.agent);
    return { usageAgent, fireAt: this.usageResetAt(usageAgent, now) };
  }

  /** The agent a usageReset trigger watches: the one named, or the key's active agent. */
  private async usageAgentFor(sessionId: string, subagentId: string | undefined, agent?: string): Promise<Mention> {
    if (agent) return { agent };
    if (subagentId) {
      const sub = await this.store.loadSubagentMeta(sessionId, subagentId);
      const [provider, ...rest] = (sub?.model ?? "").split("/");
      const model = this.registry.list().find((m) => m.provider === provider && m.id === rest.join("/"));
      if (model) return { agent: model.agentAlias, provider: model.provider, model: model.id };
    }
    const meta = await this.store.loadMeta(sessionId);
    const active = meta?.activeAgents[0] ?? this.registry.resolveMention()?.model;
    if (active && "agent" in active) return active;
    return { agent: active?.agentAlias ?? "Agent" };
  }

  /**
   * When a usageReset item should fire: the latest reset among exhausted
   * limits, or (nothing exhausted) the next reset. Undefined while unknown.
   */
  private usageResetAt(agent: Mention | undefined, now: number): string | undefined {
    const resolved = agent ? this.registry.resolveMention(agent) : null;
    if (!resolved) return undefined;
    const model = resolved.model;
    // pi-ai models without their own limits would get another provider's from the registry.
    const known = (model.transport === "pi-ai" || model.runsOn === "remote-stream") ? (model.usageLimits ?? []) : this.registry.getUsageLimits(model);
    const limits = known.length > 0 ? known : (this.reportedUsageLimits.get(`${model.provider}/${model.id}`) ?? []);
    const exhausted = limits.filter(
      (l) =>
        (l.remainingPercent !== undefined && l.remainingPercent <= 0) ||
        (l.used !== undefined && l.limit !== undefined && l.limit > 0 && l.used >= l.limit),
    );
    if (exhausted.length > 0) {
      const times = exhausted.map((l) => (l.resetsAt ? Date.parse(l.resetsAt) : NaN));
      if (times.some((t) => !Number.isFinite(t))) return undefined;
      return new Date(Math.max(...times)).toISOString();
    }
    const upcoming = limits
      .map((l) => (l.resetsAt ? Date.parse(l.resetsAt) : NaN))
      .filter((t) => Number.isFinite(t) && t > now);
    return upcoming.length > 0 ? new Date(Math.min(...upcoming)).toISOString() : undefined;
  }

  /** Fill in fireAt for usageReset items whose reset time just became known. */
  private refreshUsageResets(): void {
    const now = Date.now();
    for (const { sessionId, subagentId, item } of [...this.schedules.all()]) {
      if (item.trigger.kind !== "usageReset" || item.fireAt || item.state !== "waiting") continue;
      const fireAt = this.usageResetAt(item.usageAgent, now);
      if (fireAt) this.schedules.setFireAt(sessionId, subagentId, item.id, fireAt);
    }
  }

  /**
   * The one scheduler timer: set for the earliest waiting time trigger (and a
   * slow poll while a usageReset time is unknown). Re-armed on every change.
   */
  private armScheduler(): void {
    if (this.shuttingDown) return;
    const now = Date.now();
    let next = Infinity;
    for (const { item } of this.schedules.all()) {
      if (item.state !== "waiting" || item.trigger.kind === "turnEnd") continue;
      if (item.fireAt) next = Math.min(next, Date.parse(item.fireAt));
      else if (item.trigger.kind === "usageReset") next = Math.min(next, now + USAGE_POLL_MS);
    }
    if (next === this.schedulerAt && this.schedulerTimer) return;
    if (this.schedulerTimer) clearTimeout(this.schedulerTimer);
    this.schedulerTimer = null;
    this.schedulerAt = next;
    if (next === Infinity) return;
    this.schedulerTimer = setTimeout(
      () => {
        this.schedulerTimer = null;
        this.schedulerAt = Infinity;
        void this.runScheduler();
      },
      Math.min(Math.max(0, next - now), MAX_TIMER_MS),
    );
    (this.schedulerTimer as { unref?: () => void }).unref?.();
  }

  /** Fire every waiting time trigger that is due, each like a plain send. */
  private async runScheduler(): Promise<void> {
    if (this.shuttingDown) return;
    this.refreshUsageResets();
    const now = Date.now();
    const due = [...this.schedules.all()].filter(
      ({ item }) =>
        item.state === "waiting" && item.trigger.kind !== "turnEnd" && item.fireAt && Date.parse(item.fireAt) <= now,
    );
    for (const { sessionId, subagentId, item } of due) {
      // Taken out first, so nothing else can send it too.
      if (!this.schedules.take(sessionId, subagentId, item.id)) continue;
      await this.fireScheduled(sessionId, subagentId, item);
    }
    this.armScheduler();
  }

  private async fireScheduled(sessionId: string, subagentId: string | undefined, item: ScheduledSend): Promise<void> {
    try {
      const { result } = await this.submitChat({ sessionId, subagentId, ...item.payload, author: item.author }, true);
      this.emitScheduleFired({ sessionId, subagentId, item: toScheduledMessage(item), messageId: result.messageId });
    } catch (err) {
      console.warn(
        `[teacode-daemon] a scheduled message could not be sent: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async getScheduledItem(sessionId: string, subagentId: string | undefined, itemId: string): Promise<ScheduledSend | undefined> {
    await this.schedules.ensureLoaded(sessionId);
    return this.schedules.get(sessionId, subagentId, itemId);
  }

  /** schedule.update: new words (author only, checked by the caller) and/or a new trigger. */
  async updateSchedule(opts: {
    sessionId: string;
    subagentId?: string;
    itemId: string;
    text?: string;
    trigger?: ScheduleTrigger;
  }): Promise<ScheduledMessage> {
    await this.schedules.ensureLoaded(opts.sessionId);
    if (!this.schedules.get(opts.sessionId, opts.subagentId, opts.itemId)) throw new Error(SCHEDULE_ITEM_GONE);
    const timing = opts.trigger ? await this.timingFor(opts.sessionId, opts.subagentId, opts.trigger) : {};
    const item = this.schedules.update(opts.sessionId, opts.subagentId, opts.itemId, {
      text: opts.text,
      trigger: opts.trigger,
      ...timing,
    });
    if (!item) throw new Error(SCHEDULE_ITEM_GONE);
    if (opts.trigger?.kind === "turnEnd") this.drain(opts.sessionId, opts.subagentId);
    return toScheduledMessage(item);
  }

  async removeSchedule(opts: { sessionId: string; subagentId?: string; itemId: string }): Promise<{ ok: true }> {
    await this.schedules.ensureLoaded(opts.sessionId);
    if (!this.schedules.remove(opts.sessionId, opts.subagentId, opts.itemId)) throw new Error(SCHEDULE_ITEM_GONE);
    return { ok: true };
  }

  async moveSchedule(opts: { sessionId: string; subagentId?: string; itemId: string; index: number }): Promise<{ ok: true }> {
    await this.schedules.ensureLoaded(opts.sessionId);
    if (!this.schedules.move(opts.sessionId, opts.subagentId, opts.itemId, opts.index)) {
      throw new Error(SCHEDULE_ITEM_GONE);
    }
    return { ok: true };
  }

  /** schedule.sendNow: send one item now, like a plain send (also how a missed item goes out). */
  async sendScheduleNow(opts: { sessionId: string; subagentId?: string; itemId: string }): Promise<ChatSendResult> {
    await this.schedules.ensureLoaded(opts.sessionId);
    const item = this.schedules.take(opts.sessionId, opts.subagentId, opts.itemId);
    if (!item) throw new Error(SCHEDULE_ITEM_GONE);
    const { result, done } = await this.submitChat({
      sessionId: opts.sessionId,
      subagentId: opts.subagentId,
      ...item.payload,
      author: item.author,
    });
    done.catch(() => {});
    return result;
  }

  /** schedule.resume: lift a stop's pause and carry on if idle. */
  async resumeSchedule(sessionId: string, subagentId?: string): Promise<{ ok: true }> {
    await this.schedules.ensureLoaded(sessionId);
    this.userTookOver(sessionId, subagentId);
    this.drain(sessionId, subagentId);
    return { ok: true };
  }

  /** Drop everything a (former) guest scheduled in this session. */
  async removeScheduledFromAuthor(sessionId: string, authorId: string): Promise<number> {
    await this.schedules.ensureLoaded(sessionId);
    return this.schedules.removeByAuthor(sessionId, authorId);
  }

  // --- Recording messages ------------------------------------------------------

  /**
   * Record a user message (attachments saved, log entry, `user.message`).
   * "start": it starts a turn now, so the agent-facing text is built at once
   * and the result says how to run that turn. "unread": a steer; the text for
   * the agent is built when it is read (see readUnread).
   */
  private async prepareUserMessage(
    sessionId: string,
    subagentId: string | undefined,
    opts: ChatSendPayload,
    author: Author,
    mode: "start" | "unread",
    flags: { noFollowUp?: boolean; sender?: "parent"; steerOnly?: boolean } = {},
  ): Promise<{ entry: SessionLogEntry; runOpts: AgentLoopOptions | null }> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    this.watcher.watchSession(sessionId);
    await this.registry.detect();
    // A message from a person (not a parent agent, not a note) starts or steers turns: its author is who the agent acts for.
    if (!subagentId && !flags.noFollowUp && !flags.sender) this.prompters.set(sessionId, author);

    // `@plan.md` names a file, not an agent: the agent reads its path.
    const files = opts.files && opts.files.length > 0 ? opts.files : undefined;
    const savedAttachments: MediaAttachment[] = [];
    for (const att of opts.attachments ?? []) {
      savedAttachments.push(await this.store.saveMediaAttachment(sessionId, att, subagentId));
    }
    const attachments = savedAttachments.length > 0 ? savedAttachments : undefined;
    // The devices it names, as mention metadata (see devicesInContext for their notes).
    const named = mentionedDevices(opts.text);
    const devices = named.length > 0 ? named : undefined;

    if (mode === "unread") {
      const mentions = this.mergeMentions(withFilePaths(opts.text, files ?? []), opts.mentions ?? []);
      const pending: UnreadPayload = {};
      if (opts.mentions?.length) pending.mentions = opts.mentions;
      if (opts.editedFiles?.length) pending.editedFiles = opts.editedFiles;
      if (opts.cwd !== undefined) pending.cwd = opts.cwd;
      const entry = await this.store.appendLog(
        sessionId,
        {
          type: "user",
          text: opts.text,
          mentions,
          attachments,
          files,
          sender: flags.sender ?? "user",
          author,
          // Sent without follow-up it never steers, busy or not.
          ...(flags.noFollowUp ? { noFollowUp: true } : { steered: true }),
          ...(flags.steerOnly ? { steerOnly: true } : {}),
          delivery: "unread",
          pending: Object.keys(pending).length > 0 ? pending : undefined,
          devices,
        },
        subagentId,
      );
      this.bump(scheduleKey(sessionId, subagentId));
      this.emit({
        type: "user.message",
        sessionId,
        subagentId,
        message: {
          id: entry.id,
          text: opts.text,
          mentions,
          attachments,
          files,
          timestamp: entry.timestamp,
          sender: flags.sender ?? "user",
          author,
          delivery: "unread",
          ...(flags.noFollowUp ? { noFollowUp: true } : { steered: true }),
          ...(devices ? { devices } : {}),
        },
      });
      return { entry, runOpts: null };
    }

    const composed = await this.composeForAgent(
      sessionId,
      subagentId,
      {
        text: opts.text,
        mentions: opts.mentions ?? [],
        files,
        attachments,
        editedFiles: opts.editedFiles,
        cwd: opts.cwd,
        author,
      },
      { startsTurn: true },
    );
    for (const note of composed.notes) await this.injectNote(sessionId, note, subagentId);
    const entry = await this.store.appendLog(
      sessionId,
      {
        type: "user",
        text: opts.text,
        agentText: composed.agentText,
        mentions: composed.mentions,
        attachments,
        files,
        injectedMacros: composed.injectedMacros,
        sender: flags.sender ?? "user",
        author,
        devices,
      },
      subagentId,
    );
    this.emit({
      type: "user.message",
      sessionId,
      subagentId,
      message: {
        id: entry.id,
        text: opts.text,
        mentions: composed.mentions,
        attachments,
        files,
        timestamp: entry.timestamp,
        sender: flags.sender ?? "user",
        author,
        ...(devices ? { devices } : {}),
      },
    });
    if (!subagentId) {
      this.promptSuggestions.clear(sessionId);
      const latest = (await this.store.loadMeta(sessionId)) ?? meta;
      this.emit({
        type: "session.updated",
        session: this.enrichSummary(this.store.toSummary(latest, 0, 0), this.isBusy(sessionId)),
      });
    }
    return { entry, runOpts: composed.runOpts };
  }

  /**
   * Build what the agent sees for a user message and apply its effects on the
   * session (cwd, title, active agents, one-time tips, macros). `notes` are
   * the edited-file notes that go in front of it.
   */
  private async composeForAgent(
    sessionId: string,
    subagentId: string | undefined,
    msg: {
      text: string;
      mentions: Mention[];
      files?: FileRef[];
      attachments?: MediaAttachment[];
      editedFiles?: string[];
      cwd?: string | null;
      author: Author;
      /**
       * Sent without follow-up: inert for routing. The agent reads it as
       * typed; its mentions pick no responder, reorder no agents and offer no
       * handover (and it leaves earlier offers standing).
       */
      asNote?: boolean;
      /**
       * A steer-only message (a friend's, outside the sandbox): it reaches the
       * running agent as their words only. Inert for routing like a note (no
       * responder, no reordering, no handover tickets, no folder change), and
       * no `$licensing` check runs for it; unlike a note it isn't framed as one.
       */
      steer?: boolean;
    },
    opts: { startsTurn: boolean },
  ): Promise<{
    agentText: string;
    injectedMacros?: string[];
    mentions: Mention[];
    notes: string[];
    runOpts: AgentLoopOptions;
  }> {
    let meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const inert = msg.asNote === true || msg.steer === true;
    if (msg.steer) msg = { ...msg, cwd: undefined };
    // The first message of a session without a folder makes its default one, before
    // anything (shells, tools, vendor agents, file paths) looks at the cwd. A client that
    // sends the folder itself keeps it; one that sends none (or a blank, as clients did when
    // "no folder" meant home) leaves it to the default.
    if (meta.cwdPending) {
      if (msg.cwd?.trim()) {
        meta.cwdPending = false;
      } else {
        meta = await this.ensureSessionFolder(sessionId, msg.text);
        msg = { ...msg, cwd: undefined };
      }
    }
    // `@model:"provider/id"` handles route like `@Alias` (with the exact model
    // as an explicit mention) and read as `@<label>` (see model-handles.ts).
    const rawText = msg.text;
    // `@agent:"sub-<id>"` names a subagent instance and reads as `@Subagent #1`.
    const subMetas = scanAgentHandles(msg.text).length > 0 ? await this.store.listSubagentMetas(sessionId) : [];
    const handles = expandModelHandles(
      msg.text,
      (p, id) => this.registry.findModel(p, id),
      (id) => instanceLabel(subMetas, id),
      (id) => this.deviceLabelOf(id),
    );
    // Devices named for the first time in this context window: a note on what each is.
    const deviceNote = await this.deviceNoteFor(sessionId, subagentId, handles.devices);
    const fileCwd = msg.cwd?.trim() || meta.cwd;
    const handleAgentText = handles.any
      ? withFilePaths(inert ? handles.labelText : handles.agentText, msg.files ?? [], fileCwd)
      : null;
    // A handle without an effort takes the one an explicit mention of the same model carries.
    handles.mentions = withExplicitReasoning(handles.mentions, msg.mentions);
    msg = { ...msg, text: handles.routing, mentions: [...handles.mentions, ...msg.mentions] };
    const textForAgent = withFilePaths(msg.text, msg.files ?? [], fileCwd);
    // The message as typed, for a handover ticket.
    const originText = handles.any ? withFilePaths(handles.labelText, msg.files ?? [], fileCwd) : textForAgent;
    const notes = (msg.editedFiles ?? []).map((edited) => sectionEditedNote(edited));
    // A sandboxed session's commands can't open the chat folder: they get copies in the sandbox's own.
    const attached = msg.attachments ?? [];
    const readable =
      attached.length && meta.sandbox?.enabled ? await this.sandbox.readableAttachments(sessionId, attached.map((a) => a.path)).catch(() => undefined) : undefined;
    const attachmentsBlock = this.formatAttachmentsSection(attached, readable);

    if (subagentId) {
      const subMeta = await this.store.loadSubagentMeta(sessionId, subagentId);
      const mergedMentions = this.mergeMentions(textForAgent, msg.mentions);
      // As in the main chat, only mentions the message starts with pick the
      // model for this turn; a note never does.
      const { addressed, named } = inert
        ? { addressed: [] as Mention[], named: [] as Mention[] }
        : this.splitMentions(textForAgent, mergedMentions);
      const resolvedSub =
        (addressed[0] ? this.registry.resolveMention(addressed[0]) : null) ??
        (subMeta
          ? subMeta.role === "researcher"
            ? resolveResearcherTarget({
                detected: this.registry.list(),
                parentModel: this.activeModels.get(sessionId)?.model,
                requestedModel: subMeta.model,
                requestedEffort: subMeta.effort,
              })
            : subMeta.role === "licensing"
              ? resolveLicensingTarget({
                  detected: this.registry.list(),
                  pref: this.registry.getLicensingPref(),
                  parentModel: this.activeModels.get(sessionId)?.model,
                  requestedModel: subMeta.model,
                  requestedEffort: subMeta.effort,
                })
              : this.resolveDelegateTarget(sessionId, subMeta.model, subMeta.effort)
          : null);
      const subUnavailable = resolvedSub ? this.registry.unavailableReason(resolvedSub.model) : null;
      if (subUnavailable && opts.startsTurn) throw new Error(subUnavailable);
      let agentText = handleAgentText ?? (inert
        ? textForAgent
        : this.formatAgentFacingText(
            textForAgent,
            msg.mentions,
            mergedMentions,
            new Set(named.map((m) => m.agent.toLowerCase())),
          ));
      if (attachmentsBlock) {
        agentText = agentText ? `${agentText}\n\n${attachmentsBlock}` : attachmentsBlock;
      }
      // `tc switch` is for the main chat only, so a model named mid-message
      // here is offered as a subagent alone.
      const subNote = inert
        ? null
        : await this.mentionNoteFor(sessionId, {
            models: [...named, ...handles.mentions],
            instances: handles.instances,
            current: resolvedSub,
            author: msg.author,
            originText,
            subagentId,
          });
      if (subNote) agentText = agentText ? `${agentText}\n\n${subNote}` : subNote;
      if (deviceNote) agentText = agentText ? `${agentText}\n\n${deviceNote}` : deviceNote;
      const subRole: AgentRole =
        subMeta?.role === "researcher" || resolvedSub?.model.role === "researcher"
          ? "researcher"
          : subMeta?.role === "licensing" || resolvedSub?.model.role === "licensing"
            ? "licensing"
            : "default";
      const macroApplied = await this.applyMacros(
        sessionId,
        msg.text,
        agentText,
        resolvedSub?.model,
        subagentId,
        meta.cwd,
        subRole,
      );
      return {
        agentText: macroApplied.agentText,
        injectedMacros: macroApplied.injectedMacros,
        mentions: mergedMentions,
        notes,
        runOpts: {
          subagentId,
          overrideModel: resolvedSub?.model,
          overrideReasoning: resolvedSub?.reasoning,
          role: subRole,
          researchBackend:
            resolvedSub && "backend" in resolvedSub ? (resolvedSub.backend as ResearchBackendKind) : undefined,
          licensingPrompt: subRole === "default" && !inert ? macroApplied.licensingPrompt : undefined,
        },
      };
    }

    // A folder sent along sets it. Null or blank leaves it as it is: unsetting the folder is
    // `session.setCwd` (to `~`), and an older client sends null for a session that has one.
    if (msg.cwd?.trim()) meta.cwd = msg.cwd.trim();
    if (meta.title === "New Session" && !meta.userTitle && msg.text.trim().length > 0) {
      meta.title = sessionTitleFrom(rawText, (p, id) => this.registry.findModel(p, id), undefined, (id) => this.deviceLabelOf(id));
    }

    // Merge explicit mentions + any `@Word` mentions in the text. Only the
    // ones the message starts with (or picked without being typed) choose who
    // answers; a model named later is offered to the agent instead (see
    // mentionSwitchNote), so "talk to @X about Y" stays with the current agent.
    const mergedMentions = this.mergeMentions(textForAgent, msg.mentions);
    const { addressed, named } = inert
      ? { addressed: [] as Mention[], named: [] as Mention[] }
      : this.splitMentions(textForAgent, mergedMentions);
    if (addressed.length > 0) {
      const seen = new Set<string>();
      const orderedAgents: Mention[] = [];
      for (const m of [...addressed, ...meta.activeAgents]) {
        const k = m.agent.toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          orderedAgents.push(m);
        }
      }
      this.store.pickAgents(meta, orderedAgents);
    }

    // Models only talked about stay as typed (`@ClaudeCode`); the switch note below names them.
    // A note stays exactly as typed.
    let agentText = handleAgentText ?? (inert
      ? textForAgent
      : this.formatAgentFacingText(
          textForAgent,
          msg.mentions,
          mergedMentions,
          new Set(named.map((m) => m.agent.toLowerCase())),
        ));
    if (attachmentsBlock) {
      agentText = agentText ? `${agentText}\n\n${attachmentsBlock}` : attachmentsBlock;
    }
    // One-time tips re-arm in each context window (after a compaction or /clear).
    const tipWindow = await this.store.contextWindowId(sessionId);
    if (!tipSentInWindow(meta, "delegateTipSent", tipWindow) && agentText.includes("<AGENT ")) {
      markTipSent(meta, "delegateTipSent", tipWindow);
      agentText = `${agentText}\n\n${delegateHelpNote()}`;
    }

    // Inline tab/browser CLI help on first linked Tab ID (and surface linked browser URL/title)
    const linkedTabs = extractLinkedTabIds(msg.text);
    if (linkedTabs.length > 0) {
      if (!tipSentInWindow(meta, "tabTipSent", tipWindow)) {
        markTipSent(meta, "tabTipSent", tipWindow);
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
        if (!tipSentInWindow(meta, "browserTipSent", tipWindow)) {
          markTipSent(meta, "browserTipSent", tipWindow);
          agentText = `${agentText}\n\n${browserHelpNote(contextBlock)}`;
        } else {
          agentText = `${agentText}\n\n${formatNote(contextBlock)}`;
        }
      }
    }

    // Where the message came from, for a client that says (Discord), and its tip once per window.
    const noteProvider = meta.lab ? this.labContextNoteProvider : this.contextNoteProvider;
    if (noteProvider) {
      const extra = await noteProvider({ sessionId, author: msg.author }).catch(() => null);
      if (extra?.note) agentText = agentText ? `${agentText}\n\n${formatNote(extra.note)}` : formatNote(extra.note);
      if (extra?.tip && !tipSentInWindow(meta, "discordTipSent", tipWindow)) {
        markTipSent(meta, "discordTipSent", tipWindow);
        agentText = `${agentText}\n\n${formatNote(extra.tip)}`;
      }
    }
    // A sandboxed session's agent learns its limits once per context window (static text, for caching).
    if (meta.sandbox?.enabled && !tipSentInWindow(meta, "sandboxTipSent", tipWindow)) {
      markTipSent(meta, "sandboxTipSent", tipWindow);
      const note = formatNote(this.sandbox.agentNote(meta));
      agentText = agentText ? `${agentText}\n\n${note}` : note;
    }

    const primaryMention = addressed[0] ?? meta.activeAgents[0];
    const resolvedPrimary = primaryMention
      ? this.registry.resolveMention(primaryMention)
      : this.registry.resolveMention();
    const unavailable = resolvedPrimary ? this.registry.unavailableReason(resolvedPrimary.model) : null;
    if (unavailable && opts.startsTurn) throw new Error(unavailable);

    if (!inert) {
      // A newer message ends the tickets minted for earlier ones (a note doesn't).
      this.switchTickets.supersede(sessionId);
      // ...and the second answers still waiting for them (`tc switch --background`).
      this.pendingSecondAnswers.delete(sessionId);
      const switchNote = await this.mentionNoteFor(sessionId, {
        models: [...named, ...handles.mentions],
        instances: handles.instances,
        current: resolvedPrimary,
        author: msg.author,
        originText,
      });
      if (switchNote) agentText = agentText ? `${agentText}\n\n${switchNote}` : switchNote;
    }
    if (deviceNote) agentText = agentText ? `${agentText}\n\n${deviceNote}` : deviceNote;
    const macroApplied = await this.applyMacros(
      sessionId,
      msg.text,
      agentText,
      resolvedPrimary?.model,
      undefined,
      meta.cwd,
      resolvedPrimary?.model.role ?? "default",
    );
    await this.store.saveMeta(meta);
    return {
      agentText: macroApplied.agentText,
      injectedMacros: macroApplied.injectedMacros,
      mentions: mergedMentions,
      notes,
      runOpts: { primaryMention, licensingPrompt: inert ? undefined : macroApplied.licensingPrompt },
    };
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

  /**
   * Why teacode memory is closed to a session whatever the setting, or null.
   * The memory folder is the owner's and every session reads it, so a
   * sandboxed session (friends drive those, e.g. on Discord) must not write
   * to it, nor read the owner's notes; a prose lab session is a writing
   * experiment and stays out of it too.
   */
  memoryBarredFor(meta: { sandbox?: { enabled?: boolean }; lab?: boolean } | null | undefined): string | null {
    if (meta?.sandbox?.enabled === true) {
      return "teacode memory is not available in a sandboxed session: what it saves would reach the owner's other sessions.";
    }
    if (meta?.lab === true) return "teacode memory is not available in a prose lab session.";
    return null;
  }

  /** Whether teacode memory is on for an agent of `meta`'s session (memoryEnabledFor, unless memoryBarredFor). */
  private memoryOnFor(meta: { sandbox?: { enabled?: boolean }; lab?: boolean } | null | undefined, role: AgentRole, model: ModelInfo | undefined): boolean {
    return this.memoryBarredFor(meta) === null && this.memory.enabledFor({ role, model });
  }

  /**
   * The memory index note for an agent's next message: once per context
   * window, while memory is on for it (memoryOnFor: the setting, its role,
   * its model's stock mode, the session). Null otherwise, or when the folder
   * can't be read (`tc memory` says why).
   */
  private async memoryIndexNoteFor(
    sessionId: string,
    alreadyInjected: ReadonlySet<string>,
    role: AgentRole,
    model: ModelInfo | undefined,
    cwd: string | undefined,
  ): Promise<string | null> {
    if (alreadyInjected.has(MEMORY_INDEX_MACRO_ID)) return null;
    if (!this.memoryOnFor(await this.store.loadMeta(sessionId), role, model)) return null;
    try {
      return this.memory.indexNote(cwd);
    } catch {
      return null;
    }
  }

  private async applyMacros(
    sessionId: string,
    rawText: string,
    agentText: string,
    model?: ModelInfo,
    subagentId?: string,
    cwd?: string,
    role: AgentRole = "default",
  ): Promise<{ agentText: string; injectedMacros?: string[]; licensingPrompt?: string }> {
    const transport = model?.transport;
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

    const cleanText =
      matchedMacros.length > 0 ? this.macros.stripMacroPrefixes(agentText, skillMacroDefs) : agentText;
    let nextText = cleanText;
    const licensingPrompt =
      matchedMacros.some((m) => m.id === "licensing") && cleanText.trim().length > 0
        ? cleanText.trim()
        : undefined;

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
    // Not for a vendor agent in stock mode that finds and loads skills itself.
    if (!subagentId && !alreadyInjected.has(SKILL_INDEX_MACRO_ID) && (!model || teacodeKeeps(model, "skill"))) {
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

    // teacode's own loop keeps its single `bash` tool (prompt cache): it
    // reaches MCP servers through `tc mcp`, listed once per compaction.
    // Vendor agents get the same tools natively from the teacode MCP server.
    const vendorAgent = transport !== undefined && (isNativeAgentTransport(transport) || transport === "agy-acp");
    if (!subagentId && !vendorAgent && !alreadyInjected.has(MCP_INDEX_MACRO_ID)) {
      const mcpNote = await this.mcp.indexNote(resolvedCwd).catch(() => null);
      if (mcpNote) {
        notes.push(mcpNote);
        newlyInjectedIds.push(MCP_INDEX_MACRO_ID);
      }
    }

    // Memory: a snapshot of its index once per context window (see memory/).
    const memoryNote = await this.memoryIndexNoteFor(sessionId, alreadyInjected, role, model, resolvedCwd);
    if (memoryNote) {
      notes.push(memoryNote);
      newlyInjectedIds.push(MEMORY_INDEX_MACRO_ID);
    }

    for (const note of notes) {
      nextText = nextText ? `${nextText}\n\n${note}` : note;
    }
    return {
      agentText: nextText,
      injectedMacros: newlyInjectedIds.length > 0 ? newlyInjectedIds : undefined,
      licensingPrompt,
    };
  }

  /**
   * Expands inline `@Agent` mentions into explicit `<AGENT model=..., effort=...>` tags
   * for the agent-facing prompt, while stripping a leading `@Agent` addressee prefix.
   * Aliases in `keepAsTyped` stay `@Alias` (a note elsewhere says who they are).
   */
  formatAgentFacingText(
    rawText: string,
    explicitMentions: Mention[],
    mergedMentions: Mention[],
    keepAsTyped: Set<string> = new Set(),
  ): string {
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
        if (keepAsTyped.has(alias.toLowerCase())) return full;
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
    this.sandbox.onTurnEnded(sessionId);
    return true;
  }

  /** Whether the session's main agent has a turn running (or starting): what a steer-only send joins. */
  isMainTurnRunning(sessionId: string): boolean {
    return this.isBusy(sessionId);
  }

  /**
   * Stops every running turn of the session, the main agent's and its
   * subagents' (as chat.stop does for each), and waits (bounded) for them to wind down.
   */
  async stopAllTurns(sessionId: string): Promise<void> {
    for (const key of [...this.activeTurns.keys()]) {
      if (key === sessionId) this.stopChat(sessionId);
      else if (key.startsWith(`${sessionId}:`)) this.stopChat(sessionId, key.slice(sessionId.length + 1));
    }
    for (let i = 0; i < 250 && this.isTurnRunning(sessionId); i++) await Bun.sleep(20);
  }

  /** Whether any turn of the session (its main agent's or a subagent's) is running. */
  isTurnRunning(sessionId: string): boolean {
    if (this.activeTurns.has(sessionId)) return true;
    for (const key of this.activeTurns.keys()) if (key.startsWith(`${sessionId}:`)) return true;
    return false;
  }

  /** The agent the main conversation talks to now (the running one, else the session's active agent). */
  private contextAgent(sessionId: string, activeAgent?: Mention): { model: ModelInfo; reasoning: ReasoningLevel } | null {
    const running = this.activeModels.get(sessionId);
    if (running) return { model: running.model, reasoning: running.reasoning };
    return this.registry.resolveMention(activeAgent);
  }

  /** `compaction.run`: teacode's compaction, or the vendor agent's own (`/compact`). */
  async compactSession(sessionId: string, instructions?: string): Promise<CompactionResult> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const agent = this.contextAgent(sessionId, meta.activeAgents[0]);
    return this.compactor.compactNow({
      sessionId,
      model: agent?.model ?? null,
      reasoning: agent?.reasoning,
      cwd: meta.cwd,
      instructions,
      busy: this.activeTurns.has(sessionId),
    });
  }

  /**
   * `context.clear` (`/clear`): the main conversation, or a subagent's,
   * starts fresh. Default: the transcript goes too (archived, see
   * SessionStore.archiveConversation); the main conversation's running
   * subagents are stopped and its subagent tabs close. `keep`: only the
   * model's context is cut, at an inline boundary. Refused while a turn runs
   * there, as `/compact` is.
   */
  async clearContext(sessionId: string, subagentId?: string, keep = false): Promise<ClearResult> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    if (subagentId && !(await this.store.loadSubagentMeta(sessionId, subagentId))) throw new Error(`Subagent ${subagentId} not found`);
    const key = subagentId ? `${sessionId}:${subagentId}` : sessionId;
    const model = subagentId ? null : (this.contextAgent(sessionId, meta.activeAgents[0])?.model ?? null);
    if (keep) return this.compactor.clear({ sessionId, subagentId, model, busy: this.isBusy(key) });

    if (this.isBusy(key)) throw new Error("Wait for the turn to finish (or stop it) before clearing.");
    if (!subagentId && this.compactor.isRunning(sessionId)) throw new Error("Wait for the compaction to finish before clearing.");
    const log = await this.store.readLog(sessionId, subagentId);
    const subs = subagentId ? [] : await this.store.listSubagentMetas(sessionId);
    const said = log.some((e) => e.type === "user" || e.type === "assistant" || e.type === "tool_result" || e.type === "tool_state");
    if (!said && subs.length === 0) return { note: "The conversation is already clear." };
    for (const sub of subs) {
      const subKey = `${sessionId}:${sub.id}`;
      if (!this.isBusy(subKey)) continue;
      this.stopSession(sessionId, sub.id);
      for (let i = 0; i < 100 && this.isBusy(subKey); i++) await Bun.sleep(20);
    }
    const archive = await this.store.archiveConversation(sessionId, subagentId);
    // The vendor agents' own conversations go too (theirs and the subagents').
    this.registry.forgetNative(key);
    for (const sub of archive.subagents) this.registry.forgetNative(`${sessionId}:${sub}`);
    this.emit({ type: "session.cleared", sessionId, ...(subagentId ? { subagentId } : {}), archiveId: archive.id });
    if (!subagentId) await this.compactor.emitUsage(sessionId, model);
    return { archiveId: archive.id };
  }

  /** `context.restore`: undo a `/clear` while nothing has followed it. */
  async restoreContext(sessionId: string, clearId: string, subagentId?: string): Promise<{ ok: true }> {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    const key = subagentId ? `${sessionId}:${subagentId}` : sessionId;
    const model = subagentId ? null : (this.contextAgent(sessionId, meta.activeAgents[0])?.model ?? null);
    const log = await this.store.readLog(sessionId, subagentId);
    if (log.some((e) => e.id === clearId)) {
      await this.compactor.restore({ sessionId, subagentId, clearId, model, busy: this.isBusy(key) });
      return { ok: true };
    }
    if (this.isBusy(key) || !(await this.store.restoreConversation(sessionId, clearId, subagentId))) {
      throw new Error("Too late to undo: the conversation has moved on.");
    }
    this.emit({ type: "session.cleared", sessionId, ...(subagentId ? { subagentId } : {}), archiveId: clearId, restored: true });
    if (!subagentId) await this.compactor.emitUsage(sessionId, model);
    return { ok: true };
  }

  /** Asks from before a `/clear` leave the transcript with it (the main one's, or a subagent's). */
  private async asksSinceClear<T extends { createdAt: string; subagentId?: string }>(sessionId: string, asks: T[]): Promise<T[]> {
    const mainSince = (await this.store.loadMeta(sessionId))?.transcriptSince;
    const subs = new Map((await this.store.listSubagentMetas(sessionId)).map((m) => [m.id, m.transcriptSince]));
    return asks.filter((a) => {
      const since = a.subagentId && subs.has(a.subagentId) ? subs.get(a.subagentId) : mainSince;
      return !since || a.createdAt >= since;
    });
  }


  /** `context.usage`: how full the main conversation's context is, and with what. */
  async contextUsage(sessionId: string) {
    const meta = await this.store.loadMeta(sessionId);
    if (!meta) throw new Error(`Session ${sessionId} not found`);
    return this.compactor.usage(sessionId, this.contextAgent(sessionId, meta.activeAgents[0])?.model ?? null);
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
    } else if (resolved && (resolved.model.role === "licensing" || effectiveRole === "licensing")) {
      effectiveRole = "licensing";
      if (resolved.model.role === "licensing") {
        const resLicensing = resolveLicensingTarget({
          detected: this.registry.list(),
          pref: this.registry.getLicensingPref(),
          parentModel: previousActive,
          requestedModel: resolved.model.id,
          requestedEffort: opts.overrideReasoning ?? opts.primaryMention?.reasoning,
        });
        if (resLicensing) {
          resolved = { model: resLicensing.model, reasoning: resLicensing.reasoning };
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
      this.sessionErrors.delete(sessionId);
      meta.inFlightTurnId = turnId;
      await this.store.saveMeta(meta);
      this.emit({
        type: "session.updated",
        session: this.enrichSummary(this.store.toSummary(meta, 0, 0), true),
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
    /** The context's size as the transport measured it (vendor agents report it this way). */
    let lastContext: { tokens: number; window?: number } | undefined;
    let lastUsageLimits: UsageLimit[] | undefined;
    let totalTokensUsed = 0;
    let turnUsagePercent: number | undefined;
    let turnUsageLabel: string | undefined;
    let finalSummaryText = "";
    let turnError: string | undefined;

    let pendingLicensingPrompt = effectiveRole !== "licensing" ? opts.licensingPrompt : undefined;
    /** A reply that was only thinking got its one re-prompt this turn (see thinkingOnlyNote). */
    let thinkingOnlyNudged = false;
    /** A "prompt didn't fit" error got its one compact-and-retry this turn (see compactAfterOverflow). */
    let overflowRetried = false;
    /** For the compactor: a subagent has a context of its own to fold. */
    const subScope: SubagentScope | undefined = opts.subagentId
      ? {
          subagentId: opts.subagentId,
          role: effectiveRole,
          surface: opts.overrideSurface,
          ...(opts.overrideSurface === "discord" && meta.prose !== undefined ? { prose: meta.prose } : {}),
        }
      : undefined;

    // Step backstop (see turn-steps.ts): at the limit the model gets one last
    // call, told to stop and report, instead of the turn ending in silence.
    const maxSteps = maxTurnSteps();
    const turnStartedAt = Date.now();
    let stepLimitHit = false;
    let lastStepRanTools = false;
    let unseenUrlNudged = false;
    let wrapUpNudged = false;
    const replyAuthor = sectionAuthorOf(resolved);
    /** Speeds, tokens and tool calls for the model profile's Performance section. */
    const perfMeter = new TurnPerfMeter({ measureSpeed: !nativeAgent });
    /** Replies streamed but not yet written; the turn's end writes what is left. */
    const openSections = this.liveReplies.begin(sessionId, opts.subagentId);

    try {
      for (let iter = 0; ; iter++) {
        if (abortController.signal.aborted) break;
        if (iter >= maxSteps) {
          stepLimitHit = true;
          await this.injectNote(sessionId, stepLimitNote(maxSteps), opts.subagentId);
        } else if (
          iter > 0 &&
          !wrapUpNudged &&
          !nativeAgent &&
          (effectiveRole === "researcher" || this.webEvidence.hasWebEvidence(sessionId)) &&
          (iter >= 40 || Date.now() - turnStartedAt >= 240_000)
        ) {
          wrapUpNudged = true;
          const elapsedMin = Math.max(1, Math.round((Date.now() - turnStartedAt) / 60_000));
          await this.injectNote(sessionId, researchWrapUpNote(elapsedMin, iter), opts.subagentId);
        }

        // Unread messages join the turn here, before the log is read for this
        // step. Ones sent without follow-up only at its start, never mid-turn;
        // steer-only ones steer only mid-turn (at its start they are notes).
        // A turn the vendor agent started itself reads nothing: what waits starts the next turn.
        const unreadRunOpts = !this.stoppedKeys.has(turnKey) && !opts.vendorAttach
          ? await this.readUnread(sessionId, opts.subagentId, { scope: iter === 0 ? "all" : "followUp", inTurn: iter > 0 })
          : null;
        if (effectiveRole !== "licensing" && unreadRunOpts?.licensingPrompt) {
          pendingLicensingPrompt = unreadRunOpts.licensingPrompt;
        }

        // Pre-turn `$licensing` macro: run the Licensing subagent on behalf of the user
        // and merge its compliance sign-off into the user turn (not a tool_result).
        if (pendingLicensingPrompt) {
          const licPrompt = pendingLicensingPrompt;
          pendingLicensingPrompt = undefined;
          const licRes = await this.delegateSubagent({
            sessionId,
            type: "licensing",
            prompt: licPrompt,
            title: "Licensing",
            subagentId: opts.subagentId,
          });
          if (abortController.signal.aborted) break;
          if (!licRes.isError && licRes.content.trim()) {
            await this.injectNote(sessionId, licensingClearanceNote(licRes.content), opts.subagentId);
          }
        }

        // Auto-compact if approaching context window (a subagent folds its own log).
        // Vendor agents manage their own context, so TeaCode leaves theirs alone.
        // The threshold is per model (context/auto-compact.ts), measured with the
        // provider's last reported usage where there is one.
        if (!nativeAgent) {
          // A model whose window the server chooses (Ollama without num_ctx): the one it runs with now.
          resolved = { ...resolved, model: await this.registry.withRuntimeContext(resolved.model, abortController.signal) };
          // A model whose server teacode starts itself: up before anything is asked of it.
          await this.registry.ready(resolved.model, sessionId, abortController.signal, opts.subagentId);
          if (abortController.signal.aborted) break;
        }
        if (!nativeAgent) {
          await this.compactor.autoCompact(sessionId, resolved.model, subScope);
          if (abortController.signal.aborted) break;
        }

        // After a /clear, a vendor agent starts a fresh native conversation.
        if (nativeAgent) await this.compactor.resetNativeAfterClear(sessionId, opts.subagentId, turnKey);
        const logEntries = await this.store.readLog(sessionId, opts.subagentId);
        const freshMeta = (await this.store.loadMeta(sessionId)) ?? meta;
        // Only the main chat (or an explicit override like `/btw`) writes for the session's surface (Discord).
        const surface = opts.overrideSurface ?? (!opts.subagentId && effectiveRole === "default" ? freshMeta.surface : undefined);
        // A prose lab session writes by its own copy of the Discord writing guide.
        const prose = surface === "discord" ? freshMeta.prose : undefined;
        // The one memory gate (setting, role, stock mode, and not a sandboxed or prose lab session):
        // the prompt section here, the vendor line in the adapters.
        const memoryOn = this.memoryOnFor(freshMeta, effectiveRole, resolved.model);
        const magicImagesOn = this.magicImagesEnabled();
        const { webSearch: webSearchOn, browser: browserOn } = await this.capabilities();
        const shellKind = resolveBashExecutable().kind;
        const built = buildMessagesFromLog(logEntries, effectiveRole, {
          memory: memoryOn,
          magicImages: magicImagesOn,
          webSearch: webSearchOn,
          browser: browserOn,
          shellKind,
          surface,
          prose,
        });
        const messages = built.messages;
        // The model's optional prose goes after the static prompt (and the memory section), so the prefix
        // stays byte-stable. On Discord the session's writing guide stands in for it.
        const systemPrompt = onDiscord(surface) ? built.systemPrompt : withProse(built.systemPrompt, resolved.model, effectiveRole);

        const tools =
          effectiveRole === "licensing" ? buildLicensingToolDefinitions() : buildToolDefinitions({ shellKind });

        let assistantThinking = "";
        /** The reply's thinking blocks as the provider signed them (Anthropic, Claude on Bedrock). */
        let thinkingBlocks: SignedThinking[] | undefined;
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
            createdAt: string;
          }
        >();

        // The step's text, as replies, and the tools a vendor agent runs itself, as cards, in the order they come.
        const writer = new StepWriter({
          store: this.store,
          emit: (e) => this.emit(e),
          openSections,
          sessionId,
          subagentId: opts.subagentId,
          author: replyAuthor,
        });
        this.turnTools.set(turnKey, writer.tools);
        this.stepWriters.set(turnKey, writer);

        // What this step sends, to tell afterwards whether the server kept all of it.
        const sentEstimate = estimatePromptTokens({ systemPrompt, messages, tools });
        /** Why the step's stream ended (`length`: cut at the token limit). */
        let stepStopReason: string | undefined;
        const statsBefore = lastCacheStats;
        perfMeter.beginStep();
        const adapters = sessionAdapters(freshMeta.adapters, resolved.model);
        const stream = this.registry.stream({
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
          ...(adapters ? { adapters } : {}),
          cwd: freshMeta.cwd,
          surface,
          ...(prose !== undefined ? { prose } : {}),
          signal: abortController.signal,
          ...(memoryOn ? { memory: true } : {}),
          ...(magicImagesOn ? { magicImages: true } : {}),
          ...(opts.vendorAttach ? { attach: true } : {}),
        });
        // An interrupt (send now) lets a vendor agent wind down, so it is idle
        // before the next turn starts; a stop ends the stream at once.
        for await (const chunk of untilAborted(stream, abortController.signal, () =>
          this.interrupting.has(turnKey) ? INTERRUPT_GRACE_MS : 0,
        )) {
          if (abortController.signal.aborted && !this.interrupting.has(turnKey)) break;
          perfMeter.chunk(chunk);

          if (chunk.type === "thinking_blocks") {
            thinkingBlocks = chunk.blocks;
          } else if (chunk.type === "thinking_delta") {
            assistantThinking += chunk.delta;
            this.emit({
              type: "thinking.delta",
              sessionId,
              turnId,
              delta: chunk.delta,
              subagentId: opts.subagentId,
            });
          } else if (chunk.type === "text_delta") {
            await writer.textDelta(chunk.delta);
          } else if (chunk.type === "text_break") {
            await writer.closeText();
          } else if (chunk.type === "tool_call_start") {
            if (chunk.name === "write") {
              const preallocated = await this.store.allocateNextSectionPath(
                sessionId,
                opts.subagentId,
              );
              liveWriteState.set(chunk.id, { preallocated, rawArgs: "", emittedLen: 0, createdAt: new Date().toISOString() });
            }
          } else if (chunk.type === "tool_call_delta") {
            const state = liveWriteState.get(chunk.id);
            if (state) {
              state.rawArgs += chunk.partialArgs;
              const parsed = parseStreamingJson(state.rawArgs) as { content?: unknown } | undefined;
              if (parsed && typeof parsed.content === "string" && parsed.content.length > state.emittedLen) {
                const delta = parsed.content.slice(state.emittedLen);
                state.emittedLen = parsed.content.length;
                openSections.update({ target: state.preallocated, text: parsed.content, author: replyAuthor, createdAt: state.createdAt });
                this.emit({
                  type: "section.delta",
                  sessionId,
                  sectionId: state.preallocated.id,
                  displayPath: state.preallocated.displayPath,
                  delta,
                  author: replyAuthor,
                  subagentId: opts.subagentId,
                  createdAt: state.createdAt,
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
            await writer.externalTool(this.withVendorAgentPath(chunk));
          } else if (chunk.type === "compaction") {
            // The vendor agent compacted its own context mid-turn: mark it in the transcript.
            if (!opts.subagentId) await this.compactor.recordVendor(sessionId, resolved.model, chunk).catch(() => {});
          } else if (chunk.type === "usage") {
            lastCacheStats = chunk.cacheStats;
            if (chunk.contextTokens) lastContext = { tokens: chunk.contextTokens, window: chunk.contextWindow };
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
              this.reportedUsageLimits.set(`${resolved.model.provider}/${resolved.model.id}`, [...chunk.usageLimits]);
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
          } else if (chunk.type === "done") {
            stepStopReason = chunk.stopReason;
          } else if (chunk.type === "error") {
            turnError = chunk.message;
          }
        }
        perfMeter.endStep();

        // The prompt didn't fit the model's real window. Either the provider
        // says so, or (an Ollama older than 0.13) it cut the oldest messages
        // without a word: the reported prompt size is far below what was sent.
        // Fold the conversation.
        // A step that kept nothing (no text, no writes) is asked again, once per
        // turn; one that already said or wrote something keeps its reply and the
        // next step runs on the folded context.
        if (!nativeAgent && !abortController.signal.aborted) {
          const stepStats = lastCacheStats !== statsBefore ? lastCacheStats : undefined;
          const truncated =
            !turnError &&
            this.registry.truncatesSilently(resolved.model) &&
            stepStats !== undefined &&
            promptWasTruncated(
              sentEstimate,
              (stepStats.inputTokens ?? 0) + (stepStats.cacheReadTokens ?? 0) + (stepStats.cacheWriteTokens ?? 0),
              resolved.model.contextWindow,
            );
          const overflowed = turnError ? isContextOverflowError(turnError) : truncated;
          if (overflowed) {
            const keptNothing =
              !writer.text.trim() && liveWriteState.size === 0 && (!turnError || completedToolCalls.length === 0);
            if (keptNothing && !overflowRetried) {
              if (await this.compactor.compactAfterOverflow(sessionId, resolved.model, subScope)) {
                overflowRetried = true;
                turnError = undefined;
                continue;
              }
            } else if (truncated) {
              await this.compactor.compactAfterOverflow(sessionId, resolved.model, subScope);
            }
          }
        }

        // Cut at the token limit before saying anything usable (a 1-token `<tool_call>`, a
        // half-written command): never the answer, and its calls don't run. Dropped; the
        // conversation is folded and the step asked again once, as for an overflow.
        if (
          !nativeAgent &&
          !turnError &&
          !abortController.signal.aborted &&
          isDegenerateReply({
            stopReason: stepStopReason,
            text: writer.text,
            toolCalls: completedToolCalls.filter((c) => c.name !== "write").length,
            writes: liveWriteState.size,
          })
        ) {
          writer.dropOpen();
          if (!overflowRetried && (await this.compactor.compactAfterOverflow(sessionId, resolved.model, subScope))) {
            overflowRetried = true;
            continue;
          }
          // Nothing to fold (or already folded): one more try, told to keep it short.
          if (!thinkingOnlyNudged) {
            thinkingOnlyNudged = true;
            await this.injectNote(sessionId, cutOffNote(), opts.subagentId);
            continue;
          }
          turnError = truncatedReplyError(resolved.model.displayName);
          break;
        }

        // The step's text is a reply, whether or not tool calls follow it
        // ("Let me check the tests:"): it lands as a section like any other.
        // A vendor agent's step can hold several (text, its tools, more text):
        // its last is the answer.
        await writer.closeText();
        this.stepWriters.delete(turnKey);
        const assistantText = writer.text;
        const lastReply = writer.last;
        const persistedPlainTextSection: ChatSection | null = lastReply?.section ?? null;
        const replySectionIds = writer.sectionIds;
        const loggedAssistantText =
          persistedPlainTextSection && replySectionIds.length <= 1
            ? persistedPlainTextSection.content
            : assistantText;
        if (lastReply && completedToolCalls.length === 0) {
          finalSummaryText = persistedPlainTextSection?.content ?? lastReply.text;
        }

        await this.store.appendLog(
          sessionId,
          {
            type: "assistant",
            agent: resolved.model.agentAlias,
            model: `${resolved.model.provider}/${resolved.model.id}`,
            text: loggedAssistantText,
            thinking: assistantThinking || undefined,
            thinkingBlocks: storedThinkingBlocks(thinkingBlocks, assistantThinking),
            toolCalls: completedToolCalls.length > 0 ? completedToolCalls : undefined,
            sectionId: persistedPlainTextSection?.id,
            ...(replySectionIds.length > 1 ? { sectionIds: replySectionIds } : {}),
            usage: lastCacheStats,
            context: lastContext,
          },
          opts.subagentId,
        );

        // The tip is a note: it may not come between tool calls and their results.
        if (persistedPlainTextSection && completedToolCalls.length === 0) {
          const writeTip = await this.store.claimResponseWriteTip(
            sessionId,
            opts.subagentId,
            persistedPlainTextSection.displayPath,
          );
          if (writeTip) {
            await this.injectNote(sessionId, writeTip, opts.subagentId);
          }
        }

        // The last call at the step limit: nothing more runs. Its calls are
        // answered as not run, and with no reply of its own the user is told.
        if (stepLimitHit) {
          for (const call of completedToolCalls) {
            await this.store.appendLog(
              sessionId,
              { type: "tool_result", toolCallId: call.id, toolName: call.name, content: "Not run: the turn reached its step limit.", isError: true },
              opts.subagentId,
            );
          }
          if (!turnError && !abortController.signal.aborted && (completedToolCalls.length > 0 || !assistantText.trim())) {
            const marker = stepLimitMarker(maxSteps);
            const section = await this.store.writeSection(sessionId, marker, {
              author: sectionAuthorOf(resolved),
              subagentId: opts.subagentId,
            });
            this.emit({ type: "section.updated", sessionId, section });
            finalSummaryText = marker;
          }
          break;
        }

        // Thinking with nothing said and no tool called would end the turn
        // with an empty reply (some models stop right after their reasoning),
        // as would saying nothing at all right after a tool result: ask once
        // more, in a hidden note; a second time, the turn ends. Only
        // teacode's own loop: vendor agents run their own.
        if (
          !thinkingOnlyNudged &&
          !nativeAgent &&
          completedToolCalls.length === 0 &&
          !turnError &&
          !abortController.signal.aborted &&
          !assistantText.trim() &&
          (assistantThinking.trim() || lastStepRanTools)
        ) {
          thinkingOnlyNudged = true;
          await this.injectNote(sessionId, thinkingOnlyNote(), opts.subagentId);
          continue;
        }

        if (
          !unseenUrlNudged &&
          !nativeAgent &&
          completedToolCalls.length === 0 &&
          !turnError &&
          !abortController.signal.aborted &&
          assistantText.trim() &&
          this.webEvidence.hasWebEvidence(sessionId)
        ) {
          const unseen = this.webEvidence.findUnseenUrls(sessionId, assistantText);
          if (unseen.length > 0) {
            unseenUrlNudged = true;
            await this.injectNote(
              sessionId,
              unseenUrlsNote(unseen, persistedPlainTextSection?.displayPath),
              opts.subagentId,
            );
            continue;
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
              author: replyAuthor,
              subagentId: opts.subagentId,
              preallocated,
            });
            if (preallocated) openSections.settle(preallocated.id);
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
          } else if (call.name === "read_file") {
            const targetPath = String(call.arguments.path ?? "");
            const offset = typeof call.arguments.offset === "number" ? call.arguments.offset : undefined;
            const limit = typeof call.arguments.limit === "number" ? call.arguments.limit : undefined;
            try {
              // A sandboxed session's daemon-side reads stay in its folders: read
              // from a handle checked after it was opened, never by path again.
              let preread: { bytes: Buffer; mediaPath?: string } | undefined;
              if (freshMeta.sandbox?.enabled) {
                const abs = resolveFilePath(targetPath, resolveCwd(freshMeta.cwd));
                const roots = this.sandbox.sessionRoots(freshMeta);
                const refused = sandboxPathRefusal(abs, roots);
                if (refused) throw new Error(refused);
                try {
                  preread = pinForRead(abs, roots, join(getSessionTmpDir(this.store.paths, sessionId), "pinned"));
                } catch (err) {
                  throw new Error(`${targetPath} couldn't be read from this sandboxed session's folders (${err instanceof Error ? err.message : String(err)}).`);
                }
              }
              const res = await executeReadFile({
                path: targetPath,
                cwd: freshMeta.cwd,
                offset,
                limit,
                ...(preread ? { preread } : {}),
              });
              await this.store.appendLog(
                sessionId,
                {
                  type: "tool_result",
                  toolCallId: call.id,
                  toolName: "read_file",
                  content: res.outputText,
                  media:
                    res.isMedia && res.mediaKind && res.mimeType
                      ? [{ kind: res.mediaKind, path: res.absolutePath, mimeType: res.mimeType }]
                      : undefined,
                },
                opts.subagentId,
              );
            } catch (err: unknown) {
              await this.store.appendLog(
                sessionId,
                {
                  type: "tool_result",
                  toolCallId: call.id,
                  toolName: "read_file",
                  content: err instanceof Error ? err.message : String(err),
                  isError: true,
                },
                opts.subagentId,
              );
            }
          } else if (call.name === "bash" || call.name === "shell") {
            const command = String(call.arguments.command ?? "");
            const title = String(call.arguments.title ?? "Run bash command");
            const res = await this.shells.runShell({
              sessionId,
              command,
              yieldSeconds: parseYieldArg(call.arguments.yield),
              background: call.arguments.background === true,
              title,
              cwd: freshMeta.cwd,
              subagentId: opts.subagentId,
              agentRole: effectiveRole,
              outputLimits: toolOutputLimits(resolved.model.contextWindow),
            });
            const readMedia = this.pendingToolMedia.get(res.tool.id);
            this.pendingToolMedia.delete(res.tool.id);
            this.webEvidence.recordToolOutputUrls(sessionId, res.outputForAgent);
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
        lastStepRanTools = true;
      }
    } catch (err: unknown) {
      turnError = err instanceof Error ? err.message : String(err);
    } finally {
      if (this.activeTurns.get(turnKey) === abortController) this.activeTurns.delete(turnKey);
      this.activeTurnInfo.delete(turnKey);
      // "Just this turn" network answers end with the session's last running turn.
      this.sandbox.onTurnEnded(sessionId);
      // Background work of a vendor agent (a background command, a background
      // subagent's card) runs on after the turn: its card is finished when the
      // work ends (see onVendorEvent "tool").
      for (const ext of this.turnTools.get(turnKey)?.values() ?? []) {
        if (ext.finished) continue;
        const agent = this.vendorAgents.get(ext.info.id);
        if (ext.info.status === "backgrounded" || (agent && !agent.finished)) {
          this.vendorCarried.set(ext.info.id, { sessionId, subagentId: opts.subagentId, sessionKey: turnKey, run: ext });
        }
      }
      // A vendor tool still open when its turn was stopped or interrupted never
      // got an ending from the agent: it was interrupted, not left running.
      if (abortController.signal.aborted) {
        for (const ext of this.turnTools.get(turnKey)?.values() ?? []) {
          if (ext.finished || this.vendorCarried.has(ext.info.id)) continue;
          ext.finished = true;
          ext.info = { ...ext.info, status: "interrupted", exitCode: undefined, finishedAt: new Date().toISOString() };
          await this.store.appendLog(sessionId, { type: "tool_state", tool: ext.info }, opts.subagentId).catch(() => {});
          this.emit({ type: "tool.finished", sessionId, tool: ext.info, subagentId: opts.subagentId });
        }
      }
      this.turnTools.delete(turnKey);
      this.stepWriters.delete(turnKey);
      // A reply cut off by a stop or an error keeps what was already shown.
      await this.settleReplies(sessionId, openSections);
      // Interrupted to deliver a message: not a stop, and not an error either.
      const interrupted = this.interrupting.delete(turnKey);
      if (interrupted) turnError = undefined;
      if (!abortController.signal.aborted && !turnError && !this.stoppedKeys.has(turnKey)) {
        await this.readNoFollowUpAtTurnEnd(sessionId, opts.subagentId, resolved.model, effectiveRole).catch(() => {});
      }
      if (lastUsageLimits) this.refreshUsageResets();
      this.registry.providers?.usage.touch(resolved.model.provider);
      const finishedAtMs = Date.now();
      const finishedAt = new Date(finishedAtMs).toISOString();
      const durationMs = Math.max(0, finishedAtMs - startedAtMs);
      const tokensUsed = totalTokensUsed > 0 ? totalTokensUsed : undefined;
      const turnModel = `${resolved.model.provider}/${resolved.model.id}`;
      const perf = perfMeter.result();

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
            model: turnModel,
            ...(perf ? { perf } : {}),
            ...(turnError ? { error: turnError } : {}),
          },
          opts.subagentId,
        )
        .catch(() => {});

      if (!opts.subagentId) {
        if (turnError) {
          this.sessionErrors.set(sessionId, true);
        } else {
          this.sessionErrors.delete(sessionId);
        }
        const latestMeta = await this.store.loadMeta(sessionId);
        if (latestMeta) {
          latestMeta.inFlightTurnId = null;
          if (lastCacheStats) latestMeta.lastCacheStats = lastCacheStats;
          await this.store.saveMeta(latestMeta);
          this.emit({
            type: "session.updated",
            session: this.enrichSummary(this.store.toSummary(latestMeta, 0, 0), false),
          });
        }
        await this.compactor.emitUsage(sessionId, resolved.model);
      }

      this.emit({
        type: "turn.finished",
        sessionId,
        turnId,
        model: turnModel,
        perf,
        startedAt,
        finishedAt,
        durationMs,
        tokensUsed,
        usagePercent: turnUsagePercent,
        usageLabel: turnUsageLabel,
        cacheStats: lastCacheStats,
        usageLimits: lastUsageLimits,
        stopped: abortController.signal.aborted && !interrupted,
        error: turnError,
        subagentId: opts.subagentId,
      });
    }

    if (opts.subagentId) {
      if (finalSummaryText) this.lastSubagentReplies.set(turnKey, finalSummaryText);
      if (turnError && !abortController.signal.aborted) this.subagentErrors.set(turnKey, turnError);
      else this.subagentErrors.delete(turnKey);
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

  /**
   * `tc delegate --to <id> [message]`: send a subagent that already exists a
   * message (a steer if it is working, else a new turn, as from its tab) and
   * wait for it to go idle; with no message, only wait. Returns its latest reply.
   */
  async messageSubagent(opts: {
    sessionId: string;
    to: string;
    prompt: string;
    /** The subagent asking, if any. */
    subagentId?: string;
    sandboxed?: boolean;
  }): Promise<{ content: string; subagentId?: string; isError?: boolean }> {
    const to = opts.to.trim().replace(/^sub-/, "");
    if (to === opts.subagentId) return { content: "Delegate error: a subagent can't message itself.", isError: true };
    const sub = to ? await this.store.loadSubagentMeta(opts.sessionId, to) : null;
    if (!sub) return { content: `Delegate error: no subagent "${opts.to.trim()}" in this session.`, isError: true };
    const key = scheduleKey(opts.sessionId, to);
    const prompt = opts.prompt.trim();
    if (prompt) {
      // The subagent keeps the model it was made with: a turn whose author can't reach it can't use it.
      const slash = sub.model.indexOf("/");
      const subModel = slash > 0 ? this.registry.findModel(sub.model.slice(0, slash), sub.model.slice(slash + 1)) : undefined;
      const refused = subModel
        ? ((await this.agentModelRefusal(opts.sessionId, subModel)) ?? (await this.sandboxModelRefusalFor(opts.sessionId, subModel, opts.sandboxed)))
        : null;
      if (refused) return { content: `Delegate error: ${refused}`, isError: true };
      const { done } = await this.submitChat({ sessionId: opts.sessionId, subagentId: to, text: prompt }, false, {
        sender: "parent",
      });
      await done;
    }
    // A steer is read by the running turn (or starts the next one): wait until all of it is done.
    while (this.isBusy(key) || this.drainProbes.has(key)) await new Promise((r) => setTimeout(r, 100));
    const failed = this.subagentErrors.get(key);
    if (failed) return { content: subagentFailure(failed, to), subagentId: to, isError: true };
    const reply = this.lastSubagentReplies.get(key) ?? (await this.latestSubagentSection(opts.sessionId, to));
    return { content: reply || `Subagent "${sub.title}" (${to}) has no written reply yet.`, subagentId: to };
  }

  /** A subagent's newest section, for replies from before a restart. */
  private async latestSubagentSection(sessionId: string, subagentId: string): Promise<string | undefined> {
    const sections = await this.store.listSections(sessionId).catch(() => [] as ChatSection[]);
    return sections.filter((s) => s.subagentId === subagentId).at(-1)?.content;
  }

  /**
   * The exact model `tc delegate --model` names with a `tc switch` ticket (it
   * isn't used up), a model handle (`@model:"p/id#high"`) or `provider/id[#effort]`.
   * Null for anything looser (an alias, a bare id), which resolveDelegateTarget matches.
   */
  private exactDelegateModel(
    sessionId: string,
    ref: string | undefined,
  ): { model: ModelInfo; reasoning?: ReasoningLevel } | null {
    const raw = ref?.trim();
    if (!raw) return null;
    const ticketTarget = this.switchTickets.targetFor(raw, sessionId);
    if (ticketTarget) {
      const resolved = this.registry.resolveMention(ticketTarget);
      return resolved ? { model: resolved.model, reasoning: resolved.reasoning } : null;
    }
    const handle = parseModelHandle(raw) ?? parseModelHandle(`@model:"${raw}"`);
    if (!handle) return null;
    const model = this.registry.findModel(handle.provider, handle.model);
    if (!model) return null;
    if (!handle.reasoning) return { model };
    const resolved = this.registry.resolveMention({
      agent: model.agentAlias,
      provider: model.provider,
      model: model.id,
      reasoning: handle.reasoning,
    });
    const same = resolved && resolved.model.provider === model.provider && resolved.model.id === model.id;
    return { model, reasoning: same ? resolved.reasoning : handle.reasoning };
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
    sandboxed?: boolean;
  }): Promise<{ content: string; subagentId?: string; isError?: boolean }> {
    await this.registry.detect();

    if (opts.subagentId && (await this.isResearcherTurn(opts.sessionId, opts.subagentId))) {
      return {
        content: "Delegate error: researcher subagents cannot spawn nested subagents.",
        isError: true,
      };
    }
    if (opts.subagentId && (await this.isLicensingTurn(opts.sessionId, opts.subagentId))) {
      return {
        content: "Delegate error: licensing subagents cannot spawn nested subagents.",
        isError: true,
      };
    }

    // A ticket, a model handle or `provider/id#effort` names one exact model (a pill's).
    const exact = this.exactDelegateModel(opts.sessionId, opts.model);
    if (exact) {
      const role = exact.model.role === "researcher" || exact.model.role === "licensing" ? exact.model.role : undefined;
      opts = {
        ...opts,
        model: `${exact.model.provider}/${exact.model.id}`,
        effort: opts.effort ?? exact.reasoning,
        type: opts.type ?? role,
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
        : requestedType === "licensing" || isLicensingModelRef(opts.model)
          ? "licensing"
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
    } else if (role === "licensing") {
      const l = resolveLicensingTarget({
        detected: this.registry.list(),
        pref: this.registry.getLicensingPref(),
        parentModel: parent?.model,
        requestedModel: opts.model,
        requestedEffort: parsedEffort,
      });
      if (l) {
        resolved = { model: l.model, reasoning: l.reasoning };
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
    // Researcher and licensing profiles aren't chat models (a policy's list can't name them): they stay open.
    if (role === "default") {
      const refused = await this.agentModelRefusal(opts.sessionId, resolved.model);
      if (refused) return { content: `Delegate error: ${refused}`, isError: true };
    }
    // A subagent works in its session's sandbox: every role's model must be able to.
    {
      const refused = await this.sandboxModelRefusalFor(opts.sessionId, resolved.model, opts.sandboxed);
      if (refused) return { content: `Delegate error: ${refused}`, isError: true };
    }

    const subagentId = randomUUID().slice(0, 6);
    const subKey = `${opts.sessionId}:${subagentId}`;
    this.closedSubagents.delete(subKey);
    await this.store.createSubagentDir(opts.sessionId, subagentId);

    const firstLine =
      opts.prompt.split(/\r?\n/)[0]?.trim() ||
      (role === "researcher" ? "Researcher" : role === "licensing" ? "Licensing" : "Subagent");
    const title = opts.title?.trim() || (firstLine.length > 44 ? `${firstLine.slice(0, 42)}…` : firstLine);
    const modelFull = `${resolved.model.provider}/${resolved.model.id}`;
    const now = new Date().toISOString();

    await this.store.saveSubagentMeta({
      id: subagentId,
      sessionId: opts.sessionId,
      parentSubagentId: opts.subagentId,
      title,
      model: modelFull,
      displayName:
        role === "researcher"
          ? `${resolved.model.displayName} (Researcher)`
          : role === "licensing"
            ? `${resolved.model.displayName} (Licensing)`
            : resolved.model.displayName,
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
      parentSubagentId: opts.subagentId,
      title,
      model: modelFull,
      displayName: resolved.model.displayName,
      effort: resolved.reasoning,
      prompt: opts.prompt,
      createdAt: now,
    });
    void this.emitSessionUpdated(opts.sessionId);

    // A subagent is a fresh context window: it gets the memory index note too, when memory is on for its model.
    const sessionCwd = (await this.store.loadMeta(opts.sessionId))?.cwd;
    const memoryNote = await this.memoryIndexNoteFor(opts.sessionId, new Set(), role, resolved.model, sessionCwd ? resolveCwd(sessionCwd) : undefined);
    const promptEntry = await this.store.appendLog(
      opts.sessionId,
      {
        type: "user",
        text: opts.prompt,
        ...(memoryNote ? { agentText: `${opts.prompt}\n\n${memoryNote}`, injectedMacros: [MEMORY_INDEX_MACRO_ID] } : {}),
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
      // A turn that ends on an error doesn't throw. The parent has to hear of it, not that all went well.
      const failed = wasClosedByUser ? undefined : this.subagentErrors.get(subKey);
      if (failed) throw new SubagentTurnError(failed, summary);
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
      this.sessionErrors.set(opts.sessionId, true);
      this.emit({
        type: "subagent.finished",
        sessionId: opts.sessionId,
        subagentId,
        summary: "",
        error: msg,
      });
      return { content: subagentFailure(msg, subagentId, err instanceof SubagentTurnError ? err.partial : ""), subagentId, isError: true };
    } finally {
      this.activeSubagents.get(opts.sessionId)?.delete(subagentId);
      void this.emitSessionUpdated(opts.sessionId);
    }
  }

  /** `tool.stop`: kill one of the session's running shells (a subagent's too). */
  stopTool(sessionId: string, toolId: string, opts: { byAgent?: boolean } = {}): { stopped: boolean } {
    // The agent stopping its own shell (`tc stop`, a cancelled MCP call) needs no note about it.
    const stopped = this.shells.killShell(sessionId, toolId, { quiet: opts.byAgent });
    if (stopped) void this.emitSessionUpdated(sessionId);
    // A vendor agent's background command: its agent stops the task, and the card ends when it has.
    const carried = this.vendorCarried.get(toolId);
    if (!stopped && carried?.sessionId === sessionId) {
      void this.registry.stopVendorTasks(carried.sessionKey, toolId);
      return { stopped: true };
    }
    return { stopped };
  }

  /**
   * `tool.background`: the user moved a running tool its agent waits on to the
   * background (from its card). A teacode shell (the built-in loop's, a vendor
   * agent's MCP `bash`, a `tc delegate` in one): its wait ends at once with a
   * "moved to the background by the user" result, and its end is reported as
   * any background shell's is. A vendor agent's own command or subagent: its
   * agent moves it (Claude Code), and it ends as its own background work does.
   * Codex and ACP agents' own commands can't be moved (their cards don't
   * offer it): `moved` is false.
   */
  async backgroundTool(sessionId: string, toolId: string): Promise<{ moved: boolean }> {
    if (this.shells.moveShellToBackground(sessionId, toolId)) {
      void this.emitSessionUpdated(sessionId);
      return { moved: true };
    }
    for (const [key, tools] of this.turnTools) {
      if (key !== sessionId && !key.startsWith(`${sessionId}:`)) continue;
      const run = tools.get(toolId);
      if (!run || run.finished || run.info.status !== "running" || !run.info.canBackground) continue;
      return { moved: await this.registry.backgroundVendorTask(key, toolId) };
    }
    return { moved: false };
  }

  /**
   * Stop a subagent (closing its tab, or the running-tasks stop): its turn,
   * its shells, and every subagent it started, deepest first.
   */
  async closeSubagent(sessionId: string, subagentId: string): Promise<{ stopped: boolean }> {
    const metas = await this.store.listSubagentMetas(sessionId);
    const order = [...subagentDescendants(metas, subagentId).reverse(), subagentId];
    let anyStopped = false;
    let targetWasRunning = false;
    for (const id of order) {
      const { wasRunning, stopped } = await this.stopOneSubagent(sessionId, id);
      if (stopped) anyStopped = true;
      if (id === subagentId) targetWasRunning = wasRunning;
    }
    if (targetWasRunning) {
      const title = metas.find((m) => m.id === subagentId)?.title ?? subagentId;
      await this.injectNote(
        sessionId,
        formatNote(`Subagent "${title}" (${subagentId}) was stopped because the user closed its tab.`),
      );
      this.wakeAgent(sessionId);
    }
    if (anyStopped) void this.emitSessionUpdated(sessionId);
    return { stopped: anyStopped };
  }

  // --- Vendor agents between turns ---------------------------------------------

  private async onVendorEvent(event: VendorEvent): Promise<void> {
    const key = scheduleKey(event.sessionId, event.subagentId);
    switch (event.type) {
      case "self_turn": {
        const waiting = this.vendorTurns.get(key);
        this.vendorTurns.set(key, { model: event.model, count: (waiting?.count ?? 0) + 1 });
        this.bump(key);
        // As teacode's own background commands do: the agent wakes, here by itself.
        if (!this.isBusy(key) && !this.shuttingDown) {
          void this.holdTurn(event.sessionId, event.subagentId, () => this.runVendorTurn(event.sessionId, event.subagentId)).catch(() => {});
        }
        return;
      }
      case "self_turn_taken":
        this.takeVendorTurn(key);
        return;
      case "tool":
        await this.updateCarriedTool(event.sessionId, event.subagentId, event.chunk);
        return;
      case "agent_started":
        await this.startVendorAgent(event);
        return;
      case "agent_output": {
        const agent = this.vendorAgents.get(event.agentId);
        if (!agent || agent.finished) return;
        if (event.model && event.model !== agent.modelName) await this.noteVendorAgentModel(agent, event.model);
        const chunk = event.chunk;
        if (chunk.type === "text_delta") await agent.writer.textDelta(chunk.delta);
        else if (chunk.type === "text_break") await agent.writer.closeText();
        else if (chunk.type === "external_tool_update") await agent.writer.externalTool(this.withVendorAgentPath(chunk));
        return;
      }
      case "agent_finished": {
        const agent = this.vendorAgents.get(event.agentId);
        if (agent) await this.finishVendorAgent(agent, event.status, { error: event.error });
        return;
      }
    }
  }

  /** One waiting self-started turn is spoken for (shown now, or taken by a message). */
  private takeVendorTurn(key: string): ModelInfo | null {
    const waiting = this.vendorTurns.get(key);
    if (!waiting) return null;
    if (waiting.count <= 1) this.vendorTurns.delete(key);
    else waiting.count--;
    return waiting.model;
  }

  /** Show a turn the vendor agent started by itself (the key must be held), as a woken turn. */
  private async runVendorTurn(sessionId: string, subagentId: string | undefined): Promise<boolean> {
    const model = this.takeVendorTurn(scheduleKey(sessionId, subagentId));
    if (!model) return false;
    await this.runTurn(sessionId, subagentId, { overrideModel: model, vendorAttach: true });
    return true;
  }

  /** A vendor card whose subagent is mirrored opens that subagent's tab (`path`, as a delegate card's). */
  private withVendorAgentPath(chunk: ExternalToolChunk): ExternalToolChunk {
    if (chunk.path) return chunk;
    const agent = this.vendorAgents.get(chunk.id);
    return agent ? { ...chunk, path: agent.subagentId } : chunk;
  }

  /**
   * A card of an earlier turn whose background work ended (or changed). Sent
   * for a stopped turn's card too, which may come while that turn still winds
   * down (not carried yet): the turn's own card takes it, else it would be
   * dropped and the card then carried with nothing left to end it.
   */
  private async updateCarriedTool(sessionId: string, subagentId: string | undefined, chunk: ExternalToolChunk): Promise<void> {
    const carried = this.vendorCarried.get(chunk.id);
    const run = carried?.sessionId === sessionId ? carried.run : this.turnTools.get(scheduleKey(sessionId, subagentId))?.get(chunk.id);
    if (!run) return;
    const writer = new StepWriter({
      store: this.store,
      emit: (e) => this.emit(e),
      openSections: new OpenSections(),
      sessionId,
      subagentId,
      author: { agent: "", provider: "", model: "", label: "" },
    });
    writer.tools.set(chunk.id, run);
    await writer.externalTool(this.withVendorAgentPath(chunk));
    if (carried && run.finished) this.vendorCarried.delete(chunk.id);
    void this.emitSessionUpdated(sessionId);
  }

  /** The tool card of a vendor subagent's call, if the turn (or an earlier one) has it. */
  private vendorCardOf(sessionId: string, ownerSubagentId: string | undefined, toolId: string): ExternalToolRun | undefined {
    return this.turnTools.get(scheduleKey(sessionId, ownerSubagentId))?.get(toolId) ?? this.vendorCarried.get(toolId)?.run;
  }

  /**
   * A vendor agent started a subagent of its own: it becomes a teacode
   * subagent (its own tab, like `tc delegate`'s), and the agent's card for it opens that tab.
   */
  private async startVendorAgent(event: Extract<VendorEvent, { type: "agent_started" }>): Promise<void> {
    if (this.vendorAgents.has(event.agentId)) return;
    const { sessionId } = event;
    if (!(await this.store.loadMeta(sessionId))) return;
    const parent = event.parentTaskId
      ? [...this.vendorAgents.values()].find((a) => a.sessionId === sessionId && a.taskId === event.parentTaskId)
      : undefined;
    const parentSubagentId = parent?.subagentId ?? event.subagentId;
    const subagentId = randomUUID().slice(0, 6);
    await this.store.createSubagentDir(sessionId, subagentId);
    const firstLine = event.title.split(/\r?\n/)[0]?.trim() || "Subagent";
    const title = firstLine.length > 44 ? `${firstLine.slice(0, 42)}…` : firstLine;
    const modelFull = `${event.model.provider}/${event.model.id}`;
    const now = new Date().toISOString();
    await this.store.saveSubagentMeta({
      id: subagentId,
      sessionId,
      parentSubagentId,
      title,
      model: modelFull,
      displayName: event.model.displayName,
      vendor: "claude-code",
      ...(event.agentType ? { agentType: event.agentType } : {}),
      prompt: event.prompt,
      status: "running",
      createdAt: now,
    });
    let subs = this.activeSubagents.get(sessionId);
    if (!subs) {
      subs = new Set();
      this.activeSubagents.set(sessionId, subs);
    }
    subs.add(subagentId);
    const openSections = this.liveReplies.begin(sessionId, subagentId);
    const agent: VendorAgentState = {
      agentId: event.agentId,
      sessionId,
      ownerSubagentId: event.subagentId,
      sessionKey: event.sessionKey,
      taskId: event.taskId,
      subagentId,
      openSections,
      writer: new StepWriter({
        store: this.store,
        emit: (e) => this.emit(e),
        openSections,
        sessionId,
        subagentId,
        author: sectionAuthorOf({ model: event.model, reasoning: event.model.defaultReasoning }),
      }),
      model: event.model,
      turnId: randomUUID().slice(0, 8),
      startedAt: now,
      finished: false,
    };
    this.vendorAgents.set(event.agentId, agent);
    this.emit({
      type: "subagent.spawned",
      sessionId,
      subagentId,
      parentSubagentId,
      title,
      model: modelFull,
      displayName: event.model.displayName,
      prompt: event.prompt,
      createdAt: now,
      vendor: "claude-code",
      ...(event.agentType ? { agentType: event.agentType } : {}),
    });
    if (event.prompt) {
      const promptEntry = await this.store.appendLog(sessionId, { type: "user", text: event.prompt, mentions: [], sender: "parent" }, subagentId);
      this.emit({
        type: "user.message",
        sessionId,
        subagentId,
        message: { id: promptEntry.id, text: event.prompt, mentions: [], timestamp: promptEntry.timestamp, sender: "parent" },
      });
    }
    this.emit({
      type: "turn.started",
      sessionId,
      turnId: agent.turnId,
      agent: event.model.agentAlias,
      model: modelFull,
      startedAt: now,
      subagentId,
    });
    // The agent's card for it (already written, or still to come: see withVendorAgentPath) opens its tab.
    const card = this.vendorCardOf(sessionId, event.subagentId, event.agentId);
    if (card && card.info.path !== subagentId) {
      card.info = { ...card.info, path: subagentId };
      await this.store.appendLog(sessionId, { type: "tool_state", tool: card.info }, event.subagentId);
      this.emit({ type: "tool.started", sessionId, tool: card.info, subagentId: event.subagentId });
    }
    void this.emitSessionUpdated(sessionId);
  }

  /** The vendor named the model its subagent runs on. */
  private async noteVendorAgentModel(agent: VendorAgentState, modelName: string): Promise<void> {
    agent.modelName = modelName;
    const meta = await this.store.loadSubagentMeta(agent.sessionId, agent.subagentId);
    if (!meta) return;
    meta.model = `${agent.model.provider}/${modelName}`;
    meta.displayName = modelName;
    await this.store.saveSubagentMeta(meta);
    void this.emitSessionUpdated(agent.sessionId);
  }

  /** A turn ended: replies it left open are written as far as they got, and nothing of it is live any more. */
  private async settleReplies(sessionId: string, open: OpenSections): Promise<void> {
    await open.settleAll(async ({ target, text, author }) => {
      const section = await this.store.writeSection(sessionId, text, { author, subagentId: open.subagentId, preallocated: target });
      this.emit({ type: "section.updated", sessionId, section });
    });
    this.liveReplies.end(sessionId, open);
  }

  /** A vendor subagent ended (or was stopped): its turn, status and tab, once. */
  private async finishVendorAgent(
    agent: VendorAgentState,
    status: "completed" | "failed" | "stopped",
    opts: { error?: string; closedByUser?: boolean } = {},
  ): Promise<void> {
    if (agent.finished) return;
    agent.finished = true;
    const { sessionId, subagentId } = agent;
    await agent.writer.closeText().catch(() => {});
    await this.settleReplies(sessionId, agent.openSections);
    const last = agent.writer.last;
    const modelFull = `${agent.model.provider}/${agent.modelName ?? agent.model.id}`;
    if (agent.writer.written.length > 0) {
      const ids = agent.writer.sectionIds;
      await this.store.appendLog(
        sessionId,
        {
          type: "assistant",
          agent: agent.model.agentAlias,
          model: modelFull,
          text: agent.writer.text,
          sectionId: last?.section.id,
          ...(ids.length > 1 ? { sectionIds: ids } : {}),
        },
        subagentId,
      ).catch(() => {});
    }
    const finishedAt = new Date().toISOString();
    const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(agent.startedAt));
    const error = status === "failed" ? (opts.error ?? "The subagent failed.") : undefined;
    await this.store
      .appendLog(sessionId, { type: "turn", turnId: agent.turnId, startedAt: agent.startedAt, finishedAt, durationMs, model: modelFull, ...(error ? { error } : {}) }, subagentId)
      .catch(() => {});
    const meta = await this.store.loadSubagentMeta(sessionId, subagentId);
    if (meta) {
      meta.status = status;
      meta.finishedAt = finishedAt;
      await this.store.saveSubagentMeta(meta);
    }
    this.activeSubagents.get(sessionId)?.delete(subagentId);
    this.emit({
      type: "turn.finished",
      sessionId,
      turnId: agent.turnId,
      model: modelFull,
      startedAt: agent.startedAt,
      finishedAt,
      durationMs,
      stopped: status === "stopped",
      ...(error ? { error } : {}),
      subagentId,
    });
    this.emit({
      type: "subagent.finished",
      sessionId,
      subagentId,
      summary: last?.text ?? "",
      ...(status === "stopped" ? { stopped: true } : {}),
      ...(opts.closedByUser ? { closedByUser: true } : {}),
      ...(error ? { error } : {}),
    });
    void this.emitSessionUpdated(sessionId);
  }

  /**
   * A message typed in a vendor subagent's tab goes to that subagent while it
   * runs (through its agent: see ModelProviderAdapter.messageAgent); once it
   * has finished it is refused.
   */
  private async submitToVendorSubagent(
    opts: ChatSendOptions,
    meta: SubagentMeta,
    author: Author,
    payload: ChatSendPayload,
  ): Promise<{ result: ChatSendResult; done: Promise<void> }> {
    const { sessionId } = opts;
    const subagentId = meta.id;
    if (opts.steerOnly || opts.friendGate) throw new SteerRefusedError("subagent");
    if (opts.schedule || opts.noFollowUp) {
      throw new Error("A message to a Claude subagent goes to it right away: it can't be scheduled or held back.");
    }
    if (payload.attachments?.length) throw new Error("Pictures and files can't be passed on to a Claude subagent: send them in the main chat.");
    const agent = [...this.vendorAgents.values()].find((a) => a.sessionId === sessionId && a.subagentId === subagentId);
    if (!agent || agent.finished || meta.status !== "running") throw new Error(VENDOR_SUBAGENT_FINISHED);
    const refused = await this.registry.messageVendorAgent(agent.sessionKey, agent.agentId, payload.text);
    if (refused) throw new Error(refused);
    // Its text so far is a reply of its own, before the message.
    await agent.writer.closeText().catch(() => {});
    const entry = await this.store.appendLog(
      sessionId,
      { type: "user", text: payload.text, mentions: payload.mentions ?? [], sender: "user", author },
      subagentId,
    );
    this.emit({
      type: "user.message",
      sessionId,
      subagentId,
      message: { id: entry.id, text: payload.text, mentions: payload.mentions ?? [], timestamp: entry.timestamp, sender: "user", author },
    });
    return { result: { accepted: true, messageId: entry.id }, done: Promise.resolve() };
  }

  /** One subagent of closeSubagent: `wasRunning` if its turn ran, `stopped` if anything of it did. */
  private async stopOneSubagent(
    sessionId: string,
    subagentId: string,
  ): Promise<{ wasRunning: boolean; stopped: boolean }> {
    this.closedSubagents.add(`${sessionId}:${subagentId}`);
    const turnAborted = this.stopSession(sessionId, subagentId);
    const shellsKilled = this.shells.killSessionShells(sessionId, subagentId) > 0;
    const meta = await this.store.loadSubagentMeta(sessionId, subagentId);
    if (meta?.vendor) {
      // A vendor agent's own subagent: its agent stops the task (and hears it ended, from its own notice).
      const agent = [...this.vendorAgents.values()].find((a) => a.sessionId === sessionId && a.subagentId === subagentId);
      if (!agent || agent.finished) return { wasRunning: false, stopped: false };
      void this.registry.stopVendorTasks(agent.sessionKey, agent.agentId);
      await this.finishVendorAgent(agent, "stopped", { closedByUser: true });
      return { wasRunning: false, stopped: true };
    }
    // A finished subagent keeps its status; only its leftover shells go.
    const wasRunning = turnAborted || meta?.status === "running";
    if (wasRunning) {
      if (meta) {
        meta.status = "stopped";
        meta.finishedAt = new Date().toISOString();
        await this.store.saveSubagentMeta(meta);
      }
      this.activeSubagents.get(sessionId)?.delete(subagentId);
      this.emit({
        type: "subagent.finished",
        sessionId,
        subagentId,
        summary: "",
        stopped: true,
        closedByUser: true,
      });
    }
    return { wasRunning, stopped: wasRunning || shellsKilled };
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

  private mergeMentions(rawText: string, rawExplicit: Mention[]): Mention[] {
    const handles = expandModelHandles(rawText, (p, id) => this.registry.findModel(p, id));
    const text = handles.routing;
    const explicit = [...withExplicitReasoning(handles.mentions, rawExplicit), ...rawExplicit];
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
        // `@<nickname>` names one model: keep which, in case the name moves on.
        const nicknamed = this.registry
          .list()
          .find((m) => m.nickname && m.nickname.toLowerCase() === agent.toLowerCase());
        map.set(
          agent.toLowerCase(),
          nicknamed ? { agent, provider: nicknamed.provider, model: nicknamed.id } : { agent },
        );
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
    action: "new" | "page" | "exec" | "move" | "input" | "capture" | "resize" | "logs" | "snapshot";
    tabId?: string;
    params?: Record<string, unknown>;
    /** The caller's token is a sandboxed shell's. */
    sandboxed?: boolean;
  }): Promise<{ ok: boolean; output: string; result?: unknown; isError?: boolean }> {
    const meta = await this.store.loadMeta(opts.sessionId);
    if (!meta) {
      return { ok: false, output: `Session ${opts.sessionId} not found`, isError: true };
    }
    const sandboxed = opts.sandboxed === true || meta.sandbox?.enabled === true;
    // The desktop's webview can't intercept subresource requests, so the network rules can't
    // hold for a page: a sandboxed session has no browser at all (web fetch is the way).
    if (sandboxed) return { ok: false, output: SANDBOX_BROWSER_REFUSAL, isError: true };

    // The desktop's tabs, or the daemon's headless Chrome (browser/backend.ts).
    const backend = chooseBrowserBackend({
      surface: meta.surface,
      action: opts.action,
      tabId: opts.tabId,
      // No RPC server at all (an engine on its own) keeps the desktop path and its plain failure.
      desktopAvailable: this.uiRouter ? (this.uiRouter.canDispatch?.("browser") ?? true) : true,
      headlessOpen: this.headless.hasOpenTab(opts.sessionId),
      desktopTabs: (meta.browsers ?? []).length,
    });
    const headless = backend === "headless";

    let targetTabId = opts.tabId?.trim() || undefined;
    if (!targetTabId && opts.action !== "new" && !headless) {
      const browsers = meta.browsers ?? [];
      if (browsers.length > 0) {
        targetTabId = browsers[browsers.length - 1]!.tabId;
      }
    }

    const params: Record<string, unknown> = { ...(opts.params ?? {}) };
    // A sandboxed session's browser: its own tabs, private ones (none of the
    // user's sign-ins), and only pages its network policy allows.
    if (sandboxed) {
      if (targetTabId && !this.isOwnTab(meta, targetTabId)) {
        return { ok: false, output: `${targetTabId} isn't one of this session's tabs.`, isError: true };
      }
      if (opts.action === "new") params.ephemeral = true;
      if ((opts.action === "new" || opts.action === "page") && typeof params.url === "string" && params.url.trim()) {
        const refused = await this.sandboxUrlRefusal(opts.sessionId, params.url, { allowBlank: true, force: true });
        if (refused) return { ok: false, output: refused, isError: true };
      }
    }
    let timeoutMs = 30_000;

    // The desktop stops an exec script at its own deadline and says so; wait past that.
    if (opts.action === "exec" && typeof params.timeoutMs === "number" && params.timeoutMs > 0) {
      timeoutMs = Math.max(timeoutMs, Math.ceil(params.timeoutMs) + 15_000);
    }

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
        const out = params.outPath.trim();
        // `tc` resolves paths in the agent's shell; a relative one here would land in teacode's own folder.
        if (!isAgentPathAbsolute(out)) {
          return { ok: false, output: `Capture path must be absolute, not "${out}".`, isError: true };
        }
        params.outPath = resolveFilePath(out);
        if (sandboxed) {
          const refused = await this.sandboxPathRefusal(opts.sessionId, params.outPath as string, "The capture path", true);
          if (refused) return { ok: false, output: refused, isError: true };
        }
      }
    }

    const requestId = `br-${randomUUID().slice(0, 10)}`;
    const uiRes: { ok: boolean; result?: unknown; error?: string } = headless
      ? await this.headless.run(opts.sessionId, opts.action, targetTabId, params, !onDiscord(meta.surface))
      : await this.sendUiCommand(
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

    // Where the page went (a link, a script, history): the same policy, after
    // the fact. A page it doesn't allow is closed for a blank one.
    if (sandboxed && typeof resObj.url === "string" && resObj.url.trim()) {
      const refused = await this.sandboxUrlRefusal(opts.sessionId, resObj.url, { allowBlank: true, force: true });
      if (refused) {
        const tabId = typeof resObj.tabId === "string" ? resObj.tabId : targetTabId;
        await this.sendUiCommand(
          {
            type: "browser.command",
            requestId: `br-${randomUUID().slice(0, 10)}`,
            sessionId: opts.sessionId,
            subagentId: opts.subagentId,
            action: "page",
            tabId,
            params: { url: "about:blank" },
          },
          10_000,
        ).catch(() => null);
        if (opts.action === "new" && typeof resObj.id === "string" && typeof resObj.tabId === "string") {
          await this.store.upsertBrowserTab(opts.sessionId, {
            id: resObj.id,
            tabId: resObj.tabId,
            sessionId: opts.sessionId,
            title: "Browser",
            url: "about:blank",
            ephemeral: true,
            createdAt: new Date().toISOString(),
          });
        }
        return { ok: false, output: `The page went to ${resObj.url}, which this sandboxed session may not open: ${refused} The tab was blanked.`, isError: true };
      }
    }

    // Keep persisted browser state in sync (the desktop's tabs; headless ones live in the daemon only)
    if (headless) {
      // Nothing to persist.
    } else if (opts.action === "new" && typeof resObj.id === "string" && typeof resObj.tabId === "string") {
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

    // The page it opened, as a chip (a sandboxed session has no browser, so no approval to mark).
    const pageHost = (opts.action === "new" || opts.action === "page") && typeof resObj.url === "string" ? urlHost(resObj.url) : null;
    const reported = await this.reportCliToolEvent({
      sessionId: opts.sessionId,
      subagentId: opts.subagentId,
      parentToolId: opts.parentToolId,
      tool: "browser",
      title: titleSummary,
      ...(pageHost ? { sites: [{ host: pageHost }] } : {}),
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
    /** The caller's token is a sandboxed shell's. */
    sandboxed?: boolean;
  }): Promise<{ ok: boolean; output: string; result?: unknown; isError?: boolean }> {
    const meta = await this.store.loadMeta(opts.sessionId);
    if (!meta) {
      return { ok: false, output: `Session ${opts.sessionId} not found`, isError: true };
    }
    if (opts.action === "open" && !isAgentPathAbsolute(opts.path ?? "")) {
      return { ok: false, output: `Path must be absolute, not "${opts.path ?? ""}".`, isError: true };
    }
    // A sandboxed session opens its own files and handles its own tabs only.
    const sandboxed = opts.sandboxed === true || meta.sandbox?.enabled === true;
    if (sandboxed) {
      if (opts.action === "open") {
        const refused = await this.sandboxPathRefusal(opts.sessionId, resolveFilePath(opts.path ?? ""), "That file", true);
        if (refused) return { ok: false, output: refused, isError: true };
      }
      if ((opts.action === "focus" || opts.action === "close") && opts.tabId && !this.isOwnTab(meta, opts.tabId.trim())) {
        return { ok: false, output: `${opts.tabId.trim()} isn't one of this session's tabs.`, isError: true };
      }
    }
    // A shell isn't a tab: closing is the UI's, stopping a process is `tc stop`.
    if ((opts.action === "close" || opts.action === "focus") && opts.tabId && /^sh-[a-zA-Z0-9]{1,32}$/.test(opts.tabId.trim())) {
      const id = opts.tabId.trim();
      return {
        ok: false,
        output: `${id} is a shell, not a tab; stop it with \`tc stop ${id}\` (\`tc ps\` lists your shells).`,
        isError: true,
      };
    }

    const requestId = `tab-${randomUUID().slice(0, 10)}`;
    // The desktop's list names every session's tabs: a sandboxed session gets its own from here.
    const uiRes: { ok: boolean; error?: string; result?: unknown } = sandboxed && opts.action === "list" ? { ok: false } : await this.sendUiCommand(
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

  /** Whether `tabId` names one of the session's own tabs (`<session>:…`, or one of its browsers). */
  private isOwnTab(meta: SessionMeta, tabId: string): boolean {
    if (tabId.startsWith(`${meta.id}:`)) return true;
    return (meta.browsers ?? []).some((b) => b.tabId === tabId || b.id === tabId);
  }

  /** `tc memory ...` (POST /api/memory): runs it in the session's folder and shows it as a row. */
  async runMemoryCommand(opts: {
    sessionId: string;
    subagentId?: string;
    parentToolId?: string;
    args: string[];
    stdin: string | null;
  }): Promise<{ ok: boolean; output: string; isError?: boolean }> {
    const meta = await this.store.loadMeta(opts.sessionId);
    if (!meta) return { ok: false, output: `Session ${opts.sessionId} not found`, isError: true };
    const isHelp = opts.args.length === 0 || ["--help", "-h", "help"].includes(opts.args[0] ?? "");
    const barred = this.memoryBarredFor(meta);
    if (!isHelp && barred) return { ok: false, isError: true, output: barred };
    if (!isHelp && !this.memory.settingOn()) {
      return {
        ok: false,
        isError: true,
        output: "Memory is off. The user can turn it on in Devices -> This device -> Memory.",
      };
    }
    // The same gate as the prompt section and the index note, for the agent running this turn.
    const active = this.activeModels.get(opts.subagentId ? `${opts.sessionId}:${opts.subagentId}` : opts.sessionId);
    if (!isHelp && active && !this.memory.enabledFor({ role: active.role, model: active.model })) {
      return {
        ok: false,
        isError: true,
        output:
          active.role && active.role !== "default"
            ? `teacode memory is not available to ${active.role} agents.`
            : "teacode memory is off for this model: in stock mode it keeps its own memory. Use that instead.",
      };
    }
    const result = this.memory.run(
      opts.args,
      opts.stdin,
      meta.cwd ? resolveCwd(meta.cwd) : undefined,
      opts.subagentId ? `${opts.sessionId}:${opts.subagentId}` : opts.sessionId,
    );
    await this.reportCliToolEvent({
      sessionId: opts.sessionId,
      subagentId: opts.subagentId,
      parentToolId: opts.parentToolId,
      tool: "memory",
      title: result.title,
      status: result.isError ? "failed" : "completed",
      detail: result.detail,
      output: result.output,
      ...(result.undoId ? { memoryUndo: { id: result.undoId } } : {}),
    }).catch(() => {});
    return { ok: !result.isError, output: result.output, ...(result.isError ? { isError: true } : {}) };
  }

  /**
   * The owner's Undo on a memory row: puts the memory files back as they were
   * before that save or delete (the daemon kept them, see MemoryJournal), marks
   * the row undone, and tells the agent with a note so it doesn't save it again.
   */
  async undoMemoryChange(sessionId: string, toolId: string, subagentId?: string): Promise<ToolRunInfo> {
    const entries = await this.store.readLog(sessionId, subagentId);
    const tool = this.store.reconstructTools(entries).find((t) => t.id === toolId);
    if (!tool?.memoryUndo) throw new Error("That row has no memory change to undo.");
    if (tool.memoryUndo.undone) return tool;
    const res = this.memory.undo(tool.memoryUndo.id);
    if (!res.ok) throw new Error(res.error);
    const updated: ToolRunInfo = { ...tool, memoryUndo: { ...tool.memoryUndo, undone: true }, detail: "undone" };
    await this.store.appendLog(sessionId, { type: "tool_state", tool: updated }, subagentId);
    this.emit({ type: "tool.finished", sessionId, tool: updated, subagentId });
    if (!res.already) await this.injectNote(sessionId, formatNote(memoryUndoneNote(res.title)), subagentId);
    return updated;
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
    if (this.schedulerTimer) clearTimeout(this.schedulerTimer);
    this.schedulerTimer = null;
    for (const pending of this.pendingUiCommands.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "Daemon shutting down" });
    }
    this.pendingUiCommands.clear();
    for (const ctrl of this.activeTurns.values()) ctrl.abort();
    this.activeTurns.clear();
    this.shells.killAll();
    await this.headless.closeAll().catch(() => {});
    this.vendorSandboxes.shutdown();
    await this.sandbox.shutdown().catch(() => {});
    this.registry.shutdown();
    await this.mcp.shutdown().catch(() => {});
    await this.watcher.closeAll();
  }
}

/**
 * Iterate `src` until it ends, or until `signal` aborts and the grace period
 * (`graceMs()` read at abort time; 0 = none) runs out. Never waits on a
 * stream that has stopped answering.
 */
async function* untilAborted<T>(src: AsyncIterable<T>, signal: AbortSignal, graceMs: () => number): AsyncIterable<T> {
  const it = src[Symbol.asyncIterator]();
  let deadline: Promise<"deadline"> | null = null;
  const pastDeadline = (): Promise<"deadline"> => {
    if (!deadline) {
      const ms = graceMs();
      deadline = new Promise((resolve) => {
        const timer = setTimeout(() => resolve("deadline"), ms);
        (timer as { unref?: () => void }).unref?.();
      });
    }
    return deadline;
  };
  const aborted = new Promise<"aborted">((resolve) => {
    if (signal.aborted) resolve("aborted");
    else signal.addEventListener("abort", () => resolve("aborted"), { once: true });
  });
  try {
    while (true) {
      const next = it.next();
      next.catch(() => {});
      let r = await Promise.race([next, signal.aborted ? pastDeadline() : aborted]);
      if (r === "aborted") r = await Promise.race([next, pastDeadline()]);
      if (typeof r === "string" || r.done) return;
      yield r.value;
    }
  } finally {
    void Promise.resolve(it.return?.()).catch(() => {});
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

/** A section's author as stored and shown: the model that wrote it, at its effort. */
export function sectionAuthorOf(r: { model: ModelInfo; reasoning: ReasoningLevel }): SectionAuthor {
  return {
    agent: r.model.agentAlias,
    provider: r.model.provider,
    model: r.model.id,
    label: r.model.displayName,
    ...(r.model.supportsReasoning ? { effort: r.reasoning } : {}),
  };
}
