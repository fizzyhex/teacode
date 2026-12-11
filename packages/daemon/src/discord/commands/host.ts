// What the commands need from the running adapter (service.ts implements it),
// and the session a user's words go to in a channel.

import type { MediaAttachmentInput, Mention, ModelInfo } from "@teacode/protocol";
import type { APIAttachment } from "discord-api-types/v10";
import type { SessionEngine } from "../../engine/session-engine.ts";
import type { DiscordAccess, Speaker } from "../access.ts";
import type { EmojiSet } from "../emoji/sync.ts";
import type { Trigger } from "../presence.ts";
import type { DiscordRest } from "../rest.ts";
import type { MentionNames } from "../router.ts";
import type { DiscordStore, ScopeKind, ScopeRow } from "../store.ts";

export interface SubmitOptions {
  sessionId: string;
  speaker: Speaker;
  text: string;
  attachments?: MediaAttachmentInput[];
  /** Who answers; none: the session's default (`/session model`) unless the text starts with its own `@`. */
  mentions?: Mention[];
  noFollowUp?: boolean;
  trigger: Trigger;
  /** Record the trigger message as the session's, so replies to it route there. */
  record: boolean;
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
  /** The scope's shared session, made on first use. */
  sessionFor(scope: Omit<ScopeRow, "sessionId">, speaker: Speaker): Promise<string>;
  channelName(channelId: string): Promise<string | undefined>;
  /** Send into a session as the speaker, with the reaction and typing on the trigger. */
  submit(opts: SubmitOptions): Promise<void>;
  /** The models guests may use, the first being their default (`settings.discord.guestModels`). */
  guestModels(): ModelInfo[];
  /** The owner's list of models for guests (`provider/id`, in order). */
  setGuestModels(keys: string[]): void;
  /** Image attachments, downloaded for the session's media. */
  images(attachments: readonly APIAttachment[]): Promise<MediaAttachmentInput[]>;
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
): Promise<{ sessionId: string; personal: boolean } | null> {
  const kind = scopeKindOf(place);
  if (kind === "channel") {
    const personal = host.store.personal(place.channelId, userId);
    if (personal?.sticky) return { sessionId: personal.sessionId, personal: true };
  }
  const scope = host.store.scope(place.channelId);
  if (scope) return { sessionId: scope.sessionId, personal: false };
  if (!create) return null;
  const sessionId = await host.sessionFor({ scopeId: place.channelId, kind, guildId: place.guildId }, speaker);
  return { sessionId, personal: false };
}
