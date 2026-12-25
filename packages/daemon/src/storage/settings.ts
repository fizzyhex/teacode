import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AppIconSchema,
  ReasoningLevelSchema,
  type ReasoningLevel,
  DEFAULT_APP_ICON,
  appIconHasForm,
  type AppIcon,
  ApprovalModeSchema,
  ReviewerConfigSchema,
  type ApprovalMode,
  type ApprovalsConfig,
  type ReviewerConfig,
  LicensingPreferenceSchema,
  MODEL_NICKNAME_MAX,
  ENDPOINT_ID_PATTERN,
  OpenAICompatEndpointSchema,
  type DaemonSettingsInfo,
  type OpenAICompatEndpointInput,
  type LicensingPreference,
  type OpenAICompatEndpoint,
  WebSearchBackendSchema,
  type WebSearchBackend,
  type WebSearchSettingsInfo,
  MagicImagesLicenceSchema,
  type MagicImagesLicence,
  type MagicImagesSetInput,
  type VoiceSetInput,
  type SandboxToolsSettings,
} from "@teacode/protocol";
import { writePrivateFileAtomic } from "../auth/tokens.ts";
import { cleanIdleMinutes } from "../push/attendance.ts";
import { DEFAULT_VOICE_MODELS } from "../discord/voice/models.ts";

/** Daemon-wide settings kept in `<TEACODE_HOME>/settings.json`. */
export interface DaemonSettings {
  /**
   * Approval modes, reviewers and the protected list (Settings -> Approvals,
   * /approvals). Unrestricted by default. Kept as `approvalMode`,
   * `agentApprovalModes`, `reviewer`, `agentReviewers` and `protectedProcesses`;
   * an older file's `approvals: true` reads as Manual approvals.
   */
  approvals: ApprovalsConfig;
  /** Preferred model & reasoning level for the Licensing subagent (null = auto default). */
  licensing: LicensingPreference | null;
  /**
   * "Available to my devices": keep `tailscale serve` on, and start it at boot, so
   * linked devices can reach this daemon. Off by default.
   */
  availableToDevices: boolean;
  /** OpenAI-compatible endpoints the owner added (vLLM, proxies...). Keys stay in this file (0600). */
  endpoints: OpenAICompatEndpoint[];
  /** Model nicknames by `<provider>/<model id>` (see models.setNickname). */
  nicknames: Record<string, string>;
  /** Per-model behaviour settings that are on, by `<provider>/<model id>` (see models.setBehavior). */
  modelBehaviors: Record<string, ModelBehaviors>;
  /**
   * The owner's default model, `<provider>/<model id>` (see models.setDefault):
   * where a message goes when it names no model and its session has none yet.
   */
  defaultModel?: string;
  /**
   * When the default model was last changed (see changedDefaultModel). Only ever compared
   * for equality: a session's picked model counts while it was picked under this value.
   */
  defaultModelSince?: string;
  /** Phone notifications wait until this machine has had no input for this many minutes. */
  pushIdleMinutes: number;
  /**
   * Where a new session without a folder gets its own (`<sessionsRoot>/<name>`, made at the
   * first message). `~` starts at the home folder. Edit settings.json to change it.
   */
  sessionsRoot: string;
  /** The app icon on this device (Devices -> This device -> App icon). */
  appIcon: AppIcon;
  /** Agent memory across sessions (Devices -> This device -> Memory; see memory/). Off by default. */
  memory: boolean;
  /** Web search backend configuration (e.g. self-hosted SearXNG URL). */
  webSearch?: WebSearchSettings;
  /** Magic images (Openverse stock photos). Secret stays in settings.json (0600) and is never sent to clients. */
  magicImages?: MagicImagesSettings;
  /** Opt-in sandbox toolchain (pandoc/ImageMagick/ripgrep/Remotion) and uv Python/yt-dlp. Off by default. */
  sandboxTools?: SandboxToolsSettings;
  /** Discord voice calls (opt-in downloads). The ElevenLabs key stays here and is never sent to clients. */
  voice?: VoiceSettings;
  /**
   * "Open sites from web results without asking" (Devices -> This device): in a sandboxed
   * session, the sites a `tc web_search` returned open without an ask until the turn ends
   * (sandbox/service.ts). On by default; kept as `openSearchResults: false` when off.
   */
  openSearchResults: boolean;
  /**
   * The Discord bot (`discord.configure`). The token stays in this file (0600): it is
   * never sent to clients and never put in an agent's environment.
   */
  discord?: DiscordSettings;
}

export interface WebSearchSettings {
  /** "auto" (SearXNG if configured, else donsetch), "searxng", "donsetch", or "none". */
  backend?: WebSearchBackend;
  /** Base URL of a self-hosted SearXNG instance with JSON format enabled (e.g. `http://127.0.0.1:8888`). */
  searxngUrl?: string;
  /** Linked mesh peer `deviceId` whose shared SearXNG instance to use. */
  peerId?: string;
  /** Opt-in: allow linked mesh peers to query this device's local SearXNG instance. */
  shareSearxng?: boolean;
}

export interface MagicImagesSettings {
  enabled: boolean;
  clientId?: string;
  clientSecret?: string;
  verified?: boolean;
  licence: MagicImagesLicence;
  /** Hide sensitive/mature images (`mature=false`). On by default. */
  hideSensitive: boolean;
}

export interface VoiceSettings {
  enabled: boolean;
  /** Model ids (discord/voice/models.ts); absent: the defaults. */
  asr?: string;
  tts?: string;
  /** CPU threads per speech model (default 2). */
  threads?: number;
  /** Overrides of discord/voice/knobs.ts (edit settings.json to tune). */
  knobs?: Record<string, number>;
  /** The owner's own ElevenLabs key (cloned voices). */
  elevenLabsKey?: string;
  /** Saved voice clones (/clone), in that key's ElevenLabs account. */
  clones?: VoiceClone[];
  /** The clone the agent talks in (its voice id); absent: its own voice. */
  current?: string;
  /** How hard it thinks in a call it talks in (`/voice effort`); absent: medium. "session": the session's own. */
  reasoning?: ReasoningLevel | "session";
}

export interface VoiceClone {
  name: string;
  /** ElevenLabs voice id. */
  voiceId: string;
  /** The Discord user whose speech it was made from (cloning them again replaces it). */
  userId?: string;
  createdAt: string;
}

function parseClones(raw: unknown): VoiceClone[] {
  if (!Array.isArray(raw)) return [];
  const out: VoiceClone[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const r = c as Record<string, unknown>;
    if (typeof r.name !== "string" || !r.name.trim() || typeof r.voiceId !== "string" || !r.voiceId.trim()) continue;
    out.push({
      name: r.name.trim(),
      voiceId: r.voiceId.trim(),
      ...(typeof r.userId === "string" && r.userId ? { userId: r.userId } : {}),
      createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date(0).toISOString(),
    });
  }
  return out;
}

export function parseVoice(raw: unknown): VoiceSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const knobs: Record<string, number> = {};
  if (r.knobs && typeof r.knobs === "object" && !Array.isArray(r.knobs)) {
    for (const [k, v] of Object.entries(r.knobs as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v)) knobs[k] = v;
  }
  const threads = typeof r.threads === "number" && r.threads >= 1 && r.threads <= 16 ? Math.floor(r.threads) : undefined;
  const clones = parseClones(r.clones);
  const current = str(r.current) && clones.some((c) => c.voiceId === str(r.current)) ? str(r.current) : undefined;
  const reasoning = r.reasoning === "session" || ReasoningLevelSchema.safeParse(r.reasoning).success ? (r.reasoning as ReasoningLevel | "session") : undefined;
  const out: VoiceSettings = {
    enabled: r.enabled === true,
    ...(str(r.asr) ? { asr: str(r.asr) } : {}),
    ...(str(r.tts) ? { tts: str(r.tts) } : {}),
    ...(threads ? { threads } : {}),
    ...(Object.keys(knobs).length ? { knobs } : {}),
    ...(str(r.elevenLabsKey) ? { elevenLabsKey: str(r.elevenLabsKey) } : {}),
    ...(clones.length ? { clones } : {}),
    ...(current ? { current } : {}),
    ...(reasoning ? { reasoning } : {}),
  };
  return out.enabled || Object.keys(out).length > 1 ? out : undefined;
}

export function mergeVoice(prev: VoiceSettings | undefined, patch: VoiceSetInput): VoiceSettings {
  const next: VoiceSettings = { ...(prev ?? { enabled: false }) };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.asr !== undefined) next.asr = patch.asr.trim() || undefined;
  if (patch.tts !== undefined) next.tts = patch.tts.trim() || undefined;
  if (patch.elevenLabsKey !== undefined) next.elevenLabsKey = patch.elevenLabsKey.trim() || undefined;
  return next;
}

export interface DiscordSettings {
  token: string;
  applicationId: string;
  botUserId: string;
  botName?: string;
  /** Discord users who are the teacode owner: the app's owner, or its team's members. */
  ownerIds: string[];
  /** The one device of a mesh that runs the bot (one gateway connection per token). */
  hostDeviceId: string;
  enabled: boolean;
  /** Discord automations may run (the kill switch; absent: true). */
  automationsEnabled?: boolean;
  /**
   * The models (`provider/id`, in order) everyone but the owner may use from Discord; the
   * first is their default. Unset or empty: just the daemon's default chat model.
   */
  guestModels?: string[];
  /** The owner's 🪙 on someone's message gives them one prompt (their next message there is answered) (5 minutes to use it). Owner-only toggle; absent: off. */
  coinPasses?: boolean;
}

function parseDiscord(raw: unknown): DiscordSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const token = str(r.token);
  const applicationId = str(r.applicationId);
  const botUserId = str(r.botUserId);
  const hostDeviceId = str(r.hostDeviceId);
  if (!token || !applicationId || !botUserId || !hostDeviceId) return undefined;
  const botName = str(r.botName);
  const guestModels = Array.isArray(r.guestModels)
    ? [...new Set(r.guestModels.map(str).filter((k): k is string => k !== undefined))]
    : [];
  return {
    token,
    applicationId,
    botUserId,
    ...(botName ? { botName } : {}),
    ownerIds: Array.isArray(r.ownerIds) ? r.ownerIds.filter((id): id is string => typeof id === "string" && /^\d+$/.test(id)) : [],
    hostDeviceId,
    enabled: r.enabled === true,
    ...(r.automationsEnabled === false ? { automationsEnabled: false } : {}),
    ...(guestModels.length > 0 ? { guestModels } : {}),
    ...(r.coinPasses === true ? { coinPasses: true } : {}),
  };
}

/** The sessions root when settings.json has none (kept here so settings has no dependency on session folders). */
const DEFAULT_SESSIONS_ROOT = "~/teacode";

export function settingsPath(home: string): string {
  return join(home, "settings.json");
}

function readRaw(home: string): Record<string, unknown> {
  try {
    const rawText = readFileSync(settingsPath(home), "utf8").replace(/^\uFEFF/, "");
    const parsed: unknown = JSON.parse(rawText);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    // Missing or unreadable: defaults.
    return {};
  }
}

/**
 * An id for an endpoint named `name`: its slug ("Strata Box" -> "strata-box"),
 * with "-2", "-3"... when `taken` has it.
 */
export function endpointIdFromName(name: string, taken: ReadonlySet<string> = new Set()): string {
  const slug =
    name
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "")
      .slice(0, 40)
      .replace(/[-.]+$/, "") || "endpoint";
  const lower = new Set([...taken].map((t) => t.toLowerCase()));
  if (!lower.has(slug)) return slug;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const id = `${slug.slice(0, 40 - suffix.length)}${suffix}`;
    if (!lower.has(id)) return id;
  }
}

/**
 * An entry as stored: one without `id` predates ids, when the name was the id
 * (a name that couldn't be one gets its slug).
 */
function withId(item: unknown): unknown {
  if (!item || typeof item !== "object" || Array.isArray(item)) return item;
  const r = item as Record<string, unknown>;
  if (typeof r.id === "string" || typeof r.name !== "string") return item;
  const id = ENDPOINT_ID_PATTERN.test(r.name) ? r.name : endpointIdFromName(r.name);
  return { id, ...r };
}

/** Valid entries only, first of each id. */
function parseEndpoints(raw: unknown): OpenAICompatEndpoint[] {
  if (!Array.isArray(raw)) return [];
  const out: OpenAICompatEndpoint[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = OpenAICompatEndpointSchema.safeParse(withId(item));
    if (!parsed.success || seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    const { autostart, ...rest } = parsed.data;
    out.push(autostart ? { ...rest, autostart } : rest);
  }
  return out;
}

/** The key a model's nickname is kept under. */
export function nicknameKey(provider: string, model: string): string {
  return `${provider}/${model}`;
}

/** A nickname as stored: one trimmed line of at most MODEL_NICKNAME_MAX characters; null for none. */
export function cleanNickname(raw: string | null | undefined): string | null {
  const one = (raw ?? "").replace(/[\s\p{Cc}]+/gu, " ").trim();
  if (!one) return null;
  return [...one].slice(0, MODEL_NICKNAME_MAX).join("").trim();
}

/**
 * A model's behaviour settings as stored: only the ones that differ from the
 * default. Stock mode is on by default (stored only as `stock: false` when the
 * owner turns it off); prose is off by default (stored only as `prose: true`).
 */
export interface ModelBehaviors {
  stock?: false;
  prose?: true;
}

function parseModelBehaviors(raw: unknown): Record<string, ModelBehaviors> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, ModelBehaviors> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key.includes("/") || !value || typeof value !== "object") continue;
    const v = value as Record<string, unknown>;
    // A stored `stock: true` predates stock mode being the default: it is the default now.
    const entry: ModelBehaviors = { ...(v.stock === false ? { stock: false } : {}), ...(v.prose === true ? { prose: true } : {}) };
    if (entry.stock === false || entry.prose) out[key] = entry;
  }
  return out;
}

function parseNicknames(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const nick = typeof value === "string" ? cleanNickname(value) : null;
    if (nick && key.includes("/")) out[key] = nick;
  }
  return out;
}

export function parseWebSearch(raw: unknown): WebSearchSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const parsedBackend = WebSearchBackendSchema.safeParse(r.backend);
  const backend = parsedBackend.success ? parsedBackend.data : undefined;
  const rawUrl = typeof r.searxngUrl === "string" ? r.searxngUrl.trim() : "";
  let searxngUrl: string | undefined;
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        searxngUrl = rawUrl.replace(/\/+$/, "");
      }
    } catch {
      // ignore invalid URL
    }
  }
  const peerId = typeof r.peerId === "string" && r.peerId.trim() ? r.peerId.trim() : undefined;
  const shareSearxng = r.shareSearxng === true ? true : undefined;
  if (!backend && !searxngUrl && !peerId && !shareSearxng) return undefined;
  return {
    ...(backend ? { backend } : {}),
    ...(searxngUrl ? { searxngUrl } : {}),
    ...(peerId ? { peerId } : {}),
    ...(shareSearxng ? { shareSearxng } : {}),
  };
}

export function parseMagicImages(raw: unknown): MagicImagesSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const clientId = str(r.clientId);
  const clientSecret = str(r.clientSecret);
  const parsedLicence = MagicImagesLicenceSchema.safeParse(r.licence);
  const licence: MagicImagesLicence = parsedLicence.success ? parsedLicence.data : "any";
  const hideSensitive = r.hideSensitive !== false;
  const enabled = r.enabled === true;
  const verified = Boolean(clientId && clientSecret && r.verified === true);
  if (!enabled && !clientId && !clientSecret && licence === "any" && hideSensitive) return undefined;
  return {
    enabled,
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(verified ? { verified: true } : {}),
    licence,
    hideSensitive,
  };
}

export function mergeMagicImages(
  prev: MagicImagesSettings | undefined,
  patch: MagicImagesSetInput,
): MagicImagesSettings {
  let clientId = prev?.clientId;
  let clientSecret = prev?.clientSecret;
  let verified = prev?.verified;
  if (patch.clearKey) {
    clientId = undefined;
    clientSecret = undefined;
    verified = undefined;
  } else {
    const nextId = patch.clientId?.trim();
    const nextSecret = patch.clientSecret?.trim();
    if (nextId !== undefined || nextSecret !== undefined) {
      if (nextId !== undefined) clientId = nextId || undefined;
      if (nextSecret !== undefined) clientSecret = nextSecret || undefined;
      // Changing credentials resets verified until headers confirm it.
      verified = undefined;
    }
  }
  return {
    enabled: patch.enabled ?? prev?.enabled ?? false,
    ...(clientId ? { clientId } : {}),
    ...(clientSecret ? { clientSecret } : {}),
    ...(verified && clientId && clientSecret ? { verified: true } : {}),
    licence: patch.licence ?? prev?.licence ?? "any",
    hideSensitive: patch.hideSensitive ?? prev?.hideSensitive ?? true,
  };
}

export function parseSandboxTools(raw: unknown): SandboxToolsSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const toolchain = r.toolchain === true ? true : undefined;
  const python = r.python === true ? true : undefined;
  if (!toolchain && !python) return undefined;
  return {
    ...(toolchain ? { toolchain } : {}),
    ...(python ? { python } : {}),
  };
}

/** Reads the settings; a missing or corrupt file gives the defaults. */
export function readSettings(home: string): DaemonSettings {
  const raw = readRaw(home);
  const parsedLicensing = LicensingPreferenceSchema.safeParse(raw.licensing);
  const discord = parseDiscord(raw.discord);
  const webSearch = parseWebSearch(raw.webSearch);
  const magicImages = parseMagicImages(raw.magicImages);
  const sandboxTools = parseSandboxTools(raw.sandboxTools);
  const voice = parseVoice(raw.voice);
  return {
    approvals: parseApprovals(raw),
    licensing: parsedLicensing.success ? parsedLicensing.data : null,
    availableToDevices: raw.availableToDevices === true,
    endpoints: parseEndpoints(raw.endpoints),
    nicknames: parseNicknames(raw.nicknames),
    modelBehaviors: parseModelBehaviors(raw.modelBehaviors),
    ...(typeof raw.defaultModel === "string" && raw.defaultModel.includes("/") ? { defaultModel: raw.defaultModel.trim() } : {}),
    ...(typeof raw.defaultModelSince === "string" && raw.defaultModelSince ? { defaultModelSince: raw.defaultModelSince } : {}),
    pushIdleMinutes: cleanIdleMinutes(raw.pushIdleMinutes),
    appIcon: parseAppIcon(raw.appIcon),
    memory: raw.memory === true,
    openSearchResults: raw.openSearchResults !== false,
    sessionsRoot: typeof raw.sessionsRoot === "string" && raw.sessionsRoot.trim() ? raw.sessionsRoot.trim() : DEFAULT_SESSIONS_ROOT,
    ...(webSearch ? { webSearch } : {}),
    ...(magicImages ? { magicImages } : {}),
    ...(sandboxTools ? { sandboxTools } : {}),
    ...(voice ? { voice } : {}),
    ...(discord ? { discord } : {}),
  };
}

/** A saved app icon, or the default; a form the variant lacks reads as detailed. */
export function parseAppIcon(raw: unknown): AppIcon {
  const parsed = AppIconSchema.safeParse(raw);
  if (!parsed.success) return { ...DEFAULT_APP_ICON };
  const { variant, form } = parsed.data;
  return { variant, form: appIconHasForm(variant, form) ? form : "detailed" };
}

/** The approval settings in settings.json (see DaemonSettings.approvals). */
function parseApprovals(raw: Record<string, unknown>): ApprovalsConfig {
  const mode = ApprovalModeSchema.safeParse(raw.approvalMode);
  const record = <T>(value: unknown, schema: { safeParse(v: unknown): { success: boolean; data?: T } }): Record<string, T> => {
    const out: Record<string, T> = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return out;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const parsed = schema.safeParse(v);
      if (parsed.success) out[k] = parsed.data as T;
    }
    return out;
  };
  const reviewer = ReviewerConfigSchema.safeParse(raw.reviewer);
  return {
    mode: mode.success ? mode.data : raw.approvals === true ? "manual" : "unrestricted",
    agentModes: record<ApprovalMode>(raw.agentApprovalModes, ApprovalModeSchema),
    reviewer: reviewer.success ? reviewer.data : { engine: "own" },
    agentReviewers: record<ReviewerConfig>(raw.agentReviewers, ReviewerConfigSchema),
    protectedProcesses: Array.isArray(raw.protectedProcesses)
      ? raw.protectedProcesses.filter((p): p is string => typeof p === "string" && p.trim() !== "").map((p) => p.trim())
      : [],
  };
}

/** Saves some settings (0600), keeping any other keys in the file. */
export function writeSettings(home: string, patch: Partial<DaemonSettings>): DaemonSettings {
  const { approvals, ...rest } = patch;
  const next: Record<string, unknown> = { ...readRaw(home), ...rest };
  if (approvals) {
    delete next.approvals;
    next.approvalMode = approvals.mode;
    next.agentApprovalModes = approvals.agentModes;
    next.reviewer = approvals.reviewer;
    next.agentReviewers = approvals.agentReviewers;
    next.protectedProcesses = approvals.protectedProcesses;
    for (const key of ["agentApprovalModes", "agentReviewers"] as const) {
      if (Object.keys(next[key] as object).length === 0) delete next[key];
    }
    if ((next.protectedProcesses as string[]).length === 0) delete next.protectedProcesses;
    if (approvals.reviewer.engine === "own" && !approvals.reviewer.model && !approvals.reviewer.rules) delete next.reviewer;
  }
  if (patch.licensing === null) {
    delete next.licensing;
  }
  if (patch.webSearch !== undefined) {
    const cleaned = parseWebSearch(patch.webSearch);
    if (cleaned) next.webSearch = cleaned;
    else delete next.webSearch;
  }
  // On is the default: only "off" is written down.
  if (patch.openSearchResults === true) delete next.openSearchResults;
  if (patch.magicImages !== undefined) {
    const cleaned = parseMagicImages(patch.magicImages);
    if (cleaned) next.magicImages = cleaned;
    else delete next.magicImages;
  }
  if (patch.voice !== undefined) {
    const cleaned = parseVoice(patch.voice);
    if (cleaned) next.voice = cleaned;
    else delete next.voice;
  }
  if (patch.sandboxTools !== undefined) {
    const cleaned = parseSandboxTools(patch.sandboxTools);
    if (cleaned) next.sandboxTools = cleaned;
    else delete next.sandboxTools;
  }
  // Endpoints saved before ids get theirs (the name they were known by) whenever the file is saved.
  if (!patch.endpoints && Array.isArray(next.endpoints)) next.endpoints = next.endpoints.map(withId);
  // `defaultModel: undefined` in the patch clears it (JSON leaves undefined out).
  writePrivateFileAtomic(settingsPath(home), `${JSON.stringify(next, null, 2)}\n`);
  return readSettings(home);
}

/**
 * What to save for `key` as the default model (null: none). A different default is stamped with
 * the time, which ends every session's own pick; the same one again, or none, leaves picks alone.
 */
export function changedDefaultModel(
  saved: Pick<DaemonSettings, "defaultModel" | "defaultModelSince">,
  key: string | null,
): Pick<DaemonSettings, "defaultModel" | "defaultModelSince"> {
  if (!key || key === saved.defaultModel) return { defaultModel: key ?? undefined };
  const now = new Date();
  // Never the stamp being replaced, however quickly two changes follow each other.
  if (now.toISOString() === saved.defaultModelSince) now.setMilliseconds(now.getMilliseconds() + 1);
  return { defaultModel: key, defaultModelSince: now.toISOString() };
}

/**
 * The new endpoint list for `settings.set`, matched to the saved endpoints by
 * id: a changed `name` only renames. An entry without `id` is the saved
 * endpoint of that name (clients from before ids), else a new one whose id is
 * made from its name, unique among the endpoints and not one of `reserved`
 * (the built-in servers' ids, which an endpoint would replace). An entry
 * without `apiKey` keeps the saved key; `apiKey: ""` clears it. `autostart`
 * likewise: left out keeps the saved one, `null` clears it. `launch` and
 * `reasoningEfforts` always stay as saved.
 */
export function mergeEndpointKeys(
  saved: readonly OpenAICompatEndpoint[],
  incoming: readonly OpenAICompatEndpointInput[],
  reserved: readonly string[] = [],
): OpenAICompatEndpoint[] {
  const byId = new Map(saved.map((e) => [e.id, e]));
  const claimed = new Set(incoming.flatMap((e) => (e.id ? [e.id] : [])));
  const taken = new Set([...saved.map((e) => e.id), ...claimed, ...reserved]);
  const ids = incoming.map((e) => {
    if (e.id) return e.id;
    const name = e.name.trim();
    const same = saved.find((s) => !claimed.has(s.id) && s.name === name);
    if (same) {
      claimed.add(same.id);
      return same.id;
    }
    const id = endpointIdFromName(name, taken);
    taken.add(id);
    return id;
  });
  return parseEndpoints(
    incoming.map((e, i) => {
      const id = ids[i]!;
      const prev = byId.get(id);
      const apiKey = e.apiKey === undefined ? prev?.apiKey : e.apiKey || undefined;
      const autostart = e.autostart === undefined ? prev?.autostart : e.autostart;
      return {
        id,
        name: e.name,
        baseUrl: e.baseUrl,
        ...(apiKey ? { apiKey } : {}),
        ...(autostart ? { autostart } : {}),
        // Only settings.json sets these (`launch` runs commands): whatever a client sends is ignored.
        ...(prev?.launch ? { launch: prev.launch } : {}),
        ...(prev?.reasoningEfforts ? { reasoningEfforts: prev.reasoningEfforts } : {}),
      };
    }),
  );
}

/** What clients see: keys are never sent. */
export function settingsInfo(s: DaemonSettings, extra: { memoryDir?: string } = {}): DaemonSettingsInfo {
  return {
    approvals: s.approvals.mode !== "unrestricted",
    approvalMode: s.approvals.mode,
    licensing: s.licensing,
    availableToDevices: s.availableToDevices,
    endpoints: s.endpoints.map((e) => ({
      id: e.id,
      name: e.name,
      baseUrl: e.baseUrl,
      hasApiKey: Boolean(e.apiKey),
      ...(e.autostart ? { autostart: e.autostart } : {}),
    })),
    pushIdleMinutes: s.pushIdleMinutes,
    appIcon: s.appIcon,
    ...(s.discord
      ? {
          discord: {
            enabled: s.discord.enabled,
            hasToken: Boolean(s.discord.token),
            ...(s.discord.botName ? { botName: s.discord.botName } : {}),
            applicationId: s.discord.applicationId,
            ...(s.discord.guestModels?.length ? { guestModels: s.discord.guestModels } : {}),
          },
        }
      : {}),
    memory: s.memory,
    openSearchResults: s.openSearchResults,
    ...(extra.memoryDir ? { memoryDir: extra.memoryDir } : {}),
    ...(s.webSearch ? { webSearch: s.webSearch as WebSearchSettingsInfo } : {}),
    magicImages: {
      enabled: s.magicImages?.enabled === true,
      hasKey: Boolean(s.magicImages?.clientId && s.magicImages?.clientSecret),
      verified: Boolean(s.magicImages?.clientId && s.magicImages?.clientSecret && s.magicImages?.verified),
      licence: s.magicImages?.licence ?? "any",
      hideSensitive: s.magicImages?.hideSensitive !== false,
    },
    ...(s.sandboxTools ? { sandboxTools: s.sandboxTools } : {}),
    voice: {
      enabled: s.voice?.enabled === true,
      asr: s.voice?.asr ?? DEFAULT_VOICE_MODELS.asr,
      tts: s.voice?.tts ?? DEFAULT_VOICE_MODELS.tts,
      hasElevenLabsKey: Boolean(s.voice?.elevenLabsKey),
    },
  };
}
