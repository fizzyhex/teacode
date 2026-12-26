import { z } from "zod";
import { PEER_SESSION_ID_RE, SAFE_ID_RE } from "./session-ref.ts";
import { APP_ICON_FORMS, APP_ICON_VARIANTS } from "./app-icon.ts";
import { AskAnswersSchema, AskInfoSchema, AskNotesSchema, ASK_LIMITS } from "./asks.ts";
import { TipInfoSchema } from "./tips.ts";

export * from "./session-ref.ts";
export * from "./asks.ts";
export * from "./tips.ts";

// ---------------------------------------------------------------------------
// Protocol version and daemon capabilities
// ---------------------------------------------------------------------------

/**
 * The RPC protocol this package describes. 2 added teacode Mesh: daemon
 * capabilities and identity in `auth.hello`, `ClientKind` "daemon", peers,
 * federated sessions, `model.stream` and MCP. Version 1 clients keep
 * working: everything new is additive and optional for them.
 */
export const PROTOCOL_VERSION = 2;

/**
 * Optional feature sets a daemon advertises in `auth.hello` and `/health`.
 *  - mesh:         peers.*, peer.*, auth.peerLink, federated (`@<deviceId>/<id>`) session ids
 *  - mcp:          mcp.* methods and the `mcp.updated` event
 *  - model-stream: model.stream / model.stream.cancel and the `model.chunk` event
 */
export const DaemonCapabilitySchema = z.enum(["mesh", "mcp", "model-stream"]);
export type DaemonCapability = z.infer<typeof DaemonCapabilitySchema>;

/** A daemon's stable device id (persisted in `<TEACODE_HOME>/device.json`). Same rules as SafeId. */
export const DeviceIdSchema = z.string().regex(SAFE_ID_RE, "Invalid device id");

/** Which teacode device something belongs to (a session, a model, an MCP server). */
export const DeviceRefSchema = z.object({
  id: DeviceIdSchema,
  /** Display name, e.g. the host name ("coi-sim"). */
  name: z.string(),
});
export type DeviceRef = z.infer<typeof DeviceRefSchema>;

/** `process.platform` of a daemon host ("win32", "linux", "darwin", ...). */
export const DeviceOsSchema = z.string();

/**
 * Who a daemon is: served at `GET /health` (main listener, and the tailnet
 * `serve` listener while served) and returned in `auth.hello` / `auth.peerLink`.
 */
export const DaemonIdentitySchema = z.object({
  teacode: z.literal(true),
  /** Daemon package version, e.g. "0.1.0". */
  version: z.string(),
  /** PROTOCOL_VERSION it speaks. */
  protocol: z.number().int().positive(),
  deviceId: DeviceIdSchema,
  deviceName: z.string(),
  os: DeviceOsSchema,
  /** `process.arch`, e.g. "x64", "arm64". */
  arch: z.string().optional(),
  capabilities: z.array(DaemonCapabilitySchema).default([]),
});
export type DaemonIdentity = z.infer<typeof DaemonIdentitySchema>;

/** `GET /health`: the legacy fields plus the identity block. Older daemons send only `{ ok, service }`. */
export const HealthResponseSchema = DaemonIdentitySchema.partial().extend({
  ok: z.literal(true),
  service: z.literal("teacode-daemon"),
  /** The git commit the daemon was built from, when the build stamped it. */
  commit: z.string().optional(),
});
export type HealthResponse = z.infer<typeof HealthResponseSchema>;

// ---------------------------------------------------------------------------
// Core Domain Types
// ---------------------------------------------------------------------------

export const ReasoningLevelSchema = z.enum(["none", "low", "medium", "high", "xhigh"]);
export type ReasoningLevel = z.infer<typeof ReasoningLevelSchema>;

/**
 * How strongly each of a model's adapters applies, by adapter name (`ModelAdapter.name`):
 * 0 is off, 1 the adapter's full strength. An adapter left out is off.
 */
export const AdapterScalesSchema = z.record(z.string().min(1).max(200), z.number().min(0).max(1));
export type AdapterScales = z.infer<typeof AdapterScalesSchema>;

/** A session's adapter strengths for each model it set any for, by `provider/id`. */
export const SessionAdaptersSchema = z.record(z.string(), AdapterScalesSchema);
export type SessionAdapters = z.infer<typeof SessionAdaptersSchema>;

/** A LoRA adapter a model's server has loaded and scales per request (`GET /lora-adapters`). */
export const ModelAdapterSchema = z.object({
  /** What scales are kept under: the adapter file's name, without its extension. */
  name: z.string(),
  /** What people see. */
  label: z.string(),
});
export type ModelAdapter = z.infer<typeof ModelAdapterSchema>;

/** A model server teacode starts itself (`OpenAICompatEndpoint.launch`), while it isn't up. */
export const ModelServerStateSchema = z.enum(["stopped", "waiting", "starting"]);
export type ModelServerState = z.infer<typeof ModelServerStateSchema>;

export const AgentRoleSchema = z.enum(["default", "researcher", "licensing"]);
export type AgentRole = z.infer<typeof AgentRoleSchema>;

export const LicensingPreferenceSchema = z.object({
  provider: z.string().optional(),
  model: z.string(),
  reasoning: ReasoningLevelSchema.optional(),
});
export type LicensingPreference = z.infer<typeof LicensingPreferenceSchema>;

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

/** One of an account's usage limits: how much of it is used and when it starts over. */
export const UsageWindowSchema = z.object({
  id: z.string(),
  /** "5-hour", "Weekly", "Weekly · Opus". */
  label: z.string(),
  /** The models it covers, when a provider has separate limits for several sets. */
  group: z.string().optional(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().optional(),
});
export type UsageWindow = z.infer<typeof UsageWindowSchema>;

/** A provider account's usage (`usage.list`), for the owner's clients only. */
export const ProviderUsageSchema = z.object({
  providerId: z.string(),
  plan: z.string().optional(),
  windows: z.array(UsageWindowSchema),
  /** Other things the provider says about the account, e.g. credits left. */
  facts: z.array(z.object({ label: z.string(), value: z.string() })),
  /** Resets the user can spend to clear their limits early; absent when the provider reports none. */
  resets: z
    .object({
      available: z.number().int().min(0),
      /** The ones it gave details for, soonest to expire first; may be fewer than `available`. */
      credits: z.array(
        z.object({
          id: z.string(),
          title: z.string().optional(),
          description: z.string().optional(),
          expiresAt: z.string().optional(),
        }),
      ),
    })
    .optional(),
  checkedAt: z.string(),
});
export type ProviderUsage = z.infer<typeof ProviderUsageSchema>;

/** A picture from a session, for looking back (`reflection.*`). The file was there when the daemon answered. */
export const ReflectionPictureSchema = z.object({
  /** Absolute, on the daemon's machine. */
  path: z.string(),
  at: z.string(),
  /** "posted": sent by the user or shown in a reply; "read": an agent looked at it; "made": a capture an agent took. */
  source: z.enum(["posted", "read", "made"]),
  sessionId: z.string(),
  sessionTitle: z.string(),
});
export type ReflectionPicture = z.infer<typeof ReflectionPictureSchema>;

/** A commit one of the session's own commands made. */
export const ReflectionCommitSchema = z.object({
  hash: z.string(),
  subject: z.string(),
  at: z.string(),
  /** Lines; absent for merges, or when git couldn't say. */
  additions: z.number().int().min(0).optional(),
  deletions: z.number().int().min(0).optional(),
});
export type ReflectionCommit = z.infer<typeof ReflectionCommitSchema>;

/** What a session came to, for the timeline under a new session (`reflection.timeline`). */
export const ReflectionSessionSchema = z.object({
  id: z.string(),
  title: z.string(),
  cwd: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The main conversation's turns, added up (its subagents work alongside them). */
  activeMs: z.number().min(0),
  /** Messages people sent in the main conversation. */
  prompts: z.number().int().min(0),
  /**
   * Subagents' included. `input` is what was read fresh, without `cacheRead`.
   * Absent when none were recorded; `partial` when some replies' weren't, so
   * the session used at least this much.
   */
  tokens: z
    .object({ input: z.number().min(0), output: z.number().min(0), cacheRead: z.number().min(0), partial: z.boolean().optional() })
    .optional(),
  /** Who replied, in order of appearance. */
  agents: z.array(z.object({ label: z.string(), provider: z.string() })),
  /** Newest first. */
  commits: z.array(ReflectionCommitSchema),
  /** Newest first. */
  pictures: z.array(ReflectionPictureSchema).max(6),
});
export type ReflectionSession = z.infer<typeof ReflectionSessionSchema>;

export const ReflectionTimelineSchema = z.object({
  sessions: z.array(ReflectionSessionSchema),
  /** Ask with this as `before` for the next page; absent at the end. */
  nextBefore: z.string().optional(),
});
export type ReflectionTimeline = z.infer<typeof ReflectionTimelineSchema>;

export const UsageResetOutcomeSchema = z.enum(["reset", "nothingToReset", "noCredit", "alreadyRedeemed"]);
export type UsageResetOutcome = z.infer<typeof UsageResetOutcomeSchema>;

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
  /** A model on a linked device (see `ModelInfo.device` and `runsOn`). */
  "remote",
]);
export type ModelTransport = z.infer<typeof ModelTransportSchema>;

/**
 * Where a model's work happens:
 *  - local:          everything on this daemon (the default when absent).
 *  - remote-stream:  an API model on a linked device; only its output streams
 *                    through the peer (`model.stream`). Tools and files stay here.
 *  - remote-session: a vendor agent on a linked device; choosing it opens a
 *                    session on that device (`session.create { device }`), and it
 *                    works on that device's files. Shown as "runs on <device>".
 */
export const ModelRunsOnSchema = z.enum(["local", "remote-stream", "remote-session"]);
export type ModelRunsOn = z.infer<typeof ModelRunsOnSchema>;

/** A per-model behaviour setting (`models.setBehavior`). */
export const ModelBehaviorKeySchema = z.enum(["stock", "prose"]);
export type ModelBehaviorKey = z.infer<typeof ModelBehaviorKeySchema>;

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
  /**
   * What to call the model's source where the provider id has no name of its own:
   * an OpenAI-compatible server's ("Ollama", or the name the owner gave an endpoint).
   * Absent: clients name the provider from its id.
   */
  providerLabel: z.string().optional(),
  /**
   * The linked device the model lives on; absent for this daemon's own models.
   * Remote rows use `provider = "remote:<deviceId>:<peerProvider>"` and transport "remote".
   */
  device: DeviceRefSchema.optional(),
  /** Absent means "local". */
  runsOn: ModelRunsOnSchema.optional(),
  /**
   * The owner's name for this model (`models.setNickname`), shown instead of
   * `displayName` in mention pills and message headers; `@<nickname>` resolves
   * to it. Kept by the daemon serving this list (for a linked device's model too).
   */
  nickname: z.string().optional(),
  /**
   * Stock mode is on (`models.setBehavior`): a vendor agent keeps its own
   * system prompt and tools, and teacode appends only what it has no
   * equivalent for. On by default for models that offer it (the daemon sets
   * it unless the owner turned it off). Absent: off.
   */
  stock: z.boolean().optional(),
  /** Optional prose is on (`models.setBehavior`): teacode's prose guidance is appended to its prompt. Absent: off. */
  prose: z.boolean().optional(),
  /** The behaviour settings this model offers (stock mode only for vendor agents). Absent: none. */
  behaviors: z.array(ModelBehaviorKeySchema).optional(),
  /**
   * The owner's default model (`models.setDefault`): a message that names no
   * model, in a session that has none yet, goes to it. Set by the daemon
   * serving this list (a linked device's own default doesn't carry over).
   * Absent: not the default.
   */
  isDefault: z.boolean().optional(),
  /** Adapters its server applies per request; a session sets their strength (`session.setAdapters`). Absent: none. */
  adapters: z.array(ModelAdapterSchema).optional(),
  /**
   * Its server isn't up: "stopped" (teacode starts it when the model is used), "waiting" (for a
   * turn on the model that has the machine now) or "starting". Absent: up, or not teacode's to start.
   */
  serverState: ModelServerStateSchema.optional(),
});
export type ModelInfo = z.infer<typeof ModelInfoSchema>;

/** Longest nickname a model can be given. */
export const MODEL_NICKNAME_MAX = 40;

/**
 * A slash command or skill a vendor agent offers (Claude Code's `commands`,
 * ACP's `available_commands_update`). Typed as `/name args` in its sessions.
 */
export const AgentCommandSchema = z.object({
  name: z.string(),
  description: z.string().default(""),
  /** e.g. "[file]". */
  argumentHint: z.string().optional(),
});
export type AgentCommand = z.infer<typeof AgentCommandSchema>;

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
  /** Auto review escalated this to you: the reviewer's reason, one line. */
  reviewReason: z.string().optional(),
  /** Who escalated it, e.g. "Strata reviewer", "Claude Code's classifier". */
  reviewer: z.string().optional(),
  /**
   * Who may answer besides the owner (an Author id, e.g. `discord:<userId>`):
   * Discord-proxy cards are the prompter's to answer. Absent: whoever may drive the session.
   */
  respondent: z.object({ id: z.string(), name: z.string() }).optional(),
});
export type PermissionRequest =z.infer<typeof PermissionRequestSchema>;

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
  /** Of `outputTokens`, how many were reasoning, when the provider says (OpenAI `reasoning_tokens`, Anthropic `thinking_tokens`). */
  reasoningTokens: z.number().optional(),
  /**
   * Codex: these are all of a turn's model calls added up, not the last one's
   * size. Codex turns recorded without it hold only their last call.
   */
  wholeTurn: z.boolean().optional(),
});
export type CacheStats = z.infer<typeof CacheStatsSchema>;

/**
 * The agent that wrote a section, stored with it (sections written before
 * this was kept have none; clients guess for those).
 */
export const SectionAuthorSchema = z.object({
  /** Agent alias, e.g. "ClaudeCode". */
  agent: z.string(),
  provider: z.string(),
  /** Model id within the provider. */
  model: z.string(),
  /** What clients show, e.g. "Claude Code". */
  label: z.string(),
  /** Absent for models without reasoning levels. */
  effort: ReasoningLevelSchema.optional(),
});
export type SectionAuthor = z.infer<typeof SectionAuthorSchema>;

export const ChatSectionSchema = z.object({
  id: z.string(), // e.g. "response-00001"
  /** Absolute path on disk; empty for a reply kept only in the log (see step-replies.ts). */
  path: z.string(),
  displayPath: z.string(), // e.g. "~/.chat/<id>/response-00001.md"; empty with path
  content: z.string(),
  pinned: z.boolean(),
  agentId: z.string().optional(),
  /** Who wrote it; absent for sections from before authorship was stored. */
  author: SectionAuthorSchema.optional(),
  subagentId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Still being written: `content` is what there is so far (`session.get` with `openReplies` only). */
  streaming: z.boolean().optional(),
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

/**
 * How much an agent does on its own, from most to least:
 *  - "unrestricted" (default): no gating, no sandbox; nothing is reviewed.
 *  - "auto": Auto review. The agent's own reviewer at its provider's default
 *    level (Claude Code's auto-mode classifier, Codex's auto-review), or
 *    teacode's reviewer for agents without one; either decides allow / deny
 *    (the reason goes to the agent) / ask the user.
 *  - "manual": Manual approvals. Every gated action waits for the user
 *    (teacode's own loop too; read-only commands skip the card).
 */
export const ApprovalModeSchema = z.enum(["unrestricted", "auto", "manual"]);
export type ApprovalMode = z.infer<typeof ApprovalModeSchema>;

/** A model chosen as a reviewer: `provider` and `id` as in ModelInfo. */
export const ReviewerModelSchema = z.object({ provider: z.string(), id: z.string() });
export type ReviewerModel = z.infer<typeof ReviewerModelSchema>;

/** Who reviews in Auto review, and with which model and rules. */
export const ReviewerConfigSchema = z.object({
  /**
   * "own": the agent's own reviewer (Claude Code's classifier, Codex
   * auto-review), teacode's reviewer for agents without one. "teacode":
   * teacode's reviewer for every action (the agent's own is turned off).
   */
  engine: z.enum(["own", "teacode"]),
  /**
   * The judge model. Absent: the provider's default (Claude's Sonnet
   * classifier, Codex's guardian), or the session's own model for teacode's
   * reviewer. With engine "own" on Claude Code, any model teacode knows is
   * served to Claude's classifier (CLAUDE_CODE_AUTO_MODE_MODEL).
   */
  model: ReviewerModelSchema.optional(),
  /** teacode's reviewer's rules: its own compact set, or Claude Code's (`claude auto-mode config`). */
  rules: z.enum(["teacode", "claude-code"]).optional(),
});
export type ReviewerConfig = z.infer<typeof ReviewerConfigSchema>;

/** The owner's approval settings (Settings -> Approvals). Agent ids: a provider id ("claude-code", "codex", an ACP agent) or "teacode" (teacode's own loop). */
export const ApprovalsConfigSchema = z.object({
  /** The default for every agent. */
  mode: ApprovalModeSchema,
  /** Per agent, over the default. */
  agentModes: z.record(z.string(), ApprovalModeSchema),
  reviewer: ReviewerConfigSchema,
  agentReviewers: z.record(z.string(), ReviewerConfigSchema),
  /** PIDs or image names reviewers are told teacode depends on, besides the daemon and its model servers. */
  protectedProcesses: z.array(z.string()),
});
export type ApprovalsConfig = z.infer<typeof ApprovalsConfigSchema>;

/**
 * Claude Code's own classifier requests (the ones a non-Claude model answers
 * through teacode's gateway) end on a date Claude Code announces
 * (`auto_mode_check_ends`); after it Anthropic's server-side check decides,
 * and that needs a Claude model. The daemon owns the date: clients show the
 * label, grey the non-Claude models once `ended`, and show `note` on tap/hover.
 */
export const ClassifierCutoffSchema = z.object({
  /** ISO date, e.g. "2027-01-15". */
  date: z.string(),
  /** For display, e.g. "15 Jan 2027". */
  label: z.string(),
  /** The date has passed on the daemon's clock. */
  ended: z.boolean(),
  /** Claude Code's classifier runs on a non-Claude model here (the saved choice, resolved to this agent or session). */
  inUse: z.boolean(),
  /** The technical note: why it ends, and what happens instead. */
  note: z.string(),
});
export type ClassifierCutoff = z.infer<typeof ClassifierCutoffSchema>;

/** One agent's row in Settings -> Approvals. */
export const ApprovalAgentInfoSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** Its own reviewer, e.g. "Claude Code's classifier"; absent: teacode's reviewer stands in. */
  ownReviewer: z.string().optional(),
  /** Its own reviewer can't take a model (Codex's guardian): model choices are greyed out, and this says why. */
  modelNote: z.string().optional(),
  /** Why its own reviewer can't run as set up (e.g. Claude Code too old for auto mode, or its classifier model's end date passed); teacode's stands in. */
  note: z.string().optional(),
  /** Claude Code only: when its classifier stops working on non-Claude models. */
  classifierCutoff: ClassifierCutoffSchema.optional(),
});
export type ApprovalAgentInfo = z.infer<typeof ApprovalAgentInfoSchema>;

/** A session's approvals: its overrides and what applies. */
export const SessionApprovalsSchema = z.object({
  sessionId: z.string(),
  /** The agent the session runs (see ApprovalsConfig). */
  agentId: z.string(),
  /** Set for this session only (global default -> agent -> session). */
  mode: ApprovalModeSchema.optional(),
  reviewer: ReviewerConfigSchema.optional(),
  /** What applies from the next tool call. */
  effectiveMode: ApprovalModeSchema,
  /** "Claude Code's classifier", "Strata reviewer"... */
  reviewerLabel: z.string(),
  /** Why the agent's own reviewer isn't the one used, e.g. a model Claude's auto mode refuses. */
  reviewerNote: z.string().optional(),
  /** Claude Code sessions: when its classifier stops working on non-Claude models. */
  classifierCutoff: ClassifierCutoffSchema.optional(),
});
export type SessionApprovals = z.infer<typeof SessionApprovalsSchema>;

/** `approvals.get`, `approvals.set` and `approvals.configure` results. */
export const ApprovalsInfoSchema = z.object({
  /** The default mode is not "unrestricted" (the old `approvals.set` result). */
  enabled: z.boolean(),
  config: ApprovalsConfigSchema,
  agents: z.array(ApprovalAgentInfoSchema),
  session: SessionApprovalsSchema.optional(),
});
export type ApprovalsInfo = z.infer<typeof ApprovalsInfoSchema>;

/**
 * How a tool call was reviewed before it ran (Auto review or Manual
 * approvals). Absent when nothing reviewed it (Unrestricted).
 */
export const ToolReviewSchema = z.object({
  /** "teacode" (teacode's reviewer), "user" (a card), or the agent's own: "claude-code", "codex". */
  by: z.string(),
  /** The reviewer model's label, e.g. "Strata" or "Haiku 5.5". */
  model: z.string().optional(),
  decision: z.enum(["allow", "deny", "ask"]),
  /** Why, one short line (denials and escalations). */
  reason: z.string().optional(),
  /** How long the review took. */
  ms: z.number().optional(),
  /** Answered from the session's cache of earlier verdicts. */
  cached: z.boolean().optional(),
  /** Allowed without a model call: a read-only command or an edit inside the working folder. */
  fastPath: z.string().optional(),
});
export type ToolReview = z.infer<typeof ToolReviewSchema>;

/**
 * How a sandboxed session's site was approved: on the default list, returned by a
 * `tc web_search` this turn ("Open sites from web results without asking"), or by a person.
 */
export const SiteViaSchema = z.enum(["default", "search", "person"]);
export type SiteVia = z.infer<typeof SiteViaSchema>;

/** A site a tool card names: shown as a favicon chip (`GET /favicon/<host>`). */
export const ToolSiteSchema = z.object({
  host: z.string(),
  /** Sandboxed sessions only: how it was approved. */
  via: SiteViaSchema.optional(),
  /** With `via: "person"`: who approved it (a Discord display name, or "the owner"). Absent: not known. */
  by: z.string().max(64).optional(),
});
export type ToolSite = z.infer<typeof ToolSiteSchema>;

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
  /** `session.get` with `previews`: `diff` holds only the start of a diff this many lines long. */
  diffLines: z.number().optional(),
  /** `session.get` with `previews`: `diff` is not all of it (later lines, or the ends of long ones, are left out). */
  diffCut: z.boolean().optional(),
  /** `session.get` with `previews`: `command` holds only the start (`tool.command` has all of it). */
  commandCut: z.boolean().optional(),
  addedLines: z.number().optional(),
  removedLines: z.number().optional(),
  lineRange: z.string().optional(),
  detail: z.string().optional(),
  exitCode: z.number().nullable().optional(),
  /**
   * The end of a finished command's output (ANSI codes removed, a few KB at
   * most), kept so a reloaded or newly opened session still shows it. Live
   * output arrives as `tool.output` events.
   */
  output: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  /** How it was reviewed before it ran (see ToolReviewSchema); absent in Unrestricted. */
  review: ToolReviewSchema.optional(),
  /**
   * A `tc memory` save or delete the owner can undo from its row (`memory.undo`).
   * `undone`: it was, and the row says so.
   */
  memoryUndo: z.object({ id: z.string(), undone: z.boolean().optional() }).optional(),
  /**
   * While it runs (status "running"), the user can move it to the background
   * (`tool.background`): its agent's call returns at once and the agent is
   * told when it ends. Absent on tools no request can move (a Codex or ACP
   * agent's own commands, a teacode shell started in the background).
   */
  canBackground: z.boolean().optional(),
  /**
   * The sites a web_search returned, or a web_fetch or browser call opened, in
   * every session (favicon chips beside the card). In a sandboxed session each
   * also says how it was approved.
   */
  sites: z.array(ToolSiteSchema).max(64).optional(),
});
export type ToolRunInfo = z.infer<typeof ToolRunInfoSchema>;

export const SessionAgentKindSchema = z.enum(["main", "subagent", "terminal"]);
export type SessionAgentKind = z.infer<typeof SessionAgentKindSchema>;

export const SessionAgentSummarySchema = z.object({
  id: z.string().optional(),
  kind: SessionAgentKindSchema,
  /** Provider id (e.g. "claude-code", "anthropic", "openai", "gemini"). Omitted for terminals. */
  provider: z.string().optional(),
  /** Human-readable model or tab label for tooltips (e.g. "Opus 4.5", "Terminal"). */
  label: z.string(),
  /** Whether this agent or terminal is actively working right now. */
  working: z.boolean(),
});
export type SessionAgentSummary = z.infer<typeof SessionAgentSummarySchema>;

export const SessionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  /**
   * The session's working folder as set: a path, or `~` when the user chose the home folder.
   * Unset on a session that has none yet (see `pendingCwd`) and on sessions from before folders
   * were lazy, which work in the home folder.
   */
  cwd: z.string().optional(),
  /**
   * A new session's default folder, shown as `~/teacode/<name>` (on the device that owns the
   * session). It is made, and becomes `cwd`, when the first message is sent; `session.setCwd`
   * (null picks `~`) or a chosen folder takes it away. Absent once decided.
   */
  pendingCwd: z.string().optional(),
  /** `cwd` is the default folder teacode made for this session (not one the user picked): a new session shouldn't inherit it. */
  cwdAuto: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  pinnedSections: z.array(z.string()),
  activeAgents: z.array(MentionSchema),
  delegateUnlocked: z.boolean(),
  runningTools: z.number(),
  runningSubagents: z.number(),
  activeTurn: z.boolean().optional(),
  cacheStats: CacheStatsSchema.optional(),
  /** Compact per-agent/terminal summary for session-list status icons. */
  agents: z.array(SessionAgentSummarySchema).optional(),
  /** Pending approval prompts waiting on the user in this session. */
  pendingApprovals: z.number().optional(),
  /** The approval mode that applies to this session's agent (owner's view; absent: unrestricted). */
  approvalMode: ApprovalModeSchema.optional(),
  /** Agents' questions (`tc ask`) waiting on the user in this session. */
  pendingAsks: z.number().optional(),
  /** Queued scheduled messages waiting to send in this session. */
  scheduledCount: z.number().optional(),
  /** Whether the latest turn or subagent in this session ended in an error. */
  hasError: z.boolean().optional(),
  /** Whether this session currently has an active guest invite / shared link. */
  shared: z.boolean().optional(),
  /**
   * The linked device the session lives on; absent for this daemon's own.
   * Peer sessions carry namespaced ids (`@<deviceId>/<id>`, see session-ref.ts).
   */
  device: DeviceRefSchema.optional(),
  /** Peer sessions only: the peer is unreachable right now (the summary is from the last time it was). */
  offline: z.boolean().optional(),
  /** The session runs sandboxed (its agents' shell commands run in srt). Read-only: absent means unsandboxed. */
  sandboxed: z.boolean().optional(),
  /** The adapters turned on in this session (`session.setAdapters`). Absent: none. */
  adapters: SessionAdaptersSchema.optional(),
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
 *  - chat:  view, plus send, steer and schedule messages (and edit their own while unread or scheduled).
 *  - drive: chat, plus stop turns, answer approval prompts and manage everyone's messages.
 */
export const AccessLevelSchema = z.enum(["view", "chat", "drive"]);
export type AccessLevel = z.infer<typeof AccessLevelSchema>;

/** "daemon": another teacode daemon linked as a peer (teacode Mesh). */
export const ClientKindSchema = z.enum(["desktop", "browser", "phone", "cli", "daemon"]);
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
  /** Where it was written, when not in a teacode client (Discord authors' ids are `discord:<userId>`, or "owner"). */
  via: z.literal("discord").optional(),
  /** The Discord user id, with `via: "discord"`. */
  discordId: z.string().optional(),
  /** Their Discord avatar, with `via: "discord"`. */
  avatarUrl: z.string().optional(),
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
// Sending, steering and scheduled messages
// ---------------------------------------------------------------------------
//
// A plain send while the agent is busy is a *steer*: it lands in the transcript
// at once, unread, and the agent reads it at its next step (or at once with
// message.sendNow). A *scheduled* message waits outside the transcript until
// its trigger fires, then is sent like a plain send. A message sent *without
// follow-up* (`noFollowUp`) never starts a turn or steers one: it waits unread
// and the agent gets it at the start of its next turn (or, where the agent can
// take it without replying, at the end of the current one).

/**
 * unread: in the transcript, not yet seen by the agent.
 * queued: handed to the agent mid-turn, which takes it in at its next step
 *         (Claude Code queues a steer until then). It can no longer be edited
 *         or taken back; it becomes read once the agent takes it in.
 * read:   delivered into the agent's context (see `readAt`).
 * Messages that started a turn are read when sent.
 */
export const DeliveryStateSchema = z.enum(["unread", "queued", "read"]);
export type DeliveryState = z.infer<typeof DeliveryStateSchema>;

/**
 * turnEnd:    when the current turn (and any turnEnd message ahead of it) finishes. Order matters.
 * delay:      `minutes` after it was scheduled.
 * at:         at an ISO date-time.
 * usageReset: when the target agent's exhausted usage limit resets. `agent` is the mention
 *             alias (e.g. "Claude"); omitted = the session's active agent.
 */
export const ScheduleTriggerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("turnEnd") }),
  z.object({ kind: z.literal("delay"), minutes: z.number().int().positive().max(60 * 24 * 30) }),
  z.object({ kind: z.literal("at"), at: z.string() }),
  z.object({ kind: z.literal("usageReset"), agent: z.string().optional() }),
]);
export type ScheduleTrigger = z.infer<typeof ScheduleTriggerSchema>;

export const ScheduledMessageSchema = z.object({
  id: z.string(),
  text: z.string(),
  author: AuthorSchema,
  createdAt: z.string(),
  trigger: ScheduleTriggerSchema,
  /** When it will fire, if known (delay/at, or usageReset once the reset time is known). */
  fireAt: z.string().optional(),
  /**
   * waiting: will fire on its trigger.
   * missed:  a time-based trigger passed while the daemon was off; held until sent or rescheduled.
   */
  state: z.enum(["waiting", "missed"]).default("waiting"),
  attachmentCount: z.number().int().nonnegative().default(0),
  fileCount: z.number().int().nonnegative().default(0),
});
export type ScheduledMessage = z.infer<typeof ScheduledMessageSchema>;

export const ScheduleStateSchema = z.object({
  subagentId: z.string().optional(),
  /** turnEnd items first in run order, then the rest by fireAt. */
  items: z.array(ScheduledMessageSchema),
  /** Set when a turn was stopped: turnEnd items don't fire until resumed or a new message is sent. */
  paused: z.boolean().default(false),
});
export type ScheduleState = z.infer<typeof ScheduleStateSchema>;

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
  /** Absent on messages that started a turn (and older messages): read. */
  delivery: DeliveryStateSchema.optional(),
  /** When the agent read it, for messages that were unread at first. */
  readAt: z.string().optional(),
  /** It arrived as a steer into a running turn rather than starting one. */
  steered: z.boolean().optional(),
  /** Sent without follow-up: a note for the agent's next turn that never starts one. */
  noFollowUp: z.boolean().optional(),
  /** Devices its text names (`@device:"<id>"`), once each, in order. */
  devices: z.array(z.string()).optional(),
});
export type UserMessage = z.infer<typeof UserMessageSchema>;

/**
 * What a local server (llama.cpp `timings`, Ollama's final chunk) said about one call.
 * Speeds in tokens per second, times in milliseconds.
 */
export const ServerTimingsSchema = z.object({
  promptTokens: z.number().optional(),
  promptMs: z.number().optional(),
  promptPerSecond: z.number().optional(),
  predictedTokens: z.number().optional(),
  predictedMs: z.number().optional(),
  predictedPerSecond: z.number().optional(),
  /** Speculative decoding: tokens drafted, and how many of them the model kept. */
  draftTokens: z.number().optional(),
  draftAccepted: z.number().optional(),
});
export type ServerTimings = z.infer<typeof ServerTimingsSchema>;

/**
 * How one turn ran, for the model profile's Performance section. Token counts
 * are sums over the turn's model calls (steps); speeds are over the steps that
 * measured one. Absent fields were not measured.
 */
export const TurnPerfSchema = z.object({
  /** Model calls in the turn. */
  steps: z.number(),
  toolCalls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheWriteTokens: z.number(),
  /** Set on Codex turns whose tokens are all counted; older ones hold only the last call's (see CacheStatsSchema). */
  wholeTurn: z.boolean().optional(),
  /** Prompt size of the turn's last call (input + cache read + cache write). */
  promptTokens: z.number().optional(),
  /** Output tokens per second while generating: the server's figure, else measured first to last token. */
  decodeTps: z.number().optional(),
  /** "server": reported by the server; "client": measured by teacode from the stream. */
  decodeSource: z.enum(["server", "client"]).optional(),
  /** Request sent to first streamed token, first call of the turn. */
  ttftMs: z.number().optional(),
  /** Prompt tokens per second, as the server reported it. */
  prefillTps: z.number().optional(),
  draftTokens: z.number().optional(),
  draftAccepted: z.number().optional(),
  /** What the provider's price list makes the turn cost, in US dollars (priced cloud models only). */
  costUsd: z.number().optional(),
});
export type TurnPerf = z.infer<typeof TurnPerfSchema>;

export const TurnInfoSchema = z.object({
  id: z.string(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  durationMs: z.number().optional(),
  tokensUsed: z.number().optional(),
  usagePercent: z.number().optional(),
  usageLabel: z.string().optional(),
  subagentId: z.string().optional(),
  /** `provider/id` of the model that ran it; absent on turns from before it was kept. */
  model: z.string().optional(),
  perf: TurnPerfSchema.optional(),
  /** Why the turn failed (a provider or peer error), kept so the transcript still shows it later. */
  error: z.string().optional(),
});
export type TurnInfo = z.infer<typeof TurnInfoSchema>;

export const SubagentStatusSchema = z.enum(["running", "completed", "failed", "stopped"]);
export type SubagentStatus = z.infer<typeof SubagentStatusSchema>;

/**
 * A point where a session's context was compacted: the transcript draws a
 * divider there. `source` "vendor" is a vendor agent's own compaction
 * (Claude Code, Codex), whose summary teacode may not have. `kind` "clear"
 * is `/clear`: the context restarts empty there, with no summary.
 */
export const CompactionInfoSchema = z.object({
  id: z.string(),
  timestamp: z.string(),
  /** Absent: a compaction. */
  kind: z.enum(["compact", "clear"]).optional(),
  trigger: z.enum(["manual", "auto"]).default("auto"),
  source: z.enum(["teacode", "vendor"]).default("teacode"),
  /** Who compacted, for vendor compactions ("Claude Code"). */
  agent: z.string().optional(),
  /** Messages (log entries) folded into the summary; 0 when the agent didn't say. */
  compactedCount: z.number(),
  tokensBefore: z.number().optional(),
  tokensAfter: z.number().optional(),
  summary: z.string().default(""),
  instructions: z.string().optional(),
});
export type CompactionInfo = z.infer<typeof CompactionInfoSchema>;

export const SubagentDetailSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  parentSubagentId: z.string().optional(),
  title: z.string(),
  model: z.string(),
  displayName: z.string().optional(),
  effort: ReasoningLevelSchema.optional(),
  role: AgentRoleSchema.optional(),
  /** A vendor agent's own subagent, mirrored here (Claude Code's Agent tool): messages to it go through that agent. */
  vendor: z.literal("claude-code").optional(),
  /** The vendor's name for the kind of subagent (Claude Code's `subagent_type`, e.g. "general-purpose"). */
  agentType: z.string().optional(),
  prompt: z.string(),
  status: SubagentStatusSchema,
  createdAt: z.string(),
  finishedAt: z.string().optional(),
  messages: z.array(UserMessageSchema).default([]),
  sections: z.array(ChatSectionSchema).default([]),
  tools: z.array(ToolRunInfoSchema).default([]),
  turns: z.array(TurnInfoSchema).default([]),
  /** Where the subagent's context was cleared (`/clear` on its tab). */
  compactions: z.array(CompactionInfoSchema).default([]),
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

export const ContextCategoryKeySchema = z.enum([
  "system",
  "tools",
  "skills",
  "user",
  "assistant",
  "thinking",
  "toolResults",
  "attachments",
  "summary",
  "other",
]);
export type ContextCategoryKey = z.infer<typeof ContextCategoryKeySchema>;

/** How full a session's context is, and what fills it (`context.usage`, `context.updated`). */
export const ContextUsageSchema = z.object({
  sessionId: z.string(),
  /** `provider/id` of the model the figures are for. */
  model: z.string().optional(),
  /** Display name of that model or agent. */
  agent: z.string().optional(),
  contextWindow: z.number(),
  usedTokens: z.number(),
  /** Tokens at which the context compacts on its own (teacode's or the agent's); null if unknown or off. */
  autoCompactAt: z.number().nullable(),
  /** "provider": scaled to the provider's last reported usage; "estimate": characters / 4. */
  source: z.enum(["provider", "estimate"]),
  /** Vendor agents: teacode can't see their system prompt or tools, so the split is a guess. */
  approximate: z.boolean().default(false),
  /** The agent manages its own context (Claude Code, Codex, ACP agents). */
  vendor: z.boolean().default(false),
  categories: z.array(z.object({ key: ContextCategoryKeySchema, label: z.string(), tokens: z.number() })),
  /** Tool results by tool (or command), largest first. */
  topTools: z.array(z.object({ name: z.string(), tokens: z.number() })).default([]),
  updatedAt: z.string(),
});
export type ContextUsage = z.infer<typeof ContextUsageSchema>;

export const SessionDetailSchema = SessionSummarySchema.extend({
  /** Where the main session's context was compacted. */
  compactions: z.array(CompactionInfoSchema).default([]),
  messages: z.array(UserMessageSchema),
  sections: z.array(ChatSectionSchema),
  tools: z.array(ToolRunInfoSchema),
  turns: z.array(TurnInfoSchema).default([]),
  subagents: z.array(SubagentDetailSchema).default([]),
  browsers: z.array(BrowserTabInfoSchema).default([]),
  /** Scheduled messages for the session (no subagentId) and each subagent with any. */
  schedules: z.array(ScheduleStateSchema).default([]),
  /** Questions agents asked (`tc ask`), pending and resolved, the session's and its subagents'. */
  asks: z.array(AskInfoSchema).optional(),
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
export const SafeIdSchema = z.string().regex(SAFE_ID_RE, "Invalid id");

/**
 * A session id that may name a session on a linked peer: a plain SafeId, or
 * `@<deviceId>/<sessionId>` (see session-ref.ts). Only methods listed in
 * SESSION_REF_PARAMS take one; the daemon proxies namespaced calls to the peer.
 */
export const SessionRefSchema = z
  .string()
  .refine((v) => SAFE_ID_RE.test(v) || PEER_SESSION_ID_RE.test(v), "Invalid session id");

// ---------------------------------------------------------------------------
// teacode Mesh: peers (other teacode daemons on the user's tailnet)
// ---------------------------------------------------------------------------

/**
 * How this daemon stands with a tailnet device:
 *  - linked:       linked and reachable; its sessions, models and MCP servers are federated.
 *  - linkable:     runs a compatible teacode that is served on the tailnet; one click (same
 *                  Tailscale user) or a pairing code links it.
 *  - installable:  online, no teacode answering, but reachable over SSH (`ssh` set).
 *  - offline:      linked or known, but not reachable right now (see `lastSeen`).
 *  - incompatible: runs a teacode whose protocol is too old/new; upgrade over SSH when `ssh.installable`.
 */
export const PeerLinkStateSchema = z.enum(["linked", "linkable", "installable", "offline", "incompatible"]);
export type PeerLinkState = z.infer<typeof PeerLinkStateSchema>;

export const PeerTailscaleSchema = z.object({
  /** MagicDNS name without the trailing dot, e.g. "coi-sim.tail1234.ts.net". */
  dnsName: z.string(),
  /** Tailscale IPs (100.x and fd7a:...). */
  ips: z.array(z.string()).default([]),
  online: z.boolean(),
  /** Tailscale login of the node's owner, e.g. "someone@github". */
  user: z.string().optional(),
});
export type PeerTailscale = z.infer<typeof PeerTailscaleSchema>;

export const PeerTeacodeSchema = z.object({
  version: z.string(),
  protocol: z.number().int().positive(),
  capabilities: z.array(DaemonCapabilitySchema).default([]),
  /** HTTPS base URL it is served at on the tailnet, e.g. "https://coi-sim.tail1234.ts.net". */
  url: z.string().optional(),
});
export type PeerTeacode = z.infer<typeof PeerTeacodeSchema>;

export const PeerSshSchema = z.object({
  /** `Host` alias from ~/.ssh/config that matched (by HostName or IP), if any. */
  alias: z.string().optional(),
  /** What `ssh` connects to: the alias, else the DNS name or IP. */
  host: z.string(),
  /** Port 22 answered and BatchMode auth is expected to work: `peer.install` may be offered. */
  installable: z.boolean(),
});
export type PeerSsh = z.infer<typeof PeerSshSchema>;

export const PeerInfoSchema = z.object({
  /**
   * The peer daemon's device id once known (from its /health); before that a
   * stable placeholder derived from the Tailscale node, e.g. "ts-<nodeId>".
   */
  deviceId: z.string(),
  /**
   * Display name: the ssh alias it was installed through, else its tailnet
   * name (MagicDNS first label), else the name it reports.
   */
  name: z.string(),
  /** The name it reports for itself (usually its OS host name), when that differs from `name`. */
  hostName: z.string().optional(),
  os: DeviceOsSchema.optional(),
  tailscale: PeerTailscaleSchema.nullable(),
  /** Null when no teacode answered at its tailnet URL. */
  teacode: PeerTeacodeSchema.nullable(),
  /** Null when SSH wasn't found or probed. */
  ssh: PeerSshSchema.nullable(),
  state: PeerLinkStateSchema,
  /** Round trip of the last health check on the link, when linked. */
  rttMs: z.number().nonnegative().optional(),
  /** ISO time the peer was last reachable. */
  lastSeen: z.string().optional(),
  /** Owned by the same Tailscale user as this daemon (linking needs no code). */
  sameUser: z.boolean(),
});
export type PeerInfo = z.infer<typeof PeerInfoSchema>;

export const PeerInstallStepSchema = z.enum([
  "connect",
  "detect",
  "build",
  "upload",
  "configure",
  "autostart",
  "start",
  "serve",
  "link",
  "done",
]);
export type PeerInstallStep = z.infer<typeof PeerInstallStepSchema>;

export const PeerInstallStatusSchema = z.enum(["running", "done", "failed", "skipped"]);
export type PeerInstallStatus = z.infer<typeof PeerInstallStatusSchema>;

export const PeerInstallProgressSchema = z.object({
  /** The `peer.install` target this belongs to. */
  target: z.string(),
  step: PeerInstallStepSchema,
  status: PeerInstallStatusSchema,
  message: z.string().optional(),
});
export type PeerInstallProgress = z.infer<typeof PeerInstallProgressSchema>;

/** Result of `auth.peerLink`. */
export const PeerLinkResultSchema = z.object({
  /** Owner-device token the caller uses to sign in to this daemon (ClientKind "daemon"). */
  token: z.string(),
  /** The device record this daemon created for the caller (revocable in /devices). */
  deviceId: z.string(),
  /** This daemon's identity. */
  identity: DaemonIdentitySchema,
});
export type PeerLinkResult = z.infer<typeof PeerLinkResultSchema>;

// ---------------------------------------------------------------------------
// Model streaming between linked daemons (`model.stream`)
// ---------------------------------------------------------------------------

/**
 * Media in a streamed request. A peer can't read the caller's disk, so the
 * caller inlines it as base64 (`path` is only meaningful on the caller).
 */
export const WireMediaSchema = z.object({
  kind: MediaKindSchema,
  mimeType: z.string(),
  base64: z.string(),
  name: z.string().optional(),
});
export type WireMedia = z.infer<typeof WireMediaSchema>;

/**
 * A reply's thinking block as the provider signed it, kept so it can go back
 * unchanged (Anthropic and Claude on Bedrock verify the signature). `thinking`
 * absent: the reply's whole `thinking` text (a single block). `redacted`: a
 * `redacted_thinking` block, `signature` holding its encrypted `data`.
 */
export const SignedThinkingSchema = z.object({
  thinking: z.string().optional(),
  signature: z.string(),
  redacted: z.boolean().optional(),
});
export type SignedThinking = z.infer<typeof SignedThinkingSchema>;

/** Mirrors the daemon's `CanonicalMessage` (models/types.ts) with media inlined. */
export const WireMessageSchema = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("user"),
    content: z.string(),
    media: z.array(WireMediaSchema).optional(),
  }),
  z.object({
    role: z.literal("assistant"),
    content: z.string(),
    thinking: z.string().optional(),
    /** The thinking's signed blocks, for the model that wrote them (`model`). */
    thinkingBlocks: z.array(SignedThinkingSchema).optional(),
    /** The model that wrote the reply, as the peer names it (`provider/id`). */
    model: z.string().optional(),
    toolCalls: z
      .array(z.object({ id: z.string(), name: z.string(), arguments: z.record(z.string(), z.unknown()) }))
      .optional(),
    /** What the server reported for this reply, as the peer names the model (`provider/id`). */
    usage: z
      .object({
        model: z.string(),
        input: z.number(),
        output: z.number(),
        cacheRead: z.number(),
        cacheWrite: z.number(),
        /** Of `output`, the reasoning tokens (measured, or split from it by characters). */
        reasoning: z.number().optional(),
      })
      .optional(),
  }),
  z.object({
    role: z.literal("toolResult"),
    toolCallId: z.string(),
    toolName: z.string(),
    content: z.string(),
    isError: z.boolean().optional(),
    media: z.array(WireMediaSchema).optional(),
  }),
]);
export type WireMessage = z.infer<typeof WireMessageSchema>;

export const WireToolDefinitionSchema = z.object({
  name: z.string(),
  description: z.string(),
  /** JSON Schema. */
  parameters: z.record(z.string(), z.unknown()),
});
export type WireToolDefinition = z.infer<typeof WireToolDefinitionSchema>;

/**
 * The serialisable part of the daemon's `StreamRequest`: what a peer needs to
 * run one model call. `model` names the model as the *peer* knows it (its own
 * provider id, without the "remote:<deviceId>:" prefix).
 */
export const WireStreamRequestSchema = z.object({
  model: z.object({ provider: z.string(), id: z.string() }),
  systemPrompt: z.string(),
  messages: z.array(WireMessageSchema),
  tools: z.array(WireToolDefinitionSchema).default([]),
  reasoning: ReasoningLevelSchema,
  /** Stable per caller session/agent, for provider-side prompt caching. */
  sessionKey: z.string().optional(),
  role: AgentRoleSchema.optional(),
  /** The strength of the model's adapters (an older peer ignores it). */
  adapters: AdapterScalesSchema.optional(),
});
export type WireStreamRequest = z.infer<typeof WireStreamRequestSchema>;

/** Mirrors the daemon's `StreamChunk` (models/types.ts); a type check there keeps them equal. */
export const WireStreamChunkSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thinking_delta"), delta: z.string() }),
  /** At the end of a reply: its thinking blocks with their signatures (Anthropic, Claude on Bedrock). */
  z.object({ type: z.literal("thinking_blocks"), blocks: z.array(SignedThinkingSchema) }),
  z.object({ type: z.literal("text_delta"), delta: z.string() }),
  /** The text so far is one message: what follows lands as a reply of its own. */
  z.object({ type: z.literal("text_break") }),
  z.object({ type: z.literal("tool_call_start"), id: z.string(), name: z.string() }),
  z.object({ type: z.literal("tool_call_delta"), id: z.string(), name: z.string(), partialArgs: z.string() }),
  z.object({
    type: z.literal("tool_call_done"),
    id: z.string(),
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal("external_tool_update"),
    id: z.string(),
    name: z.string(),
    title: z.string(),
    status: z.enum(["running", "completed", "failed", "interrupted"]),
    command: z.string().optional(),
    imagePath: z.string().optional(),
    imageData: z.object({ base64: z.string(), mimeType: z.string() }).optional(),
    output: z.string().optional(),
    exitCode: z.number().nullable().optional(),
    path: z.string().optional(),
    diff: z.string().optional(),
    addedLines: z.number().optional(),
    removedLines: z.number().optional(),
    detail: z.string().optional(),
    /** How it was reviewed (the agent's own reviewer, e.g. Codex auto-review). */
    review: ToolReviewSchema.optional(),
    /** Moved to the background: it keeps running after its turn ends (a vendor agent's background command). */
    backgrounded: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("usage"),
    cacheStats: CacheStatsSchema,
    usageLimits: z.array(UsageLimitSchema).optional(),
    /** Tokens in the model's context after its last call (when the transport knows). */
    contextTokens: z.number().optional(),
    /** The context window the provider reported for the call. */
    contextWindow: z.number().optional(),
    /** The call's price in US dollars, for models with a price list. */
    costUsd: z.number().optional(),
    /** What a local server reported about the call's speed. */
    timings: ServerTimingsSchema.optional(),
  }),
  /** A vendor agent compacted its own context (Claude Code compact_boundary, Codex contextCompaction). */
  z.object({
    type: z.literal("compaction"),
    trigger: z.enum(["manual", "auto"]),
    preTokens: z.number().optional(),
    postTokens: z.number().optional(),
    summary: z.string().optional(),
  }),
  z.object({ type: z.literal("done"), stopReason: z.string().optional() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type WireStreamChunk = z.infer<typeof WireStreamChunkSchema>;

// ---------------------------------------------------------------------------
// MCP servers (local and on linked devices)
// ---------------------------------------------------------------------------

/**
 * Where a server's definition came from:
 *  - teacode:        ~/.teacode/mcp.json (editable with mcp.add / mcp.remove)
 *  - claude:         ~/.claude.json user-level `mcpServers` (read-only import)
 *  - claude-project: ~/.claude.json per-project `mcpServers` (read-only import)
 *  - project:        the project's `.mcp.json` (read-only import)
 *  - codex:          ~/.codex/config.toml `[mcp_servers]` (read-only import)
 */
export const McpServerSourceSchema = z.enum(["teacode", "claude", "claude-project", "project", "codex"]);
export type McpServerSource = z.infer<typeof McpServerSourceSchema>;

export const McpTransportSchema = z.enum(["stdio", "http", "sse"]);
export type McpTransport = z.infer<typeof McpTransportSchema>;

export const McpServerStatusSchema = z.enum(["idle", "connecting", "ready", "error", "disabled"]);
export type McpServerStatus = z.infer<typeof McpServerStatusSchema>;

export const McpToolInfoSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  /** JSON Schema of the tool's arguments. */
  inputSchema: z.record(z.string(), z.unknown()).optional(),
});
export type McpToolInfo = z.infer<typeof McpToolInfoSchema>;

export const McpServerInfoSchema = z.object({
  /** Stable on its device: "<source>:<name>" (plus the project path hash for project sources). */
  id: z.string(),
  name: z.string(),
  /** The device hosting it (this daemon's own identity for local servers). */
  device: DeviceRefSchema,
  source: McpServerSourceSchema,
  /** For project-scoped sources: the project folder. */
  projectPath: z.string().optional(),
  transport: McpTransportSchema,
  /** stdio only. */
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  /** Names of the environment variables it gets; values are never sent. */
  envKeys: z.array(z.string()).optional(),
  /** http/sse only, with any credentials in the query string removed. */
  url: z.string().optional(),
  /** Names of the HTTP headers it sends; values are never sent. */
  headerKeys: z.array(z.string()).optional(),
  enabled: z.boolean(),
  status: McpServerStatusSchema,
  error: z.string().optional(),
  /** What the server says it is (its `initialize` description or instructions), one short line. */
  description: z.string().optional(),
  tools: z.array(McpToolInfoSchema).default([]),
});
export type McpServerInfo = z.infer<typeof McpServerInfoSchema>;

/** Result of `mcp.call`: the MCP `tools/call` result as the server returned it. */
export const McpCallResultSchema = z.object({
  content: z.array(z.record(z.string(), z.unknown())).default([]),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
});
export type McpCallResult = z.infer<typeof McpCallResultSchema>;

// ---------------------------------------------------------------------------
// Daemon settings (`<TEACODE_HOME>/settings.json`)
// ---------------------------------------------------------------------------

/**
 * What starts a local model server at sign-in, so teacode can offer to turn it
 * on (a tip) when the server answers but wouldn't come back after a restart.
 *  - scheduled-task:   a Windows Task Scheduler task, `name` as schtasks takes it ("\strata-gsq")
 *  - systemd-user:     a systemd user unit ("llama-server.service")
 *  - startup-shortcut: a shortcut in the Windows Startup folder, by file name ("Ollama.lnk")
 *  - run-key:          a value under HKCU\Software\Microsoft\Windows\CurrentVersion\Run, by name
 * The last two are off when Task Manager's Startup apps has them disabled; turning them on
 * clears that. The shortcut or value itself must exist.
 */
export const EndpointAutostartSchema = z.object({
  kind: z.enum(["scheduled-task", "systemd-user", "startup-shortcut", "run-key"]),
  name: z.string().regex(/^[\\/A-Za-z0-9 ._@-]{1,128}$/, "Use letters, digits, spaces and \\ / . _ @ -"),
});
export type EndpointAutostart = z.infer<typeof EndpointAutostartSchema>;

/**
 * How teacode starts and stops a local model server, so a model can be picked while its server is
 * down. Set in settings.json only: `settings.set` never takes or changes it (it runs commands).
 */
export const EndpointLaunchSchema = z.object({
  /** The command that starts it, as program and arguments. It may return before the server answers. */
  start: z.array(z.string().min(1)).min(1).max(40),
  /** The command that stops it and frees its memory. */
  stop: z.array(z.string().min(1)).min(1).max(40),
  /**
   * What it needs to itself, e.g. "gpu": of the endpoints naming the same thing only one runs, and
   * starting one stops the other, once no turn is using it.
   */
  shares: z.string().min(1).max(40).optional(),
});
export type EndpointLaunch = z.infer<typeof EndpointLaunchSchema>;

/** An endpoint's id: letters, digits, `.`, `_`, `-`, up to 40. */
export const ENDPOINT_ID_PATTERN = /^[A-Za-z0-9._-]{1,40}$/;
export const ENDPOINT_NAME_MAX = 40;

/** An endpoint's display name: one trimmed line of 1-40 characters. */
export const EndpointNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name")
  .max(ENDPOINT_NAME_MAX, `At most ${ENDPOINT_NAME_MAX} characters`)
  .regex(/^[^\p{Cc}]*$/u, "No control characters");

/** An OpenAI-compatible endpoint the owner added by hand (vLLM, a proxy, a remote Ollama...). */
export const OpenAICompatEndpointSchema = z.object({
  /**
   * The provider id of its models (sessions and model keys refer to it), so it never
   * changes. Made from the name when the endpoint is added; an older entry without
   * one uses its name (which was the id then).
   */
  id: z.string().regex(ENDPOINT_ID_PATTERN, "Use letters, digits, '.', '_' or '-'"),
  /** What people see: the model picker's source, the @mention alias, tips, Discord. Renaming keeps the id. */
  name: EndpointNameSchema,
  /** Base URL including `/v1`, e.g. "http://127.0.0.1:8000/v1" (a missing `/v1` is added). */
  baseUrl: z.string().url(),
  apiKey: z.string().optional(),
  /**
   * What starts it at sign-in (settings.json). In `settings.set`, an entry without it
   * keeps the saved one and `null` clears it.
   */
  autostart: EndpointAutostartSchema.nullish(),
  /** How teacode starts and stops it (settings.json only). */
  launch: EndpointLaunchSchema.optional(),
  /**
   * The reasoning efforts its models take, in the server's own words and the default first
   * (["high", "low", "max"]), for a server that doesn't publish its chat template (settings.json only).
   */
  reasoningEfforts: z.array(z.string().min(1).max(20)).min(1).max(8).optional(),
});
export type OpenAICompatEndpoint = z.infer<typeof OpenAICompatEndpointSchema>;

/**
 * An endpoint in `settings.set`: without `id` it is the saved endpoint of that name,
 * or a new one whose id the daemon makes from the name.
 */
export const OpenAICompatEndpointInputSchema = OpenAICompatEndpointSchema.extend({
  id: OpenAICompatEndpointSchema.shape.id.optional(),
});
export type OpenAICompatEndpointInput = z.infer<typeof OpenAICompatEndpointInputSchema>;

/** An endpoint as clients see it: the key never leaves the daemon. */
export const OpenAICompatEndpointInfoSchema = OpenAICompatEndpointSchema.omit({ apiKey: true, launch: true, reasoningEfforts: true }).extend({
  hasApiKey: z.boolean(),
});
export type OpenAICompatEndpointInfo = z.infer<typeof OpenAICompatEndpointInfoSchema>;

// ---------------------------------------------------------------------------
// App icon (Devices -> This device -> App icon)
// ---------------------------------------------------------------------------

export {
  APP_ICON_FORMS,
  APP_ICON_GROUPS,
  APP_ICON_VARIANTS,
  DEFAULT_APP_ICON,
  appIconHasForm,
  appIconHomeScreenUrl,
  appIconId,
  appIconIsTransparent,
  appIconUrl,
  type AppIcon,
  type AppIconForm,
  type AppIconVariant,
} from "./app-icon.ts";

export const AppIconVariantSchema = z.enum(APP_ICON_VARIANTS);
export const AppIconFormSchema = z.enum(APP_ICON_FORMS);
export const AppIconSchema = z.object({ variant: AppIconVariantSchema, form: AppIconFormSchema });

/** Web search backend choice (`settings.get` / `settings.set`). */
export const WebSearchBackendSchema = z.enum(["auto", "searxng", "donsetch", "none"]);
export type WebSearchBackend = z.infer<typeof WebSearchBackendSchema>;

export const WebSearchSettingsSchema = z.object({
  /** "auto" (SearXNG if configured, else donsetch), "searxng", "donsetch", or "none". */
  backend: WebSearchBackendSchema.optional(),
  /** Local SearXNG base URL (e.g. `http://127.0.0.1:8888`). */
  searxngUrl: z.string().max(512).optional(),
  /** Linked mesh peer `deviceId` whose shared SearXNG instance to query. */
  peerId: z.string().max(128).optional(),
  /** Opt-in: allow linked mesh peers to query this device's local SearXNG instance. Default off. */
  shareSearxng: z.boolean().optional(),
});
export type WebSearchSettingsInfo = z.infer<typeof WebSearchSettingsSchema>;

/** Openverse licence filter for magic images (`![caption](✨words)`). */
export const MagicImagesLicenceSchema = z.enum(["any", "commercial", "cc0"]);
export type MagicImagesLicence = z.infer<typeof MagicImagesLicenceSchema>;

/** Magic images settings as clients see them: the Openverse client secret never leaves the daemon. */
export const MagicImagesInfoSchema = z.object({
  enabled: z.boolean(),
  hasKey: z.boolean(),
  verified: z.boolean(),
  licence: MagicImagesLicenceSchema,
  hideSensitive: z.boolean(),
});
export type MagicImagesInfo = z.infer<typeof MagicImagesInfoSchema>;

/** Magic images settings patch for `settings.set`. */
export const MagicImagesSetSchema = z.object({
  enabled: z.boolean().optional(),
  licence: MagicImagesLicenceSchema.optional(),
  hideSensitive: z.boolean().optional(),
  clientId: z.string().max(256).optional(),
  clientSecret: z.string().max(512).optional(),
  clearKey: z.boolean().optional(),
});
export type MagicImagesSetInput = z.infer<typeof MagicImagesSetSchema>;

/**
 * Discord voice calls as clients see them (`settings.get`). The speech models
 * are opt-in downloads (`dependencies.install` `voice`); the ElevenLabs key
 * (cloned voices) never leaves the daemon.
 */
export const VoiceSettingsInfoSchema = z.object({
  /** Turned on (the downloads were asked for). */
  enabled: z.boolean(),
  /** The speech recogniser and voice picked (model ids). */
  asr: z.string(),
  tts: z.string(),
  hasElevenLabsKey: z.boolean(),
});
export type VoiceSettingsInfo = z.infer<typeof VoiceSettingsInfoSchema>;

/** Voice settings patch for `settings.set`. `elevenLabsKey: ""` clears the key. */
export const VoiceSetSchema = z.object({
  enabled: z.boolean().optional(),
  asr: z.string().max(128).optional(),
  tts: z.string().max(128).optional(),
  elevenLabsKey: z.string().max(256).optional(),
});
export type VoiceSetInput = z.infer<typeof VoiceSetSchema>;

/** Opt-in sandbox tools (`settings.get` / `settings.set`). Both off by default. */
export const SandboxToolsSettingsSchema = z.object({
  /** Opt-in download of pandoc, ImageMagick, ripgrep and Remotion inside the sandbox. */
  toolchain: z.boolean().optional(),
  /** Opt-in setup of uv-managed Python packages (including yt-dlp) inside the sandbox. */
  python: z.boolean().optional(),
});
export type SandboxToolsSettings = z.infer<typeof SandboxToolsSettingsSchema>;

export const DependencyInstallTargetSchema = z.enum([
  "git",
  "agent-browser",
  "uv",
  "sandbox-toolchain",
  "sandbox-python",
  /** Discord voice calls: the voice runtime and speech models (downloads in the background). */
  "voice",
  /** Removes the voice downloads and turns voice off. */
  "voice-remove",
]);
export type DependencyInstallTarget = z.infer<typeof DependencyInstallTargetSchema>;

/**
 * What another device of the mesh may install here (`peer.dependencies.install`):
 * the voice downloads only. System installers (Git, uv, the sandbox tools) stay
 * with the device itself.
 */
export const RemoteDependencyInstallTargetSchema = z.enum(["voice", "voice-remove"]);
export type RemoteDependencyInstallTarget = z.infer<typeof RemoteDependencyInstallTargetSchema>;

export const DeviceDependenciesInfoSchema = z.object({
  git: z.object({
    installed: z.boolean(),
    shellKind: z.enum(["bash", "wsl", "cmd", "powershell"]),
    path: z.string().optional(),
  }),
  webSearch: z.object({
    available: z.boolean(),
    activeBackend: z.enum(["searxng", "peer", "donsetch", "none"]),
    donsetchInstalled: z.boolean(),
    detail: z.string(),
  }),
  headlessBrowser: z.object({
    installed: z.boolean(),
    managedPath: z.string(),
    binaryPath: z.string().optional(),
    detail: z.string(),
  }),
  sandbox: z.object({
    available: z.boolean(),
    detail: z.string(),
  }),
  sandboxToolchain: z.object({
    enabled: z.boolean(),
    pandoc: z.string(),
    imagemagick: z.string(),
    ripgrep: z.string(),
    ffmpeg: z.string(),
    /** Optional: an older daemon has none. */
    remotion: z.string().optional(),
  }),
  sandboxPython: z.object({
    enabled: z.boolean(),
    uvInstalled: z.boolean(),
    state: z.string(),
    detail: z.string(),
  }),
  /** Discord voice calls (optional: an older daemon has none). */
  voice: z
    .object({
      /** off: not asked for; installing: downloading now; ready: usable; failed: the last install failed. */
      state: z.enum(["off", "installing", "ready", "failed"]),
      /** 0..1 while installing. */
      fraction: z.number().optional(),
      /** What it adds, what's downloading, or why it failed. */
      detail: z.string(),
      /** Download size in MB of what isn't there yet. */
      downloadMb: z.number(),
      /** Can speak (a voice model is installed), not only listen. */
      speaks: z.boolean(),
    })
    .optional(),
});
export type DeviceDependenciesInfo = z.infer<typeof DeviceDependenciesInfoSchema>;

/**
 * The settings another device of the mesh may change here (`peer.settings.set`):
 * switches and choices only. Keys, the Discord token, model servers and
 * "Available to my devices" (which would cut the link) stay with the device itself.
 */
export const RemoteMagicImagesSetSchema = z
  .object({
    enabled: z.boolean().optional(),
    licence: MagicImagesLicenceSchema.optional(),
    hideSensitive: z.boolean().optional(),
    /** Forgetting the key there is fine: nothing secret travels. */
    clearKey: z.boolean().optional(),
  })
  .strict();
export const RemoteSettingsPatchSchema = z
  .object({
    memory: z.boolean().optional(),
    webSearch: WebSearchSettingsSchema.optional(),
    magicImages: RemoteMagicImagesSetSchema.optional(),
    openSearchResults: z.boolean().optional(),
  })
  .strict();
export type RemoteSettingsPatch = z.infer<typeof RemoteSettingsPatchSchema>;
/** The `settings.set` keys `RemoteSettingsPatchSchema` allows. */
export const REMOTE_SETTINGS_KEYS = ["memory", "webSearch", "magicImages", "openSearchResults"] as const;

/** `settings.get` / `settings.updated`. */
export const DaemonSettingsInfoSchema = z.object({
  /** The default approval mode is not "unrestricted" (kept for older clients; see approvalMode). */
  approvals: z.boolean(),
  approvalMode: ApprovalModeSchema.optional(),
  licensing: LicensingPreferenceSchema.nullable(),
  /** "Available to my devices": keep `tailscale serve` on (and start it at boot) so linked devices can reach this one. Default off. */
  availableToDevices: z.boolean(),
  endpoints: z.array(OpenAICompatEndpointInfoSchema),
  /** Phone notifications wait until this machine has had no input for this many minutes (default 3). */
  pushIdleMinutes: z.number().int().min(1).max(240).optional(),
  /** The app icon on this device (desktop window and shortcut, PWA favicon and manifest). Missing: the default. */
  appIcon: AppIconSchema.optional(),
  /** The Discord bot (see `discord.configure`); the token itself is never sent. */
  discord: z
    .object({
      enabled: z.boolean(),
      hasToken: z.boolean(),
      botName: z.string().optional(),
      applicationId: z.string().optional(),
      /** The models (`provider/id`, first = default) guests may use from Discord; absent: the daemon's default model only. */
      guestModels: z.array(z.string()).optional(),
    })
    .optional(),
  /** Agents keep memory across sessions (`tc memory`). Default off; missing (an older daemon): off. */
  memory: z.boolean().optional(),
  /** Where memory is kept on the daemon's machine (`<TEACODE_HOME>/memory`), for "open folder". */
  memoryDir: z.string().optional(),
  /** Web search backend configuration (SearXNG URL or mesh peer, donsetch, none/auto, and opt-in mesh sharing). */
  webSearch: WebSearchSettingsSchema.optional(),
  /** Magic images (Openverse stock photo illustration). Secret never leaves the daemon. */
  magicImages: MagicImagesInfoSchema.optional(),
  /** Discord voice calls. Missing (an older daemon): no voice. */
  voice: VoiceSettingsInfoSchema.optional(),
  /**
   * "Open sites from web results without asking": in a sandboxed session, the sites a
   * `tc web_search` returned open without an ask until the turn ends. Default on; missing (an older daemon): on.
   */
  openSearchResults: z.boolean().optional(),
  /** Opt-in sandbox toolchain (pandoc/ImageMagick/ripgrep/Remotion) and uv Python/yt-dlp. Off by default. */
  sandboxTools: SandboxToolsSettingsSchema.optional(),
});
export type DaemonSettingsInfo = z.infer<typeof DaemonSettingsInfoSchema>;

/** `discord.configure`. */
export const DiscordConfigureResultSchema = z.object({
  botName: z.string(),
  applicationId: z.string(),
  /** Adds the bot to a server with the permissions teacode uses. */
  installUrl: z.string(),
});
export type DiscordConfigureResult = z.infer<typeof DiscordConfigureResultSchema>;

/** One folder network grant of a sandboxed session (`sandbox.grants.list`). */
export const SandboxGrantInfoSchema = z.object({
  cwd: z.string(),
  host: z.string(),
  port: z.number().nullable(),
  createdAt: z.number(),
  lastUsedAt: z.number(),
});
export type SandboxGrantInfo = z.infer<typeof SandboxGrantInfoSchema>;

/** `discord.status` / `discord.disable`. */
export const DiscordStatusSchema = z.object({
  enabled: z.boolean(),
  hasToken: z.boolean(),
  /** The gateway is up on this device. */
  running: z.boolean(),
  /** This device runs the bot (only one device of a mesh does). */
  isHost: z.boolean(),
  hostDeviceId: z.string().optional(),
  botName: z.string().optional(),
  applicationId: z.string().optional(),
  installUrl: z.string().optional(),
  /** The models guests may use from Discord, in order (the first is their default): the owner's list, else the daemon's default model. */
  guestModels: z.array(z.string()).optional(),
  /** Whether sandboxed sessions can run on this device (the daemon the sheet talks to). */
  sandbox: z
    .object({
      available: z.boolean(),
      /** When not available: why, with the command to fix it. */
      reason: z.string().optional(),
      code: z.string().optional(),
      /** Folder network grants in force. */
      grants: z.number().int(),
    })
    .optional(),
});
export type DiscordStatus = z.infer<typeof DiscordStatusSchema>;

// --- Prose lab: the Discord writing guide (discord/prose.md) tried on real turns ---

/** `proseLab.get` / `proseLab.save`. */
export const ProseLabInfoSchema = z.object({
  /** The guide as the source file has it, or the embedded one when there is no source file. */
  prose: z.string(),
  /** The source file the lab saves to; null in the compiled daemon (nothing to save). */
  path: z.string().nullable(),
  /** The guide this daemon was built with (what real Discord sessions use until it restarts). */
  embedded: z.string(),
});
export type ProseLabInfo = z.infer<typeof ProseLabInfoSchema>;

/** `proseLab.run`: the hidden session the run's turn streams in (its normal session events). */
export const ProseLabRunResultSchema = z.object({ sessionId: z.string(), turnId: z.string() });
export type ProseLabRunResult = z.infer<typeof ProseLabRunResultSchema>;

/** One tool run of a lab turn, as the answer's Details lists it. */
export const ProseLabToolSchema = z.object({
  title: z.string(),
  status: z.string(),
  command: z.string().optional(),
  durationMs: z.number().optional(),
});
export type ProseLabTool = z.infer<typeof ProseLabToolSchema>;

const ProseLabPreviewBaseSchema = z.object({
  /** The answer as the adapter reads it: the turn's sections, joined. */
  markdown: z.string(),
  toolCalls: z.number(),
  durationMs: z.number(),
  /** The Details summary line (`3 tool calls in 12s`). */
  summary: z.string(),
  tools: z.array(ProseLabToolSchema),
  error: z.string().optional(),
});

/**
 * `proseLab.preview`: how the Discord adapter would post a lab turn's answer.
 * `lines`: a short reply, one message per line, each later line after `delaysMs[i]`
 * of typing (0 for the first); the last carries the Details button when tools ran.
 * `v2`: Components V2 messages (`components` as Discord gets them; `files` the
 * uploads they name, which the preview shows as placeholders).
 */
export const ProseLabPreviewSchema = z.discriminatedUnion("kind", [
  ProseLabPreviewBaseSchema.extend({
    kind: z.literal("lines"),
    lines: z.array(z.string()),
    delaysMs: z.array(z.number()),
  }),
  ProseLabPreviewBaseSchema.extend({
    kind: z.literal("v2"),
    messages: z.array(z.object({ components: z.array(z.unknown()), files: z.array(z.string()) })),
  }),
]);
export type ProseLabPreview = z.infer<typeof ProseLabPreviewSchema>;

// --- Fine Tune: better versions of teapilot's answers, as DPO preference pairs (daemon finetune/) ---

/**
 * `pending`: a friend's, waiting for the owner's review. `accepted`: the owner's own, or kept in review
 * (only these are exported). `dropped`: dropped in review. `replaced`: the same person rewrote the answer again.
 */
export const FineTuneStatusSchema = z.enum(["pending", "accepted", "dropped", "replaced"]);
export type FineTuneStatus = z.infer<typeof FineTuneStatusSchema>;
export const FineTuneLevelSchema = z.enum(["owner", "friend"]);
export type FineTuneLevel = z.infer<typeof FineTuneLevelSchema>;
/** `exact`: the prompt is the request the engine built for the turn; `approximate`: see the record's notes. */
export const FineTuneContextSchema = z.enum(["exact", "approximate"]);
export type FineTuneContext = z.infer<typeof FineTuneContextSchema>;

/** A tool call as TRL's conversational format has it (`arguments` an object). */
export interface FineTuneToolCall {
  type: "function";
  function: { name: string; arguments: Record<string, unknown> };
}

/**
 * One message of TRL's conversational format: `system` / `user` / `assistant` (text, or
 * `tool_calls`), and `tool` results (`name`, `content`). `thinking`: the model's reasoning on
 * an assistant message (the key TRL's docs give it), kept out of exports unless asked for.
 */
export type FineTuneMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content?: string; tool_calls?: FineTuneToolCall[]; thinking?: string }
  | { role: "tool"; name: string; content: string };

/** A tool the model was offered, as a JSON schema function (TRL's `tools` column). */
export interface FineTuneTool {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** A pair as the review list shows it. */
export interface FineTunePairInfo {
  id: string;
  status: FineTuneStatus;
  sessionId: string;
  turnId: string;
  model: string;
  effort: string | null;
  editor: { discordId: string; name: string; level: FineTuneLevel };
  context: FineTuneContext;
  contextNotes: string[];
  /** The last messages before the answer (no system prompt), longest ones shortened. */
  tail: FineTuneMessage[];
  /** How many prompt messages there are (the system prompt included). */
  promptMessages: number;
  rejected: string;
  chosen: string;
  /** What the editor sent, when the owner's review changed it. */
  submitted?: string;
  hasThinking: boolean;
  replaces: string | null;
  replacedBy: string | null;
  createdAt: string;
  reviewedAt: string | null;
}

export interface FineTuneListResult {
  pairs: FineTunePairInfo[];
  counts: Record<FineTuneStatus, number>;
  /** Models with any pair, and how many of each are accepted (LoRA is per base model). */
  models: { model: string; accepted: number }[];
}

export interface FineTuneExportResult {
  /** One TRL conversational preference row per line: `prompt`, `chosen`, `rejected` (and `tools`). */
  jsonl: string;
  rows: number;
  fileName: string;
}

/** `presence.get`: whether anyone is at this machine. */
export const PresenceInfoSchema = z.object({
  unattended: z.boolean(),
  /** Why: "idle", "locked", "active", "focused-client", "no-focused-client". */
  reason: z.string(),
  /** Milliseconds since the last input; null where the OS can't say. */
  idleMs: z.number().nullable(),
  idleMinutes: z.number(),
});
export type PresenceInfo = z.infer<typeof PresenceInfoSchema>;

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
      /** PROTOCOL_VERSION the client speaks. Omitted by version 1 clients. */
      protocolVersion: z.number().int().positive().optional(),
    }),
  }),
  /** Redeem a pairing code shown on the owner's desktop. Result: { token, deviceId }. */
  "auth.pair": z.object({
    code: z.string(),
    device: z.object({ name: z.string().min(1).max(64), kind: ClientKindSchema }),
  }),
  /** Owner: create a one-time token to transfer this paired browser session into an installed PWA. */
  "auth.handoff.create": z.object({}),
  /**
   * Owner, from a paired device: a one-time token (5 min) that signs this
   * device's browser in as the same device, leaving this connection's token
   * working (an installed app opening itself in the browser to be reinstalled).
   * Result: { token, expiresAt }. Carry it in a URL fragment, never a query.
   */
  "auth.handoff.browser": z.object({}),
  /**
   * Redeem a one-time handoff token (install or browser). Result: { token, deviceId, name }.
   * `current`: the token this browser already holds; when it is the same
   * device's, a browser handoff returns it unchanged instead of minting another.
   */
  "auth.handoff.redeem": z.object({
    token: z.string().min(16).max(256),
    device: z.object({ name: z.string().min(1).max(64), kind: ClientKindSchema }),
    current: z.string().max(256).optional(),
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

  // --- Messages. Guests at "chat" may only touch messages they wrote; "drive" and the owner may touch all. ---
  /** Deliver an unread message now: backgrounds the agent's running tasks, or interrupts vendor agents that can't. */
  "message.sendNow": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
    messageId: z.string(),
  }),
  /** Author only, while unread. */
  "message.edit": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
    messageId: z.string(),
    text: z.string().min(1),
  }),
  /** Author only, while unread: removes it from the transcript. */
  "message.retract": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
    messageId: z.string(),
  }),

  // --- Scheduled messages. Same authorship rules; only the author may change text. ---
  "schedule.update": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
    itemId: z.string(),
    text: z.string().min(1).optional(),
    trigger: ScheduleTriggerSchema.optional(),
  }),
  "schedule.remove": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
    itemId: z.string(),
  }),
  /** Reorder turnEnd items: `index` among them (0 = next to fire). */
  "schedule.move": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
    itemId: z.string(),
    index: z.number().int().nonnegative(),
  }),
  /** Fire one item now (also how a missed item is sent). */
  "schedule.sendNow": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
    itemId: z.string(),
  }),
  /** Unpause after a stop and fire the next turnEnd item if idle. */
  "schedule.resume": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
  }),

  // --- Remote access (owner only). Results: RemoteStatus. ---
  "remote.status": z.object({}),
  /** Serve teacode on the tailnet (tailscale serve, HTTPS). */
  "remote.serve.start": z.object({}),
  "remote.serve.stop": z.object({}),
  /** Share one session on the public internet (tailscale funnel) through the guest-only gateway. */
  "remote.share.start": z.object({ sessionId: SafeIdSchema }),
  "remote.share.stop": z.object({}),

  // --- Web Push. Any signed-in principal; subscriptions belong to the device or invite. ---
  /** Result: { publicKey } (VAPID, base64url). */
  "push.key": z.object({}),
  "push.subscribe": z.object({
    subscription: z.object({
      endpoint: z.string().url(),
      keys: z.object({ p256dh: z.string(), auth: z.string() }),
    }),
  }),
  "push.unsubscribe": z.object({ endpoint: z.string().url() }),
  /**
   * What this client shows and whether its user is there, for the push gate:
   * pushes wait while someone is at the session's machine or has that session
   * on screen. Send on focus, visibility and session changes, and now and then
   * while the user is active. Result: { ok }.
   */
  "client.presence": z.object({
    /** Its window has focus. */
    focused: z.boolean(),
    /** It is on screen (not minimised, not a background tab). */
    visible: z.boolean(),
    /** The session it shows (a peer session's namespaced id as is). */
    sessionId: z.string().max(200).nullable().optional(),
  }),
  /**
   * Is anyone at this machine? Linked devices ask before notifying about a
   * session that runs here. Result: PresenceInfo.
   */
  "presence.get": z.object({}),

  "session.create": z.object({
    cwd: z.string().optional(),
    title: z.string().optional(),
    /** Create it on a linked device (its device id); omitted or this daemon's own id = here. */
    device: DeviceIdSchema.optional(),
  }),
  /**
   * A new session that starts as a copy of this one at its last finished turn
   * (vendor conversations included). Result: SessionSummary.
   */
  "session.fork": z.object({
    id: z.string(),
    title: z.string().optional(),
  }),
  "session.list": z.object({
    query: z.string().optional(),
    /** Also list linked devices' sessions (namespaced ids, `device` set). Owner only; ignored for guests. */
    includePeers: z.boolean().optional(),
  }),
  "session.get": z.object({
    id: SessionRefSchema,
    /** Cut long tool diffs and commands to what a tool card draws (see `ToolRunInfo.diffLines`, `commandCut`). */
    previews: z.boolean().optional(),
    /** Also give the replies being written now, as far as they are (`ChatSection.streaming`): the `section.delta`s that follow continue them. */
    openReplies: z.boolean().optional(),
  }),
  "session.delete": z.object({
    id: SessionRefSchema,
  }),
  "session.resume": z.object({
    id: SessionRefSchema,
    /** As for `session.get`. */
    previews: z.boolean().optional(),
  }),
  "session.subscribe": z.object({
    id: SessionRefSchema,
  }),
  "session.unsubscribe": z.object({
    id: SessionRefSchema,
  }),
  /** A folder, or null for the home folder (the session's `cwd` then reads `~`). */
  "session.setCwd": z.object({
    sessionId: SessionRefSchema,
    cwd: z.string().nullable(),
  }),
  /**
   * How strongly a model's adapters (`ModelInfo.adapters`) apply in this session, from its next
   * model call on. Replaces what the session had for that model; `{}` turns them all off. Every
   * session starts with them off. Answers with the updated summary and broadcasts `session.updated`.
   */
  "session.setAdapters": z.object({
    sessionId: SessionRefSchema,
    provider: z.string().max(200),
    model: z.string().max(300),
    adapters: AdapterScalesSchema,
  }),
  /**
   * Names a session. The title sticks: automatic titling never overwrites it.
   * An empty (or blank) title hands the name back to automatic titling.
   * Answers with the updated summary and broadcasts `session.updated`.
   */
  "session.rename": z.object({
    id: SessionRefSchema,
    title: z.string().max(200),
  }),
  "chat.send": z.object({
    sessionId: SessionRefSchema,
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
     * Omit to send now: runs at once when idle, otherwise lands unread as a steer.
     * Result: { accepted: true, messageId } when sent, { accepted: true, scheduled: ScheduledMessage } when scheduled.
     */
    schedule: ScheduleTriggerSchema.optional(),
    /**
     * Send without follow-up: lands unread and never starts or steers a turn.
     * The agent gets it at the start of its next turn, or at the end of the
     * current one where it can take it there without replying. Not with `schedule`.
     */
    noFollowUp: z.boolean().optional(),
  }),
  "chat.stop": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
  }),
  "subagent.close": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema,
  }),
  /** Whoever may drive the session (like `subagent.close`). Kill a running or backgrounded shell of the session (or one of its subagents). Result: { stopped }. */
  "tool.stop": z.object({
    sessionId: SessionRefSchema,
    toolId: z.string().min(1),
  }),
  /**
   * Whoever may drive the session (like `tool.stop`). Move a running tool that
   * its agent waits on (`ToolRunInfo.canBackground`) to the background: the
   * agent's call returns at once, the tool runs on, and the agent is told when
   * it ends. Result: { moved } (false: it can't be moved, or already ended).
   */
  "tool.background": z.object({
    sessionId: SessionRefSchema,
    toolId: z.string().min(1),
  }),
  /**
   * A tool's whole command, when `session.get` sent its start (`ToolRunInfo.commandCut`), and with `diff` its whole
   * diff too (`ToolRunInfo.diffCut`). Result: { command: string | null, diff?: string | null }.
   */
  "tool.command": z.object({
    sessionId: SessionRefSchema,
    toolId: z.string().min(1),
    diff: z.boolean().optional(),
  }),
  "section.pin": z.object({
    sessionId: SessionRefSchema,
    sectionPath: z.string(),
  }),
  "section.unpin": z.object({
    sessionId: SessionRefSchema,
    sectionPath: z.string(),
  }),
  "section.toggleCheckbox": z.object({
    sessionId: SessionRefSchema,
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
  /**
   * Owner only. Names a model (provider + model id; a linked device's model by
   * its `remote:<device>:<provider>` id) on every client; null or "" clears it.
   * Result: { nickname: string | null }; models.updated follows.
   */
  "models.setNickname": z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    nickname: z.string().max(400).nullable(),
  }),
  /**
   * Owner only. Turns a model's behaviour settings (ModelInfo `stock`, `prose`)
   * on or off; a setting left out keeps its value. Kept like nicknames.
   * Result: { stock: boolean, prose: boolean }; models.updated follows.
   */
  "models.setBehavior": z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    stock: z.boolean().optional(),
    prose: z.boolean().optional(),
  }),
  /**
   * Owner only. Makes a model the default (`isDefault: true`), or stops it
   * being the default (`false`; a no-op when another model is the default).
   * Kept like nicknames. Every session goes back to a new default, whatever model
   * was picked in it before (session.updated follows for the latest ones); a model
   * picked afterwards stays until the default changes again. Without a default, a message that names no model goes
   * to the first model found.
   * Result: { defaultModel: string | null } (`<provider>/<model id>`); models.updated follows.
   */
  "models.setDefault": z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    isDefault: z.boolean(),
  }),
  /** Vendor agents' slash commands and skills, by provider id. Result: Record<string, AgentCommand[]>. */
  "agentCommands.list": z.object({}),
  /**
   * A client shows (or stops showing) the session's composer, where the
   * agent's predicted next prompt appears as ghost text. Agents only predict
   * while someone watches. Result: { suggestion: string | null } (the current one).
   */
  "promptSuggestions.watch": z.object({
    sessionId: SafeIdSchema,
    watching: z.boolean(),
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
  /** Account usage by provider. Asks the ones whose answer is older than `maxAgeMs` (default: all) first. */
  "usage.list": z.object({
    maxAgeMs: z.number().min(0).optional(),
  }),
  /** Spends one of the account's usage resets. Retrying an attempt must reuse its `idempotencyKey`. */
  "usage.consumeReset": z.object({
    providerId: z.string(),
    creditId: z.string().optional(),
    idempotencyKey: z.string().min(8).max(100),
  }),
  /** This device's sessions looked back on, the latest active first; untouched ones are left out. */
  "reflection.timeline": z.object({
    /** Only sessions last active before this. */
    before: z.string().datetime({ offset: true }).optional(),
    limit: z.number().int().min(1).max(100).default(30),
  }),
  /** The latest pictures from the sessions, each once. */
  "reflection.pictures": z.object({
    limit: z.number().int().min(1).max(24).default(8),
  }),
  "permission.respond": z.object({
    requestId: z.string(),
    /** Chosen option; null cancels the request (the agent treats it as denied). */
    optionId: z.string().nullable(),
  }),
  /** Answer an agent's question (chat guests and up). `answers` and `notes` are keyed by question text. */
  "ask.answer": z.object({
    sessionId: SessionRefSchema,
    askId: z.string(),
    answers: AskAnswersSchema,
    notes: AskNotesSchema.optional(),
  }),
  /** Decline to answer; the agent is told, with `reason` if given. */
  "ask.dismiss": z.object({
    sessionId: SessionRefSchema,
    askId: z.string(),
    reason: z.string().max(ASK_LIMITS.text).optional(),
  }),
  /** Every ask of the session and its subagents. Result: AskInfo[]. */
  "ask.list": z.object({
    sessionId: SessionRefSchema,
  }),
  "macros.list": z.object({
    /** A peer session (`@<deviceId>/<id>`) lists the macros and skills that device offers it. */
    sessionId: SessionRefSchema.optional(),
    cwd: z.string().optional(),
  }),
  /**
   * Files and folders in the session's working folder whose path matches `query`
   * (an empty query lists the top level), for `@file` mentions on remote clients.
   * Never looks outside that folder. Result: FileSearchResult.
   */
  "files.search": z.object({
    sessionId: SessionRefSchema,
    query: z.string().max(200),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  /**
   * Owner only. Whether files the session's transcript names (see
   * `transcriptFilePaths`) are there and which are folders, for path chips,
   * plus the folders a chip's label is shown relative to. A path the
   * transcript doesn't name reads as missing. A peer session
   * (`@<device>/<id>`) is answered by the device that owns it.
   * Result: FilesStatResult.
   */
  "files.stat": z.object({
    sessionId: SessionRefSchema,
    paths: z.array(z.string().max(1024)).max(64),
  }),
  /**
   * Owner only. Sets the approval mode: the default with neither `agentId` nor
   * `sessionId`, else that agent's or that session's (null clears it back to
   * the level above). It applies from the next tool call. `enabled` is the
   * old boolean (true: manual, false: unrestricted). Result: ApprovalsInfo.
   */
  "approvals.set": z.object({
    enabled: z.boolean().optional(),
    mode: ApprovalModeSchema.nullable().optional(),
    agentId: z.string().max(80).optional(),
    sessionId: SessionRefSchema.optional(),
  }),
  /** Owner only. The approval settings, and with `sessionId` that session's. Result: ApprovalsInfo. */
  "approvals.get": z.object({
    sessionId: SessionRefSchema.optional(),
  }),
  /**
   * Owner only. Sets the reviewer (globally, for an agent or for a session;
   * null clears an agent's or session's back to the level above) and the
   * protected list. Result: ApprovalsInfo.
   */
  "approvals.configure": z.object({
    reviewer: ReviewerConfigSchema.nullable().optional(),
    agentId: z.string().max(80).optional(),
    sessionId: SessionRefSchema.optional(),
    protectedProcesses: z.array(z.string().max(200)).max(64).optional(),
  }),
  /**
   * Allow an action the reviewer denied: once (the agent is told it may run
   * it again), or `always` (a session rule for commands that start the same
   * way). Drive guests and up, in their session. Result: { ok }.
   */
  "approvals.allowDenied": z.object({
    sessionId: SessionRefSchema,
    toolId: z.string().max(80),
    always: z.boolean().optional(),
  }),
  /**
   * Owner only. Undoes the `tc memory` save or delete of a session's row (`ToolRunInfo.memoryUndo`):
   * the memory files go back to what they were, the row says "undone" and the agent is told.
   * Result: the updated ToolRunInfo.
   */
  "memory.undo": z.object({
    sessionId: SessionRefSchema,
    toolId: z.string().max(80),
    subagentId: z.string().max(80).optional(),
  }),
  /** Owner only. Sets or resets the preferred concrete model & reasoning level for the Licensing subagent. */
  "licensing.set": z.object({
    provider: z.string().optional(),
    model: z.string().nullable(),
    reasoning: ReasoningLevelSchema.optional(),
  }),
  "skills.setEnabled": z.object({
    skillId: z.string(),
    enabled: z.boolean(),
    sessionId: SessionRefSchema.optional(),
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
    sessionId: SessionRefSchema,
    instructions: z.string().optional(),
  }),
  "context.usage": z.object({
    sessionId: SessionRefSchema,
  }),
  /**
   * `/clear`: the conversation (main, or a subagent's) starts fresh. By
   * default its transcript goes too: the log is archived in the session's
   * folder and a new one begins (response files stay on disk). `keep`
   * (`/clear keep`): only the model's context is cut, at an inline boundary.
   * Result: `{ compaction }` (keep), `{ archiveId }` (default), or `{ note }`.
   */
  "context.clear": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
    keep: z.boolean().optional(),
  }),
  /** Undo a `/clear` while nothing has followed it: `clearId` is the boundary's id or the archive's. */
  "context.restore": z.object({
    sessionId: SessionRefSchema,
    subagentId: SafeIdSchema.optional(),
    clearId: z.string(),
  }),
  "browser.opened": z.object({
    sessionId: SafeIdSchema,
    // Older desktops send `width: null` / `height: null` for a tab that fits the window.
    browser: BrowserTabInfoSchema.extend({
      width: z.number().int().positive().nullish().transform((v) => v ?? undefined),
      height: z.number().int().positive().nullish().transform((v) => v ?? undefined),
    }),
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
  /** A desktop's answer to a `browser.command`. Older desktops send `error: null` on success. */
  "browser.commandResult": z.object({
    requestId: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().nullish(),
  }),
  "tab.commandResult": z.object({
    requestId: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().nullish(),
  }),

  // --- Daemon settings (owner only) ---
  /** Result: DaemonSettingsInfo. */
  "settings.get": z.object({}),
  /**
   * Change some settings. Result: DaemonSettingsInfo (also broadcast as `settings.updated`).
   * `endpoints` replaces the whole list, matched to the saved ones by `id` (a changed `name`
   * renames; an entry without `id` is the saved one of that name, else a new endpoint whose id
   * the daemon makes from its name). An entry without `apiKey` keeps the saved key, and
   * `apiKey: ""` clears it.
   */
  "settings.set": z.object({
    availableToDevices: z.boolean().optional(),
    pushIdleMinutes: z.number().int().min(1).max(240).optional(),
    endpoints: z.array(OpenAICompatEndpointInputSchema).max(32).optional(),
    appIcon: AppIconSchema.optional(),
    memory: z.boolean().optional(),
    webSearch: WebSearchSettingsSchema.optional(),
    magicImages: MagicImagesSetSchema.optional(),
    voice: VoiceSetSchema.optional(),
    openSearchResults: z.boolean().optional(),
    sandboxTools: SandboxToolsSettingsSchema.optional(),
  }),

  /** Check necessary and optional dependencies on this device. */
  "dependencies.status": z.object({}),

  /** Opt-in install or enable an optional/necessary dependency on this device. */
  "dependencies.install": z.object({
    target: DependencyInstallTargetSchema,
  }),

  /** Register a new Openverse API key on behalf of the owner (`POST /v1/auth_tokens/register/`). */
  "magicImages.register": z.object({
    name: z.string().min(1).max(128),
    email: z.string().email().max(256),
  }),

  /** Mesh peer opt-in SearXNG proxy: query this device's local SearXNG when `webSearch.shareSearxng` is enabled. */
  "web.search": z.object({
    query: z.string().min(1).max(1000),
    limit: z.number().int().min(1).max(20).optional(),
  }),

  // --- Discord (owner only): chat with teacode from Discord ---
  /**
   * Check a bot token with Discord, save it, make this device the Discord host and
   * (re)start the bot. The app's owner (or its team's members) is the teacode owner.
   * Result: DiscordConfigureResult.
   */
  "discord.configure": z.object({ token: z.string().min(1).max(512) }),
  /** Result: DiscordStatus. */
  "discord.status": z.object({}),
  /** Stop the bot and turn it off (the token is kept). Result: DiscordStatus. */
  "discord.disable": z.object({}),
  /** Turn the bot back on with the stored token and make this device the host. Result: DiscordConfigureResult. */
  "discord.enable": z.object({}),
  /** Stop the bot and remove the token and app ids (the databases stay). Result: DiscordStatus. */
  "discord.forget": z.object({}),
  /** Discord automations (made by agents with `tc discord automation add`). Result: { enabled, automations: AutomationInfo[] }. */
  "discord.automations.list": z.object({}),
  /** Result: the automation's AutomationInfo. */
  "discord.automations.pause": z.object({ id: z.string().min(1).max(64) }),
  /** Result: the automation's AutomationInfo (it runs again; a refused intent is asked for again). */
  "discord.automations.resume": z.object({ id: z.string().min(1).max(64) }),
  /** Remove it with its script and logs. Result: { removed: boolean }. */
  "discord.automations.remove": z.object({ id: z.string().min(1).max(64) }),
  /** The kill switch (`settings.discord.automationsEnabled`); off stops runs in flight. Result: { enabled }. */
  "discord.automations.setEnabled": z.object({ enabled: z.boolean() }),
  /**
   * The models everyone but the owner may use from Discord (`provider/id`, in order; the first is
   * their default). An empty list: just the daemon's default model. Result: DiscordStatus.
   */
  "discord.guestModels.set": z.object({ models: z.array(z.string().min(1).max(200)).max(100) }),
  /** The folder network grants of sandboxed sessions (owner only). Result: { grants: SandboxGrantInfo[] }. */
  "sandbox.grants.list": z.object({}),
  /** Revoke one folder grant (port null: the any-port grant). Result: { revoked: boolean, grants: SandboxGrantInfo[] }. */
  "sandbox.grants.revoke": z.object({
    cwd: z.string().min(1).max(4096),
    host: z.string().min(1).max(300),
    port: z.number().int().min(1).max(65535).nullable(),
  }),

  // --- Prose lab (owner only): the Discord writing guide tried on real turns (discord/prose-lab.ts) ---
  /** Result: ProseLabInfo. */
  "proseLab.get": z.object({}),
  /** Write the guide's source file, keeping its line endings; refused in the compiled daemon. Result: ProseLabInfo. */
  "proseLab.save": z.object({ prose: z.string().max(200_000) }),
  /**
   * Answer `message` in a hidden Discord session written by `prose`, after `history`
   * (earlier exchanges, as finished turns), with `model`'s agent, tools on. The turn
   * streams as the session's events, to connections subscribed to it: a client picks
   * `sessionId` (a new one) and subscribes first, so it sees the turn from its start
   * and knows its events from any other session's. Result: ProseLabRunResult.
   */
  "proseLab.run": z.object({
    sessionId: SafeIdSchema.optional(),
    prose: z.string().max(200_000),
    model: MentionSchema,
    history: z.array(z.object({ user: z.string().max(100_000), assistant: z.string().max(100_000) })).max(100),
    message: z.string().min(1).max(100_000),
    /** Who speaks, as the Discord context note names them (default: the owner). */
    author: z.object({ name: z.string().min(1).max(80) }).optional(),
  }),
  /** How the Discord adapter would post a finished lab turn. Result: ProseLabPreview. */
  "proseLab.preview": z.object({ sessionId: SafeIdSchema, turnId: z.string().min(1).max(100) }),
  /** Delete lab sessions (other sessions are left alone). Result: { discarded: number }. */
  "proseLab.discard": z.object({ sessionIds: z.array(SafeIdSchema).max(1000) }),

  // --- Fine Tune (owner only): Discord rewrites of teapilot's answers, as DPO pairs (daemon finetune/) ---
  /** Pairs by status (default pending and accepted and dropped), newest first. Result: FineTuneListResult. */
  "finetune.list": z.object({
    status: z.array(FineTuneStatusSchema).max(4).optional(),
    model: z.string().max(300).optional(),
  }),
  /**
   * Keep a pair (`chosen`: the owner's edit of the rewrite) or drop it. Dropping the rewrite an
   * answer shows on Discord takes it off the message. Result: FineTunePairInfo.
   */
  "finetune.review": z.object({
    id: z.string().min(1).max(100),
    action: z.enum(["keep", "drop"]),
    chosen: z.string().min(1).max(20_000).optional(),
  }),
  /**
   * The accepted pairs as JSONL in TRL's conversational preference format, for DPOTrainer.
   * `model`: only that model's (`provider/id`). `includeThinking`: the model's reasoning on its
   * messages (default off). `dropToolSteps`: leave tool calls and results out of the prompt (default off).
   * Result: FineTuneExportResult.
   */
  "finetune.export": z.object({
    model: z.string().max(300).optional(),
    includeThinking: z.boolean().optional(),
    dropToolSteps: z.boolean().optional(),
  }),

  // --- Tips (owner only): decisions left for the user (see tips.ts) ---
  /** Open tips, and any being run or just run. Result: TipInfo[]. */
  "tips.list": z.object({}),
  /**
   * Run a tip's action, exactly the command it shows. Result: TipInfo (state "running");
   * the outcome follows in `tips.updated`.
   */
  "tip.accept": z.object({ tipId: z.string() }),
  /** Close a tip: "Not now" puts it off for a few days, `forever` ("Don't show again") for good. Result: { ok }. */
  "tip.dismiss": z.object({ tipId: z.string(), forever: z.boolean().optional() }),

  // --- teacode Mesh: peers (owner only, except the auth.peerLink handshake) ---
  /** Result: PeerInfo[] from the last discovery (linked peers first). */
  "peers.list": z.object({}),
  /** Re-scan the tailnet (and SSH config) now. Result: PeerInfo[]. */
  "peers.discover": z.object({}),
  /**
   * Link a tailnet device: calls its `auth.peerLink`. A device of the same Tailscale
   * user links without a code; any other needs the pairing `code` shown on it.
   * Result: PeerInfo.
   */
  "peer.link": z
    .object({
      deviceId: z.string().optional(),
      dnsName: z.string().optional(),
      code: z.string().optional(),
    })
    .refine((p) => Boolean(p.deviceId || p.dnsName), "Give deviceId or dnsName"),
  /** Forget a linked peer (and revoke its device record here). Result: { ok }. */
  "peer.unlink": z.object({ deviceId: z.string() }),
  /** A linked device's settings, asked of it over the mesh (secrets only as `has…`). Result: DaemonSettingsInfo. */
  "peer.settings.get": z.object({ deviceId: z.string().min(1).max(128) }),
  /**
   * Change a linked device's settings over the mesh: only what `RemoteSettingsPatchSchema`
   * allows (no keys or tokens, no model servers, not "Available to my devices").
   * Result: that device's DaemonSettingsInfo.
   */
  "peer.settings.set": z.object({ deviceId: z.string().min(1).max(128), patch: RemoteSettingsPatchSchema }),
  /** A linked device's optional tools (its `dependencies.status`). */
  "peer.dependencies.status": z.object({ deviceId: z.string().min(1).max(128) }),
  /**
   * Install or remove a linked device's voice downloads over the mesh. Result: as
   * `dependencies.install` there. A background install reports through
   * `peer.dependencies.status`.
   */
  "peer.dependencies.install": z.object({ deviceId: z.string().min(1).max(128), target: RemoteDependencyInstallTargetSchema }),
  /**
   * Install (or with `upgrade`, update) teacode on a device over SSH, start it at logon,
   * serve it on the tailnet and link it. `target` is an SSH host or alias, or a peer's
   * deviceId. Progress streams as `peer.install.progress`. Result: { ok, target }.
   */
  "peer.install": z.object({
    target: z.string().min(1).max(255),
    upgrade: z.boolean().optional(),
    /** Also set up the sandbox for Discord friends there (needs an administrator account on Windows). */
    sandbox: z.boolean().optional(),
  }),
  /**
   * Peer-side link handshake, sent by another daemon *before* auth.hello. Accepted only on
   * the tailnet `serve` gateway. Linking without `code` requires the Tailscale-User-Login
   * header (set by tailscale serve) to be this daemon's own Tailscale user; otherwise `code`
   * must be a live pairing code. Result: PeerLinkResult.
   */
  "auth.peerLink": z.object({
    identity: DaemonIdentitySchema,
    /** Where the caller is served, so this daemon can link back. */
    url: z.string().url().optional(),
    /** An owner-device token the caller minted for this daemon, so the link works both ways. */
    reciprocalToken: z.string().min(16).max(512).optional(),
    code: z.string().optional(),
  }),

  // --- Model streaming between linked daemons (owner only; callers are linked daemons) ---
  /**
   * Run one model call here and stream it back to the calling connection as `model.chunk`
   * events tagged with `requestId`, ending with a `done` or `error` chunk.
   * Result: { accepted: true }.
   */
  "model.stream": z.object({
    requestId: z.string().min(1).max(128),
    request: WireStreamRequestSchema,
  }),
  /** Abort a `model.stream` started on this connection. Result: { ok }. */
  "model.stream.cancel": z.object({ requestId: z.string().min(1).max(128) }),

  // --- MCP servers (owner only) ---
  /**
   * Result: McpServerInfo[] for this device and (with `includePeers`, the default) every
   * linked device. `device` limits it to one device.
   */
  "mcp.list": z.object({
    device: z.string().optional(),
    includePeers: z.boolean().optional(),
    /** Reconnect servers in error and re-list their tools. */
    refresh: z.boolean().optional(),
  }),
  /** Turn a server on or off for every agent. `device` omitted = this device. Result: McpServerInfo. */
  "mcp.setEnabled": z.object({
    serverId: z.string(),
    device: z.string().optional(),
    enabled: z.boolean(),
  }),
  /** Add a server to ~/.teacode/mcp.json on this device. Result: McpServerInfo. */
  "mcp.add": z
    .object({
      name: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/, "Use letters, digits, '.', '_' or '-'"),
      transport: McpTransportSchema,
      command: z.string().optional(),
      args: z.array(z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      url: z.string().url().optional(),
      headers: z.record(z.string(), z.string()).optional(),
    })
    .refine((p) => (p.transport === "stdio" ? Boolean(p.command) : Boolean(p.url)), "stdio needs command; http/sse need url"),
  /** Remove a server added with mcp.add (imported servers can only be disabled). Result: { ok }. */
  "mcp.remove": z.object({ serverId: z.string() }),
  /** Restart (reconnect) a server. Result: McpServerInfo. */
  "mcp.restart": z.object({ serverId: z.string(), device: z.string().optional() }),
  /** Call a tool on a server hosted here (used by linked peers). Result: McpCallResult. */
  "mcp.call": z.object({
    serverId: z.string(),
    tool: z.string(),
    arguments: z.record(z.string(), z.unknown()).default({}),
  }),
} as const;

export type RpcMethodName = keyof typeof RpcMethods;

/**
 * Methods whose session param may be namespaced (`@<deviceId>/<id>`), and
 * which param that is. The daemon routes a namespaced call to the owning
 * peer; every other method only ever addresses this daemon's own sessions.
 */
export const SESSION_REF_PARAMS = {
  "session.get": "id",
  "session.delete": "id",
  "session.resume": "id",
  "session.subscribe": "id",
  "session.unsubscribe": "id",
  "session.setCwd": "sessionId",
  "session.setAdapters": "sessionId",
  "session.rename": "id",
  "chat.send": "sessionId",
  "chat.stop": "sessionId",
  "subagent.close": "sessionId",
  "tool.stop": "sessionId",
  "tool.background": "sessionId",
  "tool.command": "sessionId",
  "message.sendNow": "sessionId",
  "message.edit": "sessionId",
  "message.retract": "sessionId",
  "schedule.update": "sessionId",
  "schedule.remove": "sessionId",
  "schedule.move": "sessionId",
  "schedule.sendNow": "sessionId",
  "schedule.resume": "sessionId",
  "section.pin": "sessionId",
  "section.unpin": "sessionId",
  "section.toggleCheckbox": "sessionId",
  "files.search": "sessionId",
  "files.stat": "sessionId",
  "compaction.run": "sessionId",
  "context.usage": "sessionId",
  "context.clear": "sessionId",
  "context.restore": "sessionId",
  "macros.list": "sessionId",
  "skills.setEnabled": "sessionId",
  "ask.answer": "sessionId",
  "ask.dismiss": "sessionId",
  "ask.list": "sessionId",
} as const satisfies Partial<Record<RpcMethodName, "id" | "sessionId">>;
export type SessionRefMethod = keyof typeof SESSION_REF_PARAMS;

export const AuthHelloResultSchema = z.object({
  principal: PrincipalSchema,
  /** PROTOCOL_VERSION of the daemon (1 from daemons before teacode Mesh). */
  protocolVersion: z.number().int().positive(),
  /** Feature sets this daemon supports (absent from version 1 daemons). */
  capabilities: z.array(DaemonCapabilitySchema).default([]),
  /** This daemon's identity (absent from version 1 daemons). */
  identity: DaemonIdentitySchema.optional(),
  /** The daemon host's name, for display. */
  host: z.string(),
  /** The default approval mode is not "unrestricted" (for older clients; see approvalMode). */
  approvals: z.boolean().default(false),
  /** The default approval mode (see ApprovalModeSchema); set with /approvals. */
  approvalMode: ApprovalModeSchema.optional(),
  /** Saved concrete model & reasoning preference for the Licensing subagent, if customized. */
  licensing: LicensingPreferenceSchema.nullable().optional(),
});
export type AuthHelloResult = z.infer<typeof AuthHelloResultSchema>;

export const FileSearchHitSchema = z.object({
  /** Relative to the session's working folder, with forward slashes. */
  path: z.string(),
  kind: z.enum(["file", "dir"]),
  /** Absolute path, as `chat.send` `files` expects it. */
  absolutePath: z.string(),
});
export type FileSearchHit = z.infer<typeof FileSearchHitSchema>;

export const FileSearchResultSchema = z.object({
  files: z.array(FileSearchHitSchema),
});
export type FileSearchResult = z.infer<typeof FileSearchResultSchema>;

export const FileStatEntrySchema = z.object({
  /** As asked. */
  path: z.string(),
  /** Where it resolves on the daemon's machine; absent for a path the transcript doesn't name. */
  absolutePath: z.string().optional(),
  exists: z.boolean(),
  dir: z.boolean(),
});
export type FileStatEntry = z.infer<typeof FileStatEntrySchema>;

export const FilesStatResultSchema = z.object({
  /** The daemon user's home folder. */
  home: z.string(),
  /** The session's working folder, resolved. */
  cwd: z.string().nullable(),
  /** The git repository holding `cwd`, if any. */
  repoRoot: z.string().nullable(),
  entries: z.array(FileStatEntrySchema),
});
export type FilesStatResult = z.infer<typeof FilesStatResultSchema>;

export const PairingCodeSchema = z.object({
  /** Shown as XXXX-XXXX; accepted with or without the dash, any case. */
  code: z.string(),
  expiresAt: z.string(),
  /**
   * Where another device can pair, best first. While served on the tailnet this is the
   * HTTPS URL (open it and enter the code, or scan `${url}#pair=${code}`). Otherwise only
   * the loopback ws:// URL (same machine). LAN addresses are never offered.
   */
  addresses: z.array(z.string()),
});
export type PairingCode = z.infer<typeof PairingCodeSchema>;

export const TailscaleStatusSchema = z.object({
  installed: z.boolean(),
  /** Running and logged in. */
  running: z.boolean(),
  /** e.g. "cayd-pc.tail1234.ts.net" (no trailing dot). */
  dnsName: z.string().optional(),
  /** HTTPS certificates are enabled for the tailnet (needed by serve and funnel). */
  httpsEnabled: z.boolean().optional(),
  /** This node may use Funnel (tailnet policy). */
  funnelAllowed: z.boolean().optional(),
  /** One short, actionable line when something blocks serve/share. */
  problem: z.string().optional(),
});
export type TailscaleStatus = z.infer<typeof TailscaleStatusSchema>;

export const RemoteStatusSchema = z.object({
  tailscale: TailscaleStatusSchema,
  /** Owner access from other tailnet devices (phone app + pairing). */
  serve: z.object({ active: z.boolean(), url: z.string().optional() }),
  /** One session on the public internet for invited guests. Invite links are `${url}#invite=${token}`. */
  share: z.object({ active: z.boolean(), sessionId: z.string().optional(), url: z.string().optional() }),
});
export type RemoteStatus = z.infer<typeof RemoteStatusSchema>;

/** JSON-RPC error codes the access layer uses. */
export const RpcErrorCodes = {
  /** auth.hello missing, or token unknown/expired/revoked. The connection closes. */
  unauthenticated: -32001,
  /** Authenticated, but this principal may not call this method (or touch this session). */
  forbidden: -32003,
  /** Too many bad pairing codes; try again later. */
  rateLimited: -32029,
  /** The daemon knows the method but doesn't implement it (yet), e.g. a Mesh feature it lacks. */
  notImplemented: -32010,
} as const;

// ---------------------------------------------------------------------------
// Daemon -> Client Streamed Events (JSON-RPC Notifications)
// ---------------------------------------------------------------------------

export const DaemonEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("session.updated"),
    session: SessionSummarySchema,
  }),
  /** A session was deleted (by anyone); clients drop it from lists, tabs and drafts. */
  z.object({
    type: z.literal("session.deleted"),
    sessionId: z.string(),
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
    /** `provider/id` of the model that ran it. */
    model: z.string().optional(),
    perf: TurnPerfSchema.optional(),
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
    /** Who is writing it, so a reply names its author while it streams. */
    author: SectionAuthorSchema.optional(),
    subagentId: z.string().optional(),
    /**
     * When the reply began, by the daemon's clock: a client places it among
     * the turn's tools by this rather than its own clock. Older daemons: none.
     */
    createdAt: z.string().optional(),
  }),
  z.object({
    type: z.literal("section.updated"),
    sessionId: z.string(),
    section: ChatSectionSchema,
  }),
  /**
   * A reply that streamed (`section.delta`) but will never be written: it was
   * cut off at the token limit before saying anything usable, and the step is
   * asked again. Clients remove what they showed of it.
   */
  z.object({
    type: z.literal("section.dropped"),
    sessionId: z.string(),
    sectionId: z.string(),
    subagentId: z.string().optional(),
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
    parentSubagentId: z.string().optional(),
    title: z.string().optional(),
    model: z.string(),
    displayName: z.string().optional(),
    effort: ReasoningLevelSchema.optional(),
    prompt: z.string(),
    createdAt: z.string().optional(),
    /** A vendor agent's own subagent (see SubagentDetail.vendor). */
    vendor: z.literal("claude-code").optional(),
    agentType: z.string().optional(),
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
    startedAt: z.string().optional(),
    trigger: z.enum(["manual", "auto"]).optional(),
  }),
  z.object({
    type: z.literal("compaction.finished"),
    sessionId: z.string(),
    compactedEntries: z.number(),
    summaryPreview: z.string(),
    /** The divider to draw (absent when nothing was compacted). */
    compaction: CompactionInfoSchema.optional(),
    /** Why nothing was compacted, or how it was done, when that's worth saying. */
    note: z.string().optional(),
  }),
  /**
   * `/clear` cut the context of a session (or one of its subagents), or a subagent's own context was
   * compacted (`compaction.kind` tells): the transcript draws `compaction` there.
   */
  z.object({
    type: z.literal("context.cleared"),
    sessionId: z.string(),
    subagentId: z.string().optional(),
    compaction: CompactionInfoSchema,
  }),
  /**
   * A default `/clear` started the conversation (main, or a subagent's) over,
   * or its Undo brought the archived one back: clients reload the session.
   */
  z.object({
    type: z.literal("session.cleared"),
    sessionId: z.string(),
    subagentId: z.string().optional(),
    archiveId: z.string(),
    restored: z.boolean().optional(),
  }),
  /** A `/clear keep` was undone: its divider goes. */
  z.object({
    type: z.literal("context.restored"),
    sessionId: z.string(),
    subagentId: z.string().optional(),
    clearId: z.string(),
  }),
  /** A session's context usage changed (after a turn or a compaction). */
  z.object({
    type: z.literal("context.updated"),
    sessionId: z.string(),
    usage: ContextUsageSchema,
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
    action: z.enum(["new", "page", "exec", "move", "input", "capture", "resize", "logs", "snapshot"]),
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
    type: z.literal("usage.updated"),
    usage: z.array(ProviderUsageSchema),
  }),
  z.object({
    type: z.literal("models.updated"),
    models: z.array(ModelInfoSchema),
  }),
  /** A vendor agent's slash commands changed (see agentCommands.list). */
  z.object({
    type: z.literal("agentCommands.updated"),
    provider: z.string(),
    commands: z.array(AgentCommandSchema),
  }),
  /** The agent's guess at the user's next prompt, for an empty composer; null takes it back. */
  z.object({
    type: z.literal("prompt.suggestion"),
    sessionId: z.string(),
    suggestion: z.string().nullable(),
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
  /** An agent asked the user something (`tc ask`). */
  z.object({
    type: z.literal("ask.created"),
    sessionId: z.string(),
    ask: AskInfoSchema,
  }),
  /** An ask changed (dismissed). */
  z.object({
    type: z.literal("ask.updated"),
    sessionId: z.string(),
    ask: AskInfoSchema,
  }),
  z.object({
    type: z.literal("ask.answered"),
    sessionId: z.string(),
    ask: AskInfoSchema,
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
    type: z.literal("schedule.updated"),
    sessionId: z.string(),
    schedule: ScheduleStateSchema,
  }),
  /** An unread message was read, edited or retracted. `message` is absent when retracted. */
  z.object({
    type: z.literal("message.updated"),
    sessionId: z.string(),
    subagentId: z.string().optional(),
    messageId: z.string(),
    message: UserMessageSchema.optional(),
  }),
  /** Owner only. */
  z.object({
    type: z.literal("remote.updated"),
    status: RemoteStatusSchema,
  }),
  /** Approval prompts were turned on or off (see `approvals.set`). */
  z.object({
    type: z.literal("approvals.updated"),
    /** The default mode is not "unrestricted". */
    enabled: z.boolean(),
    /** The default mode. */
    mode: ApprovalModeSchema.optional(),
    /** Set when one session's mode changed (its override, or the circuit breaker): its mode now. */
    session: z.object({ id: z.string(), mode: ApprovalModeSchema }).optional(),
  }),
  /** Licensing subagent model/reasoning preference changed (see `licensing.set`). */
  z.object({
    type: z.literal("licensing.updated"),
    licensing: LicensingPreferenceSchema.nullable(),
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
  /** Owner only: daemon settings changed (see `settings.set`). */
  z.object({
    type: z.literal("settings.updated"),
    settings: DaemonSettingsInfoSchema,
  }),
  /** Owner only: the peer list or a peer's state, RTT or reachability changed. */
  z.object({
    type: z.literal("peers.updated"),
    peers: z.array(PeerInfoSchema),
  }),
  /** Owner only: a step of a `peer.install` started, finished or failed. */
  z.object({
    type: z.literal("peer.install.progress"),
    ...PeerInstallProgressSchema.shape,
  }),
  /** Sent only to the connection that called `model.stream`. */
  z.object({
    type: z.literal("model.chunk"),
    requestId: z.string(),
    chunk: WireStreamChunkSchema,
  }),
  /** Owner only: the tips changed (every tip `tips.list` would return). */
  z.object({
    type: z.literal("tips.updated"),
    tips: z.array(TipInfoSchema),
  }),
  /** Owner only: MCP servers, their status, tools or toggles changed (here or on a linked device). */
  z.object({
    type: z.literal("mcp.updated"),
    servers: z.array(McpServerInfoSchema),
  }),
]);
export type DaemonEvent = z.infer<typeof DaemonEventSchema>;

export const RpcNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.literal("event"),
  params: DaemonEventSchema,
});
export type RpcNotification = z.infer<typeof RpcNotificationSchema>;
