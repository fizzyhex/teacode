// The Discord adapter: hears the gateway, sends messages into sessions as their
// Discord authors, and posts each finished turn's answer back. It reads through
// `engine.onEvent` and writes through `engine.submitChat`, like any other client.
// Only one device of a mesh runs it (`settings.discord.hostDeviceId`).

import { join } from "node:path";
import {
  ChannelType,
  GatewayDispatchEvents,
  GatewayIntentBits,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  MessageType,
  type APIChannel,
  type APIInteraction,
  type APIMessageComponentInteraction,
  type GatewayDispatchPayload,
  type GatewayMessageCreateDispatchData,
  type GatewayMessageReactionAddDispatchData,
} from "discord-api-types/v10";
import { ReasoningLevelSchema, type DaemonEvent, type DiscordConfigureResult, type DiscordStatus, type MediaAttachmentInput, type Mention, type ModelInfo, type ReasoningLevel } from "@teacode/protocol";
import type { APIAttachment } from "discord-api-types/v10";
import { ModelPolicyError, SteerRefusedError, type ChatSendOptions, type SessionEngine } from "../engine/session-engine.ts";
import { changedDefaultModel, readSettings, writeSettings, type DiscordSettings } from "../storage/settings.ts";
import { interimReplyIds } from "../storage/step-replies.ts";
import { DiscordAccess, displayName, type Speaker } from "./access.ts";
import type { NetworkGrantInfo, SandboxControl } from "../sandbox/types.ts";
import { parseDetailsCustomId, placeDetailsFooter, postAnswer, postErrorNote, prepareEarlier, renderAnswer, type AnswerTarget, type TurnSummary } from "./answer.ts";
import { renderToolDetails, turnTools } from "./details.ts";
import { createGateway, GATEWAY_INTENTS, type Gateway } from "./gateway.ts";
import { describe, Presence, type Trigger } from "./presence.ts";
import { escapeText } from "./render/inline.ts";
import { IS_COMPONENTS_V2, renderNote, SUPPRESS_NOTIFICATIONS } from "./render/markdown-v2.ts";
import { asPlain, isV2, messageBody } from "./render/plain.ts";
import type { APIMessageTopLevelComponent } from "discord-api-types/v10";
import type { SessionMeta } from "../storage/session-store.ts";
import { createRest, discordApiBase, DiscordRest } from "./rest.ts";
import { cleanContent, routeMessage } from "./router.ts";
import { checkToken, installUrl } from "./setup.ts";
import { DiscordStore, type ScopeRow } from "./store.ts";
import { THREAD_CHOICE_TTL_MS, ThreadChoices, type ThreadChoiceHost } from "./thread-choice.ts";
import { buildAllEmoji, type BuiltEmoji } from "./emoji/build.ts";
import { syncEmojis, type EmojiSet } from "./emoji/sync.ts";
import { EMPTY_EMOJI, emojiLookup, glyph, reaction } from "./glyphs.ts";
import { StatusCards } from "./status.ts";
import { ProgressLines, type ProgressPlace } from "./progress.ts";
import { siteLines, viewedHosts, viewingLine } from "./viewing.ts";
import { PagePreviews } from "./page-preview.ts";
import { channelOutlet, InteractionOutlet, MORE_PREFIX, NO_REPLY, Offers, type Outlet } from "./outlet.ts";
import { placeIdOf, whereOf } from "./commands/interaction.ts";
import { Mirror } from "./mirror.ts";
import { postChunks, shortReplyLines } from "./chunks.ts";
import { planAnswer } from "./commands/answer-target.ts";
import { DiscordCommands } from "./commands/dispatch.ts";
import { parseBtwMessage } from "./commands/btw.ts";
import type { CommandHost, SubmitOptions } from "./commands/host.ts";
import type { FineTuneRecord, FineTuneStore } from "../finetune/store.ts";
import { currentModel, effortLevels, guestModels, inModels, mentionFor, modelKey, modelName, notAllowedText } from "./commands/models.ts";
import { nearestLevel, setVoiceReasoning, voiceReasoning, type VoiceReasoning } from "./voice/effort.ts";
import { processVoiceTransport } from "./voice/host.ts";
import { voiceKnobs, type VoiceKnobs } from "./voice/knobs.ts";
import { VoiceRooms, type CallMember } from "./voice/rooms.ts";
import { voiceLogger } from "./voice/voice-log.ts";
import { voiceAbility, voiceInit } from "./voice/setup.ts";
import { OWN_VOICE, currentClone, findClone, forgetClone, listClones, pickVoice, saveClone } from "./voice/clones.ts";
import { deleteVoice } from "./voice/elevenlabs.ts";
import { isQuietReply } from "./voice/speech-text.ts";
import type { GatewaySendPayload } from "discord-api-types/v10";

/** How long after turn.finished the answer waits, so late section writes (file watcher) land. */
const DEFAULT_SETTLE_MS = 400;
/** The least time between two edits of a turn's early first reply (postLive). */
const DEFAULT_LIVE_EDIT_GAP_MS = 1_500;
/** MESSAGE_CREATE ids remembered for dedupe (a resumed gateway may replay). */
const SEEN_LIMIT = 512;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 4;
const DISCORD_MEDIA_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;
/** The owner's reaction that gives a picture's poster one prompt, and the bot's that says it did. */
const COIN = "\u{1FA99}";
const PASS_GIVEN = "\u2705";

/** A picture's type from its first bytes, or undefined when it isn't one teacode knows. */
export function sniffImage(b: Uint8Array): string | undefined {
  const at = (i: number, ...v: number[]) => v.every((x, k) => b[i + k] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(4, 0x66, 0x74, 0x79, 0x70) && (at(8, 0x61, 0x76, 0x69, 0x66) || at(8, 0x61, 0x76, 0x69, 0x73))) return "image/avif";
  if (at(0, 0x42, 0x4d)) return "image/bmp";
  return undefined;
}

export interface DiscordServiceOptions {
  home: string;
  /** This daemon's device id: the bot runs only where it is the Discord host. */
  deviceId: string;
  /** Discord's API root (tests: a fake). Default TEACODE_DISCORD_API, else discord.com. */
  api?: string;
  settleMs?: number;
  /** Least time between typing calls in a channel while the agent reasons or writes (presence.ts). */
  typingRenewMs?: number;
  /** A slash command still busy after this long is deferred (tests: shorter). */
  commandDeferMs?: number;
  /** The wait before each later line of a short reply (default ~800 ms + 60 ms a character, at most 5 s). */
  chunkDelayMs?: (chars: number) => number;
  /** The background-task widget's least gap between edits. */
  statusThrottleMs?: number;
  /** The least time between two edits of a turn's early first reply (default 1.5 s; tests: shorter). */
  liveEditGapMs?: number;
  /** A turn shows its progress line after this long (default 10 s; tests: shorter). */
  progressAfterMs?: number;
  /** The progress line's least gap between edits (default 2.5 s; tests: shorter). */
  progressEditGapMs?: number;
  /** A tool shows how long it has run after this long, kept current every tick (defaults 10 s and 5 s; tests: shorter). */
  progressDurationAfterMs?: number;
  progressTickMs?: number;
  /** The least time between two Preview Page edits (default 2 s; tests: shorter). */
  previewGapMs?: number;
  /** The emoji images to sync (tests: a few); default the whole catalog, built once per process. */
  emojiBuild?: () => Promise<BuiltEmoji[]>;
  /** The clock Share's clipboard expires by, and an interaction token's life is counted on (tests). */
  now?: () => number;
  /** How long an interaction's token answers a turn where the bot isn't (default 14 min; tests: shorter). */
  answerOnlyMs?: number;
  /** Instead of the sandbox the daemon passes in `attach` (tests). */
  sandbox?: SandboxControl;
  log?: (msg: string) => void;
}

/** The catalog's images, built once per process (rasterizing them all takes a moment). */
let builtEmoji: Promise<BuiltEmoji[]> | null = null;
const defaultEmojiBuild = (log: (msg: string) => void): Promise<BuiltEmoji[]> =>
  (builtEmoji ??= buildAllEmoji(undefined, (spec, err) => log(`discord: emoji ${spec.name}: ${describe(err)}`)));

export interface DiscordAttachDeps {
  /** What a guest's send may carry (the RPC server's own guest rules). */
  guestSendParams: (params: Record<string, unknown>) => Record<string, unknown>;
  /** Never uploaded from (the daemon's home: tokens, settings). */
  denyRoots?: string[];
  /** The label the owner gave an invite: what a guest is called when mirrored. */
  inviteLabel?: (inviteId: string) => string | undefined;
  /** The settings changed outside an RPC (a Discord command): tell the clients. */
  settingsChanged?: () => void;
  /** The sandbox core: every session this adapter makes runs in it. Absent: nothing can run (fails closed). */
  sandbox?: SandboxControl;
  /** Fine Tune's pairs (`<home>/finetune.db`): "Apps → Fine Tune" saves there. */
  fineTune?: () => FineTuneStore;
}

/** Why no session could be made or used: told to the user as a quiet note. */
export class SandboxRefused extends Error {}

const NO_SANDBOX = "the sandbox isn't set up on this device";

/** The running bot's REST client, store, access and identity, for the agent proxy. */
export interface DiscordProxyContext {
  rest: DiscordRest;
  store: DiscordStore;
  access: DiscordAccess;
  botUserId: string;
  ownerIds: readonly string[];
  /** A voice clip in the agent's current voice (voice/rooms.ts clip), when voice is set up. */
  voiceClip?: (text: string) => Promise<{ ogg: Uint8Array; durationSecs: number; waveform: string }>;
}

/** Automations (discord/automations) ride on the running bot: its events, intents and interactions. */
export interface DiscordAutomationsHook {
  /** Gateway intents beyond the bot's own. */
  intents(): number;
  started(host: DiscordProxyContext & { applicationId: string; emoji(): EmojiSet }): void;
  stopped(): void;
  onDispatch(payload: { t: string; d: unknown }): void;
  /** The gateway closed; true: reconnect (with the intents asked for again). */
  gatewayClosed(code: number, requestedIntents: number): boolean;
  handlesInteraction(i: APIInteraction): boolean;
  handleInteraction(i: APIInteraction): Promise<void>;
}

/** One main-conversation turn as it runs: what it wrote and ran. */
interface TurnTrack {
  turnId: string;
  /** The session's next section number when it started: its sections are numbered from here. */
  startSeq?: number;
  /** When it started: a section made before then is an earlier turn's, whatever touches it now. */
  startedAt: string;
  sectionIds: Set<string>;
  dropped: Set<string>;
  tools: Set<string>;
  /** The sites its web fetches and browser opened, in order, once each (subagents' too): the progress line's "viewed: …". */
  sites: string[];
  /** Its first reply, posted early once known not to be the answer (postLive). */
  live?: LiveReply;
  /** turn.finished came: nothing more is posted early. */
  over?: boolean;
}

/**
 * A turn's first reply, posted as soon as it is known not to be the answer (the
 * agent ran a tool, or wrote more, after it), so the user sees what the agent is
 * about to do before a long run of tools. One message, @silent, in the answer's
 * place; kept in step with its section; never repeated by the answer.
 */
interface LiveReply {
  sectionId: string;
  /** checking: being looked at; posted: up; done: not going up (or taken down again). */
  state: "checking" | "posted" | "done";
  /** Asked to look again while a look was under way. */
  again?: boolean;
  /** The look and the post, however they end. */
  work?: Promise<void>;
  messageId?: string;
  out?: Outlet;
  /** It went as Components V2 (the flag can't come off). */
  v2?: boolean;
  /** The markdown it shows, and the components it was rendered to. */
  shown?: string;
  components?: APIMessageTopLevelComponent[];
  editTimer?: ReturnType<typeof setTimeout>;
  editing?: Promise<void>;
}

interface Running {
  settings: DiscordSettings;
  rest: DiscordRest;
  gateway: Gateway;
  store: DiscordStore;
  access: DiscordAccess;
  presence: Presence;
  botUserId: string;
  /** Names for mentions: roles and channels seen in GUILD_CREATE and later updates. */
  roles: Map<string, string>;
  channels: Map<string, string>;
  seen: Set<string>;
  /** Sessions being made for a channel, so two first messages share one. */
  creating: Map<string, Promise<string>>;
  /** Slash commands, autocomplete, the /prompt form and the Reply menu (commands/). */
  commands: DiscordCommands;
  /** The application emoji: empty (unicode) until the sync at start is done. */
  emoji: EmojiSet;
  /** Approval, ask and background-task cards (status.ts). */
  status: StatusCards;
  /** Messages from teacode's other clients, mirrored into the bound channel (mirror.ts). */
  mirror: Mirror;
  /** Thread start buttons (thread-choice.ts). */
  choices: ThreadChoices;
  /** Long turns' progress lines (progress.ts). */
  progress: ProgressLines;
  /** Preview Page: the session's headless browser tab, watched from the channel (page-preview.ts). */
  previews: PagePreviews;
  /** Voice calls the bot is in (voice/rooms.ts). */
  voice: VoiceRooms;
  /** Who is in which voice channel: `<guild>:<user>` → channel id (VOICE_STATE_UPDATE). */
  voiceStates: Map<string, string>;
}

const sectionSeq = (id: string): number | null => {
  const m = /^response-(\d+)$/.exec(id);
  return m ? Number.parseInt(m[1]!, 10) : null;
};

export class DiscordService {
  private engine: SessionEngine | null = null;
  private deps: DiscordAttachDeps | null = null;
  private running: Running | null = null;
  private transition: Promise<void> = Promise.resolve();
  private readonly turns = new Map<string, TurnTrack>();
  /** Answers waiting for a press where the bot isn't (outlet.ts). */
  private readonly offers = new Offers();
  /** Each session's latest main turn: a short reply's later lines stop once another starts. */
  private readonly latestTurn = new Map<string, string>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly log: (msg: string) => void;
  private automations: DiscordAutomationsHook | null = null;
  private threadChoiceTtlMs = THREAD_CHOICE_TTL_MS;

  constructor(private readonly opts: DiscordServiceOptions) {
    this.log = opts.log ?? (() => {});
  }

  private get api(): string {
    return discordApiBase(this.opts.api);
  }

  /** Start (when this device is the Discord host and it is on) and follow the engine. Returns detach. */
  attach(engine: SessionEngine, deps: DiscordAttachDeps): () => Promise<void> {
    this.engine = engine;
    this.deps = deps;
    const off = engine.onEvent((e) => this.onEngineEvent(e));
    // The headless browser's tabs and commands: the Preview Page button and message follow them.
    const offBrowser = engine.headless.onChange((change) => {
      const r = this.running;
      if (!r) return;
      r.previews.onChange(change);
      if (change.kind !== "action") r.progress.refresh(change.sessionId);
    });
    // A site's favicon arrived: the progress lines naming it take its colour.
    const offFavicons = engine.favicons.onChange((host) => {
      const r = this.running;
      if (!r) return;
      for (const [sessionId, t] of this.turns) if (t.sites.includes(host)) r.progress.refresh(sessionId);
    });
    // A turn's model went from reading to reasoning, or its server took it up: its progress line says so.
    const offCalls = engine.registry.calls.onChange((sessionId) => this.running?.progress.modelChanged(sessionId));
    // Guests' models are the owner's list: agents acting on a guest's turn can't reach others either.
    engine.setModelPolicy((c) => {
      if (c.author.via !== "discord" || c.author.kind !== "guest") return null;
      const allowed = this.guestModels();
      return inModels(allowed, c.model) ? null : notAllowedText(c.model, allowed, c.for === "agent" ? "agent" : "guest");
    });
    void this.restart();
    return async () => {
      off();
      offBrowser();
      offFavicons();
      offCalls();
      engine.setModelPolicy(null);
      await this.queue(() => this.stop());
      this.engine = null;
    };
  }

  /** Waits for answers and notes in flight (tests). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  /** How long a thread's held prompt waits for a button (tests: shorter). */
  setThreadChoiceTtl(ms: number): void {
    this.threadChoiceTtlMs = ms;
  }

  /** Attach the automations (before `attach`, or followed by a restart). */
  setAutomations(hook: DiscordAutomationsHook | null): void {
    this.automations = hook;
  }

  /** The automations' intents changed: reconnect the gateway if the bot's differ. */
  refreshIntents(): void {
    void this.queue(async () => {
      const r = this.running;
      if (!r) return;
      const wanted = this.intents();
      if (r.gateway.intents === wanted) return;
      const old = r.gateway;
      r.gateway = this.gatewayFor(() => r, r.settings.token, r.rest.rest, wanted);
      await old.destroy().catch((err: unknown) => this.log(`discord: gateway close failed: ${describe(err)}`));
      if (this.running !== r) return void (await r.gateway.destroy());
      r.gateway.connect().catch((err: unknown) => this.log(`discord: gateway connect failed: ${describe(err)}`));
    });
  }

  /** The bot's intents, the reactions coin passes need (when on), and the automations'. */
  private intents(): number {
    return GATEWAY_INTENTS | (this.coinPasses() ? GatewayIntentBits.GuildMessageReactions : 0) | (this.automations?.intents() ?? 0);
  }

  private gatewayFor(running: () => Running, token: string, rest: DiscordRest["rest"], intents: number): Gateway {
    const gateway: Gateway = createGateway({
      token,
      rest,
      intents,
      onDispatch: (p) => this.onDispatch(running(), p),
      onError: (err) => this.log(`discord: gateway error: ${err.message}`),
      onClosed: (code) => {
        const r = running();
        if (this.running !== r || r.gateway !== gateway) return;
        if (this.automations?.gatewayClosed(code, gateway.intents)) this.refreshIntents();
      },
    });
    return gateway;
  }

  /** The open discord.db while running (tests; P3's commands go through here too). */
  get store(): DiscordStore | null {
    return this.running?.store ?? null;
  }

  /** What the agent proxy (proxy/) acts through while the bot runs; null while it doesn't. */
  get proxyContext(): DiscordProxyContext | null {
    const r = this.running;
    if (!r) return null;
    return { rest: r.rest, store: r.store, access: r.access, botUserId: r.botUserId, ownerIds: r.settings.ownerIds, voiceClip: (text) => r.voice.clip(text) };
  }

  // --- RPCs ---------------------------------------------------------------

  async configure(token: string): Promise<DiscordConfigureResult> {
    return this.connect(token.trim());
  }

  /** Turn the bot back on with the stored token, on this device (making it the host). */
  async enable(): Promise<DiscordConfigureResult> {
    const token = readSettings(this.opts.home).discord?.token;
    if (!token) throw new Error("No Discord bot is set up yet.");
    return this.connect(token);
  }

  private async connect(token: string): Promise<DiscordConfigureResult> {
    const checked = await checkToken(this.api, token);
    const before = readSettings(this.opts.home).discord;
    const kept = {
      ...(before?.automationsEnabled === false ? { automationsEnabled: false } : {}),
      ...(before?.guestModels?.length ? { guestModels: before.guestModels } : {}),
      ...(before?.coinPasses ? { coinPasses: true } : {}),
    };
    writeSettings(this.opts.home, {
      discord: {
        token,
        applicationId: checked.applicationId,
        botUserId: checked.botUserId,
        botName: checked.botName,
        ownerIds: checked.ownerIds,
        hostDeviceId: this.opts.deviceId,
        enabled: true,
        ...kept,
      },
    });
    await this.restart();
    return { botName: checked.botName, applicationId: checked.applicationId, installUrl: installUrl(checked.applicationId) };
  }

  /** The models guests may use, the first being their default (the owner's list, else the daemon's default model). */
  guestModels(): ModelInfo[] {
    return this.engine ? guestModels(this.engine, readSettings(this.opts.home).discord?.guestModels) : [];
  }

  /** `discord.guestModels.set`: the owner's list (`provider/id`, in order; empty: the daemon's default model only). */
  setGuestModels(keys: string[]): DiscordStatus {
    const d = readSettings(this.opts.home).discord;
    if (!d) throw new Error("No Discord bot is set up yet.");
    const list = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
    const { guestModels: _old, ...rest } = d;
    writeSettings(this.opts.home, { discord: { ...rest, ...(list.length > 0 ? { guestModels: list } : {}) } });
    this.deps?.settingsChanged?.();
    return this.status();
  }

  /** `/teacode models default`: the daemon's default model, as `models.setDefault` sets it. */
  setDefaultModel(key: string): void {
    // Save first: a default that can't be kept shouldn't show.
    const saved = writeSettings(this.opts.home, changedDefaultModel(readSettings(this.opts.home), key));
    this.engine?.setDefaultModel(key, saved.defaultModelSince);
  }

  /** Whether the owner's 🪙 on a message gives its author one prompt. */
  coinPasses(): boolean {
    return readSettings(this.opts.home).discord?.coinPasses === true;
  }

  /** `/teacode coins`: turn coin passes on or off (the gateway then asks for reactions, or stops). */
  setCoinPasses(on: boolean): void {
    const d = readSettings(this.opts.home).discord;
    if (!d) throw new Error("No Discord bot is set up yet.");
    const { coinPasses: _old, ...rest } = d;
    writeSettings(this.opts.home, { discord: { ...rest, ...(on ? { coinPasses: true } : {}) } });
    this.refreshIntents();
  }

  status(): DiscordStatus {
    const d = readSettings(this.opts.home).discord;
    return {
      guestModels: this.guestModels().map(modelKey),
      enabled: d?.enabled ?? false,
      hasToken: Boolean(d?.token),
      running: this.running !== null,
      isHost: d ? d.hostDeviceId === this.opts.deviceId : false,
      ...(d
        ? {
            hostDeviceId: d.hostDeviceId,
            applicationId: d.applicationId,
            installUrl: installUrl(d.applicationId),
            ...(d.botName ? { botName: d.botName } : {}),
          }
        : {}),
    };
  }

  /** `status()` with this device's sandbox: whether it can run, and how many folder grants are in force. */
  async statusWithSandbox(status: DiscordStatus = this.status()): Promise<DiscordStatus> {
    const sb = this.sandbox();
    if (!sb) return { ...status, sandbox: { available: false, reason: NO_SANDBOX, code: "error", grants: 0 } };
    const a = await sb.availability().catch((err: unknown) => ({ ok: false as const, reason: describe(err), code: "error" as const }));
    const grants = sb.listGrants?.().length ?? 0;
    return { ...status, sandbox: a.ok ? { available: true, grants } : { available: false, reason: a.reason, code: a.code, grants } };
  }

  /** `sandbox.grants.list`: the live folder network grants. */
  grants(): { grants: NetworkGrantInfo[] } {
    return { grants: this.sandbox()?.listGrants?.() ?? [] };
  }

  /** `sandbox.grants.revoke`. */
  revokeGrant(cwd: string, host: string, port: number | null): { revoked: boolean; grants: NetworkGrantInfo[] } {
    const revoked = this.sandbox()?.revokeGrant?.(cwd, host, port) ?? false;
    return { revoked, ...this.grants() };
  }

  async disable(): Promise<DiscordStatus> {
    const d = readSettings(this.opts.home).discord;
    if (d) writeSettings(this.opts.home, { discord: { ...d, enabled: false } });
    await this.restart();
    return this.status();
  }

  /** Stop the bot and remove the token and app ids (discord.db and the automations stay). */
  async forget(): Promise<DiscordStatus> {
    writeSettings(this.opts.home, { discord: undefined });
    await this.restart();
    return this.status();
  }

  /** The owner reviewed a Fine Tune pair: its answer's shown rewrite follows (dropped: off; edited: as edited). */
  async fineTuneReviewed(rec: FineTuneRecord): Promise<void> {
    const r = this.running;
    if (!r) return;
    await this.track(r.commands.fineTune.reviewed(rec)).catch((err: unknown) =>
      this.log(`discord: fine tune: updating the answer failed: ${describe(err)}`),
    );
  }

  /** `setAuthorAccessCheck` for `discord:<id>` guests. Off: none of them may act. */
  canChat(authorId: string, sessionId: string): boolean {
    return Boolean(this.running?.access.canChat(authorId, sessionId));
  }

  // --- lifecycle ----------------------------------------------------------

  /** Start, stop and restart run one at a time. */
  private queue(fn: () => Promise<void>): Promise<void> {
    const next = this.transition.then(fn, fn);
    this.transition = next.catch(() => {});
    return next;
  }

  private restart(): Promise<void> {
    return this.queue(async () => {
      await this.stop();
      if (!this.engine) return;
      const d = readSettings(this.opts.home).discord;
      if (!d?.enabled || d.hostDeviceId !== this.opts.deviceId) return;
      this.start(d);
    });
  }

  private start(settings: DiscordSettings): void {
    const restClient = createRest(this.api, settings.token);
    const rest = new DiscordRest(restClient);
    const store = new DiscordStore(join(this.opts.home, "discord.db"), () => this.engine?.store.picksSince);
    const access = new DiscordAccess(store, () => settings.ownerIds, this.opts.now);
    const running: Running = {
      settings,
      rest,
      store,
      access,
      emoji: EMPTY_EMOJI,
      presence: new Presence(rest, {
        typingRenewMs: this.opts.typingRenewMs,
        log: this.log,
        reaction: (key) => reaction(running.emoji, key),
      }),
      status: new StatusCards({
        rest,
        store,
        access,
        engine: () => this.engine,
        emoji: () => running.emoji,
        ownerIds: () => settings.ownerIds,
        channelOf: (sessionId) => this.channelOf(running, sessionId),
        prompterOf: (sessionId) => {
          const t = running.presence.triggers(sessionId).at(-1);
          return t ? (t.askedBy ?? t.userId) : null;
        },
        replyTargetOf: (sessionId) => {
          const t = running.presence.triggers(sessionId).at(-1);
          return t && !t.answerChannelId && !t.answerOnly ? t.messageId : null;
        },
        answerOnlyOf: (sessionId) => running.presence.triggers(sessionId).at(-1)?.answerOnly ?? null,
        isTurnRunning: (sessionId) => this.sandbox()?.isTurnRunning(sessionId) ?? false,
        track: (p) => this.track(p),
        log: this.log,
        throttleMs: this.opts.statusThrottleMs,
      }),
      mirror: new Mirror({
        rest,
        store,
        ownerIds: () => settings.ownerIds,
        inviteLabel: (inviteId) => this.deps?.inviteLabel?.(inviteId),
        botName: () => settings.botName,
        denyRoots: () => this.deps?.denyRoots ?? [this.opts.home],
        emoji: () => running.emoji,
        startTrigger: (sessionId, trigger, messageId) => {
          running.presence.start(sessionId, trigger);
          running.presence.sent(sessionId, trigger, messageId);
        },
        log: this.log,
      }),
      botUserId: settings.botUserId,
      roles: new Map(),
      channels: new Map(),
      seen: new Set(),
      creating: new Map(),
      choices: new ThreadChoices(this.choiceHost(() => running)),
      previews: new PagePreviews({
        rest,
        access,
        applicationId: () => settings.applicationId,
        browsers: () => this.engine?.headless ?? null,
        track: (p) => this.track(p),
        log: this.log,
        gapMs: this.opts.previewGapMs,
      }),
      progress: new ProgressLines({
        place: (sessionId) => this.progressPlace(running, sessionId),
        emoji: () => running.emoji,
        buttons: (sessionId, turnId) => {
          const b = running.previews.button(sessionId, turnId);
          return b ? [b] : [];
        },
        model: (sessionId) => this.engine?.registry.calls.phase(sessionId) ?? null,
        viewing: (sessionId) => this.viewing(running, this.turns.get(sessionId)),
        track: (p) => this.track(p),
        log: this.log,
        afterMs: this.opts.progressAfterMs,
        editGapMs: this.opts.progressEditGapMs,
        durationAfterMs: this.opts.progressDurationAfterMs,
        tickMs: this.opts.progressTickMs,
      }),
      commands: new DiscordCommands(this.commandHost(() => running), {
        deferMs: this.opts.commandDeferMs,
        now: this.opts.now,
        progressEditGapMs: this.opts.progressEditGapMs,
        btwTokenLifeMs: this.opts.answerOnlyMs,
      }),
      gateway: this.gatewayFor(() => running, settings.token, restClient, this.intents()),
      voice: null as unknown as VoiceRooms,
      voiceStates: new Map(),
    };
    running.voice = this.voiceRooms(() => running);
    this.running = running;
    // Network asks of sandboxed sessions become cards here.
    this.sandbox()?.setNetworkAsker((ask) => running.status.askNetwork(ask));
    void this.track(running.commands.register()).catch((err: unknown) =>
      this.log(`discord: registering commands failed: ${describe(err)}`),
    );
    running.gateway.connect().catch((err: unknown) => this.log(`discord: gateway connect failed: ${describe(err)}`));
    void this.track(running.choices.load()).catch((err: unknown) => this.log(`discord: thread choices failed: ${describe(err)}`));
    this.automations?.started({ ...this.proxyContext!, applicationId: settings.applicationId, emoji: () => running.emoji });
    // Cards whose request or ask is gone (the daemon restarted) come down.
    void this.track(running.status.cleanup()).catch((err: unknown) => this.log(`discord: card cleanup failed: ${describe(err)}`));
    // The emoji sync doesn't hold anything up: until it's done, unicode stands in.
    void this.track(
      (async () => {
        const built = await (this.opts.emojiBuild ?? (() => defaultEmojiBuild(this.log)))();
        if (this.running !== running) return;
        const set = await syncEmojis(rest.rest, settings.applicationId, store.emojiStore(), { built, log: (m) => this.log(`discord: ${m}`) });
        if (this.running === running) running.emoji = set;
      })(),
    ).catch((err: unknown) => this.log(`discord: emoji sync failed: ${describe(err)}`));
  }

  /**
   * Where a session's status cards go: its trigger's channel, else its bound scope (or personal
   * session's channel). Null where the bot isn't (only a running turn's interaction reaches there).
   */
  private channelOf(r: Running, sessionId: string): string | null {
    const t = r.presence.triggers(sessionId).at(-1);
    if (t) return t.answerOnly ? null : (t.answerChannelId ?? t.channelId);
    const place = r.store.homeOf(sessionId);
    return place && !r.store.scopeBotAbsent(place) ? place.scopeId : null;
  }

  /** Where a running turn's progress line goes: where its answer will (finishTurn), or nowhere. */
  private progressPlace(r: Running, sessionId: string): ProgressPlace | null {
    if (this.running !== r) return null;
    const latest = r.presence.triggers(sessionId).at(-1);
    if (latest) {
      const { target } = planAnswer(r.store, sessionId, latest);
      return { out: latest.answerOnly ?? channelOutlet(r.rest, target.channelId), target };
    }
    const target = this.homeTarget(r, sessionId);
    return target ? { out: channelOutlet(r.rest, target.channelId), target } : null;
  }

  /**
   * Where a turn no Discord message started answers: the session's bound place,
   * or its personal (or forked) session's channel, replying to that user's latest
   * message there without a ping (a wake-up or a schedule isn't them asking).
   * Null where the bot isn't, or the session has no place in Discord.
   */
  private homeTarget(r: Running, sessionId: string): AnswerTarget | null {
    const home = r.store.homeOf(sessionId);
    if (!home || r.store.scopeBotAbsent(home)) return null;
    return { channelId: home.scopeId, ...(home.replyTo ? { replyTo: home.replyTo, noReplyPing: true } : {}) };
  }

  private async stop(): Promise<void> {
    const r = this.running;
    if (!r) return;
    this.running = null;
    this.automations?.stopped();
    await r.voice.stop().catch((err: unknown) => this.log(`discord: leaving voice calls failed: ${describe(err)}`));
    r.presence.stopAll();
    r.progress.stopAll();
    r.previews.stop();
    this.sandbox()?.setNetworkAsker(null);
    r.status.stop();
    r.choices.stop();
    await r.gateway.destroy().catch((err: unknown) => this.log(`discord: gateway close failed: ${describe(err)}`));
    await this.idle();
    r.rest.rest.clearHashSweeper();
    r.rest.rest.clearHandlerSweeper();
    r.store.close();
    this.turns.clear();
    this.latestTurn.clear();
  }

  private track<T>(p: Promise<T>): Promise<T> {
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p)).catch(() => {});
    return p;
  }

  // --- gateway --------------------------------------------------------------

  private onDispatch(r: Running, p: GatewayDispatchPayload): void {
    if (this.running !== r) return;
    this.automations?.onDispatch(p);
    switch (p.t) {
      case GatewayDispatchEvents.Ready:
        r.botUserId = p.d.user.id;
        return;
      case GatewayDispatchEvents.GuildCreate: {
        // The bot is in this server (again): it posts there as itself.
        r.store.setBotAbsent(p.d.id, false);
        const d = p.d as {
          roles?: { id: string; name: string }[];
          channels?: { id: string; name?: string }[];
          threads?: { id: string; name?: string }[];
          voice_states?: { user_id: string; channel_id: string | null }[];
        };
        for (const v of d.voice_states ?? []) if (v.channel_id) r.voiceStates.set(`${p.d.id}:${v.user_id}`, v.channel_id);
        for (const role of d.roles ?? []) r.roles.set(role.id, role.name);
        for (const c of [...(d.channels ?? []), ...(d.threads ?? [])]) if (c.name) r.channels.set(c.id, c.name);
        return;
      }
      case GatewayDispatchEvents.ChannelCreate:
      case GatewayDispatchEvents.ChannelUpdate:
      case GatewayDispatchEvents.ThreadCreate:
      case GatewayDispatchEvents.ThreadUpdate: {
        const c = p.d as { id: string; name?: string | null };
        if (c.name) r.channels.set(c.id, c.name);
        return;
      }
      case GatewayDispatchEvents.GuildRoleCreate:
      case GatewayDispatchEvents.GuildRoleUpdate:
        r.roles.set(p.d.role.id, p.d.role.name);
        return;
      case GatewayDispatchEvents.VoiceStateUpdate: {
        const d = p.d;
        if (d.guild_id) {
          const key = `${d.guild_id}:${d.user_id}`;
          if (d.channel_id) r.voiceStates.set(key, d.channel_id);
          else r.voiceStates.delete(key);
        }
        r.voice.voiceState(d as Parameters<VoiceRooms["voiceState"]>[0]);
        return;
      }
      case GatewayDispatchEvents.VoiceServerUpdate:
        r.voice.voiceServer(p.d);
        return;
      case GatewayDispatchEvents.MessageCreate:
        void this.track(this.onMessage(r, p.d)).catch((err: unknown) => this.log(`discord: message failed: ${describe(err)}`));
        return;
      case GatewayDispatchEvents.MessageReactionAdd:
        void this.track(this.onReaction(r, p.d)).catch((err: unknown) => this.log(`discord: reaction failed: ${describe(err)}`));
        return;
      case GatewayDispatchEvents.InteractionCreate:
        void this.track(this.onInteraction(r, p.d)).catch((err: unknown) =>
          this.log(`discord: interaction failed: ${describe(err)}`),
        );
        return;
      default:
        return;
    }
  }

  /**
   * The owner's 🪙 on a message (coin passes on): its author's next message there, within five
   * minutes, is answered (one prompt). The bot's ✅ on the message is all that says so.
   */
  private async onReaction(r: Running, d: GatewayMessageReactionAddDispatchData): Promise<void> {
    if (d.emoji.id || d.emoji.name !== COIN || !d.guild_id || !this.coinPasses()) return;
    if (!r.access.isOwner(d.user_id)) return;
    const msg = await r.rest.message(d.channel_id, d.message_id).catch(() => null);
    if (!msg || msg.author.bot || msg.webhook_id || r.access.isOwner(msg.author.id)) return;
    r.access.grantPass(msg.author.id, d.guild_id, d.channel_id);
    await r.rest.react(d.channel_id, d.message_id, PASS_GIVEN);
  }

  private async onMessage(r: Running, msg: GatewayMessageCreateDispatchData): Promise<void> {
    if (r.seen.has(msg.id)) return;
    r.seen.add(msg.id);
    if (r.seen.size > SEEN_LIMIT) r.seen.delete(r.seen.values().next().value!);
    // Bots (us included) and webhooks (ours, and everyone else's) never talk to the agent.
    if (msg.author.bot || msg.webhook_id || msg.author.id === r.botUserId) return;
    if (msg.type !== MessageType.Default && msg.type !== MessageType.Reply) return;

    const guildId = msg.guild_id ?? null;
    const speaker = r.access.speaker(msg.author, guildId, msg.member, { pass: true });
    if (!speaker) return;
    // A thread still waiting on its start buttons takes any message: it picks for the user.
    const waiting = r.store.threadChoice(msg.channel_id) !== null;
    const route = waiting ? ({ kind: "choice" } as const) : routeMessage(msg, {
          botUserId: r.botUserId,
          store: r.store,
          // A call's text chat is a channel like any other: typed messages are answered when they mention the bot.
          addressed: Boolean(speaker.pass) && r.access.passChannel(msg.author.id) === msg.channel_id,
        });
    if (!route) return;

    const text = cleanContent(msg, r.botUserId, {
      role: (id) => r.roles.get(id),
      channel: (id) => r.channels.get(id),
    });
    // Plain message typed `/btw …`: silent, no-ping, out of context, Follow Up + Copy only.
    const btw = parseBtwMessage(text);
    if (btw && route.kind !== "choice") {
      await r.commands.btw.fromMessage({
        channelId: msg.channel_id,
        guildId,
        messageId: msg.id,
        userId: msg.author.id,
        userName: displayName(msg.author, msg.member),
        speaker,
        sessionId: route.kind === "session" ? route.sessionId : null,
        question: btw.question,
      });
      return;
    }
    const attachments = await this.images(msg.attachments ?? []);
    if (!text && attachments.length === 0) return;

    const trigger = { channelId: msg.channel_id, messageId: msg.id, userId: msg.author.id };
    let sessionId: string;
    try {
      if (route.kind === "choice") {
        const picked = await r.choices.pickDefault(msg.channel_id, speaker);
        if (!picked) return;
        sessionId = picked;
      } else if (route.kind === "session") {
        sessionId = route.sessionId;
      } else {
        // A first mention in a thread made with Discord's own "Create Thread": it may start off an earlier session.
        const prior = route.guildId ? await this.threadPrior(r, msg.channel_id) : null;
        if (prior) {
          return void (await r.choices.offer({
            threadId: msg.channel_id,
            channelId: prior.channelId,
            sourceSessionId: prior.sessionId,
            fromAnswer: prior.fromAnswer,
            speaker,
            creatorId: msg.author.id,
            guildId,
            prompt: { text, ...(attachments.length > 0 ? { attachments } : {}), trigger },
          }));
        }
        sessionId = await this.sessionFor(r, { scopeId: route.scopeId, kind: route.scopeKind, guildId: route.guildId }, speaker);
      }
    } catch (err) {
      if (!(err instanceof SandboxRefused)) throw err;
      return void (await this.quietNote(r, trigger, err.message));
    }
    const noFollowUp = route.kind === "session" && route.noFollowUp;
    await this.submit(r, {
      sessionId,
      speaker,
      text,
      attachments,
      noFollowUp,
      trigger,
      guildId,
      record: true,
    });
  }

  /**
   * The session a thread (made with Discord's own "Create Thread", not bound yet) starts off:
   * the one behind the message it was started on when that is one of ours, else its parent
   * channel's. Null: not a thread, or nothing to start off.
   */
  private async threadPrior(
    r: Running,
    channelId: string,
  ): Promise<{ sessionId: string; channelId: string; fromAnswer: boolean } | null> {
    const channel = (await r.rest.channel(channelId).catch(() => null)) as { type?: number; name?: string | null; parent_id?: string | null } | null;
    if (channel?.type !== ChannelType.PublicThread && channel?.type !== ChannelType.PrivateThread && channel?.type !== ChannelType.AnnouncementThread) {
      return null;
    }
    if (channel.name) r.channels.set(channelId, channel.name);
    const parentId = channel.parent_id ?? channelId;
    // A thread started on a message has that message's id.
    const starter = r.store.message(channelId);
    if (starter && (starter.role === "answer" || starter.role === "trigger" || starter.role === "mirror")) {
      return { sessionId: starter.sessionId, channelId: parentId, fromAnswer: true };
    }
    const parent = channel.parent_id ? r.store.scope(channel.parent_id) : null;
    return parent ? { sessionId: parent.sessionId, channelId: parentId, fromAnswer: false } : null;
  }

  /** Into the session as the speaker; the trigger gets typing, a reaction if it's a follow-up, and its answer. */
  private async submit(r: Running, given: SubmitOptions, redirected = false): Promise<void> {
    const engine = this.engine;
    if (!engine || !this.deps) return;
    const opts = given;
    // A friend's message into an unsandboxed session may only steer the turn running there.
    // The engine decides (friendGate) in the same step as its busy check, so a sandbox turned
    // off meanwhile can't let it start a turn; refused, it goes to their sandboxed copy.
    const friend = given.speaker.level === "friend";
    if (friend && !this.sandbox()) return void (await this.quietNote(r, given.trigger, `nothing was sent: ${NO_SANDBOX}`));
    const { sessionId, speaker, text, trigger } = opts;
    // A coin pass buys one prompt: the first message to get here spends it, any other is dropped.
    // Redirected (to their sandboxed copy), the spent pass follows it there.
    if (speaker.pass && !r.access.spendPass(trigger.userId, sessionId, redirected)) return;
    const attachments = opts.attachments ?? [];
    const noFollowUp = Boolean(opts.noFollowUp);
    // No model of its own (no mention given, none typed first): the one `/session model` picked, like the PWA's chip.
    const unaddressed = !opts.mentions?.length && !/^\s*@/.test(text);
    let fallback = unaddressed ? r.store.defaultMention(sessionId) : null;
    // A guest is answered by the session's model only if the owner allows it; else by the guests' default.
    if (unaddressed && speaker.author.kind === "guest") {
      const allowed = this.guestModels();
      const current = await currentModel(engine, r.store, sessionId);
      if (!current || !inModels(allowed, current.model)) fallback = allowed[0] ? mentionFor(allowed[0]) : null;
    }
    let params: Record<string, unknown> = {
      sessionId,
      text,
      mentions: opts.mentions?.length ? opts.mentions : fallback ? [fallback] : [],
      ...(attachments.length > 0 ? { attachments } : {}),
    };
    if (speaker.author.kind === "guest") params = this.deps.guestSendParams(params);
    if (opts.record) {
      r.store.recordMessage({
        messageId: trigger.messageId,
        channelId: trigger.channelId,
        sessionId,
        role: "trigger",
        turnId: null,
        userId: trigger.userId,
      });
    }
    // Every session Discord talks to (made, forked, personal or bound) writes for Discord:
    // its system prompt carries the Discord writing guide from this turn on (in a call, the call's).
    await engine.setSessionSurface(sessionId, r.voice.surfaceFor(sessionId) ?? "discord");
    // Before sending: a quick turn may finish before submitChat even returns.
    if (!noFollowUp) r.presence.start(sessionId, trigger);
    try {
      const { result, done } = await engine.submitChat({
        ...(params as unknown as ChatSendOptions),
        author: speaker.author,
        ...(noFollowUp ? { noFollowUp: true } : {}),
        ...(friend ? { friendGate: true } : {}),
      });
      done.catch(() => {});
      // Recorded unread (a follow-up): it wears the reaction for however far it got meanwhile.
      if (!noFollowUp && result.messageId) r.presence.sent(sessionId, trigger, result.messageId);
    } catch (err) {
      if (err instanceof SteerRefusedError) {
        if (!noFollowUp) r.presence.drop(sessionId, trigger, false);
        if (redirected) return void (await this.quietNote(r, trigger, "nothing was sent: your sandboxed copy isn't sandboxed."));
        return void (await this.friendRedirect(r, opts, err));
      }
      if (!noFollowUp) r.presence.drop(sessionId, trigger, true);
      if (!(err instanceof ModelPolicyError)) throw err;
      // A model the owner doesn't allow: a quiet note under the message, not a failure.
      await this.quietNote(r, trigger, err.message);
    }
  }

  /**
   * A quiet note (no ping) replying to the message that started the turn. Where the bot isn't,
   * a `final` one (nothing more will come) takes the interaction's placeholder, else it's a follow-up.
   */
  private async quietNote(r: Running, trigger: Trigger, text: string, final = true): Promise<void> {
    if (trigger.answerOnly) {
      const content = `-# ${escapeText(text)}`;
      if (final) return trigger.answerOnly.settle(content);
      await trigger.answerOnly
        .send({ content, flags: SUPPRESS_NOTIFICATIONS, allowed_mentions: { parse: [] } }, [], { aside: true })
        .catch((e: unknown) => this.log(`discord: note failed: ${describe(e)}`));
      return;
    }
    await r.rest
      .send(trigger.answerChannelId ?? trigger.channelId, {
        ...messageBody([renderNote(escapeText(text))], SUPPRESS_NOTIFICATIONS),
        allowed_mentions: { parse: [] },
        message_reference: { message_id: trigger.messageId, fail_if_not_exists: false },
      })
      .catch((e: unknown) => this.log(`discord: note failed: ${describe(e)}`));
  }

  // --- the sandbox ---------------------------------------------------------------

  private sandbox(): SandboxControl | undefined {
    return this.opts.sandbox ?? this.deps?.sandbox;
  }

  /** Why sandboxed sessions can't run now, or null when they can (no sandbox core: it can't). */
  private async sandboxUnavailable(): Promise<string | null> {
    const sb = this.sandbox();
    if (!sb) return NO_SANDBOX;
    try {
      const a = await sb.availability();
      return a.ok ? null : a.reason;
    } catch (err) {
      return describe(err);
    }
  }

  private async sandboxRefusal(): Promise<SandboxRefused | null> {
    const reason = await this.sandboxUnavailable();
    return reason ? new SandboxRefused(`nothing was sent: ${reason}`) : null;
  }

  /** A new session, sandboxed unless the owner chose otherwise (`sandboxed: false`). Fails closed. */
  private async newSession(title: string, speaker: Speaker, sandboxed = true): Promise<string> {
    if (!sandboxed && speaker.level !== "owner") throw new SandboxRefused("only the owner can start a session outside the sandbox.");
    if (sandboxed) {
      const refusal = await this.sandboxRefusal();
      if (refusal) throw refusal;
    }
    const session = await this.engine!.createSession({ title });
    if (sandboxed) {
      try {
        await this.sandbox()!.setSandboxed(session.id, true);
      } catch (err) {
        // Never leave a session behind that could run outside the sandbox.
        await this.engine!.deleteSession(session.id).catch(() => {});
        throw new SandboxRefused(`nothing was sent: ${describe(err)}`);
      }
    }
    return session.id;
  }

  /** A sandboxed fork of a session (the owner's /fork, a friend's redirect). */
  private async forkSandboxed(sessionId: string, title?: string): Promise<string> {
    const refusal = await this.sandboxRefusal();
    if (refusal) throw refusal;
    try {
      return await this.sandbox()!.forkSandboxed(sessionId, title ? { title } : undefined);
    } catch (err) {
      throw new SandboxRefused(`nothing was sent: ${describe(err)}`);
    }
  }

  /** Whether the session runs sandboxed (no sandbox core: no). */
  private async isSandboxed(sessionId: string): Promise<boolean> {
    return (await this.sandbox()?.isSandboxed(sessionId).catch(() => false)) ?? false;
  }

  /** Turn a session's sandbox on or off for the owner. On needs a working sandbox. */
  private async setSandboxed(sessionId: string, on: boolean, speaker: Speaker): Promise<void> {
    if (speaker.level !== "owner") throw new SandboxRefused("only the owner can change a session's sandbox.");
    if (on) {
      const refusal = await this.sandboxRefusal();
      if (refusal) throw refusal;
    }
    const sb = this.sandbox();
    if (!sb) return;
    await sb.setSandboxed(sessionId, on);
  }

  /**
   * A friend's message an unsandboxed session refused (nothing running to steer): it goes to
   * their sandboxed fork of it, which becomes their sticky personal session in this channel
   * (an earlier sandboxed one is reused), with a note. Aimed at a subagent: refused, with a note.
   */
  private async friendRedirect(r: Running, opts: SubmitOptions, refused: SteerRefusedError): Promise<void> {
    const { sessionId, trigger, speaker } = opts;
    if (refused.reason === "subagent") {
      return void (await this.quietNote(r, trigger, "this session runs outside the sandbox, so your messages can't go to its subagents."));
    }
    let target: string;
    try {
      target = await this.friendFork(r, opts);
    } catch (err) {
      if (!(err instanceof SandboxRefused)) throw err;
      return void (await this.quietNote(r, trigger, err.message));
    }
    if (target === sessionId) return;
    // The trigger now belongs to the copy (submit records it again there).
    await this.submit(r, { ...opts, sessionId: target, speaker }, true);
  }

  /** The friend's sandboxed copy of an unsandboxed session: their earlier one, else a new fork. */
  private async friendFork(r: Running, opts: SubmitOptions): Promise<string> {
    const { sessionId, trigger, speaker } = opts;
    const channelId = trigger.channelId;
    const own = r.store.personal(channelId, speaker.author.discordId ?? trigger.userId);
    if (own && own.sessionId !== sessionId && (await this.isSandboxed(own.sessionId))) {
      if (!own.sticky) r.store.setPersonal({ ...own, sticky: true });
      await this.quietNote(r, trigger, "this session runs outside the sandbox, so your messages go to your sandboxed copy.", false);
      return own.sessionId;
    }
    const channel = await this.channelName(r, channelId);
    const forked = await this.forkSandboxed(sessionId, `${speaker.author.name} in ${channel ? `#${channel}` : "Discord"}`);
    const mention = r.store.defaultMention(sessionId);
    if (mention) r.store.setDefaultMention(forked, mention);
    r.store.setPersonal({
      scopeId: channelId,
      userId: speaker.author.discordId ?? trigger.userId,
      guildId: opts.guildId ?? r.store.scope(channelId)?.guildId ?? null,
      sessionId: forked,
      sticky: true,
    });
    await this.quietNote(
      r,
      trigger,
      "this session runs outside the sandbox, so i forked a sandboxed copy for you. your messages go there now.",
      false,
    );
    return forked;
  }

  /** The channel's (or DM's) shared session, made on its first message. */
  private sessionFor(
    r: Running,
    scope: Omit<ScopeRow, "sessionId">,
    speaker: Speaker,
    sandboxed = true,
  ): Promise<string> {
    const existing = r.store.scope(scope.scopeId);
    if (existing) return Promise.resolve(existing.sessionId);
    let making = r.creating.get(scope.scopeId);
    if (!making) {
      making = (async () => {
        const title =
          scope.kind === "dm"
            ? `DM with ${speaker.author.name}`
            : await this.channelName(r, scope.scopeId).then((n) => (n ? `#${n}` : "Discord"));
        // Like `session.create` with no folder: it gets a lazy one at the first message.
        const sessionId = await this.newSession(title, speaker, sandboxed);
        r.store.bindScope({ ...scope, sessionId });
        return sessionId;
      })().finally(() => r.creating.delete(scope.scopeId));
      r.creating.set(scope.scopeId, making);
    }
    return making;
  }

  private async channelName(r: Running, channelId: string): Promise<string | undefined> {
    const known = r.channels.get(channelId);
    if (known) return known;
    // A DM between people: the bot can't see it.
    if (r.store.botAbsent(channelId)) return undefined;
    const channel = (await r.rest.channel(channelId).catch(() => null)) as (APIChannel & { name?: string | null }) | null;
    if (channel?.name) r.channels.set(channelId, channel.name);
    return channel?.name ?? undefined;
  }

  /** Pictures attached to a message, downloaded from Discord's CDN for the session's media. */
  /**
   * Pictures from Discord attachments, downloaded. The type is read from the
   * bytes: Discord's `content_type` can be missing or wrong (a WebP saved as
   * .png). Each one left out is logged and, when `skipped` is given, named there.
   */
  private async images(list: readonly APIAttachment[], skipped?: string[]): Promise<MediaAttachmentInput[]> {
    const out: MediaAttachmentInput[] = [];
    const skip = (a: APIAttachment, why: string) => {
      this.log(`discord: picture ${a.filename} left out: ${why}`);
      skipped?.push(a.filename);
    };
    for (const a of list) {
      const named = a.content_type?.startsWith("image/") || IMAGE_EXT.test(a.filename);
      if (!named) continue;
      if (out.length >= MAX_IMAGES) {
        skip(a, `more than ${MAX_IMAGES}`);
        continue;
      }
      if (a.size > MAX_IMAGE_BYTES) {
        skip(a, "too big");
        continue;
      }
      let url: URL;
      try {
        url = new URL(a.url);
      } catch {
        skip(a, "bad url");
        continue;
      }
      // Discord's CDN only (or the fake Discord a test runs).
      if (!this.onDiscordCdn(url)) {
        skip(a, `not on Discord's CDN (${url.hostname})`);
        continue;
      }
      try {
        const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(20_000) });
        if (!res.ok) {
          skip(a, `download failed (HTTP ${res.status})`);
          continue;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > MAX_IMAGE_BYTES) {
          skip(a, "too big");
          continue;
        }
        const mimeType = sniffImage(bytes) ?? (a.content_type?.startsWith("image/") ? a.content_type : undefined);
        if (!mimeType) {
          skip(a, "not a picture");
          continue;
        }
        out.push({
          name: a.filename,
          originalFilename: a.filename,
          kind: "image",
          mimeType,
          base64: Buffer.from(bytes).toString("base64"),
        });
      } catch (err) {
        skip(a, `download failed (${describe(err)})`);
      }
    }
    return out;
  }

  /** Whether a url is on Discord's CDN (or the fake Discord a test runs). */
  private onDiscordCdn(url: URL): boolean {
    return (url.protocol === "https:" && DISCORD_MEDIA_HOSTS.has(url.hostname)) || url.origin === new URL(this.api).origin;
  }

  /** A file from Discord's CDN, at most `maxBytes`; null when it can't be had. */
  private async download(raw: string, maxBytes: number): Promise<Uint8Array | null> {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (!this.onDiscordCdn(url)) return null;
    try {
      const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(60_000) });
      if (!res.ok) return null;
      const length = Number(res.headers.get("content-length") ?? 0);
      if (length > maxBytes) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      return bytes.byteLength > maxBytes ? null : bytes;
    } catch (err) {
      this.log(`discord: download failed: ${describe(err)}`);
      return null;
    }
  }

  /** What the thread start buttons act through. */
  private choiceHost(running: () => Running): ThreadChoiceHost {
    const self = this;
    return {
      get rest() {
        return running().rest;
      },
      get store() {
        return running().store;
      },
      get access() {
        return running().access;
      },
      get applicationId() {
        return running().settings.applicationId;
      },
      engine: () => this.engine,
      track: (p) => this.track(p),
      log: (msg) => this.log(msg),
      ttlMs: () => self.threadChoiceTtlMs,
      isSandboxed: (id) => this.isSandboxed(id),
      // The main agent's turn only: a busy subagent is nothing a friend's message can steer.
      isTurnRunning: (id) => this.engine?.isMainTurnRunning(id) ?? false,
      sessionFor: (scope, speaker, sandboxed) => this.sessionFor(running(), scope, speaker, sandboxed),
      forkSandboxed: (id, title) => this.forkSandboxed(id, title),
      setSandboxed: (id, on, speaker) => this.setSandboxed(id, on, speaker),
      channelName: (id) => this.channelName(running(), id),
      submit: (opts) => this.submit(running(), opts),
    };
  }

  /** What the commands act through: this running bot's clients, and the adapter's own send path. */
  private commandHost(running: () => Running): CommandHost {
    const self = this;
    return {
      get engine() {
        if (!self.engine) throw new Error("teacode is shutting down.");
        return self.engine;
      },
      get rest() {
        return running().rest;
      },
      get store() {
        return running().store;
      },
      get access() {
        return running().access;
      },
      get applicationId() {
        return running().settings.applicationId;
      },
      get denyRoots() {
        return self.deps?.denyRoots ?? [self.opts.home];
      },
      emoji: () => running().emoji,
      names: {
        role: (id) => running().roles.get(id),
        channel: (id) => running().channels.get(id),
      },
      sessionFor: (scope, speaker, sandboxed) => this.sessionFor(running(), scope, speaker, sandboxed),
      newSession: (title, speaker) => this.newSession(title, speaker),
      forkSandboxed: (sessionId) => this.forkSandboxed(sessionId),
      isSandboxed: (sessionId) => this.isSandboxed(sessionId),
      setSandboxed: (sessionId, on, speaker) => this.setSandboxed(sessionId, on, speaker),
      channelName: (id) => this.channelName(running(), id),
      offerThreadChoice: (offer) => running().choices.offer(offer),
      guestModels: () => this.guestModels(),
      sandbox: {
        availability: async () => this.sandbox()?.availability() ?? { ok: false, reason: NO_SANDBOX, code: "error" },
        listGrants: () => this.sandbox()?.listGrants?.() ?? [],
        revokeGrant: (cwd, host, port) => this.sandbox()?.revokeGrant?.(cwd, host, port) ?? false,
      },
      setGuestModels: (keys) => void this.setGuestModels(keys),
      setDefaultModel: (key) => this.setDefaultModel(key),
      coinPasses: () => this.coinPasses(),
      setCoinPasses: (on) => this.setCoinPasses(on),
      answerOnly: (given) =>
        new InteractionOutlet({
          rest: running().rest,
          applicationId: running().settings.applicationId,
          ...given,
          offers: this.offers,
          ...(this.opts.now ? { now: this.opts.now } : {}),
          ...(this.opts.answerOnlyMs ? { lifeMs: this.opts.answerOnlyMs } : {}),
          log: this.log,
        }),
      submit: (opts) => this.submit(running(), opts),
      images: (list, skipped) => this.images(list, skipped),
      download: (url, maxBytes) => this.download(url, maxBytes),
      fineTune: () => this.deps?.fineTune?.() ?? null,
      voice: this.voiceControl(running),
      log: (msg) => this.log(msg),
    };
  }

  // --- voice calls ----------------------------------------------------------------

  private voiceRooms(running: () => Running): VoiceRooms {
    const voiceLog = voiceLogger(this.opts.home, this.log);
    let knobs: VoiceKnobs = voiceKnobs(readSettings(this.opts.home).voice?.knobs);
    return new VoiceRooms({
      transport: () => processVoiceTransport(),
      init: () => {
        const init = voiceInit(this.opts.home);
        if (typeof init !== "string") knobs = init.knobs;
        return init;
      },
      knobs: () => knobs,
      botUserId: () => running().botUserId,
      sendGateway: (payload) =>
        void running()
          .gateway.send(payload as GatewaySendPayload)
          .catch((err: unknown) => this.log(`discord: voice gateway send failed: ${describe(err)}`)),
      speaker: (guildId, who) => (who.user.bot ? null : running().access.speaker(who.user, guildId, who.member)),
      member: async (guildId, userId) => {
        const m = await running().rest.member(guildId, userId);
        return m.user ? ({ user: m.user, member: m } as CallMember) : null;
      },
      submit: (sessionId, text, speaker, friendGate) => this.voiceSubmit(running(), sessionId, text, speaker, friendGate),
      note: async (sessionId, text) => this.engine?.injectNote(sessionId, text),
      setSurface: async (sessionId, surface) => this.engine?.setSessionSurface(sessionId, surface),
      post: async (channelId, markdown) => {
        const msg = await running().rest.send(channelId, { content: markdown.slice(0, 2000), flags: SUPPRESS_NOTIFICATIONS, allowed_mentions: { parse: [] } });
        return msg.id;
      },
      edit: async (channelId, messageId, markdown) => {
        await running().rest.edit(channelId, messageId, { content: markdown.slice(0, 2000), allowed_mentions: { parse: [] } });
      },
      elevenLabsKey: () => readSettings(this.opts.home).voice?.elevenLabsKey ?? null,
      pickedVoice: () => {
        const key = readSettings(this.opts.home).voice?.elevenLabsKey;
        const clone = currentClone(this.opts.home);
        return key && clone ? { apiKey: key, voiceId: clone.voiceId } : null;
      },
      cloned: (made) => {
        const { replaced } = saveClone(this.opts.home, made);
        const key = readSettings(this.opts.home).voice?.elevenLabsKey;
        // The person's older clone goes from the ElevenLabs account too.
        if (replaced && key && replaced.voiceId !== made.voiceId) {
          void deleteVoice({ apiKey: key, voiceId: replaced.voiceId }).catch((err: unknown) =>
            this.log(`voice: deleting ${replaced.name}'s older clone failed: ${describe(err)}`),
          );
        }
      },
      log: voiceLog,
    });
  }

  /** What was said in a call, into its session as the last speaker (the model as for an unaddressed message). */
  private async voiceSubmit(r: Running, sessionId: string, text: string, speaker: Speaker, friendGate: boolean): Promise<void> {
    const engine = this.engine;
    if (!engine || !this.deps) return;
    if (friendGate && !this.sandbox()) return;
    let fallback = r.store.defaultMention(sessionId);
    if (speaker.author.kind === "guest") {
      const allowed = this.guestModels();
      const current = await currentModel(engine, r.store, sessionId);
      if (!current || !inModels(allowed, current.model)) fallback = allowed[0] ? mentionFor(allowed[0]) : null;
    }
    let params: Record<string, unknown> = { sessionId, text, mentions: fallback ? [fallback] : [] };
    if (speaker.author.kind === "guest") params = this.deps.guestSendParams(params);
    const surface = r.voice.surfaceFor(sessionId);
    // A call it talks in thinks at the call's level (typed replies, in a call it only listens to, keep the session's).
    const effort = surface === "voice" ? await this.voiceEffort(r, sessionId, (params.mentions as Mention[] | undefined)?.[0] ?? null) : undefined;
    await engine.setSessionSurface(sessionId, surface ?? "discord");
    try {
      const { done } = await engine.submitChat({
        ...(params as unknown as ChatSendOptions),
        author: speaker.author,
        ...(friendGate ? { friendGate: true } : {}),
        ...(effort ? { effort } : {}),
      });
      done.catch(() => {});
    } catch (err) {
      // A friend's words can't start a turn in an unsandboxed session: they're heard, not answered.
      if (err instanceof SteerRefusedError) return;
      throw err;
    }
  }

  /** The level a voice turn in `sessionId` thinks at, for the model that will answer it; undefined: the session's own. */
  private async voiceEffort(r: Running, sessionId: string, mention: Mention | null): Promise<ReasoningLevel | undefined> {
    const engine = this.engine;
    const want = voiceReasoning(readSettings(this.opts.home).voice);
    if (!engine || want === "session") return undefined;
    const answering = mention ? engine.registry.resolveMention(mention) : await currentModel(engine, r.store, sessionId);
    if (!answering?.model.supportsReasoning) return undefined;
    return nearestLevel(want, effortLevels(answering.model));
  }

  /** `/voice …`: what the commands can ask of the calls. */
  private voiceControl(running: () => Running): NonNullable<CommandHost["voice"]> {
    return {
      ability: () => voiceAbility(this.opts.home),
      channelOf: (guildId, userId) => running().voiceStates.get(`${guildId}:${userId}`) ?? null,
      inGuild: (guildId) => running().voice.inGuild(guildId),
      join: (opts) => running().voice.join(opts),
      leave: (guildId) => running().voice.leave(guildId),
      setMode: (guildId, mode) => running().voice.setMode(guildId, mode),
      hush: (guildId) => running().voice.hush(guildId),
      clone: (guildId, userId, name, seconds) => running().voice.clone(guildId, userId, name, seconds),
      clones: () => listClones(this.opts.home).map((c) => c.name),
      effort: async (guildId, level) => {
        const home = this.opts.home;
        if (level) {
          if (level !== "session" && !ReasoningLevelSchema.safeParse(level).success) return `"${level}" isn't a reasoning level.`;
          setVoiceReasoning(home, level as VoiceReasoning);
        }
        const now = voiceReasoning(readSettings(home).voice);
        if (now === "session") return `${level ? "From now on, in" : "In"} calls I talk in, I think as hard as the session does.`;
        // What it comes to for whoever answers in this server's call, if there's one.
        const call = running().voice.inGuild(guildId);
        const engine = this.engine;
        const answering = call && engine ? await currentModel(engine, running().store, call.sessionId).catch(() => null) : null;
        const actual = answering?.model.supportsReasoning ? nearestLevel(now, effortLevels(answering.model)) : undefined;
        const note = actual && actual !== now ? ` (${modelName(answering!.model)} goes to ${actual})` : "";
        return `${level ? "From now on, in" : "In"} calls I talk in, I think at ${now}${note}. Typed replies keep the session's level.`;
      },
      switchVoice: (guildId, name) => {
        const home = this.opts.home;
        if (name === OWN_VOICE) {
          pickVoice(home, null);
          if (guildId) running().voice.setVoice(guildId, null);
          return "Talking in my own voice now.";
        }
        const clone = findClone(home, name);
        if (!clone) return `There's no saved voice called "${name}".`;
        const key = readSettings(home).voice?.elevenLabsKey;
        if (!key) return "Cloned voices need the ElevenLabs key they were made with: add it in teacode's Settings.";
        pickVoice(home, clone.voiceId);
        if (guildId) running().voice.setVoice(guildId, { apiKey: key, voiceId: clone.voiceId });
        return `Talking in ${clone.name}'s voice now.`;
      },
      deleteVoice: async (guildId, name) => {
        const home = this.opts.home;
        const clone = findClone(home, name);
        if (!clone) return `There's no saved voice called "${name}".`;
        const key = readSettings(home).voice?.elevenLabsKey;
        if (key) {
          try {
            await deleteVoice({ apiKey: key, voiceId: clone.voiceId });
          } catch (err) {
            return `ElevenLabs didn't delete ${clone.name}'s voice (${describe(err)}); it's still saved.`;
          }
        }
        const wasCurrent = currentClone(home)?.voiceId === clone.voiceId;
        forgetClone(home, clone.voiceId);
        if (wasCurrent && guildId) running().voice.setVoice(guildId, null);
        const where = key ? "from teacode and ElevenLabs" : "from teacode (no ElevenLabs key is set, so it's still in that account)";
        return `Deleted ${clone.name}'s voice ${where}.${wasCurrent ? " Back to my own voice." : ""}`;
      },
    };
  }

  // --- interactions -----------------------------------------------------------

  private async onInteraction(r: Running, i: APIInteraction): Promise<void> {
    // Whether the bot is where this happened, remembered for what the session does there later
    // (mirroring, cards, the agent's note); and the channel's name, which it may not be able to fetch.
    const where = whereOf(i);
    if (where && (where.guildId || where.botAbsent)) r.store.setBotAbsent(placeIdOf(where), where.botAbsent);
    const named = (i.channel as { name?: string | null } | undefined)?.name;
    if (where && named) r.channels.set(where.channelId, named);
    if (this.automations?.handlesInteraction(i)) return this.automations.handleInteraction(i);
    if (r.commands.handles(i)) return r.commands.handle(i);
    if (r.choices.handles(i)) return r.choices.handle(i);
    if (r.status.handles(i)) return r.status.handle(i);
    if (r.previews.handles(i)) return r.previews.handle(i);
    if (i.type !== InteractionType.MessageComponent) return;
    if (i.data.custom_id.startsWith(MORE_PREFIX)) return this.showMore(r, i);
    const ref = parseDetailsCustomId(i.data.custom_id);
    if (!ref) return;
    const user = i.member?.user ?? i.user;
    if (!user) return;
    const level = r.access.levelIn(user.id, ref.sessionId, {
      guildId: i.guild_id ?? null,
      roles: i.member?.roles ?? [],
    });
    const reply = (data: Record<string, unknown>) =>
      r.rest.interactionReply(i.id, i.token, { type: InteractionResponseType.ChannelMessageWithSource, data });
    if (!level) {
      await reply({ flags: MessageFlags.Ephemeral, content: "You don't have access to this session." });
      return;
    }
    // A turn still under way (its progress line's Details): the tools so far.
    const running = this.turns.get(ref.sessionId);
    const details = this.engine
      ? await turnTools(this.engine.store, ref.sessionId, ref.turnId, running?.turnId === ref.turnId ? running : undefined).catch(() => null)
      : null;
    const sites = details ? siteLines(r.emoji, details.sites, (host) => this.engine?.favicons.colour(host) ?? "grey") : [];
    await reply(messageBody(details ? renderToolDetails(details, sites) : [renderNote("That turn's details are gone.")], MessageFlags.Ephemeral));
  }

  /** The button under an answer that ran out of room or time where the bot isn't: anyone there may press it, as the answer is for all of them. */
  private async showMore(r: Running, i: APIMessageComponentInteraction): Promise<void> {
    const outlet = this.offers.take(i.data.custom_id.slice(MORE_PREFIX.length));
    if (!outlet) {
      const data = { flags: MessageFlags.Ephemeral, content: "-# this button has expired or already been used. try sending your prompt again?", allowed_mentions: { parse: [] } };
      await r.rest.interactionReply(i.id, i.token, { type: InteractionResponseType.ChannelMessageWithSource, data });
      return;
    }
    await r.rest.interactionReply(i.id, i.token, { type: InteractionResponseType.DeferredMessageUpdate });
    await outlet.resume(i.token);
  }

  // --- engine events: a turn's answer -------------------------------------------

  private onEngineEvent(e: DaemonEvent): void {
    const r = this.running;
    if (!r) return;
    // Prose lab runs only look like Discord sessions: nothing of theirs goes to Discord.
    if ("sessionId" in e && this.engine?.isLabSession(e.sessionId)) return;
    r.status.onEvent(e);
    r.voice.onEngineEvent(e);
    const mirrored = r.mirror.onEvent(e);
    if (mirrored) void this.track(mirrored);
    switch (e.type) {
      case "user.message":
        // Recorded unread: sent while a turn runs, a follow-up (one sent without follow-up never steers).
        if (!e.subagentId && e.message.delivery === "unread" && !e.message.noFollowUp) r.presence.recorded(e.sessionId, e.message.id);
        return;
      case "message.updated":
        if (!e.subagentId) r.presence.delivery(e.sessionId, e.messageId, e.message ? (e.message.delivery === "read" ? "read" : "unread") : null);
        return;
      case "thinking.delta":
        // Typing renews only while the agent reasons or writes its answer (presence.ts).
        if (!e.subagentId) r.presence.active(e.sessionId);
        return;
      case "tool.backgrounded":
        if (!e.subagentId) r.progress.toolDone(e.sessionId, e.toolId);
        return;
      case "tool.started":
        if (!e.subagentId) {
          r.progress.tool(e.sessionId, e.tool.id, e.tool.title || e.tool.tool);
          this.checkLive(r, e.sessionId);
        }
        return;
      case "turn.started": {
        if (e.subagentId) return;
        this.latestTurn.set(e.sessionId, e.turnId);
        r.progress.started(e.sessionId, e.turnId);
        const t: TurnTrack = { turnId: e.turnId, startedAt: e.startedAt ?? new Date().toISOString(), sectionIds: new Set(), dropped: new Set(), tools: new Set(), sites: [] };
        this.turns.set(e.sessionId, t);
        void this.engine?.store
          .loadMeta(e.sessionId)
          .then((meta) => {
            if (meta && t.startSeq === undefined) t.startSeq = meta.nextResponseSeq;
          })
          .catch(() => {});
        return;
      }
      case "section.delta":
        if (!e.subagentId) {
          this.noteSection(r, e.sessionId, e.sectionId);
          r.presence.active(e.sessionId);
        }
        return;
      case "section.updated": {
        // An earlier answer edited now (or the file watcher catching up on its
        // write) is not this turn's: it would repost it with this answer.
        const t = this.turns.get(e.sessionId);
        // A reply written whole (the write tool, a response file) is the answer being written too.
        if (!e.section.subagentId && !(t && e.section.createdAt < t.startedAt)) {
          this.noteSection(r, e.sessionId, e.section.id);
          if (t) r.presence.active(e.sessionId);
        }
        return;
      }
      case "section.dropped": {
        const t = this.turns.get(e.sessionId);
        if (e.subagentId || !t) return;
        t.dropped.add(e.sectionId);
        if (t.live?.sectionId === e.sectionId) this.liveChanged(r, e.sessionId, t);
        return;
      }
      case "tool.finished": {
        if (e.subagentId?.startsWith("btw-")) return;
        const t = this.turns.get(e.sessionId);
        if (!e.subagentId) {
          t?.tools.add(e.tool.id);
          r.progress.toolDone(e.sessionId, e.tool.id);
        }
        const hosts = viewedHosts(e.tool).filter((h) => t && !t.sites.includes(h));
        if (t && hosts.length) {
          t.sites.push(...hosts);
          r.progress.refresh(e.sessionId);
        }
        return;
      }
      case "turn.finished": {
        if (e.subagentId) return;
        const t = this.turns.get(e.sessionId);
        if (t?.turnId === e.turnId) this.turns.delete(e.sessionId);
        if (t) t.over = true;
        r.access.passTurnFinished(e.sessionId);
        r.progress.finished(e.sessionId, e.turnId);
        // The follow-ups it read come off now, before a next turn reads any more.
        r.presence.turnEnded(e.sessionId);
        const answer = (): Promise<void> => this.finishTurn(r, e, t, r.presence.finish(e.sessionId));
        // A message mirrored from another client is this turn's trigger: the answer waits until it's posted.
        const mirroring = r.mirror.settled(e.sessionId);
        void this.track(mirroring ? mirroring.then(answer) : answer()).catch((err: unknown) =>
          this.log(`discord: answer failed: ${describe(err)}`),
        );
        return;
      }
      case "session.deleted":
        r.progress.finished(e.sessionId, this.latestTurn.get(e.sessionId) ?? "");
        r.previews.forget(e.sessionId);
        r.presence.forget(e.sessionId);
        r.store.dropSession(e.sessionId);
        this.latestTurn.delete(e.sessionId);
        return;
      default:
        return;
    }
  }

  /** The progress line's "viewed: …" for a running turn, coloured from the sites' favicons (grey until known); "" when it opened none. */
  private viewing(r: Running, t: TurnTrack | undefined): string {
    if (!t?.sites.length) return "";
    return viewingLine(r.emoji, t.sites, (host) => this.engine?.favicons.colour(host) ?? "grey");
  }

  private noteSection(r: Running, sessionId: string, sectionId: string): void {
    const t = this.turns.get(sessionId);
    if (!t) return;
    t.sectionIds.add(sectionId);
    const seq = sectionSeq(sectionId);
    if (seq !== null && (t.startSeq === undefined || seq < t.startSeq)) t.startSeq = seq;
    // The early first reply follows its section; a reply after the first one may make it known not to be the answer.
    if (t.live?.sectionId === sectionId) this.liveChanged(r, sessionId, t);
    else if (t.sectionIds.size > 1) this.checkLive(r, sessionId);
  }

  // --- the turn's first reply, early ------------------------------------------------

  /**
   * Whether the turn's first reply is known not to be its answer: it was its
   * step's last reply (not a vendor agent's interim text, which is never posted),
   * and that step ran tools or another reply came after it. Null: not known yet.
   */
  private async firstIsEarlier(sessionId: string, t: TurnTrack, sectionId: string): Promise<boolean | null> {
    const log = await this.engine?.store.readLog(sessionId).catch(() => []);
    for (const e of log ?? []) {
      if (e.type !== "assistant") continue;
      if (e.sectionId !== sectionId) {
        if (e.sectionIds?.includes(sectionId)) return false;
        continue;
      }
      return e.toolCalls?.length || [...t.sectionIds].some((id) => id !== sectionId) ? true : null;
    }
    return null;
  }

  /** Look whether the turn's first reply can go out now (postLive). */
  private checkLive(r: Running, sessionId: string): void {
    const t = this.turns.get(sessionId);
    if (!t || t.over) return;
    // In a call it talks in, its replies are spoken, not posted.
    if (r.voice.speaks(sessionId)) return;
    if (t.live) {
      if (t.live.state === "checking") t.live.again = true;
      return;
    }
    const first = [...t.sectionIds][0];
    if (!first || t.dropped.has(first)) return;
    const live: LiveReply = { sectionId: first, state: "checking" };
    t.live = live;
    live.work = this.track(
      (async () => {
        for (;;) {
          live.again = false;
          const earlier = await this.firstIsEarlier(sessionId, t, first);
          if (earlier === null && live.again && !t.over) continue;
          if (earlier === null) {
            // Not known yet: the next tool or reply looks again.
            if (t.live === live) t.live = undefined;
            return;
          }
          if (!earlier) return void (live.state = "done");
          return this.postLive(r, sessionId, t, live);
        }
      })(),
    ).catch((err: unknown) => {
      live.state = "done";
      this.log(`discord: early reply failed: ${describe(err)}`);
    });
  }

  /** The components a reply renders to as one message with nothing to upload; null when it doesn't. */
  private liveComponents(r: Running, meta: SessionMeta | null, markdown: string): APIMessageTopLevelComponent[] | null {
    const emoji = emojiLookup(() => r.emoji);
    const rendered = renderAnswer(
      markdown,
      {
        cwd: meta?.cwd,
        denyRoots: this.deps?.denyRoots ?? [this.opts.home],
        ...(meta?.sandbox?.enabled && this.engine
          ? { allowRoots: this.engine.sandbox.sessionRoots(meta), shellDirs: this.engine.sandbox.shellDirs(meta) }
          : {}),
        emoji,
      },
      { maxMessages: 1 },
    );
    const m = rendered.messages[0];
    if (rendered.overflow || !m || m.components.length === 0 || m.attachments.length > 0 || m.rasterJobs.length > 0) return null;
    return m.components;
  }

  /** The section's text as it stands; "" when it's gone or dropped. */
  private async liveText(sessionId: string, t: TurnTrack, sectionId: string): Promise<string> {
    if (t.dropped.has(sectionId) || !this.engine) return "";
    const sections = await this.engine.store.listSections(sessionId).catch(() => []);
    return sections.find((s) => s.id === sectionId)?.content.trim() ?? "";
  }

  /**
   * The turn's first reply, known not to be its answer, goes out now: in the
   * answer's place, replying to the message that asked without a ping, @silent.
   * One that needs more than one message, or uploads, waits for the answer's
   * Collapsible. The progress line goes under it.
   */
  private async postLive(r: Running, sessionId: string, t: TurnTrack, live: LiveReply): Promise<void> {
    const engine = this.engine;
    if (!engine || this.running !== r) return void (live.state = "done");
    await r.mirror.settled(sessionId);
    const meta = await engine.store.loadMeta(sessionId).catch(() => null);
    const markdown = await this.liveText(sessionId, t, live.sectionId);
    const components = markdown ? this.liveComponents(r, meta, markdown) : null;
    const place = this.progressPlace(r, sessionId);
    if (!components || !place || this.running !== r) return void (live.state = "done");
    const { out, target } = place;
    const body = {
      ...messageBody(components, SUPPRESS_NOTIFICATIONS),
      allowed_mentions: { parse: [], replied_user: false },
      ...(target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}),
    };
    const sending = out.send(body);
    r.progress.below(sessionId, sending);
    const id = await sending;
    Object.assign(live, { state: "posted", messageId: id, out, v2: isV2(body.flags), shown: markdown, components });
    // An answer message: Details, a reply to it and Share find the session and turn by it.
    if (id && id !== "@original") {
      r.store.recordMessage({ messageId: id, channelId: out.channelOf(id) ?? target.channelId, sessionId, role: "answer", turnId: t.turnId, userId: null });
    }
    r.store.setAnswerSections(sessionId, t.turnId, [live.sectionId]);
    // Changed while it went out: it follows.
    this.liveChanged(r, sessionId, t);
  }

  /** The early reply's section changed: the message follows, at most one edit per gap. */
  private liveChanged(r: Running, sessionId: string, t: TurnTrack): void {
    const live = t.live;
    if (live?.state !== "posted" || live.editTimer) return;
    live.editTimer = setTimeout(() => {
      live.editTimer = undefined;
      void this.track(this.editLive(r, sessionId, t, live)).catch(() => {});
    }, this.opts.liveEditGapMs ?? DEFAULT_LIVE_EDIT_GAP_MS);
    (live.editTimer as { unref?: () => void }).unref?.();
  }

  /** The edit (or removal) that brings the early reply in line with its section; `extra`: more components under it (Details). */
  private editLive(r: Running, sessionId: string, t: TurnTrack, live: LiveReply, extra: APIMessageTopLevelComponent[] = []): Promise<void> {
    const run = async () => {
      if (live.state !== "posted" || !live.out || !live.messageId || this.running !== r) return;
      const markdown = await this.liveText(sessionId, t, live.sectionId);
      if (markdown === live.shown && extra.length === 0) return;
      const meta = await this.engine?.store.loadMeta(sessionId).catch(() => null);
      const components = markdown === live.shown ? live.components! : markdown ? this.liveComponents(r, meta ?? null, markdown) : null;
      if (!components) {
        // Gone, or no longer one message: it comes down, and the answer's Collapsible holds it if it's still there.
        live.state = "done";
        await live.out.remove(live.messageId).catch((err: unknown) => this.log(`discord: removing the early reply failed: ${describe(err)}`));
        return;
      }
      const all = [...components, ...extra];
      const plain = live.v2 ? null : asPlain(all);
      const body = plain
        ? { content: plain.content, components: plain.components, allowed_mentions: { parse: [] } }
        : { ...(live.v2 ? {} : { content: "", flags: IS_COMPONENTS_V2 }), components: all, allowed_mentions: { parse: [] } };
      await live.out.edit(live.messageId, body);
      if (!plain) live.v2 = true;
      live.shown = markdown;
      live.components = components;
    };
    const next = (live.editing ?? Promise.resolve()).then(run, run);
    live.editing = next.catch((err: unknown) => this.log(`discord: editing the early reply failed: ${describe(err)}`));
    return live.editing;
  }

  /** The turn ended: the early reply's look, post and edits are done, and it shows its section as it ends. Null: none is up. */
  private async settleLive(r: Running, sessionId: string, t: TurnTrack | undefined): Promise<LiveReply | null> {
    const live = t?.live;
    if (!t || !live) return null;
    await live.work;
    clearTimeout(live.editTimer);
    live.editTimer = undefined;
    await this.editLive(r, sessionId, t, live);
    return live.state === "posted" ? live : null;
  }

  private async finishTurn(
    r: Running,
    e: Extract<DaemonEvent, { type: "turn.finished" }>,
    t: TurnTrack | undefined,
    triggers: Trigger[],
  ): Promise<void> {
    const engine = this.engine;
    if (!engine) return;
    // In a call it talks in, the answer was spoken (voice/rooms.ts); what's better read went to the chat.
    if (r.voice.speaks(e.sessionId) && !triggers.some((t) => t.answerOnly)) return;
    // The latest Discord message the turn answered; a turn started elsewhere goes to the bound channel.
    const latest = triggers[triggers.length - 1];
    // Earlier prompts asked where the bot isn't: their placeholders point at the answer.
    for (const t of triggers.slice(0, -1)) void t.answerOnly?.settle("-# Answered with a later prompt.");
    const plan = latest ? planAnswer(r.store, e.sessionId, latest) : null;
    // A turn started elsewhere goes to the session's place (bound, or a personal session's channel); none where the bot isn't.
    const target = plan ? plan.target : this.homeTarget(r, e.sessionId);
    if (!target) return;
    const answerOnly = latest?.answerOnly;
    const out: Outlet = answerOnly ?? channelOutlet(r.rest, target.channelId);
    try {
      await this.postTurn(r, e, t, target, out, plan?.announces ?? false);
    } finally {
      // Nothing answered: the placeholder says why, not "thinking…" forever.
      await answerOnly?.settle(e.stopped ? "-# Stopped." : e.error ? undefined : NO_REPLY);
    }
  }

  private async postTurn(
    r: Running,
    e: Extract<DaemonEvent, { type: "turn.finished" }>,
    t: TurnTrack | undefined,
    target: AnswerTarget,
    out: Outlet,
    announces: boolean,
  ): Promise<void> {
    const engine = this.engine;
    if (!engine) return;

    const meta = await engine.store.loadMeta(e.sessionId);
    const endSeq = meta?.nextResponseSeq;
    await new Promise((resolve) => setTimeout(resolve, this.opts.settleMs ?? DEFAULT_SETTLE_MS));
    // The first reply, if it went out early, as it ends: never posted again.
    const live = await this.settleLive(r, e.sessionId, t);
    // A vendor agent's text before its tools ("Let me look") is in the transcript, not the answer.
    const interim = interimReplyIds(await engine.store.readLog(e.sessionId).catch(() => []));
    const sections = (await engine.store.listSections(e.sessionId)).filter((s) => {
      if (s.subagentId || t?.dropped.has(s.id) || interim.has(s.id)) return false;
      if (t?.sectionIds.has(s.id)) return true;
      const seq = sectionSeq(s.id);
      return seq !== null && t?.startSeq !== undefined && seq >= t.startSeq && (endSeq === undefined || seq < endSeq);
    });
    sections.sort((a, b) => (sectionSeq(a.id) ?? 0) - (sectionSeq(b.id) ?? 0));
    // The last reply is the answer; those before it (but the one already posted) go in a Collapsible above it.
    const said = sections.filter((s) => s.content.trim());
    const final = said.at(-1);
    const liveIsAnswer = Boolean(live && final?.id === live.sectionId);
    let markdown = liveIsAnswer ? "" : (final?.content.trim() ?? "");
    // In a call, "(quiet)" is the agent choosing to say nothing.
    if (markdown && r.voice.roomOf(e.sessionId) && isQuietReply(markdown)) markdown = "";
    const earlier = said
      .slice(0, -1)
      .filter((s) => s.id !== live?.sectionId)
      .map((s) => s.content.trim())
      .join("\n\n");
    if (this.running !== r) return;

    const record = (ids: string[], role: "answer" | "status") => {
      for (const id of ids) {
        const put = (messageId: string) => {
          if (!messageId || messageId === "@original" || this.running !== r) return;
          r.store.recordMessage({ messageId, channelId: out.channelOf(messageId) ?? target.channelId, sessionId: e.sessionId, role, turnId: e.turnId, userId: null });
        };
        // One that waits for a press is recorded when it's up.
        const later = out.landed?.(id);
        if (later) void later.then(put);
        else put(id);
      }
    };
    const emoji = emojiLookup(() => r.emoji);
    const turn: TurnSummary = {
      sessionId: e.sessionId,
      turnId: e.turnId,
      durationMs: e.durationMs ?? 0,
      toolCalls: t?.tools.size ?? 0,
      error: e.error,
      // Its sites are in Details, not under the answer.
      viewed: Boolean(t?.sites.length),
    };
    if (live && liveIsAnswer) {
      // Nothing came after the early reply: it was the answer. Not posted again; it takes the Details button,
      // or a failure's note goes under it.
      r.store.setAnswerSections(e.sessionId, e.turnId, [live.sectionId]);
      if (e.error && !e.stopped) return void record([await postErrorNote(out, target, e.error, glyph(r.emoji, "warning"))], "status");
      const { footer, separate } = placeDetailsFooter([{ components: [...(live.components ?? [])] }], turn, emoji);
      if (footer && !separate) await this.editLive(r, e.sessionId, t!, live, footer);
      else if (footer) record([await out.send({ ...messageBody(footer, SUPPRESS_NOTIFICATIONS), allowed_mentions: { parse: [] } })], "answer");
      return;
    }
    if (markdown) {
      // Share and /paste re-render the answer from these: the answer itself, not the replies before it.
      r.store.setAnswerSections(e.sessionId, e.turnId, [final!.id]);
      const files = {
        cwd: meta?.cwd,
        denyRoots: this.deps?.denyRoots ?? [this.opts.home],
        ...(meta?.sandbox?.enabled && this.engine
          ? { allowRoots: this.engine.sandbox.sessionRoots(meta), shellDirs: this.engine.sandbox.shellDirs(meta) }
          : {}),
        emoji,
      };
      const lines = e.error ? null : shortReplyLines(markdown, emoji);
      const ids = lines
        ? await postChunks({
            rest: r.rest,
            target,
            out,
            lines,
            before: earlier ? await prepareEarlier(earlier, { ...files, taken: new Set() }, this.log) : null,
            turn,
            emoji,
            delayMs: this.opts.chunkDelayMs,
            aborted: () => this.running !== r || (this.latestTurn.get(e.sessionId) ?? e.turnId) !== e.turnId,
            log: this.log,
          })
        : await postAnswer({
            rest: r.rest,
            target,
            out,
            markdown,
            ...(earlier ? { earlier } : {}),
            turn,
            ...files,
            log: this.log,
          });
      record(ids, "answer");
      if (announces) r.store.markAnnounced(e.sessionId);
    } else if (e.error && !e.stopped) {
      record([await postErrorNote(out, target, e.error, glyph(r.emoji, "warning"))], "status");
    }
  }
}
