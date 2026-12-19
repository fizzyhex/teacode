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
//  - Pictures go along as they do in answers (prepareRendered): local images the
//    answer linked, and its SVGs and mermaid diagrams as WebP gallery items.
//  - So do the files the turn's agent posted beside its answer, in the answer's
//    channel, with `tc discord` (recorded by the proxy: store.turnFiles): fetched
//    afresh from Discord and uploaded with the paste. What doesn't fit (Discord's
//    25 MiB a message, 10 files) is a link to the original instead.
//  - The paste is always this interaction's own response, bot or not: it works
//    in servers with or without the bot, DMs and group DMs alike.

import { randomUUID } from "node:crypto";
import {
  ButtonStyle,
  ComponentType,
  type APIMessage,
  InteractionResponseType,
  MessageFlags,
  Routes,
  type APIInteraction,
  type APIMessageComponentInteraction,
  type APIMessageTopLevelComponent,
} from "discord-api-types/v10";
import type { EmojiSet } from "../emoji/sync.ts";
import { prepareRendered, renderAnswer, withoutAttachment, type PreparedMessage } from "../answer.ts";
import { catalogKey } from "../glyphs.ts";
import { actionRow, collapsible, componentChars, componentCost, LIMITS, textDisplay } from "../render/components.ts";
import { IS_COMPONENTS_V2 } from "../render/markdown-v2.ts";
import { escapeText } from "../render/inline.ts";
import { asPlain, messageBody } from "../render/plain.ts";
import type { TurnFileRow } from "../store.ts";
import { multipart, type UploadFile } from "../rest.ts";
import type { CommandHost } from "./host.ts";
import type { Responder, Where } from "./interaction.ts";

/** A Shared answer stays on the clipboard this long. */
export const CLIPBOARD_TTL_MS = 24 * 60 * 60_000;
/** Past this many pages, View Response sends response.md instead. */
const MAX_PAGES = 3;
/** A preview keeps its leading blocks up to about this many characters. */
const PREVIEW_CHARS = 1_200;
export const VIEW_PREFIX = "tc:pv:";
/** What one paste uploads at most, in all: Discord's request limit for bots and interaction responses. */
export const MAX_PASTE_BYTES = 25 * 1024 * 1024;
/** Files one Discord message may carry. */
const MAX_FILES = 10;
const MEDIA_EXT = /\.(png|jpe?g|gif|webp|avif|mp4|webm|mov|m4v)$/i;

/** Files a turn posted itself, ready to go up with a paste, and links to those that can't. */
interface Carried {
  files: UploadFile[];
  links: string[];
}

const NOT_AN_ANSWER = "-# Only teacode's answers can be shared";

export interface ShareDeps {
  host: CommandHost;
  emoji(): EmojiSet;
  now?: () => number;
}

const cost = (cs: APIMessageTopLevelComponent[]) => cs.reduce((n, c) => n + componentCost(c), 0);
const chars = (cs: APIMessageTopLevelComponent[]) => cs.reduce((n, c) => n + componentChars(c), 0);
/** How `/paste` shows the response, when asked: in a collapsed section, or behind View Response alone. */
export type PasteStyle = "collapsible" | "button";

const fits = (cs: APIMessageTopLevelComponent[]) => cost(cs) <= LIMITS.components && chars(cs) <= LIMITS.text;

export class ShareCommands {
  constructor(private readonly deps: ShareDeps) {}

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * "Share" on a message: copy it if it's one of teacode's answers, or a message
   * of files a turn posted itself (`tc discord`), which copies that turn's answer
   * and, with it, its files.
   */
  async share(targetId: string, where: Where, r: Responder): Promise<void> {
    const store = this.deps.host.store;
    const row = store.message(targetId);
    const answer = row && row.role === "answer" && row.turnId ? { sessionId: row.sessionId, turnId: row.turnId } : null;
    const turn = answer ?? store.turnFileMessage(targetId);
    if (!turn) return void (await r.note(NOT_AN_ANSWER));
    const sectionIds = store.answerSections(turn.sessionId, turn.turnId);
    if (!sectionIds?.length) {
      return void (await r.note(answer ? "-# That answer can't be shared anymore" : "-# Share it once teacode has answered"));
    }
    store.setClipboard({
      userId: where.user.id,
      messageId: targetId,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      sectionIds,
      createdAt: this.now,
    });
    await r.note("-# copied! transfer it anywhere with `/paste`.");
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

  /** The response rendered as an answer is, with its pictures to upload (a sandboxed session's from its own folders only, as its answer's). */
  private async render(sessionId: string, md: string, maxMessages: number): Promise<{ pages: PreparedMessage[]; overflow: boolean }> {
    const host = this.deps.host;
    const emoji = this.deps.emoji();
    const meta = sessionId ? await host.engine.store.loadMeta(sessionId).catch(() => null) : null;
    const allowRoots = sessionId ? await host.engine.sandboxRoots(sessionId).catch(() => []) : [];
    const shellDirs = sessionId ? await host.engine.shellDirs(sessionId).catch(() => undefined) : undefined;
    const rendered = renderAnswer(
      md,
      { cwd: meta?.cwd, denyRoots: [...host.denyRoots], ...(allowRoots ? { allowRoots } : {}), ...(shellDirs ? { shellDirs } : {}), emoji: (k) => emoji.get(catalogKey(k)) },
      { maxMessages },
    );
    return { pages: await prepareRendered(rendered, (m) => host.log(m)), overflow: Boolean(rendered.overflow) };
  }

  /**
   * The files the turn posted itself in its answer's channel, fetched afresh (a
   * message's attachment urls expire; one deleted since takes its files with it),
   * within `budget` bytes and `room` files; the rest become links.
   */
  private async carried(list: TurnFileRow[], taken: Set<string>, budget: number, room: number): Promise<Carried> {
    const host = this.deps.host;
    const out: Carried = { files: [], links: [] };
    const messages = new Map<string, APIMessage | null | "unknown">();
    for (const f of list) {
      let msg = messages.get(f.messageId);
      if (msg === undefined) {
        msg = await host.rest.message(f.channelId, f.messageId).catch((err: unknown) => ((err as { status?: number }).status === 404 ? null : "unknown"));
        messages.set(f.messageId, msg);
      }
      // Deleted, or edited without it: it isn't part of the response anymore.
      if (msg === null) continue;
      const fresh = msg === "unknown" ? undefined : msg.attachments.find((a) => a.id === f.attachmentId);
      if (msg !== "unknown" && !fresh) continue;
      const url = fresh?.url ?? f.url;
      const size = fresh?.size ?? f.size;
      const link = `-# [${escapeText(f.filename).replace(/[[\]]/g, "")}](${url}) is too big to paste here`;
      const data = out.files.length < room && size <= budget ? await host.download(url, budget) : null;
      if (!data) {
        out.links.push(link);
        continue;
      }
      const stem = f.filename.replace(/[^\w.-]+/g, "_").slice(0, 80) || "file";
      let name = stem;
      for (let i = 2; taken.has(name); i++) name = stem.replace(/(\.[^.]*)?$/, (ext) => `-${i}${ext}`);
      taken.add(name);
      budget -= data.byteLength;
      out.files.push({ name, data, ...(f.contentType ? { contentType: f.contentType } : {}) });
    }
    return out;
  }

  /**
   * `/paste [comment] [style]`: the clipboard's response, here. With no style it's whole when it fits, else a
   * preview and View Response; `collapsible` tucks it in a collapsed section, `button` shows only View Response.
   */
  async paste(where: Where, comment: string | undefined, r: Responder, style?: PasteStyle): Promise<void> {
    const store = this.deps.host.store;
    const clip = store.clipboard(where.user.id);
    if (!clip || this.now - clip.createdAt > CLIPBOARD_TTL_MS) {
      if (clip) store.clearClipboard(where.user.id);
      return void (await r.note("-# your clipboard is empty."));
    }
    const md = clip.markdown ?? (await this.markdown(clip.sessionId, clip.sectionIds));
    if (!md) return void (await r.note("-# That response is gone"));

    const head: APIMessageTopLevelComponent[] = [
      textDisplay(`-# shared by <@${where.user.id}>`),
      ...(comment ? [textDisplay(comment.length > 1000 ? `${comment.slice(0, 999)}…` : comment)] : []),
    ];
    const rendered = await this.render(clip.sessionId, md, 1);
    let own = !style && rendered.pages.length === 1 && !rendered.overflow ? keepWithin(rendered.pages[0]!) : null;
    // The files the turn posted beside its answer, where the answer is.
    // (Shared from a message of the turn's files: that message's channel.)
    const answerChannel = clip.turnId ? (store.message(clip.messageId)?.channelId ?? store.turnFileMessage(clip.messageId)?.channelId) : undefined;
    const posted = answerChannel && clip.turnId ? store.turnFiles(clip.sessionId, clip.turnId, answerChannel) : [];
    const carriedFor = (alongside: UploadFile[]) =>
      this.carried(
        posted,
        new Set(alongside.map((f) => f.name)),
        MAX_PASTE_BYTES - alongside.reduce((n, f) => n + f.data.byteLength, 0),
        MAX_FILES - alongside.length,
      );
    let extra: Carried = { files: [], links: [] };
    let whole: APIMessageTopLevelComponent[] | null = null;
    if (own) {
      extra = await carriedFor(own.files);
      whole = withFiles([...head, ...own.components], extra);
      if (!fits(whole)) {
        whole = null;
        own = null;
      }
    }
    let components: APIMessageTopLevelComponent[];
    let files: UploadFile[] = [];
    let pasteId: string | null = null;
    if (whole && own) {
      components = whole;
      files = [...own.files, ...extra.files];
    } else if (style === "collapsible") {
      // The first page inside a collapsed section; whatever doesn't fit goes along as response.md, inside it too.
      const page = rendered.pages[0] ? keepWithin(rendered.pages[0]) : { components: [], files: [] };
      let inside = [...page.components];
      files = [...page.files];
      const whole = rendered.pages.length === 1 && !rendered.overflow;
      const asFile: APIMessageTopLevelComponent = { type: ComponentType.File, file: { url: "attachment://response.md" } };
      const build = (cs: APIMessageTopLevelComponent[], withFile: boolean) => [
        ...head,
        collapsible("Response", withFile ? [...cs, asFile] : cs),
      ];
      let withFile = !whole;
      while (inside.length > 0 && !fits(build(inside, withFile))) {
        inside = inside.slice(0, -1);
        withFile = true;
      }
      if (inside.length === 0 && !withFile) withFile = true;
      if (withFile) files.push({ name: "response.md", data: new TextEncoder().encode(md), contentType: "text/markdown" });
      // Drop pictures the trimmed section no longer shows.
      const shown = JSON.stringify(inside);
      files = files.filter((f) => f.name === "response.md" || shown.includes(`attachment://${f.name}`));
      components = build(inside, withFile);
    } else {
      // A preview carries none of the answer's own pictures (View Response does): the turn's files may have all the room.
      if (posted.length && (extra.links.length > 0 || extra.files.length === 0)) extra = await carriedFor([]);
      pasteId = randomUUID().replace(/-/g, "").slice(0, 16);
      const button = actionRow([
        { type: ComponentType.Button, style: ButtonStyle.Secondary, label: "View Response", custom_id: `${VIEW_PREFIX}${pasteId}:0` },
      ]);
      const preview: APIMessageTopLevelComponent[] = [];
      const tail = (cs: APIMessageTopLevelComponent[]) => [...withFiles(cs, extra), button];
      for (const c of style === "button" ? [] : (rendered.pages[0]?.components ?? [])) {
        // Leading prose only, and only so much of it.
        if (c.type !== ComponentType.TextDisplay && preview.length > 0) break;
        const next = tail([...head, ...preview, c]);
        if (!fits(next) || (preview.length > 0 && chars([...preview, c]) > PREVIEW_CHARS)) break;
        preview.push(c);
      }
      if (preview.length === 0 && style !== "button") {
        const first = rendered.pages[0]?.components.find((c) => c.type === ComponentType.TextDisplay);
        const text = first && first.type === ComponentType.TextDisplay ? first.content : "";
        if (text) preview.push(textDisplay(text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS - 1)}…` : text));
      }
      components = tail([...head, ...preview]);
      files = extra.files;
      store.addPaste({ pasteId, sessionId: clip.sessionId, sectionIds: clip.sectionIds, userId: where.user.id, ...(clip.markdown ? { markdown: clip.markdown } : {}) });
    }
    // Never edited (View Response opens its own pager): standard when it can be.
    const id = await r.reply({ ...messageBody(components), allowed_mentions: { parse: [] } }, files);
    const ephemeral = ((r.postedFlags ?? 0) & MessageFlags.Ephemeral) !== 0;
    if (id && !ephemeral) {
      store.recordMessage({ messageId: id, channelId: where.channelId, sessionId: clip.sessionId, role: "paste", turnId: null, userId: where.user.id });
    }
    // External apps may not post here: Discord showed it to the user alone.
    if (ephemeral) await r.note("-# only you can see this paste. this server doesn't let apps post here.").catch(() => {});
  }

  handles(i: APIInteraction): boolean {
    return i.type === 3 && (i as APIMessageComponentInteraction).data.custom_id.startsWith(VIEW_PREFIX);
  }

  /** View Response, and its page buttons: the full response, just for whoever pressed. */
  async view(i: APIMessageComponentInteraction): Promise<void> {
    const host = this.deps.host;
    const [pasteId, pageStr] = i.data.custom_id.slice(VIEW_PREFIX.length).split(":");
    const inPager = ((i.message?.flags ?? 0) & MessageFlags.Ephemeral) !== 0;
    const respond = (data: Record<string, unknown>, files: UploadFile[] = []) => {
      const { attachments, raw } = multipart(files);
      // A page turn replaces the pager's files with its own (none: the old ones go).
      const body = { ...data, ...(files.length || inPager ? { attachments } : {}) };
      return host.rest.rest.post(Routes.interactionCallback(i.id, i.token), {
        body: {
          type: inPager ? InteractionResponseType.UpdateMessage : InteractionResponseType.ChannelMessageWithSource,
          data: inPager ? body : { ...body, flags: ((data.flags as number) ?? 0) | MessageFlags.Ephemeral },
        },
        auth: false,
        ...(raw.length ? { files: raw } : {}),
      });
    };
    const paste = pasteId ? host.store.paste(pasteId) : null;
    const md = paste ? (paste.markdown ?? (await this.markdown(paste.sessionId, paste.sectionIds))) : null;
    if (!paste || !md) return void (await respond({ content: "-# That response is gone", allowed_mentions: { parse: [] } }));

    const { pages } = await this.render(paste.sessionId, md, 1_000);
    if (pages.length > MAX_PAGES) {
      return void (await respond({ content: "-# The full response", allowed_mentions: { parse: [] } }, [
        { name: "response.md", data: new TextEncoder().encode(md), contentType: "text/markdown" },
      ]));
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
    // Files the trimmed page no longer shows stay behind.
    const shown = JSON.stringify(components);
    const files = (pages[page]?.files ?? []).filter((f) => shown.includes(`attachment://${f.name}`));
    await respond({ flags: IS_COMPONENTS_V2, components, allowed_mentions: { parse: [] } }, files);
  }
}

/** A page's own uploads within what one paste may carry; a picture past that is named instead. */
function keepWithin(page: PreparedMessage): PreparedMessage {
  let components = page.components;
  const files = [...page.files];
  let total = files.reduce((n, f) => n + f.data.byteLength, 0);
  while (total > MAX_PASTE_BYTES && files.length) {
    const biggest = files.reduce((a, b) => (b.data.byteLength > a.data.byteLength ? b : a));
    files.splice(files.indexOf(biggest), 1);
    total -= biggest.data.byteLength;
    components = withoutAttachment(components, biggest.name, `-# ${biggest.name} is too big to paste here`);
  }
  return { components, files };
}

/**
 * The turn's own files after the response: links to those that didn't fit, then
 * the files. A standard message shows them as its attachments (videos play
 * there); one that needs Components V2 shows pictures and videos in a gallery.
 */
function withFiles(components: APIMessageTopLevelComponent[], extra: Carried): APIMessageTopLevelComponent[] {
  if (!extra.files.length && !extra.links.length) return components;
  const out: APIMessageTopLevelComponent[] = [...components, ...extra.links.map((l) => textDisplay(l))];
  const asFiles = extra.files.map((f): APIMessageTopLevelComponent => ({ type: ComponentType.File, file: { url: `attachment://${f.name}` } }));
  if (asPlain([...out, ...asFiles])) return [...out, ...asFiles];
  const media = extra.files.filter((f) => /^(image|video)\//.test(f.contentType ?? "") || MEDIA_EXT.test(f.name));
  if (media.length) {
    out.push({ type: ComponentType.MediaGallery, items: media.map((f) => ({ media: { url: `attachment://${f.name}` } })) });
  }
  for (const f of extra.files) if (!media.includes(f)) out.push({ type: ComponentType.File, file: { url: `attachment://${f.name}` } });
  return out;
}
