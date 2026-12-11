// `/workspace` (user, 2026-12-11): "opens up a tree that lets the user explore
// the cwd, and open files, displaying in Discord where possible, and offering
// downloads. They can use up/down arrow buttons to scroll through it."
//  - browse: an ephemeral panel: a breadcrumb, a select of the folder's page
//    (25 entries, folders first), ⬆/⬇ buttons that page, ◀ to the parent.
//    Picking a folder goes in; picking a file opens it in the same panel.
//    Each press updates the panel in place (UPDATE_MESSAGE).
//  - open: text and code as a fenced block, paged; pictures in a gallery;
//    anything else as a file. ⬇ always attaches the file, within the upload
//    limit Discord gives the interaction (10 MiB when it doesn't say). "Share
//    here" posts what's shown to the channel; nothing else is ever public.
//  - cd and branch (drive+): move the session, switch its repository's branch.
// A panel is a short custom_id (`tc:w:<nonce>:<action>`) and a cursor kept in
// memory; a cursor gone (a restart, 15 minutes) says the panel expired.
// What may be listed and read: workspace-files.ts.

import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import {
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  MessageFlags,
  Routes,
  type APIButtonComponent,
  type APIInteraction,
  type APIMessageComponentInteraction,
  type APIMessageTopLevelComponent,
} from "discord-api-types/v10";
import {
  decodeText,
  SNIFF_BYTES,
  sniffTextEncoding,
  VIEWER_MAX_BYTES,
  viewerLangHint,
  viewerLines,
} from "@teacode/protocol/file-viewer";
import { gitCreateBranch, gitStatus, gitSwitch } from "../../git/git.ts";
import { looksLikeMedia } from "../../server/web.ts";
import { resolveCwd } from "../../storage/paths.ts";
import type { Speaker } from "../access.ts";
import { buttonEmoji, glyph } from "../glyphs.ts";
import { svgToWebp } from "../raster.ts";
import { actionRow, gallery, textDisplay } from "../render/components.ts";
import { escapeText } from "../render/inline.ts";
import { IS_COMPONENTS_V2 } from "../render/markdown-v2.ts";
import { fence } from "../render/split.ts";
import { multipart, type UploadFile } from "../rest.ts";
import {
  checkDir,
  childPaths,
  listDir,
  readFileChecked,
  REFUSAL_TEXT,
  resolveIn,
  shownPath,
  workspaceOf,
  type DirEntry,
  type Workspace,
} from "../workspace-files.ts";
import { routedSession, type CommandHost, type Place } from "./host.ts";
import { str, type ParsedOptions, type Responder, type Where } from "./interaction.ts";

export const WORKSPACE_PREFIX = "tc:w:";
/** Interaction tokens last 15 minutes; a panel's cursor as long. */
const PANEL_TTL_MS = 15 * 60_000;
/** Entries per page: a select holds 25. */
export const PAGE_SIZE = 25;
/** Characters of code a page shows (one text display, with room for the header). */
const TEXT_PAGE_CHARS = 3_200;
/** Discord's upload limit when the interaction doesn't say (attachment_size_limit). */
export const DEFAULT_UPLOAD_LIMIT = 10 * 1024 * 1024;
const MAX_CURSORS = 500;
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export const EXPIRED = "-# This panel expired · run /workspace browse again";
export const TOO_LARGE = "-# Too large to send here";

interface Cursor {
  userId: string;
  sessionId: string;
  guest: boolean;
  /** The folder listed, and its page. */
  dir: string;
  page: number;
  /** The file open in the panel, and its page. */
  file?: { abs: string; page: number };
  uploadLimit: number;
  expires: number;
}

/** What a panel shows: its components and the files they name. */
interface View {
  components: APIMessageTopLevelComponent[];
  files: UploadFile[];
}

/** A file as the panel shows it. */
type Opened =
  | { kind: "text"; name: string; size: number; lang: string; pages: string[]; lines: number; truncated: boolean }
  | { kind: "image"; name: string; size: number; upload: UploadFile }
  /** `upload`: the file itself, when it's within the upload limit. */
  | { kind: "other"; name: string; size: number; upload?: UploadFile }
  | { kind: "refused"; text: string };

const uploadLimitOf = (i: APIInteraction): number => {
  const n = (i as { attachment_size_limit?: number }).attachment_size_limit;
  return typeof n === "number" && n > 0 ? n : DEFAULT_UPLOAD_LIMIT;
};

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Code lines in pages of at most TEXT_PAGE_CHARS (a longer line is cut into pieces). */
export function textPages(lines: string[]): string[] {
  const pages: string[] = [];
  let cur: string[] = [];
  let size = 0;
  const flush = () => {
    if (cur.length) pages.push(cur.join("\n"));
    cur = [];
    size = 0;
  };
  for (const line of lines) {
    const pieces = line.length <= TEXT_PAGE_CHARS ? [line] : (line.match(new RegExp(`[\\s\\S]{1,${TEXT_PAGE_CHARS}}`, "g")) ?? [line]);
    for (const piece of pieces) {
      if (size + piece.length + 1 > TEXT_PAGE_CHARS) flush();
      cur.push(piece);
      size += piece.length + 1;
    }
  }
  flush();
  return pages.length ? pages : [""];
}

export class WorkspaceCommands {
  private readonly cursors = new Map<string, Cursor>();

  constructor(private readonly host: CommandHost) {}

  handles(i: APIInteraction): boolean {
    return i.type === 3 && Boolean((i as APIMessageComponentInteraction).data?.custom_id?.startsWith(WORKSPACE_PREFIX));
  }

  // --- the command ------------------------------------------------------------

  async command(i: APIInteraction, where: Where, speaker: Speaker, r: Responder, p: ParsedOptions): Promise<void> {
    const place: Place = { channelId: where.channelId, guildId: where.guildId, isThread: where.isThread };
    const routed = await routedSession(this.host, place, speaker, where.user.id, false);
    if (!routed) return void (await r.note("-# No session here yet."));
    const sessionId = routed.sessionId;
    const guest = speaker.level !== "owner";
    switch (p.sub) {
      case "cd":
        return this.cd(sessionId, guest, str(p, "folder") ?? "", r);
      case "branch":
        return this.branch(sessionId, guest, str(p, "name") ?? "", r);
    }

    const ws = await this.workspace(sessionId, guest);
    if (typeof ws === "string") return void (await r.note(ws));
    const cursor: Cursor = {
      userId: where.user.id,
      sessionId,
      guest,
      dir: ws.root,
      page: 0,
      uploadLimit: uploadLimitOf(i),
      expires: Date.now() + PANEL_TTL_MS,
    };
    if (p.sub === "open") {
      const abs = resolveIn(ws, str(p, "path"));
      if (!abs) return void (await r.note(REFUSAL_TEXT.outside));
      const dirRefused = checkDir(ws, dirname(abs));
      cursor.dir = dirRefused ? ws.root : dirname(abs);
      cursor.file = { abs, page: 0 };
    } else {
      const abs = resolveIn(ws, str(p, "path"));
      if (!abs) return void (await r.note(REFUSAL_TEXT.outside));
      const refused = checkDir(ws, abs);
      if (refused) return void (await r.note(REFUSAL_TEXT[refused]));
      cursor.dir = abs;
    }
    const nonce = this.remember(cursor);
    const view = await this.view(nonce, cursor, ws);
    await r.reply({ flags: MessageFlags.Ephemeral | IS_COMPONENTS_V2, components: view.components, allowed_mentions: { parse: [] } }, view.files);
  }

  private async workspace(sessionId: string, guest: boolean): Promise<Workspace | string> {
    const meta = await this.host.engine.store.loadMeta(sessionId).catch(() => null);
    if (!meta) return "-# That session is gone.";
    if (meta.cwdPending) return "-# This session has no folder yet.";
    return workspaceOf(meta.cwd, guest, this.host.denyRoots);
  }

  private remember(cursor: Cursor): string {
    const now = Date.now();
    for (const [k, c] of this.cursors) if (c.expires < now || this.cursors.size > MAX_CURSORS) this.cursors.delete(k);
    const nonce = randomUUID().replace(/-/g, "").slice(0, 12);
    this.cursors.set(nonce, cursor);
    return nonce;
  }

  // --- cd and branch ----------------------------------------------------------------

  private async cd(sessionId: string, guest: boolean, input: string, r: Responder): Promise<void> {
    const meta = await this.host.engine.store.loadMeta(sessionId).catch(() => null);
    if (!meta) return void (await r.note("-# That session is gone."));
    let target: string;
    if (guest) {
      // A guest moves within the session's folder only.
      const ws = workspaceOf(meta.cwd, true, this.host.denyRoots);
      if (typeof ws === "string") return void (await r.note(ws));
      const abs = resolveIn(ws, input);
      if (!abs) return void (await r.note(REFUSAL_TEXT.outside));
      const refused = checkDir(ws, abs);
      if (refused) return void (await r.note(REFUSAL_TEXT[refused]));
      target = abs;
    } else {
      const expanded = input === "~" || input.startsWith("~/") || input.startsWith("~\\") ? join(homedir(), input.slice(1)) : input;
      target = isAbsolute(expanded) ? resolve(expanded) : resolve(resolveCwd(meta.cwdPending ? undefined : meta.cwd), expanded);
      const isDir = await stat(target)
        .then((s) => s.isDirectory())
        .catch(() => false);
      if (!isDir) return void (await r.note(`-# No folder at ${escapeText(input)}.`));
    }
    await this.host.engine.setSessionCwd(sessionId, target);
    const shown = guest ? basename(target) : showHome(target);
    await r.note(`-# Moved to ${escapeText(shown)}`);
  }

  private async branch(sessionId: string, guest: boolean, name: string, r: Responder): Promise<void> {
    const meta = await this.host.engine.store.loadMeta(sessionId).catch(() => null);
    if (!meta || meta.cwdPending) return void (await r.note("-# This session has no folder yet."));
    // A guest's session must have a project folder, as for browsing.
    if (guest) {
      const ws = workspaceOf(meta.cwd, true, this.host.denyRoots);
      if (typeof ws === "string") return void (await r.note(ws));
    }
    const cwd = resolveCwd(meta.cwd);
    const status = await gitStatus(meta.cwd ?? null, cwd);
    if (!status.isRepo) return void (await r.note("-# The session's folder isn't a git repository."));
    if (status.branch === name) return void (await r.note(`-# Already on ${escapeText(name)}`));
    const exists = status.branches?.some((b) => b.name === name);
    if (exists) await gitSwitch(cwd, name);
    else await gitCreateBranch(cwd, name);
    await r.note(exists ? `-# Switched to ${escapeText(name)}` : `-# Made and switched to ${escapeText(name)}`);
  }

  // --- autocomplete -------------------------------------------------------------------

  /** Choices for the workspace's own sources (empty when there's no session or folder). */
  async choices(
    source: "workspace-file" | "workspace-folder" | "cwd" | "branch",
    query: string,
    ctx: { sessionId: string | null; isOwner: boolean },
  ): Promise<string[]> {
    if (!ctx.sessionId) return [];
    const meta = await this.host.engine.store.loadMeta(ctx.sessionId).catch(() => null);
    if (!meta || meta.cwdPending) return [];
    if (source === "branch") {
      const status = await gitStatus(meta.cwd ?? null, resolveCwd(meta.cwd));
      const q = query.trim().toLowerCase();
      return (status.branches ?? []).map((b) => b.name).filter((n) => n.toLowerCase().includes(q));
    }
    const ws = workspaceOf(meta.cwd, !ctx.isOwner, this.host.denyRoots);
    if (typeof ws === "string") return [];
    return childPaths(ws, query, source === "workspace-file" ? "file" : "dir");
  }

  // --- the panel ----------------------------------------------------------------------

  async press(i: APIMessageComponentInteraction): Promise<void> {
    const [nonce = "", action = ""] = i.data.custom_id.slice(WORKSPACE_PREFIX.length).split(":");
    const cursor = this.cursors.get(nonce);
    const user = i.member?.user ?? i.user;
    const update = (view: View) => this.respond(i, InteractionResponseType.UpdateMessage, view);
    const expired = () => update({ components: [textDisplay(EXPIRED)], files: [] });
    if (!cursor || cursor.expires < Date.now() || !user || user.id !== cursor.userId) return void (await expired());
    // Access is what it is now, not what it was when the panel opened.
    const level = this.host.access.levelIn(user.id, cursor.sessionId, { guildId: i.guild_id ?? null, roles: i.member?.roles ?? [] });
    if (!level || level === "view" || (level !== "owner") !== cursor.guest) return void (await expired());
    cursor.expires = Date.now() + PANEL_TTL_MS;
    cursor.uploadLimit = uploadLimitOf(i);
    const ws = await this.workspace(cursor.sessionId, cursor.guest);
    if (typeof ws === "string") return void (await update({ components: [textDisplay(ws)], files: [] }));

    switch (action) {
      case "sel": {
        const value = (i.data as { values?: string[] }).values?.[0] ?? "";
        const entries = await listDir(ws, cursor.dir);
        const entry = value.startsWith("#") ? entries[Number(value.slice(1))] : entries.find((e) => e.name === value);
        if (!entry) break;
        const abs = join(cursor.dir, entry.name);
        if (entry.dir) {
          cursor.dir = abs;
          cursor.page = 0;
        } else cursor.file = { abs, page: 0 };
        break;
      }
      case "back":
        if (cursor.file) cursor.file = undefined;
        else if (cursor.dir !== ws.root) {
          const child = basename(cursor.dir);
          cursor.dir = dirname(cursor.dir);
          // Back on the page that holds the folder just left.
          const at = (await listDir(ws, cursor.dir)).findIndex((e) => e.name === child);
          cursor.page = at >= 0 ? Math.floor(at / PAGE_SIZE) : 0;
        }
        break;
      case "up":
      case "down": {
        const step = action === "up" ? -1 : 1;
        if (cursor.file) cursor.file.page = Math.max(0, cursor.file.page + step);
        else cursor.page = Math.max(0, cursor.page + step);
        break;
      }
      case "dl":
        return this.download(i, cursor, ws);
      case "share":
        return this.share(i, cursor, ws, user.id);
    }
    await update(await this.view(nonce, cursor, ws));
  }

  private respond(i: APIMessageComponentInteraction, type: InteractionResponseType, view: View, flags = IS_COMPONENTS_V2): Promise<unknown> {
    const { attachments, raw } = multipart(view.files);
    return this.host.rest.rest.post(Routes.interactionCallback(i.id, i.token), {
      auth: false,
      body: {
        type,
        // An update replaces the panel's files with its own (none: the old ones go).
        data: { flags, components: view.components, allowed_mentions: { parse: [] }, attachments },
      },
      ...(raw.length ? { files: raw } : {}),
    });
  }

  /** The panel for a cursor: its folder's page, or the file open in it. */
  private async view(nonce: string, cursor: Cursor, ws: Workspace): Promise<View> {
    if (cursor.file) return this.fileView(nonce, cursor, ws);
    const refused = checkDir(ws, cursor.dir);
    if (refused) {
      cursor.dir = ws.root;
      cursor.page = 0;
    }
    const emoji = this.host.emoji();
    const entries = await listDir(ws, cursor.dir);
    const pages = Math.max(1, Math.ceil(entries.length / PAGE_SIZE));
    cursor.page = Math.min(cursor.page, pages - 1);
    const from = cursor.page * PAGE_SIZE;
    const shown = entries.slice(from, from + PAGE_SIZE);
    const count =
      entries.length === 0
        ? "Empty folder"
        : entries.length <= PAGE_SIZE
          ? `${entries.length} ${entries.length === 1 ? "item" : "items"}`
          : `${from + 1}–${from + shown.length} of ${entries.length}`;
    const components: APIMessageTopLevelComponent[] = [textDisplay(`${glyph(emoji, "folder")} ${this.crumbs(ws, cursor.dir)}\n-# ${count}`)];
    if (shown.length) {
      components.push({
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.StringSelect,
            custom_id: `${WORKSPACE_PREFIX}${nonce}:sel`,
            placeholder: "Open a folder or file",
            options: shown.map((e: DirEntry, k) => ({
              label: clip(e.name + (e.dir ? "/" : "")),
              value: e.name.length <= 100 && !e.name.startsWith("#") ? e.name : `#${from + k}`,
              ...(buttonEmoji(emoji, e.dir ? "folder" : "file") ? { emoji: buttonEmoji(emoji, e.dir ? "folder" : "file")! } : {}),
            })),
          },
        ],
      });
    }
    components.push(
      actionRow([
        this.button(nonce, "back", cursor.dir === ws.root),
        this.button(nonce, "up", cursor.page === 0),
        this.button(nonce, "down", cursor.page >= pages - 1),
      ]),
    );
    return { components, files: [] };
  }

  private button(nonce: string, action: "back" | "up" | "down" | "dl", disabled = false): APIButtonComponent {
    const key = action === "dl" ? "download" : action;
    return {
      type: ComponentType.Button,
      style: ButtonStyle.Secondary,
      custom_id: `${WORKSPACE_PREFIX}${nonce}:${action}`,
      emoji: buttonEmoji(this.host.emoji(), key) ?? { name: "▫️" },
      ...(disabled ? { disabled: true } : {}),
    };
  }

  /** `📁 **proj** / src / lib`: the workspace's own name, then the path inside it. */
  private crumbs(ws: Workspace, abs: string): string {
    const rel = shownPath(ws, abs);
    const root = basename(ws.root) || ws.root;
    return [`**${escapeText(root)}**`, ...(rel ? rel.split("/").map(escapeText) : [])].join(" / ");
  }

  /** A file as the panel shows it (read afresh each time, by the workspace's rules). */
  private async open(ws: Workspace, abs: string, uploadLimit: number): Promise<Opened> {
    const ext = extname(abs).toLowerCase();
    const imageType = IMAGE_TYPES[ext];
    const read = await readFileChecked(ws, abs, Math.max(VIEWER_MAX_BYTES, uploadLimit));
    if (typeof read === "string") return { kind: "refused", text: REFUSAL_TEXT[read] };
    const head = read.bytes.subarray(0, SNIFF_BYTES);
    if (imageType && read.size <= uploadLimit && looksLikeMedia(ext, head)) {
      return { kind: "image", name: read.name, size: read.size, upload: { name: safeName(read.name), data: read.bytes, contentType: imageType } };
    }
    const encoding = sniffTextEncoding(head);
    if (encoding === "binary" || imageType) {
      const upload = read.size <= uploadLimit ? { name: safeName(read.name), data: read.bytes } : undefined;
      return { kind: "other", name: read.name, size: read.size, ...(upload ? { upload } : {}) };
    }
    const text = decodeText(read.bytes.subarray(0, VIEWER_MAX_BYTES), encoding);
    if (ext === ".svg" && looksLikeMedia(".svg", head)) {
      const webp = await svgToWebp(text).catch(() => null);
      if (webp) {
        const stem = safeName(read.name).replace(/\.svg$/i, "");
        return { kind: "image", name: read.name, size: read.size, upload: { name: `${stem}.webp`, data: webp, contentType: "image/webp" } };
      }
    }
    const { lines, truncated } = viewerLines(text, { cut: read.size > VIEWER_MAX_BYTES });
    return { kind: "text", name: read.name, size: read.size, lang: viewerLangHint(abs), pages: textPages(lines), lines: lines.length, truncated };
  }

  private async fileView(nonce: string, cursor: Cursor, ws: Workspace): Promise<View> {
    const file = cursor.file!;
    const opened = await this.open(ws, file.abs, cursor.uploadLimit);
    const emoji = this.host.emoji();
    const head = `${glyph(emoji, "file")} ${this.crumbs(ws, file.abs)}`;
    const body = this.body(opened, file.page);
    file.page = body.page;
    const nav = [this.button(nonce, "back")];
    if (opened.kind === "text" && opened.pages.length > 1) {
      nav.push(this.button(nonce, "up", body.page === 0), this.button(nonce, "down", body.page >= opened.pages.length - 1));
    }
    if (opened.kind !== "refused") {
      nav.push(this.button(nonce, "dl"), {
        type: ComponentType.Button,
        style: ButtonStyle.Secondary,
        label: "Share here",
        custom_id: `${WORKSPACE_PREFIX}${nonce}:share`,
      });
    }
    return { components: [textDisplay(`${head}\n${body.meta}`), ...body.components, actionRow(nav)], files: body.files };
  }

  /** What a file shows: a page of its text, its picture, or the file itself; and a `-#` line about it. */
  private body(opened: Opened, page: number): View & { meta: string; page: number } {
    switch (opened.kind) {
      case "refused":
        return { meta: opened.text, components: [], files: [], page: 0 };
      case "image":
        return {
          meta: `-# ${formatBytes(opened.size)}`,
          components: [gallery([{ url: `attachment://${opened.upload.name}` }])],
          files: [opened.upload],
          page: 0,
        };
      case "other":
        return {
          meta: `-# ${formatBytes(opened.size)}`,
          components: [opened.upload ? { type: ComponentType.File, file: { url: `attachment://${opened.upload.name}` } } : textDisplay(TOO_LARGE)],
          files: opened.upload ? [opened.upload] : [],
          page: 0,
        };
      case "text": {
        const p = Math.min(page, opened.pages.length - 1);
        const where =
          opened.pages.length > 1 ? `page ${p + 1} of ${opened.pages.length}` : `${opened.lines} ${opened.lines === 1 ? "line" : "lines"}`;
        const more = opened.truncated ? " · shows the start" : "";
        return {
          meta: `-# ${formatBytes(opened.size)} · ${where}${more}`,
          components: [textDisplay(fence(opened.lang, opened.pages[p] ?? ""))],
          files: [],
          page: p,
        };
      }
    }
  }

  /** ⬇: the file itself, just for whoever pressed, within the upload limit. */
  private async download(i: APIMessageComponentInteraction, cursor: Cursor, ws: Workspace): Promise<void> {
    const abs = cursor.file?.abs;
    const reply = (view: View) => this.respond(i, InteractionResponseType.ChannelMessageWithSource, view, IS_COMPONENTS_V2 | MessageFlags.Ephemeral);
    if (!abs) return void (await reply({ components: [textDisplay("-# Open a file first")], files: [] }));
    const read = await readFileChecked(ws, abs, cursor.uploadLimit + 1);
    if (typeof read === "string") return void (await reply({ components: [textDisplay(REFUSAL_TEXT[read])], files: [] }));
    if (read.size > cursor.uploadLimit) return void (await reply({ components: [textDisplay(TOO_LARGE)], files: [] }));
    const name = safeName(read.name);
    await reply({
      components: [{ type: ComponentType.File, file: { url: `attachment://${name}` } }],
      files: [{ name, data: read.bytes }],
    });
  }

  /** Share here: what the panel shows, posted to the channel (the one public thing /workspace does). */
  private async share(i: APIMessageComponentInteraction, cursor: Cursor, ws: Workspace, userId: string): Promise<void> {
    const abs = cursor.file?.abs;
    if (!abs) return;
    const opened = await this.open(ws, abs, cursor.uploadLimit);
    if (opened.kind === "refused") {
      return void (await this.respond(i, InteractionResponseType.ChannelMessageWithSource, { components: [textDisplay(opened.text)], files: [] }, IS_COMPONENTS_V2 | MessageFlags.Ephemeral));
    }
    const body = this.body(opened, cursor.file!.page);
    const by = textDisplay(`-# shared by <@${userId}> · ${escapeText(shownPath(ws, abs))}`);
    await this.respond(i, InteractionResponseType.ChannelMessageWithSource, { components: [by, ...body.components], files: body.files });
  }
}

function clip(s: string): string {
  return s.length <= 100 ? s : `${s.slice(0, 99)}…`;
}

/** A name Discord's `attachment://` takes. */
function safeName(name: string): string {
  const ext = extname(name).replace(/[^\w.]/g, "");
  const stem = basename(name, extname(name)).replace(/[^\w.-]+/g, "_").slice(0, 60) || "file";
  return `${stem}${ext}`;
}

function showHome(abs: string): string {
  const home = homedir();
  return abs === home ? "~" : abs.startsWith(home) ? `~${abs.slice(home.length)}` : abs;
}
