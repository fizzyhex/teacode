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
//  - Four follow-ups are spent freely; the fifth is kept for a note with a
//    button ("Renew"). A passing message (a long turn's progress line)
//    takes one only while two would still be left for the answer.
//  - Everything stays where it was asked, never the prompter's DMs (user,
//    2026-12-31). A press on a button is an interaction of its own, with a new
//    token and new follow-ups: a card's press carries the turn on by itself,
//    and past the follow-ups or the token's life (with a margin: TOKEN_LIFE_MS)
//    messages wait for a press on the note's button.

import { ButtonStyle, ComponentType, Routes, type RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "./render/components.ts";
import { describe } from "./presence.ts";
import { multipart, type DiscordRest, type UploadFile } from "./rest.ts";

/** Discord's interaction token lasts 15 minutes: answers go another way a minute before. */
export const TOKEN_LIFE_MS = 14 * 60_000;
/** Past TOKEN_LIFE_MS, how long the note with the button is still tried: the token has a minute left. */
const LAST_WORD_MS = 45_000;
/** Follow-ups Discord allows an interaction where only the user installed the app. */
export const MAX_FOLLOWUPS = 5;
const EPHEMERAL = 1 << 6;
/** custom_id of the note's button: `tc:more:<outlet>`. */
export const MORE_PREFIX = "tc:more:";
/** A turn that ended with nothing to post. */
export const NO_REPLY = "-# this turn finished without a reply.";
/** The id a message has while it waits for a press. */
const WAITING = "wait:";
/** Outlets with a button up, at most: their waiting messages are held in memory. */
const MAX_OFFERS = 50;
/** Follow-ups a passing message leaves the answer (its placeholder and these: three messages, an answer's most). */
const ASIDE_KEEPS = 2;

export interface SendOptions {
  /** A status card or note, not the answer: it never takes the interaction's placeholder. */
  aside?: boolean;
  /** The turn waits on someone answering it (an approval, a question): while it's held back, the note says so. */
  needsInput?: boolean;
}

export interface Outlet {
  /** Post one message; returns its id. `message_reference` is dropped where nothing can be replied to. */
  send(body: RESTPostAPIChannelMessageJSONBody, files?: readonly UploadFile[], opts?: SendOptions): Promise<string>;
  edit(messageId: string, body: Record<string, unknown>): Promise<unknown>;
  remove(messageId: string): Promise<unknown>;
  /** The typing indicator, where there is one. */
  typing(): Promise<unknown>;
  /** A press on one of its messages, already acknowledged: that interaction carries what comes next. */
  renew?(token: string, messageId: string): Promise<void>;
  /** The real id of a message that had to wait, once it's up; undefined: `messageId` is already real. */
  landed?(messageId: string): Promise<string> | undefined;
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
  /** A line the answer opens with (the prompt's echo). */
  lead?: string;
  now?: () => number;
  /** How long the token is used for (default TOKEN_LIFE_MS). */
  lifeMs?: number;
  /** Where it's found again when its button is pressed. */
  offers: Offers;
  log: (msg: string) => void;
}

const withoutReference = (body: RESTPostAPIChannelMessageJSONBody): RESTPostAPIChannelMessageJSONBody => {
  const { message_reference: _ref, ...rest } = body;
  return rest;
};

/** The token or the message is gone (expired early, or deleted). */
const gone = (err: unknown): boolean => [401, 404].includes((err as { status?: number })?.status ?? 0);

/** The outlets whose button is up, by the id in its custom_id. */
export class Offers {
  private readonly byId = new Map<string, InteractionOutlet>();
  private next = 0;
  private readonly boot = Date.now().toString(36);

  add(outlet: InteractionOutlet): string {
    const id = `${this.boot}-${++this.next}`;
    this.byId.set(id, outlet);
    const oldest = this.byId.keys().next().value;
    if (this.byId.size > MAX_OFFERS && oldest !== undefined) this.byId.delete(oldest);
    return id;
  }

  take(id: string): InteractionOutlet | undefined {
    const outlet = this.byId.get(id);
    this.byId.delete(id);
    return outlet;
  }
}

/** One interaction's token: how long it's used for, and the follow-ups it has spent. */
interface Grant {
  token: string;
  until: number;
  followups: number;
  /** The token stopped working. */
  dead: boolean;
  /** A press on a message: its "@original" is that message. */
  press: boolean;
}

/** Where a message is edited: the token that reaches it, and its id there. */
interface Ref {
  token: string;
  path: string;
}

interface Waiting {
  id: string;
  body: Record<string, unknown>;
  files: readonly UploadFile[];
  aside: boolean;
  needsInput: boolean;
  landed: Promise<string>;
  land: (id: string) => void;
}

/** One interaction's response and follow-ups, then those of the presses on its messages. */
export class InteractionOutlet implements Outlet {
  readonly oneMessage = true;
  readonly botPresent = false;
  readonly lead: string | undefined;
  readonly channelId: string;
  /** The interaction whose response the answer replaces, and the newest one, whose follow-ups are spent. */
  private answer: Grant;
  private latest: Grant;
  /** The placeholder hasn't been replaced yet. */
  private originalFree = true;
  /** The placeholder holds a note (text and a button), which what replaces it must clear. */
  private noted = false;
  /** No answer (or word that there is none) has been sent or is waiting. */
  private owed = true;
  /** The note with the button, while it's up. */
  private offer: { id: string; ref: Ref; grant: Grant; timedOut: boolean; content: string } | null = null;
  private waiting: Waiting[] = [];
  private nextWaiting = 0;
  /** A waiting message's real id, once it's up. */
  private readonly lands = new Map<string, Promise<string>>();
  private readonly real = new Map<string, string>();
  private readonly refs = new Map<string, Ref>();
  private closed = false;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly opts: InteractionOutletOptions) {
    this.lead = opts.lead;
    this.channelId = opts.channelId;
    this.answer = this.latest = this.grant(opts.token, false);
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private grant(token: string, press = true): Grant {
    const life = this.opts.lifeMs ?? TOKEN_LIFE_MS;
    const grant: Grant = { token, until: this.now() + life, followups: 0, dead: false, press };
    if (!this.closed) {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        void this.expire(grant);
      }, life);
      (timer as { unref?: () => void }).unref?.();
      this.timers.add(timer);
    }
    return grant;
  }

  private live(grant: Grant): boolean {
    return !grant.dead && this.now() < grant.until;
  }

  /** The placeholder can still take the answer. */
  private originalOpen(): boolean {
    return this.originalFree && this.live(this.answer);
  }

  /** Follow-ups to spend (one is kept for the note with the button). */
  private spare(): number {
    return this.live(this.latest) ? Math.max(0, MAX_FOLLOWUPS - 1 - this.latest.followups) : 0;
  }

  room(): number {
    const n = (this.originalOpen() ? 1 : 0) + this.spare();
    // None left: what a press on the button brings, less what already waits for it.
    return n > 0 && this.waiting.length === 0 ? n : Math.max(1, MAX_FOLLOWUPS - this.waiting.length);
  }

  /** A follow-up to spare for a passing message only while the answer keeps the placeholder and a full answer's follow-ups. */
  asideRoom(): boolean {
    return this.originalOpen() && this.waiting.length === 0 && this.spare() > ASIDE_KEEPS;
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private hook(token: string, path: string | null) {
    const { applicationId } = this.opts;
    return path === null ? Routes.webhook(applicationId, token) : Routes.webhookMessage(applicationId, token, path);
  }

  private async patchOriginal(body: Record<string, unknown>, files: readonly UploadFile[] = []): Promise<string> {
    const { attachments, raw } = multipart(files);
    // An edit notifies no one, and the defer settled who sees it.
    const flags = ((body.flags as number | undefined) ?? 0) & ~SUPPRESS_NOTIFICATIONS & ~EPHEMERAL;
    const { flags: _f, ...rest } = body;
    // The note's text and button go, unless the new message brings its own.
    const clear = !this.noted ? {} : flags & IS_COMPONENTS_V2 ? { content: "" } : { components: [] };
    const { token, press } = this.answer;
    const msg = (await this.opts.rest.rest.patch(this.hook(token, "@original"), {
      body: { ...clear, ...rest, ...(flags ? { flags } : {}), ...(files.length ? { attachments } : {}) },
      auth: false,
      ...(raw.length ? { files: raw } : {}),
    })) as { id?: string } | null;
    this.noted = false;
    const id = msg?.id ?? "@original";
    this.refs.set(id, { token, path: press ? "@original" : id });
    return id;
  }

  private async followup(body: Record<string, unknown>, files: readonly UploadFile[] = []): Promise<string> {
    const { attachments, raw } = multipart(files);
    const grant = this.latest;
    const msg = (await this.opts.rest.rest.post(this.hook(grant.token, null), {
      body: files.length ? { ...body, attachments } : body,
      auth: false,
      ...(raw.length ? { files: raw } : {}),
    })) as { id?: string } | null;
    grant.followups++;
    const id = msg?.id ?? "";
    if (id) this.refs.set(id, { token: grant.token, path: id });
    return id;
  }

  /** Post it now, if something here can take it; null when it has to wait. */
  private async post(m: Pick<Waiting, "body" | "files" | "aside">): Promise<string | null> {
    if (!m.aside && this.originalOpen()) {
      this.originalFree = false;
      try {
        return await this.patchOriginal(m.body, m.files);
      } catch (err) {
        // The response is gone (deleted, or its token): a follow-up may still do.
        if (!gone(err)) throw err;
      }
    }
    if (this.spare() === 0) return null;
    const grant = this.latest;
    try {
      return await this.followup(m.body, m.files);
    } catch (err) {
      if (!gone(err)) throw err;
      grant.dead = true;
      return null;
    }
  }

  send(body: RESTPostAPIChannelMessageJSONBody, files: readonly UploadFile[] = [], opts: SendOptions = {}): Promise<string> {
    return this.run(async () => {
      const m = { body: withoutReference(body) as Record<string, unknown>, files, aside: Boolean(opts.aside), needsInput: Boolean(opts.needsInput) };
      if (!m.aside) this.owed = false;
      // What waits goes first.
      const id = this.waiting.length === 0 ? await this.post(m) : null;
      if (id !== null) return id;
      const waiting = this.wait(m);
      if (this.offer) await this.relabel();
      else await this.ask(false);
      return waiting;
    });
  }

  private wait(m: Pick<Waiting, "body" | "files" | "aside" | "needsInput">): string {
    const id = `${WAITING}${++this.nextWaiting}`;
    let land!: (id: string) => void;
    const landed = new Promise<string>((resolve) => (land = resolve));
    this.waiting.push({ id, ...m, landed, land });
    this.lands.set(id, landed);
    return id;
  }

  /** Why messages are held back, and whether one of them is what the turn waits on. */
  private noteText(timedOut: boolean): string {
    const why = timedOut ? "this interaction has timed out after 15 minutes." : `this interaction has reached Discord's limit of ${MAX_FOLLOWUPS} follow-up messages.`;
    return `-# ${this.waiting.some((m) => m.needsInput) ? "waiting for your input, but " : ""}${why}`;
  }

  /** The note says what's held back now, while its token can still edit it. */
  private async relabel(): Promise<void> {
    const { offer } = this;
    if (!offer || offer.grant.dead || this.now() >= offer.grant.until + LAST_WORD_MS) return;
    const content = this.noteText(offer.timedOut);
    if (content === offer.content) return;
    offer.content = content;
    await this.opts.rest.rest
      .patch(this.hook(offer.ref.token, offer.ref.path), { body: { content }, auth: false })
      .catch((err: unknown) => this.opts.log(`discord: answer-only note not updated: ${describe(err)}`));
  }

  /** The note whose button brings what waits (or, `late`, the answer when there is one). One at a time. */
  private async ask(late: boolean): Promise<void> {
    if (this.offer) return;
    const placeholder = late && this.originalFree;
    const grant = placeholder ? this.answer : this.latest;
    if (grant.dead || this.now() >= grant.until + LAST_WORD_MS || (!placeholder && grant.followups >= MAX_FOLLOWUPS)) {
      this.opts.log("discord: answer-only: nothing left to post the Renew button with");
      return;
    }
    const id = this.opts.offers.add(this);
    const timedOut = late || !this.live(grant);
    const content = this.noteText(timedOut);
    const body = {
      content,
      components: [
        {
          type: ComponentType.ActionRow,
          components: [{ type: ComponentType.Button, style: ButtonStyle.Secondary, label: "Renew", custom_id: `${MORE_PREFIX}${id}` }],
        },
      ],
      allowed_mentions: { parse: [] },
    };
    try {
      if (placeholder) this.originalFree = false;
      const at = placeholder ? await this.patchOriginal(body) : await this.followup({ ...body, flags: SUPPRESS_NOTIFICATIONS });
      this.offer = { id, grant, ref: { token: grant.token, path: at }, timedOut, content };
    } catch (err) {
      this.opts.offers.take(id);
      this.opts.log(`discord: answer-only note failed: ${describe(err)}`);
    }
  }

  /** What waits goes up, as far as there's room. */
  private async flush(): Promise<void> {
    while (this.waiting.length > 0) {
      const m = this.waiting[0]!;
      let id: string | null;
      try {
        id = await this.post(m);
      } catch (err) {
        this.opts.log(`discord: answer-only message failed: ${describe(err)}`);
        id = "";
      }
      if (id === null) return this.ask(false);
      this.waiting.shift();
      this.real.set(m.id, id);
      m.land(id);
    }
  }

  private async drop(ref: Ref): Promise<void> {
    await this.opts.rest.rest
      .delete(this.hook(ref.token, ref.path), { auth: false })
      .catch((err: unknown) => this.opts.log(`discord: answer-only note not removed: ${describe(err)}`));
  }

  renew(token: string, messageId: string): Promise<void> {
    return this.run(async () => {
      this.latest = this.grant(token);
      // The pressed message is the new interaction's own: it's edited through it from now on.
      this.refs.set(messageId, { token, path: "@original" });
      const { offer } = this;
      await this.flush();
      // A note about room that's there now goes, while its token can still take it down.
      if (offer && this.offer === offer && this.waiting.length === 0 && this.live(offer.grant)) {
        this.offer = null;
        this.opts.offers.take(offer.id);
        await this.drop(offer.ref);
      }
    });
  }

  /** The note's button was pressed, and acknowledged: what waited goes up, starting in the note itself. */
  resume(token: string): Promise<void> {
    return this.run(async () => {
      this.offer = null;
      this.latest = this.grant(token);
      // The first response can still take the answer: the note only made room.
      if (this.originalOpen()) {
        await this.drop({ token, path: "@original" });
        return this.flush();
      }
      this.answer = this.latest;
      this.originalFree = true;
      this.noted = true;
      await this.flush();
      if (!this.originalFree) return;
      if (this.closed && !this.owed) {
        this.originalFree = false;
        return this.drop({ token, path: "@original" });
      }
      if (this.closed) this.originalFree = false;
      await this.say(this.closed ? NO_REPLY : "-# still working...");
    });
  }

  /** Put a line on the placeholder. */
  private async say(content: string): Promise<void> {
    await this.patchOriginal({ content, components: [], allowed_mentions: { parse: [] } }).catch((err: unknown) =>
      this.opts.log(`discord: answer-only note failed: ${describe(err)}`),
    );
  }

  private at(messageId: string): Ref {
    const id = this.real.get(messageId) ?? messageId;
    return this.refs.get(id) ?? { token: this.answer.token, path: id };
  }

  edit(messageId: string, body: Record<string, unknown>): Promise<unknown> {
    const waiting = this.waiting.find((m) => m.id === messageId);
    if (waiting) {
      waiting.body = { ...waiting.body, ...body };
      return Promise.resolve();
    }
    const { token, path } = this.at(messageId);
    return this.opts.rest.rest.patch(this.hook(token, path), { body, auth: false });
  }

  remove(messageId: string): Promise<unknown> {
    const waiting = this.waiting.find((m) => m.id === messageId);
    if (waiting) {
      this.waiting = this.waiting.filter((m) => m !== waiting);
      waiting.land("");
      return this.run(() => this.relabel());
    }
    const { token, path } = this.at(messageId);
    return this.opts.rest.rest.delete(this.hook(token, path), { auth: false });
  }

  async typing(): Promise<unknown> {
    return undefined;
  }

  channelOf(): string | null {
    return null;
  }

  landed(messageId: string): Promise<string> | undefined {
    return this.lands.get(messageId);
  }

  /**
   * The turn is over (or never started): a placeholder nothing replaced says
   * `text` instead of "thinking…" forever. Undefined: leave it.
   */
  settle(text?: string): Promise<void> {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    return this.run(async () => {
      if (!text) return;
      const body = { content: text, allowed_mentions: { parse: [] } };
      if (this.originalOpen()) {
        this.originalFree = false;
        if (this.owed) await this.say(text);
        // Answered above it already ("still working...").
        else await this.drop({ token: this.answer.token, path: "@original" });
      } else if (this.owed && this.offer) this.wait({ body, files: [], aside: false, needsInput: false });
      this.owed = false;
    });
  }

  /** An interaction's life is up with the turn still running: the button brings the answer. */
  private expire(grant: Grant): Promise<void> {
    return this.run(async () => {
      if (this.closed || grant.dead) return;
      if (grant === this.answer && this.originalFree && (this.offer || (grant !== this.latest && this.live(this.latest)))) {
        // A later press carries the turn, or the button is up already: the answer goes there.
        this.originalFree = false;
        return this.drop({ token: grant.token, path: "@original" });
      }
      if (grant === this.latest || (grant === this.answer && this.originalFree)) await this.ask(true);
    });
  }
}
