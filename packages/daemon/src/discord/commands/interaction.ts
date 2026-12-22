// One interaction's answer. Discord wants a response within 3 s: a handler that
// may take longer is deferred automatically (Discord shows "thinking…"), and its
// reply then edits that placeholder. Calls run one at a time, so a late defer
// can't race the reply.

import type { RawFile, REST } from "@discordjs/rest";
import {
  ApplicationCommandOptionType,
  ChannelType,
  InteractionContextType,
  InteractionResponseType,
  MessageFlags,
  Routes,
  type APIApplicationCommandInteractionDataOption,
  type APIApplicationCommandOptionChoice,
  type APIInteraction,
  type APIModalInteractionResponseCallbackData,
  type APIUser,
} from "discord-api-types/v10";

import { multipart, type UploadFile } from "../rest.ts";

/** Discord's limit is 3 s; a handler still busy after this much is deferred. */
export const DEFAULT_DEFER_MS = 2_000;

export interface ReplyData {
  content?: string;
  components?: unknown[];
  flags?: number;
  allowed_mentions?: { parse: string[]; users?: string[] };
  attachments?: { id: number; filename: string }[];
}

type State = "new" | "deferred" | "replied";

export class Responder {
  private state: State = "new";
  private chain: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The flags of the message the response posted, when Discord said (Ephemeral: it was made private). */
  postedFlags: number | undefined;

  constructor(
    private readonly rest: REST,
    private readonly applicationId: string,
    readonly interaction: Pick<APIInteraction, "id" | "token">,
    private readonly opts: { deferMs?: number; log?: (msg: string) => void } = {},
  ) {}

  /** Defer (ephemerally, or not) if no response went out within the defer window. */
  armDefer(ephemeral: boolean): void {
    if (this.timer || this.state !== "new") return;
    this.timer = setTimeout(() => {
      void this.defer(ephemeral).catch((err: unknown) => this.opts.log?.(`discord: defer failed: ${String(err)}`));
    }, this.opts.deferMs ?? DEFAULT_DEFER_MS);
    (this.timer as { unref?: () => void }).unref?.();
  }

  get responded(): boolean {
    return this.state !== "new";
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private callback(body: unknown, withResponse = false, files: RawFile[] = []): Promise<unknown> {
    const { id, token } = this.interaction;
    return this.rest.post(Routes.interactionCallback(id, token), {
      body,
      auth: false,
      ...(files.length ? { files } : {}),
      ...(withResponse ? { query: new URLSearchParams({ with_response: "true" }) } : {}),
    });
  }

  defer(ephemeral: boolean): Promise<void> {
    return this.run(async () => {
      if (this.state !== "new") return;
      clearTimeout(this.timer);
      await this.callback({
        type: InteractionResponseType.DeferredChannelMessageWithSource,
        data: ephemeral ? { flags: MessageFlags.Ephemeral } : {},
      });
      this.state = "deferred";
    });
  }

  /**
   * The answer: the response itself, or (deferred) an edit of the placeholder,
   * or (already answered) a follow-up. Returns the message id when Discord gives one.
   * `uploads` go up with it, named in `data.attachments`.
   */
  reply(replyData: ReplyData, uploads: readonly UploadFile[] = []): Promise<string | null> {
    return this.run(async () => {
      clearTimeout(this.timer);
      const { token } = this.interaction;
      const { attachments, raw } = multipart(uploads);
      const data = uploads.length ? { ...replyData, attachments } : replyData;
      const files = raw.length ? { files: raw } : {};
      if (this.state === "new") {
        const res = (await this.callback({ type: InteractionResponseType.ChannelMessageWithSource, data }, true, raw)) as {
          resource?: { message?: { id?: string; flags?: number } };
        } | null;
        this.state = "replied";
        this.postedFlags = res?.resource?.message?.flags;
        const id = res?.resource?.message?.id;
        if (id) return id;
        const original = (await this.rest
          .get(Routes.webhookMessage(this.applicationId, token, "@original"), { auth: false })
          .catch(() => null)) as { id?: string } | null;
        return original?.id ?? null;
      }
      if (this.state === "deferred") {
        this.state = "replied";
        // Ephemeral was settled by the defer (and an edit notifies no one); Components V2 still applies.
        const { flags, ...rest } = data;
        const kept = (flags ?? 0) & ~MessageFlags.Ephemeral & ~MessageFlags.SuppressNotifications;
        const edit = kept ? { ...rest, flags: kept } : rest;
        const msg = (await this.rest.patch(Routes.webhookMessage(this.applicationId, token, "@original"), {
          body: edit,
          auth: false,
          ...files,
        })) as { id?: string; flags?: number } | null;
        this.postedFlags = msg?.flags;
        return msg?.id ?? null;
      }
      const msg = (await this.rest.post(Routes.webhook(this.applicationId, token), { body: data, auth: false, ...files })) as {
        id?: string;
      } | null;
      return msg?.id ?? null;
    });
  }

  /** A one-line note only the user sees. */
  note(text: string): Promise<string | null> {
    return this.reply({ content: text, flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } });
  }

  modal(data: APIModalInteractionResponseCallbackData): Promise<void> {
    return this.run(async () => {
      clearTimeout(this.timer);
      await this.callback({ type: InteractionResponseType.Modal, data });
      this.state = "replied";
    });
  }

  autocomplete(choices: APIApplicationCommandOptionChoice[]): Promise<void> {
    return this.run(async () => {
      await this.callback({ type: InteractionResponseType.ApplicationCommandAutocompleteResult, data: { choices } });
      this.state = "replied";
    });
  }
}

/** A chat command's subcommand group, subcommand and option values (and which one is focused, for autocomplete). */
export interface ParsedOptions {
  group?: string;
  sub?: string;
  values: Map<string, string | number | boolean>;
  focused?: string;
}

export function parseOptions(options: readonly APIApplicationCommandInteractionDataOption[] | undefined): ParsedOptions {
  const out: ParsedOptions = { values: new Map() };
  const walk = (opts: readonly APIApplicationCommandInteractionDataOption[] | undefined) => {
    for (const o of opts ?? []) {
      if (o.type === ApplicationCommandOptionType.SubcommandGroup) {
        out.group = o.name;
        walk(o.options);
      } else if (o.type === ApplicationCommandOptionType.Subcommand) {
        out.sub = o.name;
        walk(o.options);
      } else {
        out.values.set(o.name, o.value as string | number | boolean);
        if ((o as { focused?: boolean }).focused) out.focused = o.name;
      }
    }
  };
  walk(options);
  return out;
}

export const str = (p: ParsedOptions, name: string): string | undefined => {
  const v = p.values.get(name);
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

export const bool = (p: ParsedOptions, name: string): boolean => p.values.get(name) === true;

/** Who, where, and in which kind of channel an interaction happened. */
export interface Where {
  user: APIUser;
  guildId: string | null;
  channelId: string;
  memberRoles: string[];
  member: { nick?: string | null; roles?: string[] } | null;
  isThread: boolean;
  /**
   * User-installed only: the bot isn't in this server (or this is a group DM, or a DM
   * between others), so it can't post or read here: it answers through the interaction alone.
   */
  botAbsent: boolean;
}

/** A DM with the bot: one person's, so there is nothing to share or fork (a DM between people is like a channel). */
export const isBotDm = (w: Pick<Where, "guildId" | "botAbsent">): boolean => !w.guildId && !w.botAbsent;

/** What the bot's presence is remembered by: the server, or a guildless channel (a DM). */
export const placeIdOf = (w: Pick<Where, "guildId" | "channelId">): string => w.guildId ?? w.channelId;

const THREAD_TYPES = new Set<number>([ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread]);

export function whereOf(i: APIInteraction): Where | null {
  const user = i.member?.user ?? i.user;
  const channelId = i.channel?.id ?? i.channel_id;
  if (!user || !channelId) return null;
  const guildId = i.guild_id ?? null;
  const owners = (i as { authorizing_integration_owners?: Record<string, string> }).authorizing_integration_owners;
  return {
    user,
    guildId,
    channelId,
    memberRoles: i.member?.roles ?? [],
    member: i.member ? { nick: i.member.nick ?? null, roles: i.member.roles ?? [] } : null,
    isThread: i.channel?.type !== undefined && THREAD_TYPES.has(i.channel.type),
    botAbsent: guildId
      ? Boolean(owners && Object.keys(owners).length > 0 && owners["0"] === undefined)
      : (i as { context?: number }).context === InteractionContextType.PrivateChannel,
  };
}
