// One shared REST client (it owns the rate-limit queues) and the few calls the adapter makes.

import { REST, type RawFile } from "@discordjs/rest";
import {
  Routes,
  type APIApplication,
  type APIChannel,
  type APIGuildMember,
  type APIMessage,
  type APIUser,
  type RESTPostAPIChannelMessageJSONBody,
} from "discord-api-types/v10";

/** Discord's API root; tests and smokes point it at a fake (DaemonRpcServer option, TEACODE_DISCORD_API). */
export const DEFAULT_DISCORD_API = "https://discord.com/api";

export function discordApiBase(override?: string): string {
  return (override || process.env.TEACODE_DISCORD_API?.trim() || DEFAULT_DISCORD_API).replace(/\/+$/, "");
}

export function createRest(api: string, token: string): REST {
  return new REST({
    api,
    version: "10",
    retries: 2,
    timeout: 15_000,
  }).setToken(token);
}

export interface UploadFile {
  name: string;
  data: Uint8Array;
  contentType?: string;
}

/** Files as multipart parts, and the `attachments` a message names them by (`attachment://<name>`). */
export function multipart(files: readonly UploadFile[]): { attachments: { id: number; filename: string }[]; raw: RawFile[] } {
  return {
    attachments: files.map((f, i) => ({ id: i, filename: f.name })),
    raw: files.map((f, i) => ({
      key: `files[${i}]`,
      name: f.name,
      data: Buffer.from(f.data),
      ...(f.contentType ? { contentType: f.contentType } : {}),
    })),
  };
}

/** The calls the adapter makes, over the shared client. Callers decide which failures matter. */
export class DiscordRest {
  constructor(readonly rest: REST) {}

  me(): Promise<APIUser> {
    return this.rest.get(Routes.user()) as Promise<APIUser>;
  }

  application(): Promise<APIApplication> {
    return this.rest.get(Routes.oauth2CurrentApplication()) as Promise<APIApplication>;
  }

  channel(id: string): Promise<APIChannel> {
    return this.rest.get(Routes.channel(id)) as Promise<APIChannel>;
  }

  /** A message, with `files` as multipart (`attachments` names them for `attachment://`). */
  send(channelId: string, body: RESTPostAPIChannelMessageJSONBody, files: UploadFile[] = []): Promise<APIMessage> {
    const { attachments, raw } = multipart(files);
    const withAttachments = files.length > 0 ? { ...body, attachments } : body;
    return this.rest.post(Routes.channelMessages(channelId), {
      body: withAttachments,
      ...(raw.length > 0 ? { files: raw } : {}),
    }) as Promise<APIMessage>;
  }

  member(guildId: string, userId: string): Promise<APIGuildMember> {
    return this.rest.get(Routes.guildMember(guildId, userId)) as Promise<APIGuildMember>;
  }

  message(channelId: string, messageId: string): Promise<APIMessage> {
    return this.rest.get(Routes.channelMessage(channelId, messageId)) as Promise<APIMessage>;
  }

  /** Replace a message's content or components (status cards). */
  edit(channelId: string, messageId: string, body: Record<string, unknown>): Promise<APIMessage> {
    return this.rest.patch(Routes.channelMessage(channelId, messageId), { body }) as Promise<APIMessage>;
  }

  /** Replace a message's content and its attachments with `files` (the page preview's new frame). */
  editWithFiles(channelId: string, messageId: string, body: Record<string, unknown>, files: UploadFile[]): Promise<APIMessage> {
    const { attachments, raw } = multipart(files);
    return this.rest.patch(Routes.channelMessage(channelId, messageId), { body: { ...body, attachments }, files: raw }) as Promise<APIMessage>;
  }

  remove(channelId: string, messageId: string): Promise<unknown> {
    return this.rest.delete(Routes.channelMessage(channelId, messageId));
  }

  typing(channelId: string): Promise<unknown> {
    return this.rest.post(Routes.channelTyping(channelId));
  }

  react(channelId: string, messageId: string, emoji: string): Promise<unknown> {
    return this.rest.put(Routes.channelMessageOwnReaction(channelId, messageId, encodeURIComponent(emoji)));
  }

  unreact(channelId: string, messageId: string, emoji: string): Promise<unknown> {
    return this.rest.delete(Routes.channelMessageOwnReaction(channelId, messageId, encodeURIComponent(emoji)));
  }

  /** The interaction's one response (within 3 s of it arriving). No bot token: the interaction token authorizes it. */
  interactionReply(id: string, token: string, body: unknown): Promise<unknown> {
    return this.rest.post(Routes.interactionCallback(id, token), { body, auth: false });
  }
}
