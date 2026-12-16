// Where the adapter's messages go: a channel, through the bot (`channelOutlet`);
// or, where the bot isn't (a server that only the user installed teacode in, a
// group DM), one interaction's own response and its follow-ups
// (`InteractionOutlet`, answer-only mode). Answers, short replies, error notes
// and status cards all post through an Outlet, so one renderer serves both.
//
// Answer-only mode, by Discord's rules for a user-installed app where the bot
// isn't present: no channel REST at all (no posts, typing or reactions), the
// interaction token lives 15 minutes, and it allows at most 5 follow-ups.
//  - The command defers publicly ("thinking…"); the answer's first message
//    replaces that placeholder (`@original`), the rest are follow-ups.
//    Status cards are follow-ups only: the placeholder waits for the answer.
//  - Four follow-ups are spent freely; the fifth is kept for the line that says
//    the rest went to the prompter's DMs. A passing message (a long turn's
//    progress line) takes one only while two would still be left for the answer.
//  - Past the token's life (with a margin: TOKEN_LIFE_MS), or with no follow-ups
//    left, messages go to the prompter's DM with the bot. A turn still running
//    when the margin is up says so on the placeholder while it still can.

import { Routes, type RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import { SUPPRESS_NOTIFICATIONS } from "./render/components.ts";
import { describe } from "./presence.ts";
import { multipart, type DiscordRest, type UploadFile } from "./rest.ts";

/** Discord's interaction token lasts 15 minutes: answers go another way a minute before. */
export const TOKEN_LIFE_MS = 14 * 60_000;
/** Follow-ups Discord allows an interaction where only the user installed the app. */
export const MAX_FOLLOWUPS = 5;
const EPHEMERAL = 1 << 6;
/** Follow-ups a passing message leaves the answer (its placeholder and these: three messages, an answer's most). */
const ASIDE_KEEPS = 2;

export interface SendOptions {
  /** A status card or note, not the answer: it never takes the interaction's placeholder. */
  aside?: boolean;
}

export interface Outlet {
  /** Post one message; returns its id. `message_reference` is dropped where nothing can be replied to. */
  send(body: RESTPostAPIChannelMessageJSONBody, files?: readonly UploadFile[], opts?: SendOptions): Promise<string>;
  edit(messageId: string, body: Record<string, unknown>): Promise<unknown>;
  remove(messageId: string): Promise<unknown>;
  /** The typing indicator, where there is one. */
  typing(): Promise<unknown>;
  /** The channel a sent message is in, when the bot can reach it there later (null: an interaction's message). */
  channelOf(messageId: string): string | null;
  /** How many more messages an answer may take here (Infinity: no limit). */
  room(): number;
  /** Room for a passing message (a turn's progress line) that the answer still has room after. */
  asideRoom(): boolean;
  /** Short replies go as one message, not a line per message. */
  readonly oneMessage: boolean;
  /** The bot can read the channel (look up who's in it). */
  readonly botPresent: boolean;
}

/** A channel the bot posts in. */
export function channelOutlet(rest: DiscordRest, channelId: string): Outlet {
  return {
    send: async (body, files = []) => (await rest.send(channelId, body, [...files])).id,
    edit: (id, body) => rest.edit(channelId, id, body),
    remove: (id) => rest.remove(channelId, id),
    typing: () => rest.typing(channelId),
    channelOf: () => channelId,
    room: () => Infinity,
    asideRoom: () => true,
    oneMessage: false,
    botPresent: true,
  };
}

export interface InteractionOutletOptions {
  rest: DiscordRest;
  applicationId: string;
  /** The interaction's token, and the channel it happened in. */
  token: string;
  channelId: string;
  /** Who asked: the DM fallback goes to them. */
  userId: string;
  /** A line the answer opens with (the prompt's echo). */
  lead?: string;
  now?: () => number;
  /** How long the token is used for (default TOKEN_LIFE_MS). */
  lifeMs?: number;
  log: (msg: string) => void;
}

const withoutReference = (body: RESTPostAPIChannelMessageJSONBody): RESTPostAPIChannelMessageJSONBody => {
  const { message_reference: _ref, ...rest } = body;
  return rest;
};

const status = (err: unknown): number | undefined => (err as { status?: number })?.status;

/** One interaction's response and follow-ups, then the prompter's DM. */
export class InteractionOutlet implements Outlet {
  readonly oneMessage = true;
  readonly botPresent = false;
  readonly lead: string | undefined;
  readonly channelId: string;
  private readonly deadline: number;
  /** The deferred placeholder hasn't been replaced yet. */
  private originalFree = true;
  private followups = 0;
  /** The token stopped working (or its life is up). */
  private dead = false;
  private pointed = false;
  private closed = false;
  private dm: Promise<Outlet> | null = null;
  /** Message id -> the DM channel it went to; absent: it's the interaction's. */
  private readonly inDm = new Map<string, string>();
  private chain: Promise<unknown> = Promise.resolve();
  private readonly timer: ReturnType<typeof setTimeout>;

  constructor(private readonly opts: InteractionOutletOptions) {
    this.lead = opts.lead;
    this.channelId = opts.channelId;
    const life = opts.lifeMs ?? TOKEN_LIFE_MS;
    this.deadline = this.now() + life;
    this.timer = setTimeout(() => void this.expire(), life);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private live(): boolean {
    if (!this.dead && this.now() >= this.deadline) this.dead = true;
    return !this.dead;
  }

  /** Follow-ups to spend (one is kept for the DM pointer). */
  private spare(): number {
    return Math.max(0, MAX_FOLLOWUPS - 1 - this.followups);
  }

  room(): number {
    if (!this.live()) return Infinity;
    const n = (this.originalFree ? 1 : 0) + this.spare();
    return n > 0 ? n : Infinity;
  }

  /** A follow-up to spare for a passing message only while the answer keeps the placeholder and a full answer's follow-ups. */
  asideRoom(): boolean {
    return this.live() && !this.pointed && this.originalFree && this.spare() > ASIDE_KEEPS;
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private hook(path: "@original" | string | null) {
    const { applicationId, token } = this.opts;
    return path === null ? Routes.webhook(applicationId, token) : Routes.webhookMessage(applicationId, token, path);
  }

  private async patchOriginal(body: Record<string, unknown>, files: readonly UploadFile[] = []): Promise<string> {
    const { attachments, raw } = multipart(files);
    // An edit notifies no one, and the defer settled who sees it.
    const flags = ((body.flags as number | undefined) ?? 0) & ~SUPPRESS_NOTIFICATIONS & ~EPHEMERAL;
    const { flags: _f, ...rest } = body;
    const msg = (await this.opts.rest.rest.patch(this.hook("@original"), {
      body: { ...rest, ...(flags ? { flags } : {}), ...(files.length ? { attachments } : {}) },
      auth: false,
      ...(raw.length ? { files: raw } : {}),
    })) as { id?: string } | null;
    return msg?.id ?? "@original";
  }

  private async followup(body: Record<string, unknown>, files: readonly UploadFile[] = []): Promise<string> {
    const { attachments, raw } = multipart(files);
    const msg = (await this.opts.rest.rest.post(this.hook(null), {
      body: files.length ? { ...body, attachments } : body,
      auth: false,
      ...(raw.length ? { files: raw } : {}),
    })) as { id?: string } | null;
    this.followups++;
    return msg?.id ?? "";
  }

  private toDm(): Promise<Outlet> {
    this.dm ??= (async () => {
      const channel = (await this.opts.rest.rest.post(Routes.userChannels(), { body: { recipient_id: this.opts.userId } })) as { id: string };
      return channelOutlet(this.opts.rest, channel.id);
    })();
    // A failed open may be tried again by the next message.
    this.dm.catch(() => (this.dm = null));
    return this.dm;
  }

  private async viaDm(body: RESTPostAPIChannelMessageJSONBody, files: readonly UploadFile[], aside: boolean): Promise<string> {
    await this.point(aside);
    const dm = await this.toDm();
    const id = await dm.send(withoutReference(body), files);
    this.inDm.set(id, dm.channelOf(id)!);
    return id;
  }

  /**
   * Moving to the DM: say so where the interaction shows, once, while the token still works:
   * the answer on the placeholder, a card in the follow-up kept for it.
   */
  private async point(aside: boolean): Promise<void> {
    if (this.pointed || !this.live()) return;
    this.pointed = true;
    const note = { content: "-# The rest went to your DMs.", allowed_mentions: { parse: [] } };
    try {
      if (this.originalFree && !aside) {
        this.originalFree = false;
        await this.patchOriginal({ ...note, content: "-# The answer went to your DMs." });
      } else if (this.followups < MAX_FOLLOWUPS) await this.followup({ ...note, flags: SUPPRESS_NOTIFICATIONS });
    } catch (err) {
      this.opts.log(`discord: answer-only note failed: ${describe(err)}`);
    }
  }

  send(body: RESTPostAPIChannelMessageJSONBody, files: readonly UploadFile[] = [], opts: SendOptions = {}): Promise<string> {
    return this.run(async () => {
      const plain = withoutReference(body) as Record<string, unknown>;
      if (this.live()) {
        try {
          if (!opts.aside && this.originalFree) {
            this.originalFree = false;
            return await this.patchOriginal(plain, files);
          }
          if (this.spare() > 0) return await this.followup(plain, files);
        } catch (err) {
          // The token is gone (expired early, or the interaction was deleted): the DM it is.
          if (status(err) !== 401 && status(err) !== 404) throw err;
          this.dead = true;
        }
      }
      return this.viaDm(body, files, Boolean(opts.aside));
    });
  }

  edit(messageId: string, body: Record<string, unknown>): Promise<unknown> {
    const dm = this.inDm.get(messageId);
    if (dm) return this.opts.rest.edit(dm, messageId, body);
    return this.opts.rest.rest.patch(this.hook(messageId), { body, auth: false });
  }

  remove(messageId: string): Promise<unknown> {
    const dm = this.inDm.get(messageId);
    if (dm) return this.opts.rest.remove(dm, messageId);
    return this.opts.rest.rest.delete(this.hook(messageId), { auth: false });
  }

  async typing(): Promise<unknown> {
    return undefined;
  }

  channelOf(messageId: string): string | null {
    return this.inDm.get(messageId) ?? null;
  }

  /**
   * The turn is over (or never started): a placeholder nothing replaced says
   * `text` instead of "thinking…" forever. Undefined: leave it.
   */
  settle(text?: string): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    return this.run(async () => {
      if (!text || !this.originalFree || !this.live()) return;
      this.originalFree = false;
      await this.patchOriginal({ content: text, allowed_mentions: { parse: [] } }).catch((err: unknown) =>
        this.opts.log(`discord: answer-only note failed: ${describe(err)}`),
      );
    });
  }

  /** The token's life is up with the turn still running: the answer will come in a DM. */
  private expire(): Promise<void> {
    return this.run(async () => {
      if (this.closed || !this.originalFree || this.dead) return;
      this.originalFree = false;
      this.pointed = true;
      // The margin leaves the token a minute: enough to say where the answer will be.
      await this.patchOriginal({ content: "-# This is taking a while: the answer will come in your DMs.", allowed_mentions: { parse: [] } }).catch(
        (err: unknown) => this.opts.log(`discord: answer-only note failed: ${describe(err)}`),
      );
      this.dead = true;
    });
  }
}
