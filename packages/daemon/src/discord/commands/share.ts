// Share → /paste (user, 2026-12-11): copy a teacode answer somewhere else.
//  - "Share" (a message menu) on one of teacode's answers keeps a per-user
//    clipboard row (one slot, latest wins, 24 h). Anyone who can see the answer
//    may: its content is already in front of them.
//  - `/paste [comment]` re-renders the stored response from the session's
//    sections (not from the Discord message, so at full fidelity) as this
//    interaction's own response: it works where only the user installed the app
//    and the bot isn't in the server. Discord makes it ephemeral where external
//    apps may not post; then a short note says so.
//  - What fits one message is pasted whole; otherwise a preview of its leading
//    blocks and a View Response button, which opens the full response just for
//    whoever pressed it, in pages, or as response.md past 3 pages.
//  - A paste is a copy, recorded as role `paste`: replying to it starts nothing.

import { randomUUID } from "node:crypto";
import {
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  MessageFlags,
  Routes,
  type APIInteraction,
  type APIMessageComponentInteraction,
  type APIMessageTopLevelComponent,
} from "discord-api-types/v10";
import type { EmojiSet } from "../emoji/sync.ts";
import { withoutAttachment } from "../answer.ts";
import { actionRow, componentChars, componentCost, LIMITS, textDisplay } from "../render/components.ts";
import { IS_COMPONENTS_V2, renderMarkdown, type RenderResult } from "../render/markdown-v2.ts";
import { fence } from "../render/split.ts";
import type { CommandHost } from "./host.ts";
import type { Responder, Where } from "./interaction.ts";

/** A Shared answer stays on the clipboard this long. */
export const CLIPBOARD_TTL_MS = 24 * 60 * 60_000;
/** Past this many pages, View Response sends response.md instead. */
const MAX_PAGES = 3;
/** A preview keeps its leading blocks up to about this many characters. */
const PREVIEW_CHARS = 1_200;
export const VIEW_PREFIX = "tc:pv:";

const NOT_AN_ANSWER = "-# Only teacode's answers can be shared";

export interface ShareDeps {
  host: CommandHost;
  emoji(): EmojiSet;
  now?: () => number;
}

const cost = (cs: APIMessageTopLevelComponent[]) => cs.reduce((n, c) => n + componentCost(c), 0);
const chars = (cs: APIMessageTopLevelComponent[]) => cs.reduce((n, c) => n + componentChars(c), 0);
const fits = (cs: APIMessageTopLevelComponent[]) => cost(cs) <= LIMITS.components && chars(cs) <= LIMITS.text;

export class ShareCommands {
  constructor(private readonly deps: ShareDeps) {}

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** "Share" on a message: copy it if it's one of teacode's answers. */
  async share(targetId: string, where: Where, r: Responder): Promise<void> {
    const store = this.deps.host.store;
    const row = store.message(targetId);
    if (!row || row.role !== "answer" || !row.turnId) return void (await r.note(NOT_AN_ANSWER));
    const sectionIds = store.answerSections(row.sessionId, row.turnId);
    if (!sectionIds?.length) return void (await r.note("-# That answer can't be shared anymore"));
    store.setClipboard({
      userId: where.user.id,
      messageId: targetId,
      sessionId: row.sessionId,
      turnId: row.turnId,
      sectionIds,
      createdAt: this.now,
    });
    await r.note("-# Copied · use /paste");
  }

  /** The stored response's markdown, from the session's sections; null when it's gone. */
  private async markdown(sessionId: string, sectionIds: string[]): Promise<string | null> {
    const sections = await this.deps.host.engine.store.listSections(sessionId).catch(() => []);
    const byId = new Map(sections.map((s) => [s.id, s]));
    const md = sectionIds
      .map((id) => byId.get(id)?.content.trim() ?? "")
      .filter(Boolean)
      .join("\n\n");
    return md || null;
  }

  private render(md: string, maxMessages: number): RenderResult {
    const emoji = this.deps.emoji();
    const rendered = renderMarkdown(md, { emoji: (k) => emoji.get(k.includes(":") ? k : `ui:${k}`) }, { maxMessages });
    // No uploads from an interaction: rasterized pictures show their source.
    for (const m of rendered.messages) {
      for (const job of m.rasterJobs) {
        m.components = withoutAttachment(m.components, job.name, job.kind === "svg" ? job.fallback : fence("mermaid", job.source));
      }
      m.rasterJobs = [];
    }
    return rendered;
  }

  /** `/paste [comment]`: the clipboard's response, here. */
  async paste(where: Where, comment: string | undefined, r: Responder): Promise<void> {
    const store = this.deps.host.store;
    const clip = store.clipboard(where.user.id);
    if (!clip || this.now - clip.createdAt > CLIPBOARD_TTL_MS) {
      if (clip) store.clearClipboard(where.user.id);
      return void (await r.note("-# Nothing to paste · Share one of teacode's answers first"));
    }
    const md = await this.markdown(clip.sessionId, clip.sectionIds);
    if (!md) return void (await r.note("-# That response is gone"));

    const head: APIMessageTopLevelComponent[] = [
      textDisplay(`-# shared by <@${where.user.id}>`),
      ...(comment ? [textDisplay(comment.length > 1000 ? `${comment.slice(0, 999)}…` : comment)] : []),
    ];
    const rendered = this.render(md, 1);
    const whole = rendered.messages.length === 1 && !rendered.overflow ? [...head, ...rendered.messages[0]!.components] : null;
    let components: APIMessageTopLevelComponent[];
    let pasteId: string | null = null;
    if (whole && fits(whole)) components = whole;
    else {
      pasteId = randomUUID().replace(/-/g, "").slice(0, 16);
      const button = actionRow([
        { type: ComponentType.Button, style: ButtonStyle.Secondary, label: "View Response", custom_id: `${VIEW_PREFIX}${pasteId}:0` },
      ]);
      const preview: APIMessageTopLevelComponent[] = [];
      for (const c of rendered.messages[0]?.components ?? []) {
        // Leading prose only, and only so much of it.
        if (c.type !== ComponentType.TextDisplay && preview.length > 0) break;
        const next = [...head, ...preview, c, button];
        if (!fits(next) || (preview.length > 0 && chars([...preview, c]) > PREVIEW_CHARS)) break;
        preview.push(c);
      }
      if (preview.length === 0) {
        const first = rendered.messages[0]?.components.find((c) => c.type === ComponentType.TextDisplay);
        const text = first && first.type === ComponentType.TextDisplay ? first.content : "";
        if (text) preview.push(textDisplay(text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text));
      }
      components = [...head, ...preview, button];
      store.addPaste({ pasteId, sessionId: clip.sessionId, sectionIds: clip.sectionIds, userId: where.user.id });
    }
    const id = await r.reply({ flags: IS_COMPONENTS_V2, components, allowed_mentions: { parse: [] } });
    const ephemeral = ((r.postedFlags ?? 0) & MessageFlags.Ephemeral) !== 0;
    if (id && !ephemeral) {
      store.recordMessage({ messageId: id, channelId: where.channelId, sessionId: clip.sessionId, role: "paste", turnId: null, userId: where.user.id });
    }
    // External apps may not post here: Discord showed it to the user alone.
    if (ephemeral) await r.note("-# Only you can see this paste · this server doesn't let apps post here").catch(() => {});
  }

  handles(i: APIInteraction): boolean {
    return i.type === 3 && (i as APIMessageComponentInteraction).data.custom_id.startsWith(VIEW_PREFIX);
  }

  /** View Response, and its page buttons: the full response, just for whoever pressed. */
  async view(i: APIMessageComponentInteraction): Promise<void> {
    const host = this.deps.host;
    const [pasteId, pageStr] = i.data.custom_id.slice(VIEW_PREFIX.length).split(":");
    const inPager = ((i.message?.flags ?? 0) & MessageFlags.Ephemeral) !== 0;
    const respond = (data: Record<string, unknown>, files?: { name: string; data: Uint8Array }[]) =>
      host.rest.rest.post(Routes.interactionCallback(i.id, i.token), {
        body: {
          type: inPager ? InteractionResponseType.UpdateMessage : InteractionResponseType.ChannelMessageWithSource,
          data: inPager ? data : { ...data, flags: ((data.flags as number) ?? 0) | MessageFlags.Ephemeral },
        },
        auth: false,
        ...(files ? { files: files.map((f) => ({ name: f.name, data: Buffer.from(f.data), contentType: "text/markdown" })) } : {}),
      });
    const paste = pasteId ? host.store.paste(pasteId) : null;
    const md = paste ? await this.markdown(paste.sessionId, paste.sectionIds) : null;
    if (!paste || !md) return void (await respond({ content: "-# That response is gone", allowed_mentions: { parse: [] } }));

    const rendered = this.render(md, 1_000);
    const pages = rendered.messages;
    if (pages.length > MAX_PAGES) {
      return void (await respond(
        { content: "-# The full response", allowed_mentions: { parse: [] }, attachments: [{ id: 0, filename: "response.md" }] },
        [{ name: "response.md", data: new TextEncoder().encode(md) }],
      ));
    }
    const page = Math.min(Math.max(0, Number(pageStr) || 0), pages.length - 1);
    let components = [...(pages[page]?.components ?? [])];
    if (pages.length > 1) {
      const nav = actionRow([
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          emoji: { name: "◀️" },
          custom_id: `${VIEW_PREFIX}${pasteId}:${page - 1}`,
          disabled: page === 0,
        },
        {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          emoji: { name: "▶️" },
          custom_id: `${VIEW_PREFIX}${pasteId}:${page + 1}`,
          disabled: page === pages.length - 1,
        },
      ]);
      while (components.length > 1 && !fits([...components, nav])) components = components.slice(0, -1);
      components.push(nav);
    }
    await respond({ flags: IS_COMPONENTS_V2, components, allowed_mentions: { parse: [] } });
  }
}
