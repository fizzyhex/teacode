// Preview Page (user, 2026-12-18): watching a Discord session's headless
// browser (browser/headless.ts) from the channel. People open it; the agent
// never pushes it, and it is watch-only.
//  - A turn's progress line carries a Preview Page button while the session has
//    a headless tab open (progress.ts asks `button`).
//  - Pressing it posts one silent message with a WebP screenshot of the current
//    tab (Chrome encodes it) and the page's title and address.
//  - That message is edited, its attachment replaced, after each `tc browser`
//    command finishes while the browser is open; edits coalesce (at most one per
//    `minGapMs`, the latest frame wins). It stops when the browser closes.
//  - One preview per turn: pressing it again in that turn points at the one up;
//    a later turn's press posts a new one, and the old one stays as it was.
// Where the bot isn't in the channel (answer-only mode) there is no preview: the
// interaction's token outlives neither the turn nor the edits.

import {
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  Routes,
  type APIButtonComponent,
  type APIInteraction,
  type APIMessageComponentInteraction,
} from "discord-api-types/v10";
import type { HeadlessBrowsers, HeadlessChange } from "../browser/headless.ts";
import type { DiscordAccess } from "./access.ts";
import { describe } from "./presence.ts";
import { escapeText } from "./render/inline.ts";
import { SUPPRESS_NOTIFICATIONS } from "./render/components.ts";
import type { DiscordRest, UploadFile } from "./rest.ts";

const PREFIX = "tc:pp:";
export const PREVIEW_NAME = "page-preview.webp";
export const PREVIEW_LABEL = "Preview Page";
/** The least time between two edits of a preview. */
export const PREVIEW_GAP_MS = 2_000;

/** custom_id of a turn's Preview Page button: `tc:pp:<sessionId>:<turnId>` (Discord allows 100 characters). */
export function previewCustomId(sessionId: string, turnId: string): string | undefined {
  const id = `${PREFIX}${sessionId}:${turnId}`;
  return id.length <= 100 ? id : undefined;
}

function parse(customId: string): { sessionId: string; turnId: string } | null {
  const m = /^tc:pp:([^:]+):([^:]+)$/.exec(customId);
  return m ? { sessionId: m[1]!, turnId: m[2]! } : null;
}

/** The preview's one line: the page's title and its address (in <> so Discord doesn't embed it). */
export function previewCaption(title: string, url: string): string {
  const where = /^https?:\/\//.test(url) ? `<${url.replace(/>/g, "%3E")}>` : escapeText(url);
  const name = title.replace(/\s+/g, " ").trim();
  return `-# ${name ? `${escapeText(name.length > 80 ? `${name.slice(0, 79)}…` : name)} · ` : ""}${where}`;
}

export interface PreviewHost {
  readonly rest: DiscordRest;
  readonly access: DiscordAccess;
  applicationId(): string;
  browsers(): HeadlessBrowsers | null;
  track<T>(p: Promise<T>): Promise<T>;
  log(msg: string): void;
  gapMs?: number;
}

interface Preview {
  sessionId: string;
  turnId: string;
  channelId: string;
  guildId: string | null;
  messageId: string;
  /** The last frame sent, to skip an edit that would change nothing. */
  frame?: Uint8Array;
  lastAt: number;
  updating: boolean;
  /** A command finished while an edit was under way: another follows. */
  dirty: boolean;
  ended: boolean;
}

const same = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && a.length === b.length && a.every((x, i) => x === b[i]);

export class PagePreviews {
  private readonly previews = new Map<string, Preview>();
  private stopped = false;

  constructor(private readonly host: PreviewHost) {}

  /** The Preview Page button for a turn's progress line, while the session has a headless tab open. */
  button(sessionId: string, turnId: string): APIButtonComponent | null {
    if (!this.host.browsers()?.hasOpenTab(sessionId)) return null;
    const custom_id = previewCustomId(sessionId, turnId);
    return custom_id ? { type: ComponentType.Button, style: ButtonStyle.Secondary, label: PREVIEW_LABEL, custom_id } : null;
  }

  stop(): void {
    this.stopped = true;
    for (const p of this.previews.values()) p.ended = true;
    this.previews.clear();
  }

  /** The browser changed: a finished command updates the preview; a closed browser ends it. */
  onChange(change: HeadlessChange): void {
    const p = this.previews.get(change.sessionId);
    if (!p || this.stopped) return;
    if (change.kind === "closed") {
      p.ended = true;
      this.previews.delete(change.sessionId);
      return;
    }
    if (change.kind === "action") this.update(p);
  }

  /** The session is gone: its preview stays as it was. */
  forget(sessionId: string): void {
    const p = this.previews.get(sessionId);
    if (p) p.ended = true;
    this.previews.delete(sessionId);
  }

  handles(i: APIInteraction): boolean {
    return i.type === InteractionType.MessageComponent && i.data.custom_id.startsWith(PREFIX);
  }

  async handle(i: APIInteraction): Promise<void> {
    if (i.type !== InteractionType.MessageComponent) return;
    try {
      await this.onPress(i);
    } catch (err) {
      this.host.log(`discord: preview press failed: ${describe(err)}`);
    }
  }

  private ephemeral(i: APIInteraction, content: string): Promise<unknown> {
    return this.host.rest.interactionReply(i.id, i.token, {
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content, flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } },
    });
  }

  /** After a deferred press: a note only the presser sees. */
  private followupNote(i: APIInteraction, content: string): Promise<unknown> {
    return this.host.rest.rest.post(Routes.webhook(this.host.applicationId(), i.token), {
      body: { content, flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } },
      auth: false,
    });
  }

  private async onPress(i: APIMessageComponentInteraction): Promise<void> {
    const ref = parse(i.data.custom_id);
    const user = i.member?.user ?? i.user;
    if (!ref || !user) return;
    const level = this.host.access.levelIn(user.id, ref.sessionId, { guildId: i.guild_id ?? null, roles: i.member?.roles ?? [] });
    if (!level) return void (await this.ephemeral(i, "-# You don't have access to this session."));
    const browsers = this.host.browsers();
    if (!browsers?.hasOpenTab(ref.sessionId)) return void (await this.ephemeral(i, "-# The page is closed."));
    const channelId = i.channel?.id ?? (i as { channel_id?: string }).channel_id;
    if (!channelId) return;
    const up = this.previews.get(ref.sessionId);
    if (up && !up.ended && up.turnId === ref.turnId && up.channelId === channelId) {
      const link = `https://discord.com/channels/${up.guildId ?? "@me"}/${up.channelId}/${up.messageId}`;
      return void (await this.ephemeral(i, `-# The preview is already up: ${link}`));
    }
    // A screenshot can take a moment: answer the press first.
    await this.host.rest.interactionReply(i.id, i.token, { type: InteractionResponseType.DeferredMessageUpdate });
    const shot = await browsers.capture(ref.sessionId, "webp").catch(() => null);
    if (!shot) return void (await this.followupNote(i, "-# The page is closed.").catch(() => {}));
    let messageId: string;
    try {
      const msg = await this.host.rest.send(
        channelId,
        { content: previewCaption(shot.title, shot.url), flags: SUPPRESS_NOTIFICATIONS, allowed_mentions: { parse: [] } },
        [this.file(shot.data)],
      );
      messageId = msg.id;
    } catch (err) {
      this.host.log(`discord: posting the page preview failed: ${describe(err)}`);
      await this.followupNote(i, "-# The preview couldn't be posted here.").catch(() => {});
      return;
    }
    if (up) up.ended = true;
    this.previews.set(ref.sessionId, {
      sessionId: ref.sessionId,
      turnId: ref.turnId,
      channelId,
      guildId: i.guild_id ?? null,
      messageId,
      frame: shot.data,
      lastAt: Date.now(),
      updating: false,
      dirty: false,
      ended: this.stopped,
    });
  }

  private file(data: Uint8Array): UploadFile {
    return { name: PREVIEW_NAME, data, contentType: "image/webp" };
  }

  /** The newest frame replaces the preview's picture; commands that finish meanwhile make one more edit. */
  private update(p: Preview): void {
    p.dirty = true;
    if (p.updating) return;
    p.updating = true;
    const run = async () => {
      try {
        while (p.dirty && !p.ended) {
          p.dirty = false;
          const wait = p.lastAt + (this.host.gapMs ?? PREVIEW_GAP_MS) - Date.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          if (p.ended) return;
          const shot = await this.host.browsers()?.capture(p.sessionId, "webp").catch(() => null);
          if (!shot || p.ended) return;
          if (same(p.frame, shot.data)) continue;
          await this.host.rest.editWithFiles(p.channelId, p.messageId, { content: previewCaption(shot.title, shot.url), allowed_mentions: { parse: [] } }, [this.file(shot.data)]);
          p.frame = shot.data;
          p.lastAt = Date.now();
        }
      } catch (err) {
        this.host.log(`discord: updating the page preview failed: ${describe(err)}`);
        // A preview that can't be edited (deleted, no access) is let go.
        p.ended = true;
        if (this.previews.get(p.sessionId) === p) this.previews.delete(p.sessionId);
      } finally {
        p.updating = false;
      }
    };
    void this.host.track(run());
  }
}
