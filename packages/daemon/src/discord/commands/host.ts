// What the commands need from the running adapter (service.ts implements it),
// and the session a user's words go to in a channel.

import type { MediaAttachmentInput, Mention, ModelInfo } from "@teacode/protocol";
import type { APIAttachment } from "discord-api-types/v10";
import type { NetworkGrantInfo, SandboxAvailability } from "../../sandbox/types.ts";
import type { SessionEngine } from "../../engine/session-engine.ts";
import type { DiscordAccess, Speaker } from "../access.ts";
import type { EmojiSet } from "../emoji/sync.ts";
import type { Trigger } from "../presence.ts";
import type { InteractionOutlet } from "../outlet.ts";
import type { DiscordRest } from "../rest.ts";
import type { MentionNames } from "../router.ts";
import type { ThreadOffer } from "../thread-choice.ts";
import type { DiscordStore, ScopeKind, ScopeRow } from "../store.ts";
import type { FineTuneStore } from "../../finetune/store.ts";

export interface SubmitOptions {
  sessionId: string;
  speaker: Speaker;
  text: string;
  attachments?: MediaAttachmentInput[];
  /** Who answers; none: the session's default (`/session model`) unless the text starts with its own `@`. */
  mentions?: Mention[];
  noFollowUp?: boolean;
  trigger: Trigger;
  /** The server it happened in (null: a DM), for a friend's personal fork. */
  guildId?: string | null;
  /** Record the trigger message as the session's, so replies to it route there. */
  record: boolean;
}

export interface VoiceControl {
  /** What voice can do on this device now (installed and on). */
  ability(): { listen: boolean; speak: boolean };
  /** The voice channel a user is in, in a server. */
  channelOf(guildId: string, userId: string): string | null;
  inGuild(guildId: string): { channelId: string; sessionId: string; mode: "talk" | "listen" } | null;
  join(opts: { guildId: string; channelId: string; sessionId: string; mode: "talk" | "listen" }): Promise<void>;
  leave(guildId: string): Promise<boolean>;
  setMode(guildId: string, mode: "talk" | "listen"): Promise<void>;
  hush(guildId: string): boolean;
  /** Null when cloning started, else why it can't. */
  clone(guildId: string, userId: string, name: string, seconds: number): Promise<string | null>;
  /** The saved clones' names. */
  clones(): string[];
  /** Talk in a saved clone, or OWN_VOICE (voice/clones.ts); from now on, in calls here and later. What happened, to show. */
  switchVoice(guildId: string | null, name: string): string;
  /** Delete a saved clone (from ElevenLabs too). What happened, to show. */
  deleteVoice(guildId: string | null, name: string): Promise<string>;
  /** How hard it thinks in calls it talks in: set it (a level, or "session"), or with none, say what it is. What to show. */
  effort(guildId: string, level: string | null): Promise<string>;
}

export interface CommandHost {
  readonly engine: SessionEngine;
  readonly rest: DiscordRest;
  readonly store: DiscordStore;
  readonly access: DiscordAccess;
  readonly applicationId: string;
  readonly names: MentionNames;
  /** Never read or uploaded from (the daemon's home: tokens, settings). */
  readonly denyRoots: readonly string[];
  /** The application emoji synced so far (empty until the sync is done). */
  emoji(): EmojiSet;
  /** The scope's shared session, made on first use (sandboxed, unless the owner says `sandboxed: false`). */
  sessionFor(scope: Omit<ScopeRow, "sessionId">, speaker: Speaker, sandboxed?: boolean): Promise<string>;
  /** A new, sandboxed session (throws a refusal, to show the user, when the sandbox can't run). */
  newSession(title: string, speaker: Speaker): Promise<string>;
  /** A sandboxed copy of a session. */
  forkSandboxed(sessionId: string): Promise<string>;
  isSandboxed(sessionId: string): Promise<boolean>;
  /** The owner turning a session's sandbox on (needs it working) or off. */
  setSandboxed(sessionId: string, on: boolean, speaker: Speaker): Promise<void>;
  channelName(channelId: string): Promise<string | undefined>;
  /** A thread off an earlier session: post its start buttons and hold its prompt until one is pressed. */
  offerThreadChoice(offer: ThreadOffer): Promise<void>;
  /**
   * Where the bot isn't: the outlet a turn's answer goes back through, an interaction's
   * (deferred) response and follow-ups, then the asker's DM. `lead` opens the answer.
   */
  answerOnly(given: { token: string; channelId: string; userId: string; lead?: string }): InteractionOutlet;
  /** Send into a session as the speaker: typing for the trigger, and a reaction if it is a follow-up. */
  submit(opts: SubmitOptions): Promise<void>;
  /** The models guests may use, the first being their default (`settings.discord.guestModels`). */
  guestModels(): ModelInfo[];
  /** The owner's list of models for guests (`provider/id`, in order). */
  setGuestModels(keys: string[]): void;
  /** The daemon's default model (`provider/id`): it answers in every session nobody picked a model in. */
  setDefaultModel(key: string): void;
  /** Whether the owner's 🪙 on a message gives its author one prompt (`/teacode coins`). */
  coinPasses(): boolean;
  setCoinPasses(on: boolean): void;
  /** The sandbox core's availability and folder network grants (`/teacode sandbox`). */
  readonly sandbox: {
    availability(): Promise<SandboxAvailability>;
    listGrants(): NetworkGrantInfo[];
    revokeGrant(cwd: string, host: string, port: number | null): boolean;
  };
  /** Fine Tune's pairs (`<home>/finetune.db`); null where the daemon didn't give one. */
  fineTune(): FineTuneStore | null;
  /** Voice calls (`/voice`, `/clone`); absent in tests that don't need them. */
  voice?: VoiceControl;
  /** Image attachments, downloaded for the session's media. */
  /** Pictures downloaded; any left out are named in `skipped`. */
  images(attachments: readonly APIAttachment[], skipped?: string[]): Promise<MediaAttachmentInput[]>;
  /** A file from Discord's CDN (nowhere else), at most `maxBytes`; null when it can't be had. */
  download(url: string, maxBytes: number): Promise<Uint8Array | null>;
  log(msg: string): void;
}

export interface Place {
  channelId: string;
  guildId: string | null;
  isThread: boolean;
}

export function scopeKindOf(p: Place): ScopeKind {
  return !p.guildId ? "dm" : p.isThread ? "thread" : "channel";
}

/**
 * The session a user's words go to here, as the router picks it: in a server
 * channel their sticky personal session, else the scope's shared one (made when
 * `create`; null otherwise when there is none yet).
 */
export async function routedSession(
  host: CommandHost,
  place: Place,
  speaker: Speaker,
  userId: string,
  create: boolean,
  sandboxed = true,
): Promise<{ sessionId: string; personal: boolean } | null> {
  const kind = scopeKindOf(place);
  const personal = host.store.personal(place.channelId, userId);
  if (personal?.sticky) return { sessionId: personal.sessionId, personal: true };
  const scope = host.store.scope(place.channelId);
  if (scope) return { sessionId: scope.sessionId, personal: false };
  if (!create) return null;
  const sessionId = await host.sessionFor({ scopeId: place.channelId, kind, guildId: place.guildId }, speaker, sandboxed);
  return { sessionId, personal: false };
}
