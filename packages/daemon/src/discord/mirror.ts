// Messages sent from teacode's other clients (the PWA, the desktop app) into a
// Discord-bound session, mirrored into its channel or thread, so the channel
// reads as the whole conversation:
//  - Posted through an application-owned webhook the bot makes per channel (one
//    the app owns may carry components), as the writer: the owner under their
//    own Discord name and avatar, a guest under the label the owner gave their
//    invite, marked " (guest)" (never the name their client sent, and never one
//    that reads as the owner, the bot or teacode). Threads post through their
//    parent channel's webhook, with `thread_id`.
//  - Silent, mentioning no one. Recorded as role `mirror`, and it is the turn's
//    trigger: the answer replies to it and typing shows; a follow-up (sent while
//    a turn runs) wears the follow-up reaction (presence.ts).
//  - No Manage Webhooks (or any other failure) falls back to a silent bot message,
//    `-# <name> via teacode` and the text. A webhook someone deleted (404) is
//    made again once.
// No loop: the gateway's copy of a webhook message (ours too) carries
// `webhook_id`, which the adapter never routes, and only messages that didn't
// come from Discord are mirrored.

import { readFileSync } from "node:fs";
import { Routes, type APIMessage, type APIMessageTopLevelComponent, type APIUser, type APIWebhook } from "discord-api-types/v10";
import type { DaemonEvent, UserMessage } from "@teacode/protocol";
import { avatarUrl } from "./access.ts";
import { prepareRendered, uploadableImage, type PreparedMessage } from "./answer.ts";
import type { EmojiSet } from "./emoji/sync.ts";
import { catalogKey } from "./glyphs.ts";
import type { Trigger } from "./presence.ts";
import { componentChars, componentCost, gallery, LIMITS, textDisplay } from "./render/components.ts";
import { escapeText } from "./render/inline.ts";
import { renderMarkdown, SUPPRESS_NOTIFICATIONS } from "./render/markdown-v2.ts";
import { messageBody } from "./render/plain.ts";
import { multipart, type DiscordRest, type UploadFile } from "./rest.ts";
import type { DiscordStore } from "./store.ts";

/** A channel that refused us a webhook isn't asked again for this long. */
const REFUSED_MS = 10 * 60_000;
/** The name Discord shows for the owner when their own can't be fetched. */
export const OWNER_FALLBACK_NAME = "teacode owner";
/** What a guest's name ends with, and what a guest with no usable label is called. */
export const GUEST_SUFFIX = " (guest)";
export const GUEST_FALLBACK_NAME = "Guest";
const WEBHOOK_NAME = "teacode";
/** Discord's webhook usernames are 1-80 characters. */
const MAX_NAME = 80;

export interface MirrorDeps {
  rest: DiscordRest;
  store: DiscordStore;
  ownerIds: () => readonly string[];
  /** The label the owner gave an invite (a guest author's id is their invite's). */
  inviteLabel?: (inviteId: string) => string | undefined;
  /** The bot's own name: a guest can't post as it. */
  botName?: () => string | undefined;
  /** Never uploaded from (the daemon's home). */
  denyRoots: () => string[];
  emoji: () => EmojiSet;
  /** The posted message is the turn's trigger (`messageId`: the engine's id for it): typing, and a follow-up's reaction. */
  startTrigger: (sessionId: string, trigger: Trigger, messageId: string) => void;
  log: (msg: string) => void;
}

interface Destination {
  /** Where it shows (a thread's own id for a thread). */
  channelId: string;
  /** The channel whose webhook posts it (a thread's parent); null: a DM, which has no webhooks. */
  hookChannelId: string | null;
  threadId?: string;
}

interface Who {
  name: string;
  avatarUrl?: string;
}

interface OwnerWho extends Who {
  /** Every name the owner goes by on Discord (display name and username). */
  aliases: string[];
}

const status = (err: unknown): number | undefined => (err as { status?: number })?.status;
const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Whether a user.message is one to mirror: the main conversation's, written in a teacode client. */
export function mirrorable(e: DaemonEvent): e is Extract<DaemonEvent, { type: "user.message" }> {
  if (e.type !== "user.message" || e.subagentId) return false;
  const m = e.message;
  return Boolean(m.author) && m.author!.via !== "discord" && (m.sender ?? "user") === "user";
}

export class Mirror {
  private owner: Promise<OwnerWho> | null = null;
  private readonly refused = new Map<string, number>();
  private readonly parents = new Map<string, string>();
  /** Mirrors under way, per session: the turn's answer waits for its trigger. */
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(private readonly deps: MirrorDeps) {}

  /** Mirror a message if its session talks to Discord. The promise settles once it's posted (or given up). */
  onEvent(e: DaemonEvent): Promise<void> | null {
    if (!mirrorable(e)) return null;
    const dest = this.destinationOf(e.sessionId);
    if (!dest) return null;
    const prev = this.inFlight.get(e.sessionId) ?? Promise.resolve();
    // One after another per session, so they land in the order they were sent.
    const run = prev
      .then(() => this.mirror(e.sessionId, e.message))
      .catch((err: unknown) => this.deps.log(`discord: mirroring failed: ${describe(err)}`));
    this.inFlight.set(e.sessionId, run);
    void run.finally(() => {
      if (this.inFlight.get(e.sessionId) === run) this.inFlight.delete(e.sessionId);
    });
    return run;
  }

  /** The session's mirrors under way (settled once posted or given up); null when there are none. */
  settled(sessionId: string): Promise<void> | null {
    return this.inFlight.get(sessionId) ?? null;
  }

  private destinationOf(sessionId: string): { scopeId: string; kind: "channel" | "thread" | "dm" } | null {
    const store = this.deps.store;
    // Where the bot isn't, it has nothing to post with: the channel sees only what its commands answer.
    const scope = store.scopesOf(sessionId)[0];
    if (scope) return store.scopeBotAbsent(scope) ? null : { scopeId: scope.scopeId, kind: scope.kind };
    const personal = store.personalOf(sessionId);
    return personal && !store.scopeBotAbsent(personal) ? { scopeId: personal.scopeId, kind: "channel" } : null;
  }

  private async resolve(scope: { scopeId: string; kind: "channel" | "thread" | "dm" }): Promise<Destination> {
    if (scope.kind === "dm") return { channelId: scope.scopeId, hookChannelId: null };
    if (scope.kind === "channel") return { channelId: scope.scopeId, hookChannelId: scope.scopeId };
    let parent = this.parents.get(scope.scopeId);
    if (!parent) {
      const thread = (await this.deps.rest.channel(scope.scopeId).catch(() => null)) as { parent_id?: string | null } | null;
      parent = thread?.parent_id ?? undefined;
      if (parent) this.parents.set(scope.scopeId, parent);
    }
    return parent
      ? { channelId: scope.scopeId, hookChannelId: parent, threadId: scope.scopeId }
      : { channelId: scope.scopeId, hookChannelId: null };
  }

  /** The writer as Discord shows them: the owner's own Discord name and avatar (fetched once), a guest's invite label. */
  private async who(message: UserMessage): Promise<Who> {
    const author = message.author!;
    if (author.kind === "guest") return { name: await this.guestName(author.id) };
    const { name, avatarUrl } = await this.ownerWho();
    return { name, ...(avatarUrl ? { avatarUrl } : {}) };
  }

  /**
   * "<invite label> (guest)": the owner chose the label, the guest didn't. A
   * label that reads as the owner, the bot or teacode becomes "Guest".
   */
  private async guestName(inviteId: string): Promise<string> {
    const label = this.deps.inviteLabel?.(inviteId)?.replace(/\s+/g, " ").trim() ?? "";
    const owner = await this.ownerWho();
    const taken = [...owner.aliases, OWNER_FALLBACK_NAME, this.deps.botName?.() ?? "", WEBHOOK_NAME];
    const base = label && !impersonates(label, taken) ? label : GUEST_FALLBACK_NAME;
    const room = MAX_NAME - GUEST_SUFFIX.length;
    return `${base.length <= room ? base : `${base.slice(0, room - 1)}…`}${GUEST_SUFFIX}`;
  }

  private ownerWho(): Promise<OwnerWho> {
    this.owner ??= (async () => {
      const id = this.deps.ownerIds()[0];
      if (!id) return { name: OWNER_FALLBACK_NAME, aliases: [] };
      const user = (await this.deps.rest.rest.get(Routes.user(id))) as APIUser;
      const url = avatarUrl(user);
      const aliases = [user.global_name, user.username].filter((n): n is string => Boolean(n));
      return { name: user.global_name || user.username || OWNER_FALLBACK_NAME, aliases, ...(url ? { avatarUrl: url } : {}) };
    })().catch((err: unknown) => {
      this.deps.log(`discord: fetching the owner failed: ${describe(err)}`);
      this.owner = null;
      return { name: OWNER_FALLBACK_NAME, aliases: [] };
    });
    return this.owner;
  }

  private async mirror(sessionId: string, message: UserMessage): Promise<void> {
    const scope = this.destinationOf(sessionId);
    if (!scope) return;
    const dest = await this.resolve(scope);
    const who = await this.who(message);
    const pages = await this.render(message);
    if (pages.length === 0) return;

    let ids = dest.hookChannelId ? await this.viaWebhook(dest, who, pages) : null;
    if (!ids) ids = await this.viaBot(dest, who, pages);
    const authorDiscordId = message.author?.kind === "owner" ? (this.deps.ownerIds()[0] ?? null) : null;
    for (const id of ids) {
      this.deps.store.recordMessage({ messageId: id, channelId: dest.channelId, sessionId, role: "mirror", turnId: null, userId: authorDiscordId });
    }
    // Sent without follow-up it starts nothing: nothing to answer, nothing to show working.
    if (ids[0] && !message.noFollowUp) {
      this.deps.startTrigger(sessionId, { channelId: dest.channelId, messageId: ids[0], userId: this.deps.ownerIds()[0] ?? "0" }, message.id);
    }
  }

  /** The text rendered as an answer is (no local paths from it are uploaded), and the message's pictures. */
  private async render(message: UserMessage): Promise<PreparedMessage[]> {
    const emoji = this.deps.emoji();
    const text = message.text.trim();
    const rendered = text
      ? renderMarkdown(text, { emoji: (k) => emoji.get(catalogKey(k)) }, { maxMessages: 3 })
      : { messages: [] };
    const pages = await prepareRendered({ ...rendered, files: new Map() }, this.deps.log);
    if ("overflow" in rendered && rendered.overflow && pages.length) {
      pages[pages.length - 1]!.files.push({ name: "message.md", data: new TextEncoder().encode(text), contentType: "text/markdown" });
    }
    const images = this.images(message);
    if (images.length) {
      const items = gallery(images.map((f) => ({ url: `attachment://${f.name}` })));
      const last = pages[pages.length - 1];
      if (last && fits([...last.components, items])) {
        last.components.push(items);
        last.files.push(...images);
      } else pages.push({ components: [items], files: images });
    }
    return pages.filter((p) => p.components.length > 0 || p.files.length > 0);
  }

  /** The message's own pictures, by the rules answers upload by (a real image, a plain file, not from the daemon's home). */
  private images(message: UserMessage): UploadFile[] {
    const out: UploadFile[] = [];
    const used = new Set<string>();
    for (const a of message.attachments ?? []) {
      if (out.length >= LIMITS.galleryItems) break;
      if (a.kind !== "image") continue;
      const abs = uploadableImage(a.path, undefined, this.deps.denyRoots());
      if (!abs) continue;
      const ext = (/\.\w+$/.exec(abs)?.[0] ?? ".png").toLowerCase();
      let name = `image-${out.length + 1}${ext}`;
      for (let i = 2; used.has(name); i++) name = `image-${out.length + 1}-${i}${ext}`;
      used.add(name);
      try {
        out.push({ name, data: new Uint8Array(readFileSync(abs)), contentType: a.mimeType });
      } catch {
        // Gone since: left out.
      }
    }
    return out;
  }

  /** Through the channel's webhook; null when that can't be done (the caller falls back to the bot). */
  private async viaWebhook(dest: Destination, who: Who, pages: PreparedMessage[]): Promise<string[] | null> {
    const channel = dest.hookChannelId!;
    const refusedUntil = this.refused.get(channel);
    if (refusedUntil && refusedUntil > Date.now()) return null;
    const ids: string[] = [];
    for (const page of pages) {
      let hook = await this.webhookFor(channel);
      if (!hook) return ids.length ? ids : null;
      let sent = await this.execute(hook, dest, who, page).catch((err: unknown) => err);
      if (status(sent) === 404) {
        // Deleted under us: made again, once.
        this.deps.store.dropWebhook(channel);
        hook = await this.webhookFor(channel);
        sent = hook ? await this.execute(hook, dest, who, page).catch((err: unknown) => err) : sent;
      }
      if (sent instanceof Error || !(sent as APIMessage | null)?.id) {
        if (sent instanceof Error) this.deps.log(`discord: webhook post failed: ${describe(sent)}`);
        return ids.length ? ids : null;
      }
      ids.push((sent as APIMessage).id);
    }
    return ids;
  }

  private async webhookFor(channelId: string): Promise<{ id: string; token: string } | null> {
    const known = this.deps.store.webhook(channelId);
    if (known) return { id: known.webhookId, token: known.token };
    try {
      const hook = (await this.deps.rest.rest.post(Routes.channelWebhooks(channelId), {
        body: { name: WEBHOOK_NAME },
        reason: "teacode: mirror messages sent from teacode's apps",
      })) as APIWebhook;
      if (!hook.token) return null;
      this.deps.store.setWebhook({ channelId, webhookId: hook.id, token: hook.token });
      return { id: hook.id, token: hook.token };
    } catch (err) {
      // Most likely no Manage Webhooks here: don't ask again for a while.
      this.refused.set(channelId, Date.now() + REFUSED_MS);
      this.deps.log(`discord: making a webhook failed: ${describe(err)}`);
      return null;
    }
  }

  private execute(hook: { id: string; token: string }, dest: Destination, who: Who, page: PreparedMessage): Promise<APIMessage> {
    const { attachments, raw } = multipart(page.files);
    const query = new URLSearchParams({ wait: "true", with_components: "true" });
    if (dest.threadId) query.set("thread_id", dest.threadId);
    return this.deps.rest.rest.post(Routes.webhook(hook.id, hook.token), {
      auth: false,
      query,
      body: {
        username: clipName(who.name),
        ...(who.avatarUrl ? { avatar_url: who.avatarUrl } : {}),
        ...messageBody(page.components, SUPPRESS_NOTIFICATIONS),
        allowed_mentions: { parse: [] },
        ...(raw.length ? { attachments } : {}),
      },
      ...(raw.length ? { files: raw } : {}),
    }) as Promise<APIMessage>;
  }

  /** The fallback: a silent bot message that says who wrote it. */
  private async viaBot(dest: Destination, who: Who, pages: PreparedMessage[]): Promise<string[]> {
    const header = textDisplay(`-# ${escapeText(who.name)} via teacode`);
    const first = pages[0]!;
    const out = fits([header, ...first.components])
      ? [{ ...first, components: [header, ...first.components] }, ...pages.slice(1)]
      : [{ components: [header], files: [] }, ...pages];
    const ids: string[] = [];
    for (const page of out) {
      const sent = await this.deps.rest.send(
        dest.channelId,
        { ...messageBody(page.components, SUPPRESS_NOTIFICATIONS), allowed_mentions: { parse: [] } },
        page.files,
      );
      ids.push(sent.id);
    }
    return ids;
  }
}

function fits(cs: APIMessageTopLevelComponent[]): boolean {
  return (
    cs.reduce((n, c) => n + componentCost(c), 0) <= LIMITS.components && cs.reduce((n, c) => n + componentChars(c), 0) <= LIMITS.text
  );
}

/** A name folded for comparing: NFKC, invisible format characters dropped, spaces collapsed, lower case. */
export function foldName(name: string): string {
  return name.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** Whether `name` reads as one of `taken` (after folding). */
export function impersonates(name: string, taken: readonly string[]): boolean {
  const n = foldName(name);
  return !n || taken.some((t) => t && foldName(t) === n);
}

function clipName(name: string): string {
  const t = name.replace(/\s+/g, " ").trim() || OWNER_FALLBACK_NAME;
  return t.length <= MAX_NAME ? t : `${t.slice(0, MAX_NAME - 1)}…`;
}
