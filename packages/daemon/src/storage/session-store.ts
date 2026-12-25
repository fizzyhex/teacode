import { constants as fsConstants } from "node:fs";
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile, appendFile } from "node:fs/promises";
import { writeFileAtomic } from "./atomic-write.ts";
import { basename, extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AgentRole,
  ApprovalMode,
  ReviewerConfig,
  Author,
  BrowserTabInfo,
  CacheStats,
  ChatSection,
  MediaAttachment,
  MediaAttachmentInput,
  MediaKind,
  Mention,
  ReasoningLevel,
  SectionAuthor,
  SignedThinking,
  SessionAdapters,
  SessionDetail,
  SessionSummary,
  SubagentDetail,
  SubagentStatus,
  ToolRunInfo,
  TurnInfo,
  TurnPerf,
  FileRef,
} from "@teacode/protocol";
import {
  getDefaultStoragePaths,
  getSessionChatDir,
  getSessionTmpDir,
  isAskFileName,
  isSafeId,
  isSessionResponseFile,
  toDisplayPath,
  type StoragePaths,
} from "./paths.ts";
import { defaultSessionsRoot, displayFolder, pendingFolderPath } from "./session-folder.ts";
import { transcriptMessages } from "./user-messages.ts";
import { keptOutput } from "../tools/kept-output.ts";
import { compactionInfos, isContextBoundary } from "../context/active-context.ts";
import { responseEditedTipNote, responseWrittenTipNote, type SessionSurface } from "../context/system-prompt.ts";
import { legacyStepReplies, withStepReplies } from "./step-replies.ts";
import { backfillTurnPerf } from "../engine/turn-perf.ts";
import type { SessionSandbox } from "../sandbox/types.ts";

/** Section id to author, from a log's `section_author` entries (the last one wins). */
export function sectionAuthorsFrom(entries: SessionLogEntry[]): Map<string, SectionAuthor> {
  const out = new Map<string, SectionAuthor>();
  for (const e of entries) {
    if (e.type === "section_author") out.set(e.sectionId, e.author);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Append-Only Session Log Entries (pi-core tree-structured style)
// ---------------------------------------------------------------------------

export type SessionLogEntry =
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "user";
      text: string;
      agentText?: string;
      mentions: Mention[];
      attachments?: MediaAttachment[];
      files?: FileRef[];
      injectedMacros?: string[];
      sender?: "user" | "parent";
      author?: Author;
      steered?: boolean;
      /** Set while the message waits in the transcript for the agent to read it (see message_state). */
      delivery?: "unread";
      /** For unread messages: what the agent-facing text is built from when it is read. */
      pending?: UnreadPayload;
      /** Sent without follow-up: never starts or steers a turn (see no-follow-up.ts). */
      noFollowUp?: boolean;
      /** A steer that may only join a running turn (a friend's, into an unsandboxed session): outside one it's read as a note. */
      steerOnly?: boolean;
      /** Devices the text names (`@device:"<id>"`), once each, in order. */
      devices?: string[];
    }
  | MessageStateEntry
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "assistant";
      agent: string;
      model: string;
      text: string;
      thinking?: string;
      /**
       * The provider's signed thinking blocks (Anthropic, Claude on Bedrock),
       * resent unchanged; a block without `thinking` stands for all of `thinking`.
       * Absent from older logs and for providers that don't sign: such
       * thinking never goes back to a model that checks signatures.
       */
      thinkingBlocks?: SignedThinking[];
      toolCalls?: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
      /**
       * The section `text` was written to: with several (`sectionIds`), the
       * last, the step's answer. Absent from older logs (see step-replies.ts).
       */
      sectionId?: string;
      /**
       * Every section the step wrote, in order, when there were several (a
       * vendor agent's text, its tools, more text); `text` is them joined by
       * a blank line.
       */
      sectionIds?: string[];
      usage?: CacheStats;
      /** The context's size after this reply, as the transport measured it (vendor agents). */
      context?: { tokens: number; window?: number };
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "tool_result";
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
      logPath?: string;
      media?: Array<{ kind: MediaKind; path: string; mimeType: string }>;
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "note";
      note: string;
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "compaction";
      /** "clear": `/clear`, a boundary with no summary (the context restarts empty). */
      kind?: "compact" | "clear";
      summary: string;
      compactedUpToId: string;
      compactedCount: number;
      trigger?: "manual" | "auto";
      /** "vendor": the vendor agent compacted its own context (no teacode boundary unless it has a summary). */
      source?: "teacode" | "vendor";
      agent?: string;
      tokensBefore?: number;
      tokensAfter?: number;
      instructions?: string;
      /** Kept tool results the model gets shortened to these limits, by entry id (see `CompactionPlan.trimmed`). */
      trimmed?: Record<string, { maxChars: number; maxLines: number }>;
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "tool_state";
      tool: ToolRunInfo;
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      /**
       * Who wrote a section (response-NNNNN.md in the same folder as this log).
       * Sections from before this entry existed have none.
       */
      type: "section_author";
      sectionId: string;
      author: SectionAuthor;
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "turn";
      turnId: string;
      startedAt: string;
      finishedAt: string;
      durationMs: number;
      tokensUsed?: number;
      usagePercent?: number;
      usageLabel?: string;
      /** `provider/id` of the model that ran it (absent from older logs). */
      model?: string;
      /** How it ran (engine/turn-perf.ts); absent from older logs. */
      perf?: TurnPerf;
      /** The turn's error, when it failed. */
      error?: string;
    };

/**
 * With no turn running, a tool the log left running that is not a live shell
 * (its turn was stopped or the daemon went down mid-run) is shown as
 * interrupted, as Resume would mark it, not as still working. The log keeps it.
 */
export function settleStaleTools(tools: ToolRunInfo[], isShellRunning: (id: string) => boolean): ToolRunInfo[] {
  return tools.map((t) =>
    (t.status === "running" || t.status === "backgrounded") && !isShellRunning(t.id)
      ? { ...t, status: "interrupted" as const, exitCode: undefined }
      : t,
  );
}

/** What an unread message still needs when the agent reads it (attachments are already saved). */
export interface UnreadPayload {
  mentions?: Mention[];
  editedFiles?: string[];
  cwd?: string | null;
}

/**
 * A later change to an unread user message. The log stays append-only: the
 * transcript shows the message where it was sent; the model reads it where
 * its `read` entry is.
 */
export type MessageStateEntry =
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "message_state";
      messageId: string;
      change: "read";
      /** Everything the agent sees for it, notes in front included. */
      agentText: string;
      injectedMacros?: string[];
      /**
       * Already put into the vendor agent's own history (Codex `thread/inject_items`
       * at the end of a turn), so its next turn's prompt leaves it out.
       */
      nativeDelivered?: boolean;
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "message_state";
      messageId: string;
      change: "edit";
      text: string;
      mentions: Mention[];
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "message_state";
      messageId: string;
      change: "retract";
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "message_state";
      messageId: string;
      /** From now on steer-only (a friend's message waiting when its session left the sandbox). */
      change: "steerOnly";
    }
  | {
      id: string;
      parentId: string | null;
      timestamp: string;
      type: "message_state";
      messageId: string;
      /**
       * queued: handed to the agent mid-turn, not taken in yet (its `read` entry
       * follows when it is). unqueued: the agent never took it in (a stop
       * cancelled it, its process ended): unread again.
       */
      change: "queued" | "unqueued";
    };

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewSessionLogEntry = DistributiveOmit<SessionLogEntry, "id" | "parentId" | "timestamp">;

export interface SessionMeta {
  id: string;
  title: string;
  /** The user named the session (`session.rename`): automatic titling leaves it alone. */
  userTitle?: boolean;
  /** Bumped by every rename, so a stale copy of the meta can't write an older title back. */
  titleRev?: number;
  /** The working folder; `~` is the home folder, chosen by the user. Unset: see `cwdPending`. */
  cwd?: string;
  /**
   * A new session that hasn't got a folder yet: its default (`<sessionsRoot>/<id>`) is made on
   * disk, and set as `cwd`, when the first message is sent. Only new sessions carry it; an
   * older session without a `cwd` keeps working in the home folder.
   */
  cwdPending?: boolean;
  /** The folder the daemon made for this session; removed with the session if it is still empty. */
  autoCwd?: string;
  createdAt: string;
  updatedAt: string;
  pinnedSections: string[];
  /** Who answers, picked by a message or a switch, latest first. Empty: the default model. */
  activeAgents: Mention[];
  /** The `picksSince` the agents were picked under; another one since then ends the pick (see loadMeta). */
  agentsSince?: string;
  delegateUnlocked: boolean;
  delegateTipSent?: boolean;
  browserTipSent?: boolean;
  discordTipSent?: boolean;
  tabTipSent?: boolean;
  checkboxTipSent: boolean;
  responseWriteTipCompactionId?: string;
  responseEditTipSent?: boolean;
  /** One-time tips by name -> the context window (latest boundary id) they went into (see tipSentInWindow). */
  tipWindows?: Record<string, string>;
  /** The `/clear` the vendor agents' own conversations were last reset for (see SessionCompactor.resetNativeAfterClear). */
  nativeClearId?: string;
  /** Sections a `/clear` took out of the transcript (their files stay on disk). */
  hiddenSections?: string[];
  /** When a `/clear` last started the transcript over: older asks are left out. */
  transcriptSince?: string;
  browsers?: BrowserTabInfo[];
  nextResponseSeq: number;
  lastCacheStats?: CacheStats;
  /** This session's approval mode, over the agent's and the default (owner only; see approvals/). */
  approvalMode?: ApprovalMode;
  /** The model adapters turned on in this session (`session.setAdapters`). Unset: all off. */
  adapters?: SessionAdapters;
  /** This session's reviewer for Auto review, over the agent's and the default. */
  reviewer?: ReviewerConfig;
  /**
   * Where the session's replies are read, when not only in teacode (Discord posts
   * them as chat messages). Picks the main chat's system prompt; forks inherit it.
   */
  surface?: SessionSurface;
  /**
   * With `surface` "discord": the writing guide this session's system prompt
   * uses in place of the embedded one (prose lab sessions; see discord/prose-lab.ts).
   */
  prose?: string;
  /**
   * A prose lab run: a throwaway session no list, mirror or notification shows
   * (see discord/prose-lab.ts). Deleted with the lab's conversation, or a day on.
   */
  lab?: true;
  /**
   * The session runs sandboxed (sandbox/): every shell command its agents run
   * goes through srt as the restricted sandbox user. Absent: unsandboxed.
   */
  sandbox?: SessionSandbox;
  /** The sandbox note went into this context window (see sandbox/service.ts agentNote). */
  sandboxTipSent?: boolean;
  /** Non-null if a turn was in flight when the daemon last persisted state */
  inFlightTurnId?: string | null;
}

export interface SubagentMeta {
  id: string;
  sessionId: string;
  parentSubagentId?: string;
  title: string;
  model: string;
  displayName?: string;
  effort?: ReasoningLevel;
  role?: AgentRole;
  /** A vendor agent's own subagent, mirrored (see SubagentDetail.vendor). */
  vendor?: "claude-code";
  /** Hidden side-question subagent (`/btw`): kept out of UI subagent lists and main-turn Details. */
  kind?: "btw";
  agentType?: string;
  prompt: string;
  status: SubagentStatus;
  responseWriteTipCompactionId?: string;
  responseEditTipSent?: boolean;
  tipWindows?: Record<string, string>;
  nativeClearId?: string;
  hiddenSections?: string[];
  transcriptSince?: string;
  createdAt: string;
  finishedAt?: string;
}

/** What a `/clear` changes on a session's (or subagent's) meta, saved with its archive for Undo. */
const CLEAR_META_FIELDS = [
  "checkboxTipSent",
  "responseEditTipSent",
  "delegateTipSent",
  "tabTipSent",
  "browserTipSent",
  "discordTipSent",
  "tipWindows",
  "responseWriteTipCompactionId",
  "nativeClearId",
  "hiddenSections",
  "transcriptSince",
] as const;

/** Where a `/clear`'s archive of a conversation lives, and what it holds. */
export interface ConversationArchive {
  id: string;
  createdAt: string;
  subagentId?: string;
  /** A main-conversation clear also archives its subagents (their tabs close). */
  subagents: string[];
}

type TipFlag =
  | "checkboxTipSent"
  | "responseEditTipSent"
  | "delegateTipSent"
  | "tabTipSent"
  | "browserTipSent"
  | "discordTipSent"
  | "sandboxTipSent";
type TipHolder = { tipWindows?: Record<string, string> } & Partial<Record<TipFlag, boolean>>;

/**
 * Whether a one-time tip already went into the current context window
 * (`windowId`, the latest boundary's id; "" before any). Tips re-arm after a
 * compaction or a `/clear`, since the agent no longer sees them. Sessions from
 * before `tipWindows` count their old flag as sent in the first window.
 */
export function tipSentInWindow(meta: TipHolder, tip: TipFlag, windowId: string): boolean {
  const at = meta.tipWindows?.[tip];
  if (at !== undefined) return at === windowId;
  return Boolean(meta[tip]) && windowId === "";
}

export function markTipSent(meta: TipHolder, tip: TipFlag, windowId: string): void {
  meta[tip] = true;
  meta.tipWindows = { ...meta.tipWindows, [tip]: windowId };
}

/** A new session's id (8 hex characters), as `createSession` and `forkSession` make them. */
export function newSessionId(): string {
  return randomUUID().slice(0, 8);
}

/** What `forkSession` copied, for the caller (and tests). */
export interface ForkResult {
  meta: SessionMeta;
  /** Log entries left out because they belong to the turn that was running (none without one). */
  droppedEntries: number;
}

/**
 * Rewrites `<chat|tmp root>/<srcId>` (absolute, either slash, and the
 * `~/.chat/` / `~/.tmp/` display forms) to the same place under `dstId`.
 */
function sessionPathRewriter(paths: StoragePaths, srcId: string, dstId: string): (text: string) => string {
  const pairs: Array<[string, string]> = [];
  for (const [from, to] of [
    [getSessionChatDir(paths, srcId), getSessionChatDir(paths, dstId)],
    [getSessionTmpDir(paths, srcId), getSessionTmpDir(paths, dstId)],
  ] as const) {
    const abs = resolve(from);
    const absTo = resolve(to);
    pairs.push([abs, absTo]);
    pairs.push([abs.replace(/\\/g, "/"), absTo.replace(/\\/g, "/")]);
  }
  pairs.push([`~/.chat/${srcId}`, `~/.chat/${dstId}`], [`~/.tmp/${srcId}`, `~/.tmp/${dstId}`]);
  const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const byKey = new Map(pairs.map(([from, to]) => [process.platform === "win32" ? from.toLowerCase() : from, to]));
  // Longest first; the id must end there (not `<srcId>x`).
  const re = new RegExp(
    `(${[...byKey.keys()].sort((a, b) => b.length - a.length).map(escape).join("|")})(?![A-Za-z0-9_-])`,
    process.platform === "win32" ? "gi" : "g",
  );
  return (text) =>
    text.includes(srcId) ? text.replace(re, (m) => byKey.get(process.platform === "win32" ? m.toLowerCase() : m) ?? m) : text;
}

/** Every string in `value` (deep) through `fn`. */
function mapStrings<T>(value: T, fn: (s: string) => string): T {
  if (typeof value === "string") return fn(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = mapStrings(v, fn);
    return out as T;
  }
  return value;
}

/** Copies a folder's files (recursively), as reflinks where the file system can. */
async function copyTree(from: string, to: string, skip: (name: string, isDir: boolean) => boolean = () => false): Promise<void> {
  const entries = await readdir(from, { withFileTypes: true }).catch(() => []);
  await mkdir(to, { recursive: true });
  for (const ent of entries) {
    if (skip(ent.name, ent.isDirectory())) continue;
    const src = join(from, ent.name);
    const dst = join(to, ent.name);
    if (ent.isDirectory()) await copyTree(src, dst);
    else if (ent.isFile()) await copyFile(src, dst, fsConstants.COPYFILE_FICLONE).catch(() => {});
  }
}

/** Files read at once when a whole session, or every session's meta, is loaded. */
const READ_CONCURRENCY = 32;

/** `fn` over `items`, at most `READ_CONCURRENCY` at a time; results keep the items' order. */
async function mapReads<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, items.length) }, worker));
  return out;
}

/** Reads the session's log, or a subagent's. */
type LogReader = (subagentId?: string) => Promise<SessionLogEntry[]>;

/** How much of a log's end is read at first to find its last entry. */
const TAIL_BYTES = 16_384;

/**
 * The id of a log's last readable entry (null: none), read from the file's end: every step of a
 * turn appends, and reading the whole log each time cost more the longer the session.
 */
export async function lastEntryId(logPath: string, tailBytes = TAIL_BYTES): Promise<string | null> {
  const file = await open(logPath, "r").catch(() => null);
  if (!file) return null;
  try {
    const { size } = await file.stat();
    for (let want = tailBytes; ; want *= 8) {
      const start = Math.max(0, size - want);
      const buf = Buffer.alloc(size - start);
      let got = 0;
      while (got < buf.length) {
        const { bytesRead } = await file.read(buf, got, buf.length - got, start + got);
        if (bytesRead === 0) break;
        got += bytesRead;
      }
      const lines = buf.toString("utf8", 0, got).split(/\r?\n/);
      // The first line may have begun before `start` (and been cut inside a character).
      if (start > 0) lines.shift();
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i]!.trim()) continue;
        try {
          return (JSON.parse(lines[i]!) as SessionLogEntry).id;
        } catch {
          // A partial line after an abrupt crash: the one before it counts.
        }
      }
      if (start === 0) return null;
    }
  } catch {
    return null;
  } finally {
    await file.close();
  }
}

export class SessionStore {
  readonly paths: StoragePaths;
  private readonly lastCheckboxWrites = new Map<string, string>();
  /** Where a session's lazy folder goes (settings.json's `sessionsRoot` unless a test says otherwise). */
  readonly sessionsRoot: () => string;

  constructor(paths: StoragePaths = getDefaultStoragePaths(), opts: { sessionsRoot?: () => string } = {}) {
    this.paths = paths;
    this.sessionsRoot = opts.sessionsRoot ?? defaultSessionsRoot;
  }

  private pathKey(filePath: string): string {
    const resolved = resolve(filePath);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  isLastCheckboxWrite(filePath: string, content: string): boolean {
    return this.lastCheckboxWrites.get(this.pathKey(filePath)) === content;
  }

  /**
   * Returns macro IDs that have already been injected into context since the
   * latest compaction boundary (so `once-per-compaction` macros are not
   * repeated until compaction drops them from active context).
   */
  async getInjectedMacrosSinceCompaction(
    sessionId: string,
    subagentId?: string,
  ): Promise<Set<string>> {
    const entries = await this.readLog(sessionId, subagentId);
    let startIdx = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (isContextBoundary(entries[i]!)) {
        startIdx = i + 1;
        break;
      }
    }
    const injected = new Set<string>();
    for (let i = startIdx; i < entries.length; i++) {
      const e = entries[i]!;
      const ids =
        e.type === "user" ? e.injectedMacros : e.type === "message_state" && e.change === "read" ? e.injectedMacros : undefined;
      for (const id of ids ?? []) injected.add(id);
    }
    return injected;
  }

  /** The current context window: the latest boundary's id (compaction or /clear), "" before any. */
  async contextWindowId(sessionId: string, subagentId?: string): Promise<string> {
    return this.getLatestCompactionId(sessionId, subagentId);
  }

  private async getLatestCompactionId(sessionId: string, subagentId?: string): Promise<string> {
    const entries = await this.readLog(sessionId, subagentId);
    for (let i = entries.length - 1; i >= 0; i--) {
      if (isContextBoundary(entries[i]!)) {
        return entries[i]!.id;
      }
    }
    return "";
  }

  async claimResponseWriteTip(
    sessionId: string,
    subagentId?: string,
    displayPath?: string,
  ): Promise<string | null> {
    const compactionId = await this.getLatestCompactionId(sessionId, subagentId);
    if (subagentId) {
      const subMeta = await this.loadSubagentMeta(sessionId, subagentId);
      if (!subMeta || subMeta.responseWriteTipCompactionId === compactionId) return null;
      subMeta.responseWriteTipCompactionId = compactionId;
      await this.saveSubagentMeta(subMeta);
    } else {
      const meta = await this.loadMeta(sessionId);
      if (!meta || meta.responseWriteTipCompactionId === compactionId) return null;
      meta.responseWriteTipCompactionId = compactionId;
      await this.saveMeta(meta);
    }

    return responseWrittenTipNote(displayPath);
  }

  async hasResponseEditTipBeenSent(sessionId: string, subagentId?: string): Promise<boolean> {
    const windowId = await this.getLatestCompactionId(sessionId, subagentId);
    const meta = subagentId ? await this.loadSubagentMeta(sessionId, subagentId) : await this.loadMeta(sessionId);
    return meta ? tipSentInWindow(meta, "responseEditTipSent", windowId) : false;
  }

  async claimResponseEditTip(
    sessionId: string,
    absolutePath: string,
    subagentId?: string,
  ): Promise<string | null> {
    if (!isSessionResponseFile(this.paths, sessionId, absolutePath)) {
      return null;
    }

    const windowId = await this.getLatestCompactionId(sessionId, subagentId);
    if (subagentId) {
      const subMeta = await this.loadSubagentMeta(sessionId, subagentId);
      if (!subMeta || tipSentInWindow(subMeta, "responseEditTipSent", windowId)) return null;
      markTipSent(subMeta, "responseEditTipSent", windowId);
      await this.saveSubagentMeta(subMeta);
    } else {
      const meta = await this.loadMeta(sessionId);
      if (!meta || tipSentInWindow(meta, "responseEditTipSent", windowId)) return null;
      markTipSent(meta, "responseEditTipSent", windowId);
      await this.saveMeta(meta);
    }

    const fileName = basename(absolutePath);
    const displayPath = toDisplayPath(this.paths, absolutePath);
    return responseEditedTipNote(fileName, displayPath);
  }

  async ensureRoots(): Promise<void> {
    await mkdir(this.paths.chatRoot, { recursive: true });
    await mkdir(this.paths.tmpRoot, { recursive: true });
  }

  async createSession(opts: { cwd?: string; title?: string; id?: string } = {}): Promise<SessionMeta> {
    await this.ensureRoots();
    const id = opts.id ?? newSessionId();
    const now = new Date().toISOString();
    const chatDir = getSessionChatDir(this.paths, id);
    const tmpDir = getSessionTmpDir(this.paths, id);

    await mkdir(chatDir, { recursive: true });
    await mkdir(tmpDir, { recursive: true });

    const meta: SessionMeta = {
      id,
      title: opts.title?.trim() || "New Session",
      cwd: opts.cwd,
      // No folder given: it gets its default one, made at the first message.
      ...(opts.cwd?.trim() ? {} : { cwd: undefined, cwdPending: true }),
      createdAt: now,
      updatedAt: now,
      pinnedSections: [],
      activeAgents: [],
      delegateUnlocked: false,
      checkboxTipSent: false,
      responseEditTipSent: false,
      nextResponseSeq: 1,
      inFlightTurnId: null,
    };

    await this.saveMeta(meta);
    return meta;
  }

  /**
   * A copy of session `srcId` as `newId`, carrying on independently. With
   * `cutInFlight` (a turn is running, or was when the daemon stopped), the log
   * ends at the last finished turn, and what that turn wrote is left out.
   *
   * Per file of the source's chat folder:
   * - `meta.json`: new id, title `<title> (fork)` (or `opts.title`), new
   *   created time. No turn in flight, no `autoCwd` (the fork never deletes the
   *   source's folder; `cwd` still points at it), no browser tabs (they belong
   *   to the source's page). Agents, approval mode, tips and section numbering stay.
   * - `session.jsonl`: copied (cut as above), paths into the source's folders rewritten.
   * - `*.md` sections: copied, paths rewritten; not those the cut turn wrote.
   * - `ask-*.md`: answered or dismissed ones are history and are copied; a
   *   pending one waits on the source's turn and is left out.
   * - `media`: copied (attachments the log points at).
   * - `sub-<id>` folders (subagents), `archive` (`/clear` undo), `schedule.json` and
   *   `queue.json` (scheduled messages): left out; they belong to the source's runs.
   * - Other files: copied as they are; other folders: left out.
   * The tmp folder (tool logs, spills, captures the log points at) is copied, its subagent folders aside.
   */
  async forkSession(
    srcId: string,
    newId: string,
    opts: { title?: string; cutInFlight?: boolean } = {},
  ): Promise<ForkResult> {
    const src = await this.loadMeta(srcId);
    if (!src) throw new Error(`Session ${srcId} not found`);
    await this.ensureRoots();
    const srcChat = getSessionChatDir(this.paths, srcId);
    const srcTmp = getSessionTmpDir(this.paths, srcId);
    const dstChat = getSessionChatDir(this.paths, newId);
    const dstTmp = getSessionTmpDir(this.paths, newId);
    // Not recursive: an existing folder (an id already taken) fails here.
    await mkdir(dstChat);
    const rewrite = sessionPathRewriter(this.paths, srcId, newId);
    try {
      let entries = await this.readLog(srcId);
      let droppedEntries = 0;
      let cutTime = Number.POSITIVE_INFINITY;
      const cutSections = new Set<string>();
      if (opts.cutInFlight || Boolean(src.inFlightTurnId)) {
        const keep = entries.findLastIndex((e) => e.type === "turn") + 1;
        const dropped = entries.slice(keep);
        if (dropped.length > 0) {
          cutTime = Date.parse(dropped[0]!.timestamp);
          for (const e of dropped) {
            if (e.type === "section_author") cutSections.add(e.sectionId);
            if (e.type === "assistant") for (const id of [...(e.sectionIds ?? []), ...(e.sectionId ? [e.sectionId] : [])]) cutSections.add(id);
          }
          entries = entries.slice(0, keep);
          droppedEntries = dropped.length;
        }
      }
      const written = async (path: string) => {
        const info = await stat(path).catch(() => null);
        return info ? info.birthtimeMs || info.mtimeMs : 0;
      };

      for (const ent of await readdir(srcChat, { withFileTypes: true })) {
        const from = join(srcChat, ent.name);
        const to = join(dstChat, ent.name);
        if (ent.isDirectory()) {
          if (ent.name === "media") await copyTree(from, to);
          continue;
        }
        if (!ent.isFile()) continue;
        if (ent.name === "meta.json" || ent.name === "session.jsonl") continue;
        if (ent.name === "schedule.json" || ent.name === "queue.json") continue;
        if (ent.name.toLowerCase().endsWith(".md")) {
          const sectionId = basename(ent.name, extname(ent.name));
          if (cutSections.has(sectionId) || (await written(from)) >= cutTime) continue;
          const text = await readFile(from, "utf8").catch(() => null);
          if (text === null) continue;
          if (isAskFileName(ent.name) && /^status:\s*"pending"\s*$/m.test(text)) continue;
          await writeFile(to, rewrite(text), "utf8");
          continue;
        }
        await copyFile(from, to, fsConstants.COPYFILE_FICLONE).catch(() => {});
      }

      await copyTree(srcTmp, dstTmp, (name, isDir) => isDir && name.startsWith("sub-"));
      const log = entries.map((e) => JSON.stringify(mapStrings(e, rewrite))).join("\n");
      await writeFile(join(dstChat, "session.jsonl"), log ? `${log}\n` : "", "utf8");

      const now = new Date().toISOString();
      const title = opts.title?.replace(/\s+/g, " ").trim();
      const {
        autoCwd: _autoCwd,
        browsers: _browsers,
        titleRev: _titleRev,
        userTitle,
        ...kept
      } = src;
      const meta: SessionMeta = {
        ...kept,
        id: newId,
        title: title || `${src.title} (fork)`,
        ...(title || userTitle ? { userTitle: true } : {}),
        pinnedSections: src.pinnedSections.map(rewrite),
        activeAgents: [...src.activeAgents],
        createdAt: now,
        updatedAt: now,
        inFlightTurnId: null,
      };
      await this.saveMeta(meta);
      return { meta, droppedEntries };
    } catch (err) {
      await rm(dstChat, { recursive: true, force: true }).catch(() => {});
      await rm(dstTmp, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async createSubagentDir(sessionId: string, subagentId: string): Promise<string> {
    const chatDir = getSessionChatDir(this.paths, sessionId, subagentId);
    const tmpDir = getSessionTmpDir(this.paths, sessionId, subagentId);
    await mkdir(chatDir, { recursive: true });
    await mkdir(tmpDir, { recursive: true });
    return chatDir;
  }

  async saveSubagentMeta(meta: SubagentMeta): Promise<void> {
    const dir = getSessionChatDir(this.paths, meta.sessionId, meta.id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
  }

  async loadSubagentMeta(sessionId: string, subagentId: string): Promise<SubagentMeta | null> {
    const metaPath = join(getSessionChatDir(this.paths, sessionId, subagentId), "meta.json");
    try {
      const raw = await readFile(metaPath, "utf8");
      return JSON.parse(raw) as SubagentMeta;
    } catch {
      return null;
    }
  }

  /** The session's subagents' metas, oldest first (the order `Subagent #<n>` counts in). */
  async listSubagentMetas(sessionId: string, opts?: { includeHidden?: boolean }): Promise<SubagentMeta[]> {
    const dir = getSessionChatDir(this.paths, sessionId);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const out: SubagentMeta[] = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith("sub-")) continue;
      const meta = await this.loadSubagentMeta(sessionId, ent.name.slice(4));
      if (!meta) continue;
      if (!opts?.includeHidden && meta.kind === "btw") continue;
      out.push(meta);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async listSubagentDetails(
    sessionId: string,
    allSections: ChatSection[],
    readLog: LogReader = (subagentId) => this.readLog(sessionId, subagentId),
  ): Promise<SubagentDetail[]> {
    const dir = getSessionChatDir(this.paths, sessionId);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const out: SubagentDetail[] = [];
    const subs = await mapReads(
      entries.filter((ent) => ent.isDirectory() && ent.name.startsWith("sub-")).map((ent) => ent.name.slice(4)),
      async (subagentId) => {
        const subMeta = await this.loadSubagentMeta(sessionId, subagentId);
        return subMeta && subMeta.kind !== "btw" ? { subagentId, subMeta, subLog: await readLog(subagentId) } : null;
      },
    );

    for (const sub of subs) {
      if (!sub) continue;
      const { subagentId, subMeta, subLog } = sub;
      const subTools = this.reconstructTools(subLog);
      const subTurns = this.reconstructTurns(subLog, subagentId);
      const subMessages = transcriptMessages(subLog);
      const hidden = new Set(subMeta.hiddenSections ?? []);
      const subSections = withStepReplies(
        allSections.filter((s) => s.subagentId === subagentId),
        legacyStepReplies(subLog, subagentId),
      ).filter((s) => !hidden.has(s.id));
      out.push({
        id: subMeta.id,
        sessionId: subMeta.sessionId,
        parentSubagentId: subMeta.parentSubagentId,
        title: subMeta.title,
        model: subMeta.model,
        displayName: subMeta.displayName,
        effort: subMeta.effort,
        role: subMeta.role,
        ...(subMeta.vendor ? { vendor: subMeta.vendor } : {}),
        ...(subMeta.agentType ? { agentType: subMeta.agentType } : {}),
        prompt: subMeta.prompt,
        status: subMeta.status,
        createdAt: subMeta.createdAt,
        finishedAt: subMeta.finishedAt,
        messages: subMessages,
        sections: subSections,
        tools: subTools,
        turns: subTurns,
        compactions: compactionInfos(subLog),
      });
    }

    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return out;
  }

  /** The latest rename's revision per session (this run), see `SessionMeta.titleRev`. */
  /** The latest rename per session, so a save of an older copy keeps it. */
  /**
   * When the owner last changed the default model (settings.json `defaultModelSince`). Models
   * picked in sessions before that no longer count: the metas say so when read, and stay unwritten.
   */
  picksSince: string | undefined;

  /** Makes `agents` the session's own, picked now. */
  pickAgents(meta: SessionMeta, agents: Mention[]): void {
    meta.activeAgents = agents;
    if (this.picksSince) meta.agentsSince = this.picksSince;
    else delete meta.agentsSince;
  }

  private readonly titleRevs = new Map<string, { rev: number; title: string; userTitle: boolean }>();
  /** What each session's adapters were last set to, for saves of a copy loaded before (see setAdapters). */
  private readonly adapterChoices = new Map<string, { adapters: SessionAdapters | undefined }>();
  /** Each session's meta writes, chained so they land in the order they were issued. */
  private readonly metaWrites = new Map<string, Promise<void>>();
  /**
   * Whether each session is sandboxed, as of its latest meta save (or first load):
   * readable without an await, so a send can decide on it in the same synchronous
   * section as its busy check (see SessionEngine's friend gate).
   */
  private readonly sandboxFlags = new Map<string, boolean>();
  private readonly sandboxOffListeners = new Set<(sessionId: string) => void>();

  /** Whether the session is sandboxed now; undefined until its meta was loaded or saved. */
  sandboxedNow(sessionId: string): boolean | undefined {
    return this.sandboxFlags.get(sessionId);
  }

  /** Called (synchronously, from saveMeta) when a sandboxed session's meta is saved without its sandbox. */
  onSandboxOff(listener: (sessionId: string) => void): () => void {
    this.sandboxOffListeners.add(listener);
    return () => this.sandboxOffListeners.delete(listener);
  }

  /**
   * Sets (or, with an empty title, resets) the session's name. `auto` is what
   * automatic titling would pick; it is used for the reset.
   */
  async renameSession(sessionId: string, title: string, auto: () => Promise<string>): Promise<SessionMeta | null> {
    const meta = await this.loadMeta(sessionId);
    if (!meta) return null;
    const trimmed = title.replace(/\s+/g, " ").trim();
    if (trimmed) {
      meta.title = trimmed;
      meta.userTitle = true;
    } else {
      meta.title = await auto();
      delete meta.userTitle;
    }
    meta.titleRev = Math.max(meta.titleRev ?? 0, this.titleRevs.get(sessionId)?.rev ?? 0) + 1;
    this.titleRevs.set(sessionId, { rev: meta.titleRev, title: meta.title, userTitle: meta.userTitle === true });
    await this.saveMeta(meta);
    return meta;
  }

  /** Sets the session's adapters. A turn under way holds an older copy of the meta; its saves keep these. */
  async setAdapters(sessionId: string, change: (now: SessionAdapters | undefined) => SessionAdapters | undefined): Promise<SessionMeta | null> {
    const meta = await this.loadMeta(sessionId);
    if (!meta) return null;
    const latest = this.adapterChoices.get(sessionId);
    this.adapterChoices.set(sessionId, { adapters: change(latest ? latest.adapters : meta.adapters) });
    await this.saveMeta(meta);
    return meta;
  }

  async saveMeta(meta: SessionMeta): Promise<void> {
    const choice = this.adapterChoices.get(meta.id);
    if (choice?.adapters) meta.adapters = choice.adapters;
    else if (choice) delete meta.adapters;
    const latest = this.titleRevs.get(meta.id);
    if (latest && (meta.titleRev ?? 0) < latest.rev) {
      // A rename landed after this copy was loaded: keep its title.
      meta.title = latest.title;
      meta.titleRev = latest.rev;
      if (latest.userTitle) meta.userTitle = true;
      else delete meta.userTitle;
    }
    meta.updatedAt = new Date().toISOString();
    const sandboxed = meta.sandbox?.enabled === true;
    const was = this.sandboxFlags.get(meta.id);
    this.sandboxFlags.set(meta.id, sandboxed);
    if (was === true && !sandboxed) {
      for (const listener of this.sandboxOffListeners) {
        try {
          listener(meta.id);
        } catch {
          // A listener must not break saving.
        }
      }
    }
    const metaPath = join(getSessionChatDir(this.paths, meta.id), "meta.json");
    const data = JSON.stringify(meta, null, 2);
    const prev = this.metaWrites.get(meta.id) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => writeFileAtomic(metaPath, data));
    this.metaWrites.set(meta.id, next);
    try {
      await next;
    } finally {
      if (this.metaWrites.get(meta.id) === next) this.metaWrites.delete(meta.id);
    }
  }

  async loadMeta(sessionId: string): Promise<SessionMeta | null> {
    const metaPath = join(getSessionChatDir(this.paths, sessionId), "meta.json");
    try {
      const raw = await readFile(metaPath, "utf8");
      const meta = JSON.parse(raw) as SessionMeta;
      if (this.picksSince && meta.agentsSince !== this.picksSince) meta.activeAgents = [];
      // Saves are what change it: a load only fills in a session not seen yet (a load
      // that read the file before a save landed must not undo that save's flag).
      if (!this.sandboxFlags.has(sessionId) && !this.metaWrites.has(sessionId)) {
        this.sandboxFlags.set(sessionId, meta.sandbox?.enabled === true);
      }
      return meta;
    } catch {
      return null;
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.titleRevs.delete(sessionId);
    this.adapterChoices.delete(sessionId);
    this.sandboxFlags.delete(sessionId);
    await rm(getSessionChatDir(this.paths, sessionId), { recursive: true, force: true });
    await rm(getSessionTmpDir(this.paths, sessionId), { recursive: true, force: true });
  }

  async listSessions(query?: string): Promise<SessionSummary[]> {
    await this.ensureRoots();
    let dirs: string[] = [];
    try {
      dirs = await readdir(this.paths.chatRoot);
    } catch {
      return [];
    }

    const summaries: SessionSummary[] = [];
    const q = query?.trim().toLowerCase();

    // Other things live beside sessions (the UI's open-docs.json, skills-config.json…).
    for (const meta of await mapReads(dirs.filter(isSafeId), (dir) => this.loadMeta(dir))) {
      // Prose lab runs belong to the lab page alone.
      if (!meta || meta.lab) continue;
      if (q && !meta.title.toLowerCase().includes(q) && !meta.id.toLowerCase().includes(q) && !(meta.cwd?.toLowerCase().includes(q))) {
        continue;
      }
      summaries.push(this.toSummary(meta, 0, 0));
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  toSummary(
    meta: SessionMeta,
    runningTools: number,
    runningSubagents: number,
    activeTurn = false,
  ): SessionSummary {
    return {
      id: meta.id,
      title: meta.title,
      cwd: meta.cwd,
      pendingCwd: meta.cwdPending ? displayFolder(pendingFolderPath(this.sessionsRoot(), meta.id)) : undefined,
      cwdAuto: meta.autoCwd && meta.cwd === meta.autoCwd ? true : undefined,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      pinnedSections: [...meta.pinnedSections],
      activeAgents: [...meta.activeAgents],
      delegateUnlocked: meta.delegateUnlocked,
      runningTools,
      runningSubagents,
      activeTurn,
      cacheStats: meta.lastCacheStats,
      // The session's own override; the engine replaces it with the mode that applies.
      ...(meta.approvalMode ? { approvalMode: meta.approvalMode } : {}),
      ...(meta.sandbox?.enabled ? { sandboxed: true } : {}),
      ...(meta.adapters ? { adapters: meta.adapters } : {}),
    };
  }

  async getSessionDetail(
    sessionId: string,
    runningTools = 0,
    runningSubagents = 0,
    activeTurn = false,
    isShellRunning?: (id: string) => boolean,
  ): Promise<SessionDetail | null> {
    const meta = await this.loadMeta(sessionId);
    if (!meta) return null;
    // The sections, the subagents and the session itself all come from the logs: each is read once.
    const logs = new Map<string | undefined, Promise<SessionLogEntry[]>>();
    const readLog: LogReader = (subagentId) => {
      let log = logs.get(subagentId);
      if (!log) logs.set(subagentId, (log = this.readLog(sessionId, subagentId)));
      return log;
    };
    const allSections = await this.listSections(sessionId, meta.pinnedSections, readLog);
    const hiddenSections = new Set(meta.hiddenSections ?? []);
    const subagents = await this.listSubagentDetails(sessionId, allSections, readLog);
    const entries = await readLog();
    const sections = withStepReplies(
      allSections.filter((s) => !s.subagentId),
      legacyStepReplies(entries),
    ).filter((s) => !hiddenSections.has(s.id));
    const tools = this.reconstructTools(entries);
    const turns = this.reconstructTurns(entries);
    const hasInterruptedWork =
      (Boolean(meta.inFlightTurnId) && !activeTurn) ||
      tools.some(
        (t) =>
          t.status === "interrupted" ||
          ((t.status === "running" || t.status === "backgrounded") &&
            !(isShellRunning?.(t.id) ?? false)),
      );

    const messages = transcriptMessages(entries);

    return {
      ...this.toSummary(meta, runningTools, runningSubagents, activeTurn),
      compactions: compactionInfos(entries),
      messages,
      sections,
      tools: isShellRunning && !activeTurn ? settleStaleTools(tools, isShellRunning) : tools,
      turns,
      subagents,
      browsers: meta.browsers ?? [],
      // Schedules live in the engine (Schedules); it fills these in.
      schedules: [],
      hasInterruptedWork,
    };
  }

  async upsertBrowserTab(sessionId: string, browser: BrowserTabInfo): Promise<BrowserTabInfo[]> {
    const meta = await this.loadMeta(sessionId);
    if (!meta) return [];
    const list = [...(meta.browsers ?? [])];
    const idx = list.findIndex((b) => b.id === browser.id);
    if (idx >= 0) {
      list[idx] = browser;
    } else {
      list.push(browser);
    }
    meta.browsers = list;
    meta.updatedAt = new Date().toISOString();
    await this.saveMeta(meta);
    return list;
  }

  async removeBrowserTab(sessionId: string, browserId: string): Promise<BrowserTabInfo | null> {
    const meta = await this.loadMeta(sessionId);
    if (!meta) return null;
    const list = meta.browsers ?? [];
    const removed = list.find((b) => b.id === browserId || b.tabId === browserId) ?? null;
    if (!removed) return null;
    meta.browsers = list.filter((b) => b.id !== removed.id);
    meta.updatedAt = new Date().toISOString();
    await this.saveMeta(meta);
    return removed;
  }

  // -------------------------------------------------------------------------
  // Append-Only JSONL Log
  // -------------------------------------------------------------------------

  async seedSubagentLog(sessionId: string, subagentId: string, entries: readonly SessionLogEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const logPath = join(getSessionChatDir(this.paths, sessionId, subagentId), "session.jsonl");
    await writeFile(logPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  }

  async appendLog(
    sessionId: string,
    entry: NewSessionLogEntry,
    subagentId?: string,
  ): Promise<SessionLogEntry> {
    const logPath = join(getSessionChatDir(this.paths, sessionId, subagentId), "session.jsonl");
    const parentId = await lastEntryId(logPath);

    const fullEntry = {
      ...entry,
      id: randomUUID().slice(0, 12),
      parentId,
      timestamp: new Date().toISOString(),
    } as SessionLogEntry;

    await appendFile(logPath, JSON.stringify(fullEntry) + "\n", "utf8");
    return fullEntry;
  }

  /**
   * `/clear` (default): move the conversation's log (and, for the main
   * conversation, its subagents' logs and metas) into
   * `<chat dir>/archive/<id>/`, so a fresh log starts. Its sections leave the
   * transcript but their files stay; pinned ones stay put. One-time tips re-arm.
   */
  async archiveConversation(sessionId: string, subagentId?: string): Promise<ConversationArchive> {
    const dir = getSessionChatDir(this.paths, sessionId, subagentId);
    const createdAt = new Date().toISOString();
    const id = createdAt.replace(/[:.]/g, "-");
    const adir = join(dir, "archive", id);
    await mkdir(adir, { recursive: true });
    const meta = subagentId ? await this.loadSubagentMeta(sessionId, subagentId) : await this.loadMeta(sessionId);
    if (!meta) throw new Error(subagentId ? `Subagent ${subagentId} not found` : `Session ${sessionId} not found`);
    const fields = meta as unknown as Record<string, unknown>;
    const snapshot: Record<string, unknown> = {};
    for (const k of CLEAR_META_FIELDS) snapshot[k] = fields[k];
    await writeFile(join(adir, "meta-fields.json"), JSON.stringify(snapshot, null, 2), "utf8");

    const pinned = subagentId ? [] : (meta as SessionMeta).pinnedSections;
    const sections = await this.listSections(sessionId, pinned);
    const leaving = sections.filter((s) => (s.subagentId ?? undefined) === subagentId && !s.pinned).map((s) => s.id);
    await rename(join(dir, "session.jsonl"), join(adir, "session.jsonl")).catch(() => {});

    const subagents: string[] = [];
    if (!subagentId) {
      for (const sub of await this.listSubagentMetas(sessionId)) {
        const subDir = getSessionChatDir(this.paths, sessionId, sub.id);
        const to = join(adir, `sub-${sub.id}`);
        await mkdir(to, { recursive: true });
        await rename(join(subDir, "session.jsonl"), join(to, "session.jsonl")).catch(() => {});
        await rename(join(subDir, "meta.json"), join(to, "meta.json"));
        subagents.push(sub.id);
      }
    }

    fields.hiddenSections = [...new Set([...(meta.hiddenSections ?? []), ...leaving])];
    fields.transcriptSince = createdAt;
    for (const k of ["checkboxTipSent", "responseEditTipSent", "delegateTipSent", "tabTipSent", "browserTipSent", "discordTipSent"]) {
      if (k in fields) fields[k] = false;
    }
    delete fields.tipWindows;
    delete fields.responseWriteTipCompactionId;
    delete fields.nativeClearId;
    if (subagentId) await this.saveSubagentMeta(meta as SubagentMeta);
    else {
      (meta as SessionMeta).inFlightTurnId = null;
      await this.saveMeta(meta as SessionMeta);
    }
    const archive: ConversationArchive = { id, createdAt, ...(subagentId ? { subagentId } : {}), subagents };
    await writeFile(join(adir, "archive.json"), JSON.stringify(archive, null, 2), "utf8");
    return archive;
  }

  /**
   * Undo of a default `/clear`: bring the archived conversation back, as long
   * as nothing has been said since. Returns false when it's too late.
   */
  async restoreConversation(sessionId: string, archiveId: string, subagentId?: string): Promise<boolean> {
    if (!/^[\w-]+$/.test(archiveId)) return false;
    const dir = getSessionChatDir(this.paths, sessionId, subagentId);
    const adir = join(dir, "archive", archiveId);
    const raw = await readFile(join(adir, "archive.json"), "utf8").catch(() => null);
    if (!raw) return false;
    const archive = JSON.parse(raw) as ConversationArchive;
    const since = await this.readLog(sessionId, subagentId);
    if (since.some((e) => e.type === "user" || e.type === "assistant" || e.type === "tool_result" || e.type === "tool_state")) {
      return false;
    }
    if (!subagentId && (await this.listSubagentMetas(sessionId)).length > 0) return false;
    await rm(join(dir, "session.jsonl"), { force: true });
    await rename(join(adir, "session.jsonl"), join(dir, "session.jsonl")).catch(() => {});
    for (const sub of archive.subagents) {
      const from = join(adir, `sub-${sub}`);
      const subDir = getSessionChatDir(this.paths, sessionId, sub);
      await mkdir(subDir, { recursive: true });
      await rename(join(from, "session.jsonl"), join(subDir, "session.jsonl")).catch(() => {});
      await rename(join(from, "meta.json"), join(subDir, "meta.json")).catch(() => {});
    }
    const meta = subagentId ? await this.loadSubagentMeta(sessionId, subagentId) : await this.loadMeta(sessionId);
    if (meta) {
      const snapshot = JSON.parse(await readFile(join(adir, "meta-fields.json"), "utf8").catch(() => "{}")) as Record<string, unknown>;
      const fields = meta as unknown as Record<string, unknown>;
      for (const k of CLEAR_META_FIELDS) {
        if (snapshot[k] === undefined) delete fields[k];
        else fields[k] = snapshot[k];
      }
      if (subagentId) await this.saveSubagentMeta(meta as SubagentMeta);
      else await this.saveMeta(meta as SessionMeta);
    }
    await rm(adir, { recursive: true, force: true });
    return true;
  }

  /**
   * Takes back the log's last entry if it is `id` (undoing a `/clear` that
   * nothing has followed yet). Returns whether it did.
   */
  async removeLastLogEntry(sessionId: string, id: string, subagentId?: string): Promise<boolean> {
    const logPath = join(getSessionChatDir(this.paths, sessionId, subagentId), "session.jsonl");
    const raw = await readFile(logPath, "utf8").catch(() => null);
    if (raw === null) return false;
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const last = lines[lines.length - 1];
    let lastId: string | undefined;
    try {
      lastId = last ? (JSON.parse(last) as SessionLogEntry).id : undefined;
    } catch {
      return false;
    }
    if (lastId !== id) return false;
    const rest = lines.slice(0, -1).map((l) => `${l}\n`).join("");
    await writeFileAtomic(logPath, rest);
    return true;
  }

  async readLog(sessionId: string, subagentId?: string): Promise<SessionLogEntry[]> {
    const logPath = join(getSessionChatDir(this.paths, sessionId, subagentId), "session.jsonl");
    try {
      const raw = await readFile(logPath, "utf8");
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      const entries: SessionLogEntry[] = [];
      for (const line of lines) {
        try {
          entries.push(JSON.parse(line) as SessionLogEntry);
        } catch {
          // Ignore trailing partial line after an abrupt crash
        }
      }
      return entries;
    } catch {
      return [];
    }
  }

  reconstructTools(entries: SessionLogEntry[]): ToolRunInfo[] {
    const map = new Map<string, ToolRunInfo>();
    // Runs logged before tool_state kept their output: what the agent was handed
    // (tool_result, matched by log path) stands in.
    const resultByLog = new Map<string, string>();
    for (const entry of entries) {
      if (entry.type === "tool_state") {
        map.set(entry.tool.id, entry.tool);
      } else if (entry.type === "tool_result" && entry.logPath) {
        resultByLog.set(entry.logPath, entry.content);
      }
    }
    return Array.from(map.values(), (tool) => {
      if (tool.output !== undefined || !tool.logPath || !tool.finishedAt) return tool;
      const content = resultByLog.get(tool.logPath);
      const output = content === undefined ? undefined : keptOutput(content.replace(/^\[exit -?\d+\]\n?/, ""));
      return output ? { ...tool, output } : tool;
    });
  }

  reconstructTurns(entries: SessionLogEntry[], subagentId?: string): TurnInfo[] {
    const map = new Map<string, TurnInfo>();
    // Older turns: what their replies in the log still say (model, calls, tokens).
    const older = entries.some((e) => e.type === "turn" && !e.perf) ? backfillTurnPerf(entries) : undefined;
    for (const entry of entries) {
      if (entry.type === "turn") {
        const known = entry.perf ? undefined : older?.get(entry.turnId);
        const model = entry.model ?? known?.model;
        const perf = entry.perf ?? known?.perf;
        map.set(entry.turnId, {
          ...(model ? { model } : {}),
          ...(perf ? { perf } : {}),
          id: entry.turnId,
          startedAt: entry.startedAt,
          finishedAt: entry.finishedAt,
          durationMs: entry.durationMs,
          tokensUsed: entry.tokensUsed,
          usagePercent: entry.usagePercent,
          usageLabel: entry.usageLabel,
          subagentId,
          ...(entry.error ? { error: entry.error } : {}),
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /**
   * Detects any tools or turns left in-flight from a previous daemon crash/restart
   * and marks running tools as "interrupted" while surfacing partial log paths.
   */
  async recoverInterruptedSession(
    sessionId: string,
    opts: { activeTurn?: boolean; isShellRunning?: (id: string) => boolean } = {},
  ): Promise<{
    interruptedTools: ToolRunInfo[];
    wasInFlight: boolean;
  }> {
    const meta = await this.loadMeta(sessionId);
    if (!meta) return { interruptedTools: [], wasInFlight: false };

    const entries = await this.readLog(sessionId);
    const tools = this.reconstructTools(entries);
    const turns = this.reconstructTurns(entries);
    const interruptedTools: ToolRunInfo[] = [];

    for (const tool of tools) {
      if (
        (tool.status === "running" || tool.status === "backgrounded") &&
        !(opts.isShellRunning?.(tool.id) ?? false)
      ) {
        const updated: ToolRunInfo = {
          ...tool,
          status: "interrupted",
          finishedAt: new Date().toISOString(),
        };
        await this.appendLog(sessionId, { type: "tool_state", tool: updated });
        interruptedTools.push(updated);
      }
    }

    const wasInFlight = Boolean(meta.inFlightTurnId) && !opts.activeTurn;
    if (wasInFlight) {
      meta.inFlightTurnId = null;
      await this.saveMeta(meta);
    }

    return { interruptedTools, wasInFlight };
  }

  // -------------------------------------------------------------------------
  // Chat Sections (response-0000N.md)
  // -------------------------------------------------------------------------

  async allocateNextSectionPath(
    sessionId: string,
    subagentId?: string,
  ): Promise<{ id: string; path: string; displayPath: string }> {
    const dir = getSessionChatDir(this.paths, sessionId, subagentId);
    await mkdir(dir, { recursive: true });

    let seq = 1;
    if (!subagentId) {
      const meta = await this.loadMeta(sessionId);
      if (meta) {
        seq = meta.nextResponseSeq;
        meta.nextResponseSeq += 1;
        await this.saveMeta(meta);
      }
    } else {
      const files = await readdir(dir).catch(() => []);
      const existingSeqs = files
        .map((f) => /^response-(\d+)\.md$/.exec(f))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => Number.parseInt(m[1]!, 10));
      seq = existingSeqs.length > 0 ? Math.max(...existingSeqs) + 1 : 1;
    }

    const id = `response-${String(seq).padStart(5, "0")}`;
    const path = join(dir, `${id}.md`);
    return {
      id,
      path,
      displayPath: toDisplayPath(this.paths, path),
    };
  }

  private sectionTransform:
    | ((sessionId: string, content: string, opts: { subagentId?: string }) => Promise<string>)
    | null = null;

  setSectionTransform(
    fn: ((sessionId: string, content: string, opts: { subagentId?: string }) => Promise<string>) | null,
  ): void {
    this.sectionTransform = fn;
  }

  async writeSection(
    sessionId: string,
    content: string,
    opts: {
      subagentId?: string;
      /** Who wrote it; kept in the log so history shows it after a reload. */
      author?: SectionAuthor;
      preallocated?: { id: string; path: string; displayPath: string };
    } = {},
  ): Promise<ChatSection> {
    const finalContent = this.sectionTransform
      ? await this.sectionTransform(sessionId, content, { subagentId: opts.subagentId })
      : content;
    const target = opts.preallocated ?? (await this.allocateNextSectionPath(sessionId, opts.subagentId));
    // The author goes in first, so a watcher event for the new file finds it.
    if (opts.author) {
      await this.appendLog(
        sessionId,
        { type: "section_author", sectionId: target.id, author: opts.author },
        opts.subagentId,
      );
    }
    await writeFile(target.path, finalContent, "utf8");
    const now = new Date().toISOString();
    return {
      id: target.id,
      path: target.path,
      displayPath: target.displayPath,
      content: finalContent,
      pinned: false,
      agentId: opts.author?.agent,
      author: opts.author,
      subagentId: opts.subagentId,
      createdAt: now,
      updatedAt: now,
    };
  }

  async listSections(
    sessionId: string,
    pinnedPaths: string[] = [],
    readLog: LogReader = (subagentId) => this.readLog(sessionId, subagentId),
  ): Promise<ChatSection[]> {
    const dir = getSessionChatDir(this.paths, sessionId);
    const sections: ChatSection[] = [];
    const pinnedSet = new Set(pinnedPaths);

    const readDirSections = async (targetDir: string, subagentId?: string): Promise<void> => {
      const [entries, log] = await Promise.all([
        readdir(targetDir, { withFileTypes: true }).catch(() => []),
        readLog(subagentId),
      ]);
      const authors = sectionAuthorsFrom(log);
      const files = entries.filter((ent) => ent.isFile() && ent.name.endsWith(".md") && !isAskFileName(ent.name));
      sections.push(
        ...(await mapReads(files, async (ent): Promise<ChatSection> => {
          const fullPath = join(targetDir, ent.name);
          const [content, info] = await Promise.all([
            readFile(fullPath, "utf8").catch(() => ""),
            stat(fullPath).catch(() => null),
          ]);
          const displayPath = toDisplayPath(this.paths, fullPath);
          const id = basename(ent.name, ".md");
          const author = authors.get(id);
          return {
            id,
            path: fullPath,
            displayPath,
            content,
            pinned: pinnedSet.has(fullPath) || pinnedSet.has(displayPath),
            ...(author ? { agentId: author.agent, author } : {}),
            subagentId,
            createdAt: info ? info.birthtime.toISOString() : new Date().toISOString(),
            updatedAt: info ? info.mtime.toISOString() : new Date().toISOString(),
          };
        })),
      );
      if (subagentId) return;
      for (const ent of entries) {
        if (ent.isDirectory() && ent.name.startsWith("sub-")) await readDirSections(join(targetDir, ent.name), ent.name.slice(4));
      }
    };

    await readDirSections(dir);
    sections.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return sections;
  }

  /** Whether a `/clear` took this section out of the transcript (its file stays, so it can still change). */
  async isSectionHidden(sessionId: string, sectionId: string, subagentId?: string): Promise<boolean> {
    const meta = subagentId ? await this.loadSubagentMeta(sessionId, subagentId) : await this.loadMeta(sessionId);
    return meta?.hiddenSections?.includes(sectionId) ?? false;
  }

  /** The stored author of one section, if any (see `section_author` log entries). */
  async sectionAuthor(sessionId: string, sectionId: string, subagentId?: string): Promise<SectionAuthor | undefined> {
    return sectionAuthorsFrom(await this.readLog(sessionId, subagentId)).get(sectionId);
  }

  async toggleCheckbox(
    sectionPath: string,
    lineIndex: number,
    checked: boolean,
  ): Promise<{ updatedContent: string; itemText: string } | null> {
    let content: string;
    try {
      content = await readFile(sectionPath, "utf8");
    } catch {
      return null;
    }
    // Keep each line's own ending (CRLF or LF): split with the separators kept.
    const parts = content.split(/(\r?\n)/);
    const slot = lineIndex * 2;
    if (lineIndex < 0 || slot >= parts.length) return null;

    const line = parts[slot]!;
    const match = /^(\s*[-*+]\s+\[)([ xX])(\]\s*)(.*)$/.exec(line);
    if (!match) return null;

    const mark = checked ? "x" : " ";
    parts[slot] = `${match[1]}${mark}${match[3]}${match[4]}`;
    const updatedContent = parts.join("");
    this.lastCheckboxWrites.set(this.pathKey(sectionPath), updatedContent);
    await writeFile(sectionPath, updatedContent, "utf8");
    return { updatedContent, itemText: match[4]!.trim() };
  }

  async writeTmpSpill(
    sessionId: string,
    filename: string,
    content: string,
    subagentId?: string,
  ): Promise<{ path: string; displayPath: string }> {
    const dir = getSessionTmpDir(this.paths, sessionId, subagentId);
    await mkdir(dir, { recursive: true });
    const path = join(dir, filename);
    await writeFile(path, content, "utf8");
    return {
      path,
      displayPath: toDisplayPath(this.paths, path),
    };
  }

  async saveMediaAttachment(
    sessionId: string,
    input: MediaAttachmentInput,
    subagentId?: string,
  ): Promise<MediaAttachment> {
    const mediaDir = join(getSessionChatDir(this.paths, sessionId, subagentId), "media");
    await mkdir(mediaDir, { recursive: true });

    const id = input.id?.trim() || `media-${randomUUID().slice(0, 8)}`;
    const extFromMime = (mime: string, kind: MediaKind): string => {
      const m = mime.toLowerCase();
      const map: Record<string, string> = {
        "image/png": ".png",
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/gif": ".gif",
        "image/webp": ".webp",
        "image/bmp": ".bmp",
        "image/tiff": ".tiff",
        "image/svg+xml": ".svg",
        "video/mp4": ".mp4",
        "video/quicktime": ".mov",
        "video/webm": ".webm",
        "video/x-matroska": ".mkv",
        "video/x-msvideo": ".avi",
        "audio/mpeg": ".mp3",
        "audio/wav": ".wav",
        "audio/ogg": ".ogg",
        "audio/mp4": ".m4a",
        "audio/flac": ".flac",
        "audio/aac": ".aac",
        "audio/opus": ".opus",
        "audio/webm": ".weba",
      };
      if (map[m]) return map[m]!;
      return kind === "image" ? ".png" : kind === "video" ? ".mp4" : ".mp3";
    };

    // The extension is the only part of the name the sender influences: keep it
    // to known media types for the attachment's kind, never e.g. `.bat`.
    const allowedExts: Record<MediaKind, Set<string>> = {
      image: new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".tif", ".svg", ".heic"]),
      video: new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"]),
      audio: new Set([".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus", ".weba"]),
    };
    const pickExt = (name: string | undefined): string => {
      const ext = name ? extname(name).toLowerCase() : "";
      return allowedExts[input.kind]?.has(ext) ? ext : "";
    };
    const sourceExt =
      pickExt(input.originalFilename) || pickExt(input.path) || extFromMime(input.mimeType, input.kind);
    const safeSlug = input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || input.kind;
    const safeIdTail = id.replace(/[^A-Za-z0-9_-]/g, "").slice(-6) || randomUUID().slice(0, 6);
    const filename = `${safeSlug}-${safeIdTail}${sourceExt}`;
    const destPath = join(mediaDir, filename);

    let sizeBytes = 0;
    if (input.base64) {
      const buf = Buffer.from(input.base64, "base64");
      await writeFile(destPath, new Uint8Array(buf));
      sizeBytes = buf.length;
    } else if (input.path) {
      await copyFile(input.path, destPath);
      const st = await stat(destPath);
      sizeBytes = st.size;
    } else {
      throw new Error(`Media attachment "${input.name}" must provide either path or base64 data`);
    }

    return {
      id,
      name: input.name,
      kind: input.kind,
      mimeType: input.mimeType,
      path: destPath,
      displayPath: toDisplayPath(this.paths, destPath),
      sizeBytes,
      originalFilename: input.originalFilename ?? (input.path ? basename(input.path) : undefined),
    };
  }
}

