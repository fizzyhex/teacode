import { z } from "zod";

// ---------------------------------------------------------------------------
// Core Domain Types
// ---------------------------------------------------------------------------

export const ReasoningLevelSchema = z.enum(["none", "low", "medium", "high", "xhigh"]);
export type ReasoningLevel = z.infer<typeof ReasoningLevelSchema>;

export const AgentRoleSchema = z.enum(["default", "researcher"]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const MediaModalitySchema = z.enum(["text", "image", "audio", "video"]);
export type MediaModality = z.infer<typeof MediaModalitySchema>;

export const MediaKindSchema = z.enum(["image", "video", "audio"]);
export type MediaKind = z.infer<typeof MediaKindSchema>;

export const MediaAttachmentSchema = z.object({
  id: z.string(),
  name: z.string(), // e.g. "image #1", "video #1", "audio #1"
  kind: MediaKindSchema,
  mimeType: z.string(),
  path: z.string(), // absolute path on disk
  displayPath: z.string(), // e.g. "~/.chat/<id>/media/image-1.png"
  sizeBytes: z.number(),
  originalFilename: z.string().optional(),
});
export type MediaAttachment = z.infer<typeof MediaAttachmentSchema>;

export const MediaAttachmentInputSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  kind: MediaKindSchema,
  mimeType: z.string(),
  path: z.string().optional(),
  base64: z.string().optional(),
  originalFilename: z.string().optional(),
});
export type MediaAttachmentInput = z.infer<typeof MediaAttachmentInputSchema>;

export const UsageLimitSchema = z.object({
  label: z.string(),
  used: z.number().optional(),
  limit: z.number().optional(),
  remainingPercent: z.number().min(0).max(100).optional(),
  resetsAt: z.string().optional(),
});
export type UsageLimit = z.infer<typeof UsageLimitSchema>;

/**
 * How the daemon talks to a model:
 * - `pi-ai`: direct API calls; TeaCode runs the tool loop.
 * - `agy-acp`: Antigravity over ACP with TeaCode's tools only.
 * - `acp`, `claude-code`, `codex-app-server`: a vendor agent CLI that runs its
 *   own tool loop; TeaCode renders its stream and relays its approvals.
 */
export const ModelTransportSchema = z.enum([
  "pi-ai",
  "agy-acp",
  "acp",
  "claude-code",
  "codex-app-server",
]);
export type ModelTransport = z.infer<typeof ModelTransportSchema>;

export const ModelInfoSchema = z.object({
  id: z.string(),
  provider: z.string(),
  transport: ModelTransportSchema,
  displayName: z.string(),
  agentAlias: z.string(), // e.g. "Claude", "Gemini", "GPT"
  contextWindow: z.number(),
  maxOutputTokens: z.number().optional(),
  supportsReasoning: z.boolean(),
  defaultReasoning: ReasoningLevelSchema,
  supportedReasoningLevels: z.array(ReasoningLevelSchema).optional(),
  supportsPromptCache: z.boolean(),
  inputModalities: z.array(MediaModalitySchema).optional(),
  usageLimits: z.array(UsageLimitSchema).optional(),
  role: AgentRoleSchema.optional(),
  /** Stand-in row for a native provider that is not ready yet (not installed, signed out…). */
  placeholder: z.boolean().optional(),
  description: z.string().optional(),
});
export type ModelInfo = z.infer<typeof ModelInfoSchema>;

// ---------------------------------------------------------------------------
// Native agent providers (vendor CLIs TeaCode can install and drive)
// ---------------------------------------------------------------------------

export const ProviderProtocolSchema = z.enum(["acp", "agy-acp", "claude-code", "codex-app-server"]);
export type ProviderProtocol = z.infer<typeof ProviderProtocolSchema>;

export const ProviderStatusSchema = z.enum([
  "checking",
  "ready",
  "not_installed",
  "needs_login",
  "outdated",
  "installing",
  "error",
  "unsupported",
]);
export type ProviderStatus = z.infer<typeof ProviderStatusSchema>;

export const ProviderInstallKindSchema = z.enum(["npm", "script"]);
export type ProviderInstallKind = z.infer<typeof ProviderInstallKindSchema>;

export const ProviderInstallPhaseSchema = z.enum([
  "queued",
  "resolving",
  "downloading",
  "verifying",
  "extracting",
  "installing",
  "finalizing",
  "succeeded",
  "failed",
  "cancelled",
]);
export type ProviderInstallPhase = z.infer<typeof ProviderInstallPhaseSchema>;

export const ProviderInstallProgressSchema = z.object({
  phase: ProviderInstallPhaseSchema,
  /** Bytes fetched so far, when the installer can measure them. */
  downloadedBytes: z.number().optional(),
  totalBytes: z.number().optional(),
  /** 0-100 when the installer reports progress without byte counts. */
  percent: z.number().optional(),
  message: z.string().optional(),
  /** Last few lines of installer output. */
  log: z.array(z.string()).default([]),
  version: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  error: z.string().optional(),
});
export type ProviderInstallProgress = z.infer<typeof ProviderInstallProgressSchema>;

export const ProviderInstallOptionSchema = z.object({
  kind: ProviderInstallKindSchema,
  /** Human summary, e.g. "npm · @openai/codex" or "Official installer". */
  label: z.string(),
  /** Installs and updates go where the user's own terminal finds them. */
  update: z.boolean().default(false),
  /** The command it runs, for display. */
  command: z.string().optional(),
  /** Unmet prerequisite, e.g. "Node.js 22+". The install button is disabled while set. */
  blockedBy: z.string().optional(),
});
export type ProviderInstallOption = z.infer<typeof ProviderInstallOptionSchema>;

export const ProviderAuthMethodSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
});
export type ProviderAuthMethod = z.infer<typeof ProviderAuthMethodSchema>;

export const ProviderLoginSchema = z.object({
  /** Shell command that signs in interactively; TeaCode runs it in a terminal tab. */
  command: z.string(),
  shell: z.enum(["bash", "powershell"]),
  hint: z.string().optional(),
});
export type ProviderLogin = z.infer<typeof ProviderLoginSchema>;

export const ProviderInfoSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  vendor: z.string(),
  description: z.string(),
  homepage: z.string(),
  /** Logo asset key (`providers/<logo>.svg` in the UI). */
  logo: z.string(),
  brandColor: z.string(),
  agentAlias: z.string(),
  protocol: ProviderProtocolSchema,
  status: ProviderStatusSchema,
  statusDetail: z.string().optional(),
  version: z.string().optional(),
  minVersion: z.string().optional(),
  latestVersion: z.string().optional(),
  binaryPath: z.string().optional(),
  /** How the installed copy got there: npm, the vendor installer, or another package manager (named). */
  origin: z.string().optional(),
  install: ProviderInstallOptionSchema.optional(),
  login: ProviderLoginSchema.optional(),
  authMethods: z.array(ProviderAuthMethodSchema).optional(),
  progress: ProviderInstallProgressSchema.optional(),
  modelCount: z.number().default(0),
  usageLimits: z.array(UsageLimitSchema).optional(),
});
export type ProviderInfo = z.infer<typeof ProviderInfoSchema>;

export const PermissionOptionSchema = z.object({
  optionId: z.string(),
  name: z.string(),
  kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]),
});
export type PermissionOption = z.infer<typeof PermissionOptionSchema>;

export const PermissionRequestSchema = z.object({
  requestId: z.string(),
  sessionId: z.string(),
  subagentId: z.string().optional(),
  providerId: z.string(),
  toolCallId: z.string().optional(),
  title: z.string(),
  /** Tool category, e.g. "execute", "edit", "fetch". */
  kind: z.string().optional(),
  command: z.string().optional(),
  path: z.string().optional(),
  diff: z.string().optional(),
  options: z.array(PermissionOptionSchema),
  createdAt: z.string(),
});
export type PermissionRequest = z.infer<typeof PermissionRequestSchema>;

export const MentionSchema = z.object({
  agent: z.string(), // e.g. "Claude", "Gemini"
  provider: z.string().optional(),
  model: z.string().optional(),
  reasoning: ReasoningLevelSchema.optional(),
});
export type Mention = z.infer<typeof MentionSchema>;

export const MacroKindSchema = z.enum(["builtin", "skill"]);
export type MacroKind = z.infer<typeof MacroKindSchema>;

export const SkillSourceSchema = z.enum(["claude", "codex", "agents"]);
export type SkillSource = z.infer<typeof SkillSourceSchema>;

export const SkillScopeSchema = z.enum(["global", "project"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export const MacroInfoSchema = z.object({
  id: z.string(),
  name: z.string(), // e.g. "tuneables" or "skill:do-anything"
  aliases: z.array(z.string()).default([]), // e.g. ["tuneable"]
  description: z.string(),
  kind: MacroKindSchema.default("builtin"),
  enabled: z.boolean().optional(),
  source: SkillSourceSchema.optional(),
  scope: SkillScopeSchema.optional(),
  skillName: z.string().optional(),
});
export type MacroInfo = z.infer<typeof MacroInfoSchema>;

export const CacheStatsSchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  cacheHitRate: z.number(), // 0..1
});
export type CacheStats = z.infer<typeof CacheStatsSchema>;

export const ChatSectionSchema = z.object({
  id: z.string(), // e.g. "response-00001"
  path: z.string(), // absolute path on disk
  displayPath: z.string(), // e.g. "~/.chat/<id>/response-00001.md"
  content: z.string(),
  pinned: z.boolean(),
  agentId: z.string().optional(),
  subagentId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ChatSection = z.infer<typeof ChatSectionSchema>;

export const ToolRunStatusSchema = z.enum([
  "running",
  "backgrounded",
  "completed",
  "failed",
  "interrupted",
]);
export type ToolRunStatus = z.infer<typeof ToolRunStatusSchema>;

export const ToolRunInfoSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  tool: z.string(),
  title: z.string(),
  status: ToolRunStatusSchema,
  command: z.string().optional(),
  logPath: z.string().optional(),
  imagePath: z.string().optional(),
  mediaPath: z.string().optional(),
  mediaKind: MediaKindSchema.optional(),
  parentToolId: z.string().optional(),
  path: z.string().optional(),
  diff: z.string().optional(),
  addedLines: z.number().optional(),
  removedLines: z.number().optional(),
  lineRange: z.string().optional(),
  detail: z.string().optional(),
  exitCode: z.number().nullable().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
});
export type ToolRunInfo = z.infer<typeof ToolRunInfoSchema>;

export const SessionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  cwd: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  pinnedSections: z.array(z.string()),
  activeAgents: z.array(MentionSchema),
  delegateUnlocked: z.boolean(),
  runningTools: z.number(),
  runningSubagents: z.number(),
  activeTurn: z.boolean().optional(),
  cacheStats: CacheStatsSchema.optional(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

/** A file the user mentioned as `@label`; `path` is absolute. */
export const FileRefSchema = z.object({
  label: z.string(),
  path: z.string(),
});
export type FileRef = z.infer<typeof FileRefSchema>;

// ---------------------------------------------------------------------------
// Access: who is connected, and what they may do
// ---------------------------------------------------------------------------

/**
 * What a guest may do in the one session they were invited to. The owner and
 * the owner's paired devices always have full access.
 *  - view:  read the session as it unfolds.
 *  - chat:  view, plus send, queue and steer messages (and edit their own queued ones).
 *  - drive: chat, plus stop turns, answer approval prompts and manage everyone's queue.
 */
export const AccessLevelSchema = z.enum(["view", "chat", "drive"]);
export type AccessLevel = z.infer<typeof AccessLevelSchema>;

export const ClientKindSchema = z.enum(["desktop", "browser", "phone", "cli"]);
export type ClientKind = z.infer<typeof ClientKindSchema>;

/** Things a connected client can run for the owner. The daemon routes UI commands to one such client. */
export const ClientCapabilitySchema = z.enum(["browser", "tabs"]);
export type ClientCapability = z.infer<typeof ClientCapabilitySchema>;

/** The person behind a connection or a message. */
export const AuthorSchema = z.object({
  /** "owner" for the owner (any of their devices), otherwise the invite id. */
  id: z.string(),
  kind: z.enum(["owner", "guest"]),
  name: z.string(),
});
export type Author = z.infer<typeof AuthorSchema>;

export const PrincipalSchema = AuthorSchema.extend({
  /** The paired device this connection authenticated as, if any. */
  deviceId: z.string().optional(),
  /** Guests only. */
  level: AccessLevelSchema.optional(),
  /** Guests only: the one session they can see. */
  sessionId: z.string().optional(),
});
export type Principal = z.infer<typeof PrincipalSchema>;

export const DeviceInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: ClientKindSchema,
  createdAt: z.string(),
  lastSeenAt: z.string().optional(),
  online: z.boolean(),
});
export type DeviceInfo = z.infer<typeof DeviceInfoSchema>;

export const InviteInfoSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  level: AccessLevelSchema,
  /** Optional label the owner gave the invite (e.g. who it's for). */
  label: z.string().optional(),
  createdAt: z.string(),
  expiresAt: z.string().optional(),
  /** Names of guests currently connected with this invite. */
  online: z.array(z.string()).default([]),
});
export type InviteInfo = z.infer<typeof InviteInfoSchema>;

// ---------------------------------------------------------------------------
// Chat queue and steering
// ---------------------------------------------------------------------------

/**
 * queue: runs as its own turn once the current one (and anything ahead of it) finishes.
 * steer: joins the running turn at its next step; if the turn ends first, it runs next.
 */
export const QueueModeSchema = z.enum(["queue", "steer"]);
export type QueueMode = z.infer<typeof QueueModeSchema>;

export const QueuedMessageSchema = z.object({
  id: z.string(),
  text: z.string(),
  mode: QueueModeSchema,
  author: AuthorSchema,
  createdAt: z.string(),
  attachmentCount: z.number().int().nonnegative().default(0),
  fileCount: z.number().int().nonnegative().default(0),
});
export type QueuedMessage = z.infer<typeof QueuedMessageSchema>;

export const QueueStateSchema = z.object({
  subagentId: z.string().optional(),
  items: z.array(QueuedMessageSchema),
  /** Set when the owner stopped a turn: nothing runs until resumed or a new message is sent. */
  paused: z.boolean().default(false),
});
export type QueueState = z.infer<typeof QueueStateSchema>;

export const UserMessageSchema = z.object({
  id: z.string(),
  text: z.string(),
  mentions: z.array(MentionSchema),
  attachments: z.array(MediaAttachmentSchema).optional(),
  files: z.array(FileRefSchema).optional(),
  timestamp: z.string(),
  sender: z.enum(["user", "parent"]).optional(),
  /** Who wrote it; absent on messages from before authors were recorded. */
  author: AuthorSchema.optional(),
  /** Delivered into a running turn instead of starting one. */
  steered: z.boolean().optional(),
});
export type UserMessage = z.infer<typeof UserMessageSchema>;

export const TurnInfoSchema = z.object({
  id: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  durationMs: z.number().optional(),
  tokensUsed: z.number().optional(),
  usagePercent: z.number().optional(),
  usageLabel: z.string().optional(),
  subagentId: z.string().optional(),
});
export type TurnInfo = z.infer<typeof TurnInfoSchema>;

export const SubagentStatusSchema = z.enum(["running", "completed", "failed", "stopped"]);
export type SubagentStatus = z.infer<typeof SubagentStatusSchema>;

export const SubagentDetailSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  title: z.string(),
  model: z.string(),
  displayName: z.string().optional(),
  effort: ReasoningLevelSchema.optional(),
  role: AgentRoleSchema.optional(),
  prompt: z.string(),
  status: SubagentStatusSchema,
  createdAt: z.string(),
  finishedAt: z.string().optional(),
  messages: z.array(UserMessageSchema).default([]),
  sections: z.array(ChatSectionSchema).default([]),
  tools: z.array(ToolRunInfoSchema).default([]),
  turns: z.array(TurnInfoSchema).default([]),
});
export type SubagentDetail = z.infer<typeof SubagentDetailSchema>;

export const BrowserTabInfoSchema = z.object({
  id: z.string(),
  tabId: z.string(),
  sessionId: z.string(),
  title: z.string(),
  url: z.string(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  ephemeral: z.boolean().optional(),
  paused: z.boolean().optional(),
  createdAt: z.string(),
});
export type BrowserTabInfo = z.infer<typeof BrowserTabInfoSchema>;

export const SessionDetailSchema = SessionSummarySchema.extend({
  messages: z.array(UserMessageSchema),
  sections: z.array(ChatSectionSchema),
  tools: z.array(ToolRunInfoSchema),
  turns: z.array(TurnInfoSchema).default([]),
  subagents: z.array(SubagentDetailSchema).default([]),
  browsers: z.array(BrowserTabInfoSchema).default([]),
  /** Waiting messages for the session (no subagentId) and each subagent. */
  queues: z.array(QueueStateSchema).default([]),
  hasInterruptedWork: z.boolean(),
});
export type SessionDetail = z.infer<typeof SessionDetailSchema>;

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Envelope
// ---------------------------------------------------------------------------

export const RpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequestSchema>;

export const RpcResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number()]),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number(),
      message: z.string(),
      data: z.unknown().optional(),
    })
    .optional(),
});
export type RpcResponse = z.infer<typeof RpcResponseSchema>;

// ---------------------------------------------------------------------------
// Client -> Daemon RPC Params
// ---------------------------------------------------------------------------

/**
 * Session and subagent ids in requests. They become directory names on the
 * daemon host, so anything but letters, digits, `_` and `-` is refused.
 */
export const SafeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id");

export const RpcMethods = {
  // --- Access. Only auth.hello and auth.pair are accepted before auth.hello succeeds. ---
  /** Must be the first call on every connection. Result: AuthHelloResult. */
  "auth.hello": z.object({
    /** Owner token, paired-device token or invite token. */
    token: z.string(),
    client: z.object({
      /** Device name for owner devices; the guest's display name for invites. */
      name: z.string().min(1).max(64),
      kind: ClientKindSchema,
      capabilities: z.array(ClientCapabilitySchema).default([]),
    }),
  }),
  /** Redeem a pairing code shown on the owner's desktop. Result: { token, deviceId }. */
  "auth.pair": z.object({
    code: z.string(),
    device: z.object({ name: z.string().min(1).max(64), kind: ClientKindSchema }),
  }),
  /** Owner: start pairing. Result: PairingCode. Replaces any code already showing. */
  "pair.begin": z.object({}),
  "pair.cancel": z.object({}),
  /** Owner. Result: DeviceInfo[]. */
  "devices.list": z.object({}),
  "devices.rename": z.object({ id: z.string(), name: z.string().min(1).max(64) }),
  /** Owner: forget a device and drop its connections. */
  "devices.revoke": z.object({ id: z.string() }),
  /** Owner. Result: { invite: InviteInfo, token }. The token is shown once. */
  "invite.create": z.object({
    sessionId: SafeIdSchema,
    level: AccessLevelSchema,
    label: z.string().max(64).optional(),
    /** Omit for an invite that lasts until revoked. */
    expiresInMinutes: z.number().int().positive().max(60 * 24 * 30).optional(),
  }),
  /** Owner. Result: InviteInfo[]. */
  "invite.list": z.object({ sessionId: SafeIdSchema.optional() }),
  /** Owner: change what an invite allows; connected guests pick it up at once. */
  "invite.update": z.object({ id: z.string(), level: AccessLevelSchema }),
  /** Owner: end an invite and drop its guests. */
  "invite.revoke": z.object({ id: z.string() }),

  // --- Queue. Guests at "chat" may only touch their own items; "drive" and the owner may touch all. ---
  "queue.update": z.object({
    sessionId: SafeIdSchema,
    subagentId: SafeIdSchema.optional(),
    itemId: z.string(),
    text: z.string().optional(),
    mode: QueueModeSchema.optional(),
  }),
  "queue.remove": z.object({
    sessionId: SafeIdSchema,
    subagentId: SafeIdSchema.optional(),
    itemId: z.string(),
  }),
  /** Move an item to `index` (0 = next to run). */
  "queue.move": z.object({
    sessionId: SafeIdSchema,
    subagentId: SafeIdSchema.optional(),
    itemId: z.string(),
    index: z.number().int().nonnegative(),
  }),
  /** Unpause after a stop and run the next item if idle. */
  "queue.resume": z.object({
    sessionId: SafeIdSchema,
    subagentId: SafeIdSchema.optional(),
  }),
  "session.create": z.object({
    cwd: z.string().optional(),
    title: z.string().optional(),
  }),
  "session.list": z.object({
    query: z.string().optional(),
  }),
  "session.get": z.object({
    id: SafeIdSchema,
  }),
  "session.delete": z.object({
    id: SafeIdSchema,
  }),
  "session.resume": z.object({
    id: SafeIdSchema,
  }),
  "session.subscribe": z.object({
    id: SafeIdSchema,
  }),
  "session.unsubscribe": z.object({
    id: SafeIdSchema,
  }),
  "session.setCwd": z.object({
    sessionId: SafeIdSchema,
    cwd: z.string().nullable(),
  }),
  "chat.send": z.object({
    sessionId: SafeIdSchema,
    text: z.string(),
    mentions: z.array(MentionSchema).default([]),
    attachments: z.array(MediaAttachmentInputSchema).optional(),
    /** Files mentioned as `@label` in `text`. */
    files: z.array(FileRefSchema).optional(),
    /** Sections the user edited by hand since their last message (display paths). */
    editedFiles: z.array(z.string()).optional(),
    cwd: z.string().nullable().optional(),
    subagentId: SafeIdSchema.optional(),
    /**
     * Only matters while a turn is running (or the queue is non-empty/paused):
     * "queue" (default) waits its turn, "steer" joins the running turn.
     * When idle with an empty queue the message always runs straight away.
     */
    mode: QueueModeSchema.optional(),
  }),
  "chat.stop": z.object({
    sessionId: SafeIdSchema,
    subagentId: SafeIdSchema.optional(),
  }),
  "subagent.close": z.object({
    sessionId: SafeIdSchema,
    subagentId: SafeIdSchema,
  }),
  "section.pin": z.object({
    sessionId: SafeIdSchema,
    sectionPath: z.string(),
  }),
  "section.unpin": z.object({
    sessionId: SafeIdSchema,
    sectionPath: z.string(),
  }),
  "section.toggleCheckbox": z.object({
    sessionId: SafeIdSchema,
    sectionPath: z.string(),
    line: z.number().int().min(0),
    checked: z.boolean(),
  }),
  "action.runScript": z.object({
    sessionId: SafeIdSchema,
    scriptPath: z.string(),
    args: z.array(z.string()).optional(),
    inline: z.boolean().optional(),
    recordNote: z.boolean().optional(),
  }),
  "action.recordScriptNote": z.object({
    sessionId: SafeIdSchema,
    scriptPath: z.string(),
    args: z.array(z.string()).optional(),
    exitCode: z.number().int().nullable().optional(),
    stderr: z.string().nullable().optional(),
  }),
  "terminal.open": z.object({
    sessionId: SafeIdSchema,
    shellId: z.string().optional(),
    cwd: z.string().optional(),
  }),
  "terminal.input": z.object({
    terminalId: z.string(),
    data: z.string(),
  }),
  "terminal.resize": z.object({
    terminalId: z.string(),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  "terminal.close": z.object({
    terminalId: z.string(),
  }),
  "terminal.run": z.object({
    sessionId: SafeIdSchema,
    code: z.string(),
    shell: z.enum(["bash", "powershell"]).default("bash"),
    terminalId: z.string().optional(),
    cwd: z.string().optional(),
    title: z.string().optional(),
  }),
  "terminal.stop": z.object({
    terminalId: z.string(),
  }),
  "models.list": z.object({
    refresh: z.boolean().optional(),
  }),
  "providers.list": z.object({
    refresh: z.boolean().optional(),
  }),
  "providers.refresh": z.object({
    providerId: z.string(),
  }),
  "providers.install": z.object({
    providerId: z.string(),
  }),
  "providers.cancelInstall": z.object({
    providerId: z.string(),
  }),
  "providers.authenticate": z.object({
    providerId: z.string(),
    methodId: z.string(),
  }),
  "permission.respond": z.object({
    requestId: z.string(),
    /** Chosen option; null cancels the request (the agent treats it as denied). */
    optionId: z.string().nullable(),
  }),
  "macros.list": z.object({
    sessionId: SafeIdSchema.optional(),
    cwd: z.string().optional(),
  }),
  "skills.setEnabled": z.object({
    skillId: z.string(),
    enabled: z.boolean(),
    sessionId: SafeIdSchema.optional(),
    cwd: z.string().optional(),
  }),
  "git.status": z.object({
    cwd: z.string().nullable().optional(),
  }),
  "git.switch": z.object({
    cwd: z.string().nullable().optional(),
    branch: z.string(),
  }),
  "git.createBranch": z.object({
    cwd: z.string().nullable().optional(),
    branch: z.string(),
    base: z.string().nullable().optional(),
  }),
  "git.createWorktree": z.object({
    cwd: z.string().nullable().optional(),
    branch: z.string(),
    base: z.string().nullable().optional(),
    path: z.string().nullable().optional(),
  }),
  "git.removeWorktree": z.object({
    cwd: z.string().nullable().optional(),
    path: z.string(),
    force: z.boolean().optional(),
  }),
  "compaction.run": z.object({
    sessionId: SafeIdSchema,
    instructions: z.string().optional(),
  }),
  "browser.opened": z.object({
    sessionId: SafeIdSchema,
    browser: BrowserTabInfoSchema,
  }),
  "browser.stateChanged": z.object({
    sessionId: SafeIdSchema,
    browserId: z.string(),
    url: z.string().optional(),
    title: z.string().optional(),
    width: z.number().int().positive().nullable().optional(),
    height: z.number().int().positive().nullable().optional(),
    paused: z.boolean().optional(),
    userNavigated: z.boolean().optional(),
  }),
  "browser.closed": z.object({
    sessionId: SafeIdSchema,
    browserId: z.string(),
  }),
  "browser.commandResult": z.object({
    requestId: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().optional(),
  }),
  "tab.commandResult": z.object({
    requestId: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().optional(),
  }),
} as const;

export type RpcMethodName = keyof typeof RpcMethods;

export const AuthHelloResultSchema = z.object({
  principal: PrincipalSchema,
  protocolVersion: z.literal(1),
  /** The daemon host's name, for display. */
  host: z.string(),
});
export type AuthHelloResult = z.infer<typeof AuthHelloResultSchema>;

export const PairingCodeSchema = z.object({
  /** Shown as XXXX-XXXX; accepted with or without the dash, any case. */
  code: z.string(),
  expiresAt: z.string(),
  /** Addresses other devices could reach this daemon at, best first. */
  addresses: z.array(z.string()),
});
export type PairingCode = z.infer<typeof PairingCodeSchema>;

/** JSON-RPC error codes the access layer uses. */
export const RpcErrorCodes = {
  /** auth.hello missing, or token unknown/expired/revoked. The connection closes. */
  unauthenticated: -32001,
  /** Authenticated, but this principal may not call this method (or touch this session). */
  forbidden: -32003,
  /** Too many bad pairing codes; try again later. */
  rateLimited: -32029,
} as const;

// ---------------------------------------------------------------------------
// Daemon -> Client Streamed Events (JSON-RPC Notifications)
// ---------------------------------------------------------------------------

export const DaemonEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.updated"),
    session: SessionSummarySchema,
  }),
  z.object({
    type: z.literal("user.message"),
    sessionId: z.string(),
    message: UserMessageSchema,
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("turn.started"),
    sessionId: z.string(),
    turnId: z.string(),
    agent: z.string(),
    model: z.string(),
    startedAt: z.string().optional(),
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("turn.usage"),
    sessionId: z.string(),
    turnId: z.string(),
    tokensUsed: z.number(),
    usagePercent: z.number().optional(),
    usageLabel: z.string().optional(),
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("turn.finished"),
    sessionId: z.string(),
    turnId: z.string(),
    startedAt: z.string().optional(),
    finishedAt: z.string().optional(),
    durationMs: z.number().optional(),
    tokensUsed: z.number().optional(),
    usagePercent: z.number().optional(),
    usageLabel: z.string().optional(),
    cacheStats: CacheStatsSchema.optional(),
    usageLimits: z.array(UsageLimitSchema).optional(),
    stopped: z.boolean().optional(),
    error: z.string().optional(),
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("thinking.delta"),
    sessionId: z.string(),
    turnId: z.string(),
    delta: z.string(),
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("section.delta"),
    sessionId: z.string(),
    sectionId: z.string(),
    displayPath: z.string(),
    delta: z.string(),
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("section.updated"),
    sessionId: z.string(),
    section: ChatSectionSchema,
  }),
  z.object({
    type: z.literal("section.pinned"),
    sessionId: z.string(),
    sectionPath: z.string(),
    pinned: z.boolean(),
  }),
  z.object({
    type: z.literal("tool.started"),
    sessionId: z.string(),
    tool: ToolRunInfoSchema,
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("tool.output"),
    sessionId: z.string(),
    toolId: z.string(),
    chunk: z.string(),
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("tool.backgrounded"),
    sessionId: z.string(),
    toolId: z.string(),
    logPath: z.string(),
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("tool.finished"),
    sessionId: z.string(),
    tool: ToolRunInfoSchema,
    subagentId: z.string().optional(),
  }),
  z.object({
    type: z.literal("subagent.spawned"),
    sessionId: z.string(),
    subagentId: z.string(),
    title: z.string().optional(),
    model: z.string(),
    displayName: z.string().optional(),
    effort: ReasoningLevelSchema.optional(),
    prompt: z.string(),
  }),
  z.object({
    type: z.literal("subagent.finished"),
    sessionId: z.string(),
    subagentId: z.string(),
    summary: z.string(),
    stopped: z.boolean().optional(),
    closedByUser: z.boolean().optional(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal("terminal.data"),
    sessionId: z.string(),
    terminalId: z.string(),
    data: z.string(),
  }),
  z.object({
    type: z.literal("terminal.exit"),
    sessionId: z.string(),
    terminalId: z.string(),
    exitCode: z.number().nullable(),
    runId: z.string().optional(),
  }),
  z.object({
    type: z.literal("compaction.started"),
    sessionId: z.string(),
  }),
  z.object({
    type: z.literal("compaction.finished"),
    sessionId: z.string(),
    compactedEntries: z.number(),
    summaryPreview: z.string(),
  }),
  z.object({
    type: z.literal("note.injected"),
    sessionId: z.string(),
    note: z.string(),
  }),
  z.object({
    type: z.literal("browser.command"),
    requestId: z.string(),
    sessionId: z.string(),
    subagentId: z.string().optional(),
    action: z.enum(["new", "page", "exec", "move", "input", "capture", "resize", "logs"]),
    tabId: z.string().optional(),
    params: z.record(z.string(), z.unknown()).default({}),
  }),
  z.object({
    type: z.literal("browser.updated"),
    sessionId: z.string(),
    browser: BrowserTabInfoSchema,
  }),
  z.object({
    type: z.literal("browser.closed"),
    sessionId: z.string(),
    browserId: z.string(),
    tabId: z.string(),
  }),
  z.object({
    type: z.literal("provider.updated"),
    provider: ProviderInfoSchema,
  }),
  z.object({
    type: z.literal("models.updated"),
    models: z.array(ModelInfoSchema),
  }),
  z.object({
    type: z.literal("permission.requested"),
    sessionId: z.string(),
    request: PermissionRequestSchema,
  }),
  z.object({
    type: z.literal("permission.resolved"),
    sessionId: z.string(),
    requestId: z.string(),
    optionId: z.string().nullable(),
  }),
  z.object({
    type: z.literal("tab.command"),
    requestId: z.string(),
    sessionId: z.string(),
    action: z.enum(["list", "focus", "close", "open"]),
    tabId: z.string().optional(),
    /** For `open`: the absolute path of a markdown file. */
    path: z.string().optional(),
  }),
  z.object({
    type: z.literal("queue.updated"),
    sessionId: z.string(),
    queue: QueueStateSchema,
  }),
  /** Owner only. */
  z.object({
    type: z.literal("devices.updated"),
    devices: z.array(DeviceInfoSchema),
  }),
  /** Owner only: a device redeemed the code that was showing. */
  z.object({
    type: z.literal("pair.completed"),
    device: DeviceInfoSchema,
  }),
  /** Owner only. */
  z.object({
    type: z.literal("invites.updated"),
    invites: z.array(InviteInfoSchema),
  }),
  /** Sent to a connection just before the daemon closes it for lost access. */
  z.object({
    type: z.literal("access.revoked"),
    reason: z.enum(["device_revoked", "invite_revoked", "invite_expired"]),
  }),
  /** Sent to a guest whose invite level changed. */
  z.object({
    type: z.literal("access.changed"),
    principal: PrincipalSchema,
  }),
]);
export type DaemonEvent = z.infer<typeof DaemonEventSchema>;

export const RpcNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.literal("event"),
  params: DaemonEventSchema,
});
export type RpcNotification = z.infer<typeof RpcNotificationSchema>;
