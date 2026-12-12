// A finished turn's reply, posted to Discord: its sections rendered as Components V2,
// local pictures and rasterized SVGs uploaded, sent as a reply to the message that
// asked (the one notifying message), and a Details button when the turn ran tools.

import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { ComponentType, type APIMessageTopLevelComponent, type RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import { componentChars, componentCost, LIMITS, textDisplay } from "./render/components.ts";
import {
  IS_COMPONENTS_V2,
  SUPPRESS_NOTIFICATIONS,
  renderMarkdown,
  renderNote,
  detailsButton,
  type RenderedMessage,
  type RenderOptions,
  type RenderResult,
} from "./render/markdown-v2.ts";
import { fence } from "./render/split.ts";
import { svgToWebp } from "./raster.ts";
import { mermaidToWebp } from "./mermaid.ts";
import type { DiscordRest, UploadFile } from "./rest.ts";
import { looksLikeMedia } from "../server/web.ts";
import { getDefaultStoragePaths, resolveCwd } from "../storage/paths.ts";
import { pathInRoots } from "../sandbox/limits.ts";
import { snapshotFileInRoots } from "../sandbox/safe-read.ts";

/** Pictures an answer may upload (Discord's own per-file cap is higher; replies stay light). */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
/** Longest error a failed turn's note shows. */
const MAX_ERROR_CHARS = 300;

/** custom_id of a turn's Details button: `tc:d:<sessionId>:<turnId>` (Discord allows 100 characters). */
export function detailsCustomId(sessionId: string, turnId: string): string | undefined {
  const id = `tc:d:${sessionId}:${turnId}`;
  return id.length <= 100 ? id : undefined;
}

export function parseDetailsCustomId(customId: string): { sessionId: string; turnId: string } | null {
  const m = /^tc:d:([^:]+):([^:]+)$/.exec(customId);
  return m ? { sessionId: m[1]!, turnId: m[2]! } : null;
}

export interface AnswerTarget {
  channelId: string;
  /** The message that asked; the answer replies to it (and pings its author). */
  replyTo?: string;
  /** Don't ping the replied-to author (someone else asked: "Reply" on their message). */
  noReplyPing?: boolean;
  /** A `-#` line the answer starts with (a personal session's first answer, who asked). */
  lead?: string;
  /** Users `lead` may ping. */
  pingUsers?: string[];
}

export interface TurnSummary {
  sessionId: string;
  turnId: string;
  durationMs: number;
  toolCalls: number;
  error?: string;
}

/**
 * Local pictures an answer may upload: an image by extension and by its first
 * bytes, a plain file (no symlink), not too big, and not in the daemon's own home.
 * The agent linked it in its answer, so the owner's transcript shows it anyway.
 */
export function uploadableImage(
  path: string,
  cwd: string | undefined,
  denyRoots: string[],
  allowRoots?: readonly string[],
  /** Where a sandboxed session's pictures are copied before upload (default: teacode's temp root, which no sandbox writes). */
  snapshotRoot?: string,
): string | null {
  const ext = extname(path).toLowerCase();
  if (!IMAGE_TYPES[ext]) return null;
  let abs: string;
  if (path === "~" || path.startsWith("~/")) abs = resolve(homedir(), path.slice(2));
  else if (isAbsolute(path)) abs = resolve(path);
  else abs = resolve(resolveCwd(cwd), path);
  if (denyRoots.some((root) => isInside(abs, root))) return null;
  // A sandboxed session's pictures: only from its own folders, read from a
  // handle checked after it was opened, and uploaded from a snapshot of those
  // bytes (sandbox/safe-read.ts): no link swapped in before the upload reads it.
  if (allowRoots) {
    if (!pathInRoots(abs, allowRoots)) return null;
    try {
      const snap = snapshotFileInRoots(abs, allowRoots, join(snapshotRoot ?? getDefaultStoragePaths().tmpRoot, "pinned-uploads"), {
        maxBytes: MAX_IMAGE_BYTES,
      });
      return looksLikeMedia(ext, new Uint8Array(snap.bytes.subarray(0, 16))) ? snap.snapshotPath : null;
    } catch {
      return null;
    }
  }
  try {
    if (lstatSync(abs).isSymbolicLink()) return null;
    const fd = openSync(abs, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_IMAGE_BYTES) return null;
      const head = new Uint8Array(16);
      readSync(fd, head, 0, 16, 0);
      return looksLikeMedia(ext, head) ? abs : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function isInside(path: string, root: string): boolean {
  const rel = relative(resolve(root), path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Render with the local pictures that may go up: one pass to learn which the
 * markdown names, then the real one with those that pass `uploadableImage`.
 */
export function renderAnswer(
  markdown: string,
  opts: { cwd?: string; denyRoots: string[]; allowRoots?: readonly string[]; emoji?: (key: string) => string | undefined },
  renderOpts: RenderOptions = {},
): RenderResult & { files: Map<string, string> } {
  const named = new Set<string>();
  renderMarkdown(markdown, {
    localImage: (p) => {
      named.add(p);
      return undefined;
    },
  });
  const approved = new Map<string, { name: string; abs: string }>();
  const used = new Set<string>();
  for (const p of named) {
    const abs = uploadableImage(p, opts.cwd, opts.denyRoots, opts.allowRoots);
    if (!abs) continue;
    const ext = extname(abs).toLowerCase();
    const stem = basename(abs, extname(abs)).replace(/[^\w.-]+/g, "_").slice(0, 60) || "image";
    let name = `${stem}${ext}`;
    for (let i = 2; used.has(name); i++) name = `${stem}-${i}${ext}`;
    used.add(name);
    approved.set(p, { name, abs });
  }
  const result = renderMarkdown(markdown, {
    ...(opts.emoji ? { emoji: opts.emoji } : {}),
    localImage: (p) => {
      const a = approved.get(p);
      return a ? { name: a.name } : undefined;
    },
  }, renderOpts);
  return { ...result, files: new Map([...approved.values()].map((a) => [a.name, a.abs])) };
}

/** A rendered message ready to send: its components and the files they name. */
export interface PreparedMessage {
  components: APIMessageTopLevelComponent[];
  files: UploadFile[];
}

const rasterError = (kind: string, log: (msg: string) => void) => (err: unknown) => {
  log(`discord: ${kind} raster failed: ${err instanceof Error ? err.message : String(err)}`);
  return null;
};

/**
 * Files a rendered message uploads: its approved local pictures, and its SVGs
 * and mermaid diagrams rasterized to WebP (a gallery item, which Discord's
 * viewer offers to download). A job that can't be done shows its source instead.
 */
async function filesFor(
  m: RenderedMessage,
  localFiles: Map<string, string>,
  log: (msg: string) => void,
): Promise<PreparedMessage> {
  let components = m.components;
  const files: UploadFile[] = [];
  for (const a of m.attachments) {
    const abs = localFiles.get(a.name);
    const data = abs ? await readFile(abs).catch(() => null) : null;
    if (data) files.push({ name: a.name, data: new Uint8Array(data), contentType: IMAGE_TYPES[extname(a.name).toLowerCase()] });
    else components = withoutAttachment(components, a.name, "");
  }
  for (const job of m.rasterJobs) {
    const data =
      job.kind === "svg"
        ? await svgToWebp(job.source).catch(rasterError("svg", log))
        : await mermaidToWebp(job.source).catch(rasterError("mermaid", log));
    if (data) files.push({ name: job.name, data, contentType: "image/webp" });
    else components = withoutAttachment(components, job.name, job.kind === "svg" ? job.fallback : fence("mermaid", job.source));
  }
  return { components, files };
}

/**
 * Every message of a render (renderAnswer's) with its uploads: what answers,
 * /paste and View Response all send. The overflow's response.md is the caller's.
 */
export async function prepareRendered(
  rendered: RenderResult & { files: Map<string, string> },
  log: (msg: string) => void,
): Promise<PreparedMessage[]> {
  const out: PreparedMessage[] = [];
  for (const m of rendered.messages) out.push(await filesFor(m, rendered.files, log));
  return out;
}

/** Drop `attachment://<name>` from galleries and thumbnails; a gallery left empty becomes `fallback` text. */
export function withoutAttachment(
  components: APIMessageTopLevelComponent[],
  name: string,
  fallback: string,
): APIMessageTopLevelComponent[] {
  const url = `attachment://${name}`;
  const others = components.reduce((n, c) => n + componentChars(c), 0);
  const room = Math.max(0, LIMITS.text - others - 1);
  const out: APIMessageTopLevelComponent[] = [];
  for (const c of components) {
    if (c.type === ComponentType.MediaGallery && c.items.some((i) => i.media.url === url)) {
      const items = c.items.filter((i) => i.media.url !== url);
      if (items.length > 0) out.push({ ...c, items });
      else if (fallback && room > 0) out.push(textDisplay(clipFence(fallback, room)));
      continue;
    }
    if (c.type === ComponentType.Section && c.accessory.type === ComponentType.Thumbnail && c.accessory.media.url === url) {
      out.push(...c.components);
      continue;
    }
    out.push(c);
  }
  return out;
}

function clipFence(text: string, room: number): string {
  if (text.length <= room) return text;
  const m = /^```(\w*)\n([\s\S]*?)\n?```$/.exec(text.trim());
  if (!m) return `${text.slice(0, Math.max(0, room - 1))}…`;
  const lang = m[1] ?? "";
  const budget = Math.max(0, room - lang.length - 10);
  return fence(lang, `${m[2]!.slice(0, budget)}\n…`);
}

/** Adds the footer to the last message when it fits there; otherwise it goes on its own. */
function fitsFooter(components: APIMessageTopLevelComponent[], footer: APIMessageTopLevelComponent): boolean {
  const cost = components.reduce((n, c) => n + componentCost(c), 0) + componentCost(footer);
  const chars = components.reduce((n, c) => n + componentChars(c), 0) + componentChars(footer);
  return cost <= LIMITS.components && chars <= LIMITS.text;
}

/**
 * A turn that used tools ends with its Details button (how long it took and
 * what ran are in there); one that didn't ends with the answer. Puts it on
 * the last message when it fits there; `separate`: it goes in one of its own.
 */
export function placeDetailsFooter(
  messages: { components: APIMessageTopLevelComponent[] }[],
  turn: TurnSummary,
  emoji?: (key: string) => string | undefined,
): { footer: APIMessageTopLevelComponent | null; separate: boolean } {
  const detailsId = turn.toolCalls > 0 ? detailsCustomId(turn.sessionId, turn.turnId) : undefined;
  if (!detailsId) return { footer: null, separate: false };
  const footer: APIMessageTopLevelComponent = { type: ComponentType.ActionRow, components: [detailsButton(detailsId, emoji)] };
  const last = messages[messages.length - 1];
  if (last && fitsFooter(last.components, footer)) {
    last.components = [...last.components, footer];
    return { footer, separate: false };
  }
  return { footer, separate: true };
}

/** Post a turn's answer. Returns the ids of the messages sent, in order. */
export async function postAnswer(opts: {
  rest: DiscordRest;
  target: AnswerTarget;
  markdown: string;
  turn: TurnSummary;
  cwd?: string;
  denyRoots: string[];
  /** A sandboxed session's folders: its pictures upload only from there. */
  allowRoots?: readonly string[];
  log: (msg: string) => void;
  /** Synced application emoji by key (`details`, `check`); undefined: unicode. */
  emoji?: (key: string) => string | undefined;
}): Promise<string[]> {
  const { rest, target, turn } = opts;
  const rendered = renderAnswer(opts.markdown, { cwd: opts.cwd, denyRoots: opts.denyRoots, allowRoots: opts.allowRoots, emoji: opts.emoji });
  const prepared = await prepareRendered(rendered, opts.log);
  const last = prepared[prepared.length - 1];
  if (rendered.overflow && last) {
    last.files.push({ name: "response.md", data: new TextEncoder().encode(rendered.overflow.markdown), contentType: "text/markdown" });
  }

  const opening = prepared[0];
  if (target.lead && opening) {
    const lead = textDisplay(target.lead);
    if (fitsFooter(opening.components, lead)) opening.components = [lead, ...opening.components];
  }

  const { footer, separate: separateFooter } = placeDetailsFooter(prepared, turn, opts.emoji);

  const ids: string[] = [];
  for (const m of prepared) {
    if (m.components.length === 0 && m.files.length === 0) continue;
    // Only the first message notifies (a reply that pings the prompter); the rest of it is silent.
    const first = ids.length === 0;
    const body: RESTPostAPIChannelMessageJSONBody = {
      flags: first ? IS_COMPONENTS_V2 : IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS,
      components: m.components,
      allowed_mentions: {
        parse: [],
        replied_user: first && !target.noReplyPing,
        ...(first && target.pingUsers?.length ? { users: target.pingUsers } : {}),
      },
      ...(first && target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}),
    };
    const sent = await rest.send(target.channelId, body, m.files);
    ids.push(sent.id);
  }
  if (separateFooter && footer) {
    const sent = await rest.send(target.channelId, {
      flags: IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS,
      components: [footer],
      allowed_mentions: { parse: [] },
    });
    ids.push(sent.id);
  }
  return ids;
}

/** A failed turn that said nothing: a short silent note. */
export async function postErrorNote(rest: DiscordRest, target: AnswerTarget, error: string, warning = "⚠️"): Promise<string> {
  const sent = await rest.send(target.channelId, {
    flags: IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS,
    components: [errorNote(error, warning)],
    allowed_mentions: { parse: [] },
    ...(target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}),
  });
  return sent.id;
}

/** The note a failed turn that said nothing posts. */
export function errorNote(error: string, warning = "⚠️"): APIMessageTopLevelComponent {
  const short = error.replace(/\s+/g, " ").trim();
  const text = short.length > MAX_ERROR_CHARS ? `${short.slice(0, MAX_ERROR_CHARS - 1)}…` : short;
  return renderNote(`${warning} ${text || "The turn failed."}`);
}
