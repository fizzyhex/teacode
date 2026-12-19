// A finished turn's reply, posted to Discord: its sections rendered as Components V2
// (sent as standard messages when they don't need V2: render/plain.ts), local
// pictures and rasterized SVGs uploaded, sent as a reply to the message that
// asked (the one notifying message), and a Details button when the turn ran tools.

import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { ComponentType, type APIMessageTopLevelComponent, type RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import { collapsible, componentChars, componentCost, LIMITS, textDisplay } from "./render/components.ts";
import {
  SUPPRESS_NOTIFICATIONS,
  isLinkedMedia,
  renderMarkdown,
  renderNote,
  detailsButton,
  type RenderedMessage,
  type RenderOptions,
  type RenderResult,
} from "./render/markdown-v2.ts";
import type { LocalEmbed } from "./render/context.ts";
import { messageBody } from "./render/plain.ts";
import { fence } from "./render/split.ts";
import { svgToWebp } from "./raster.ts";
import { mermaidToWebp } from "./mermaid.ts";
import { channelOutlet, type Outlet } from "./outlet.ts";
import type { DiscordRest, UploadFile } from "./rest.ts";
import { looksLikeMedia } from "../server/web.ts";
import { getDefaultStoragePaths, resolveCwd } from "../storage/paths.ts";
import { pathInRoots } from "../sandbox/limits.ts";
import { snapshotFileInRoots } from "../sandbox/safe-read.ts";
import { hostPath, type ShellDirs } from "../sandbox/agent-paths.ts";

/** Pictures an answer may upload (Discord's own per-file cap is higher; replies stay light). */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
/** Other files an answer may attach (audio, video, documents): Discord's default upload limit for bots. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** A local .svg read to rasterize. */
const MAX_SVG_BYTES = 2 * 1024 * 1024;
/** Files one Discord message may carry. */
const MAX_FILES_PER_MESSAGE = 10;
/** Messages one answer takes at most before the rest goes in response.md (the renderer's default). */
const DEFAULT_MAX_MESSAGES = 3;
/** Longest error a failed turn's note shows. */
const MAX_ERROR_CHARS = 300;
/** The label of the Collapsible that holds a turn's earlier replies above its answer. */
export const EARLIER_LABEL = "Earlier in this turn";
/** How the renderer ends a message cut short (markdown-v2.ts), and what the earlier replies' one says instead. */
const CONTINUED_NOTE = "-# Continued in response.md";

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
  /** The turn viewed sites: they're listed in Details, so its button shows even without tool calls of its own. */
  viewed?: boolean;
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
  const r = uploadableFile(path, cwd, denyRoots, allowRoots, snapshotRoot, MAX_IMAGE_BYTES, (head) => looksLikeMedia(ext, head));
  return r && "abs" in r ? r.abs : null;
}

/**
 * A local file an answer may attach, by the same rules as its pictures: a plain
 * file (no symlink), not in the daemon's own home, a sandboxed session's only
 * from its own folders (and uploaded from a snapshot). `tooBig`: over `maxBytes`.
 */
export function uploadableFile(
  path: string,
  cwd: string | undefined,
  denyRoots: readonly string[],
  allowRoots: readonly string[] | undefined,
  snapshotRoot: string | undefined,
  maxBytes: number,
  /** The file's first bytes pass (pictures: they are what the extension says). */
  check?: (head: Uint8Array) => boolean,
): { abs: string } | { tooBig: true } | null {
  let abs: string;
  if (path === "~" || path.startsWith("~/")) abs = resolve(homedir(), path.slice(2));
  else if (isAbsolute(path)) abs = resolve(path);
  else abs = resolve(resolveCwd(cwd), path);
  if (denyRoots.some((root) => isInside(abs, root))) return null;
  // A sandboxed session's files: only from its own folders, read from a
  // handle checked after it was opened, and uploaded from a snapshot of those
  // bytes (sandbox/safe-read.ts): no link swapped in before the upload reads it.
  if (allowRoots) {
    if (!pathInRoots(abs, allowRoots)) return null;
    try {
      const snap = snapshotFileInRoots(abs, allowRoots, join(snapshotRoot ?? getDefaultStoragePaths().tmpRoot, "pinned-uploads"), { maxBytes });
      return !check || check(new Uint8Array(snap.bytes.subarray(0, 16))) ? { abs: snap.snapshotPath } : null;
    } catch (err) {
      return err instanceof Error && /is too big$/.test(err.message) ? { tooBig: true } : null;
    }
  }
  try {
    if (lstatSync(abs).isSymbolicLink()) return null;
    const fd = openSync(abs, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return null;
      if (st.size > maxBytes) return { tooBig: true };
      if (!check) return { abs };
      const head = new Uint8Array(16);
      readSync(fd, head, 0, 16, 0);
      return check(head) ? { abs } : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** A linked path that resolves inside the session's folder (none set: nothing is). */
function inCwd(path: string, cwd: string | undefined): boolean {
  if (!cwd || path === "~" || path.startsWith("~/")) return false;
  const root = resolveCwd(cwd);
  return isInside(isAbsolute(path) ? resolve(path) : resolve(root, path), root);
}

function isInside(path: string, root: string): boolean {
  const rel = relative(resolve(root), path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Render with the local files that may go up: one pass to learn which the
 * markdown embeds (image syntax), then the real one with those that pass the
 * rules (`uploadableFile`). Pictures show in galleries, a .svg is rasterized
 * like an inline one, anything else (audio, video, documents) is attached.
 */
export function renderAnswer(
  markdown: string,
  opts: {
    cwd?: string;
    denyRoots: string[];
    allowRoots?: readonly string[];
    /** A sandboxed session's shell folders: where its `~` and `/tmp` really are. */
    shellDirs?: ShellDirs;
    emoji?: (key: string) => string | undefined;
    /** File names already used in the message this render may join (taken here too). */
    taken?: Set<string>;
  },
  renderOpts: RenderOptions = {},
): RenderResult & { files: Map<string, string> } {
  const named = new Set<string>();
  const linked = new Set<string>();
  renderMarkdown(markdown, {
    localImage: (p) => {
      named.add(p);
      return undefined;
    },
    linkedFile: (p) => {
      linked.add(p);
      return undefined;
    },
  });
  const embeds = new Map<string, LocalEmbed>();
  const files = new Map<string, string>();
  const used = opts.taken ?? new Set<string>();
  const nameFor = (abs: string, ext: string): string => {
    const stem = basename(abs, extname(abs)).replace(/[^\w.-]+/g, "_").slice(0, 60) || "file";
    let name = `${stem}${ext}`;
    for (let i = 2; used.has(name); i++) name = `${stem}-${i}${ext}`;
    used.add(name);
    return name;
  };
  // The paths as the agent's shell sees them (sandbox ~, Git Bash /tmp and /c/): read from where they are.
  const at = (p: string) => hostPath(p, opts.shellDirs);
  for (const p of named) {
    const ext = extname(p).toLowerCase();
    if (!ext) continue;
    if (IMAGE_TYPES[ext]) {
      const abs = uploadableImage(at(p), opts.cwd, opts.denyRoots, opts.allowRoots);
      if (!abs) continue;
      const name = nameFor(abs, extname(abs).toLowerCase());
      files.set(name, abs);
      embeds.set(p, { name });
      continue;
    }
    const svg = ext === ".svg";
    const r = uploadableFile(at(p), opts.cwd, opts.denyRoots, opts.allowRoots, undefined, svg ? MAX_SVG_BYTES : MAX_FILE_BYTES);
    if (!r) continue;
    if ("tooBig" in r) {
      embeds.set(p, { name: basename(p), kind: "too-big" });
      continue;
    }
    if (svg) {
      let source: string;
      try {
        source = readFileSync(r.abs, "utf8");
      } catch {
        continue;
      }
      const name = nameFor(r.abs, ".webp");
      const fallbackName = nameFor(r.abs, ".svg");
      files.set(fallbackName, r.abs);
      embeds.set(p, { name, kind: "svg", source, fallbackName });
      continue;
    }
    const name = nameFor(r.abs, extname(r.abs).toLowerCase() || ext);
    files.set(name, r.abs);
    embeds.set(p, { name, kind: "file" });
  }
  // Linked files: audio and video wherever an embedded file may come from; anything
  // else only from inside the session's folder (a link there is the agent handing
  // the file over: it goes up, so "here it is" is never just a path). Both by the
  // same rules as an embedded file.
  const links = new Map<string, Extract<LocalEmbed, { kind: "file" | "too-big" }>>();
  for (const p of linked) {
    if (!isLinkedMedia(p) && !inCwd(at(p), opts.cwd)) continue;
    const known = embeds.get(p);
    if (known?.kind === "file" || known?.kind === "too-big") {
      links.set(p, known);
      continue;
    }
    const r = uploadableFile(at(p), opts.cwd, opts.denyRoots, opts.allowRoots, undefined, MAX_FILE_BYTES);
    if (!r) continue;
    if ("tooBig" in r) {
      links.set(p, { name: basename(p), kind: "too-big" });
      continue;
    }
    const name = nameFor(r.abs, extname(r.abs).toLowerCase());
    files.set(name, r.abs);
    links.set(p, { name, kind: "file" });
  }
  const result = renderMarkdown(markdown, {
    ...(opts.emoji ? { emoji: opts.emoji } : {}),
    localImage: (p) => embeds.get(p),
    linkedFile: (p) => links.get(p),
  }, renderOpts);
  return { ...result, files };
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
  // Past Discord's ten files a message, the rest are named in a note.
  const full = (name: string): boolean => {
    if (files.length < MAX_FILES_PER_MESSAGE) return false;
    components = withoutAttachment(components, name, `-# ${name} didn't fit in this message.`);
    return true;
  };
  for (const a of m.attachments) {
    if (full(a.name)) continue;
    const abs = localFiles.get(a.name);
    const data = abs ? await readFile(abs).catch(() => null) : null;
    if (data) files.push({ name: a.name, data: new Uint8Array(data), contentType: IMAGE_TYPES[extname(a.name).toLowerCase()] });
    else components = withoutAttachment(components, a.name, "");
  }
  for (const job of m.rasterJobs) {
    if (full(job.name)) continue;
    const data =
      job.kind === "svg"
        ? await svgToWebp(job.source).catch(rasterError("svg", log))
        : await mermaidToWebp(job.source).catch(rasterError("mermaid", log));
    if (data) {
      files.push({ name: job.name, data, contentType: "image/webp" });
      continue;
    }
    // A local .svg that won't rasterize goes up as itself.
    const own = job.fallbackFile ? localFiles.get(job.fallbackFile.name) : undefined;
    const raw = own ? await readFile(own).catch(() => null) : null;
    if (raw && job.fallbackFile) {
      files.push({ name: job.fallbackFile.name, data: new Uint8Array(raw), contentType: "image/svg+xml" });
      components = withoutAttachment(components, job.name, { type: ComponentType.File, file: { url: `attachment://${job.fallbackFile.name}` } });
    } else components = withoutAttachment(components, job.name, job.kind === "svg" ? job.fallback : fence("mermaid", job.source));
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

/** Drop `attachment://<name>` from galleries, thumbnails and files; a gallery or file left empty becomes `fallback` (text, or a component). */
export function withoutAttachment(
  components: APIMessageTopLevelComponent[],
  name: string,
  fallback: string | APIMessageTopLevelComponent,
): APIMessageTopLevelComponent[] {
  const url = `attachment://${name}`;
  const others = components.reduce((n, c) => n + componentChars(c), 0);
  const room = Math.max(0, LIMITS.text - others - 1);
  const out: APIMessageTopLevelComponent[] = [];
  const instead = () => {
    if (typeof fallback !== "string") out.push(fallback);
    else if (fallback && room > 0) out.push(textDisplay(clipFence(fallback, room)));
  };
  for (const c of components) {
    if (c.type === ComponentType.MediaGallery && c.items.some((i) => i.media.url === url)) {
      const items = c.items.filter((i) => i.media.url !== url);
      if (items.length > 0) out.push({ ...c, items });
      else instead();
      continue;
    }
    if (c.type === ComponentType.File && c.file.url === url) {
      instead();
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

/** A name for an upload that none of `taken` has (and now it's taken). */
function freshName(taken: Set<string>, stem: string, ext: string): string {
  let name = `${stem}${ext}`;
  for (let i = 2; taken.has(name); i++) name = `${stem}-${i}${ext}`;
  taken.add(name);
  return name;
}

/**
 * A turn's earlier replies (all but its answer) as one message: a collapsed
 * Collapsible ("Earlier in this turn") holding them, rendered like an answer
 * (pictures, files and diagrams included: an item may hold every component the
 * renderer makes). Past one message, the rest goes in earlier.md, a file at the
 * end of the Collapsible. Null when they render to nothing.
 */
export async function prepareEarlier(
  markdown: string,
  opts: { cwd?: string; denyRoots: string[]; allowRoots?: readonly string[]; shellDirs?: ShellDirs; emoji?: (key: string) => string | undefined; taken: Set<string> },
  log: (msg: string) => void,
): Promise<PreparedMessage | null> {
  const rendered = renderAnswer(markdown, opts, { maxMessages: 1 });
  const [m] = await prepareRendered(rendered, log);
  if (!m || m.components.length === 0) return null;
  let children = m.components;
  const files = [...m.files];
  if (rendered.overflow) {
    const roomForFile = files.length < MAX_FILES_PER_MESSAGE;
    const name = roomForFile ? freshName(opts.taken, "earlier", ".md") : "";
    const note = roomForFile ? `-# Continued in ${name}` : "-# Cut short here.";
    children = children.map((c) =>
      c.type === ComponentType.TextDisplay && c.content.endsWith(CONTINUED_NOTE)
        ? { ...c, content: `${c.content.slice(0, -CONTINUED_NOTE.length)}${note}` }
        : c,
    );
    if (roomForFile) {
      children.push({ type: ComponentType.File, file: { url: `attachment://${name}` } });
      files.push({ name, data: new TextEncoder().encode(markdown), contentType: "text/markdown" });
    }
  }
  // The Collapsible itself counts too: what doesn't fit comes off the end (earlier.md stays last).
  const keepLast = rendered.overflow && children.at(-1)?.type === ComponentType.File ? 1 : 0;
  const cost = () => 1 + children.reduce((n, c) => n + componentCost(c), 0);
  while (cost() > LIMITS.components && children.length > 1 + keepLast) children.splice(children.length - 1 - keepLast, 1);
  return { components: [collapsible(EARLIER_LABEL, children)], files };
}

/**
 * Puts `before` (the earlier replies' Collapsible) at the top of `m` when the two
 * fit one message (components, text and files); false: it goes on its own.
 */
export function joinEarlier(m: PreparedMessage, before: PreparedMessage): boolean {
  if (!fitsFooter(m.components, before.components) || m.files.length + before.files.length > MAX_FILES_PER_MESSAGE) return false;
  m.components = [...before.components, ...m.components];
  m.files = [...before.files, ...m.files];
  return true;
}

/** Adds the footer to the last message when it fits there; otherwise it goes on its own. */
export function fitsFooter(components: APIMessageTopLevelComponent[], footer: APIMessageTopLevelComponent | APIMessageTopLevelComponent[]): boolean {
  const more = Array.isArray(footer) ? footer : [footer];
  const cost = components.reduce((n, c) => n + componentCost(c), 0) + more.reduce((n, c) => n + componentCost(c), 0);
  const chars = components.reduce((n, c) => n + componentChars(c), 0) + more.reduce((n, c) => n + componentChars(c), 0);
  return cost <= LIMITS.components && chars <= LIMITS.text;
}

/**
 * A turn that used tools or viewed sites ends with its Details button (how long
 * it took, what ran and the sites it viewed are in there); one that didn't ends
 * with the answer. Puts it on the last message when it fits there; `separate`:
 * it goes in one of its own.
 */
export function placeDetailsFooter(
  messages: { components: APIMessageTopLevelComponent[] }[],
  turn: TurnSummary,
  emoji?: (key: string) => string | undefined,
): { footer: APIMessageTopLevelComponent[] | null; separate: boolean } {
  const detailsId = turn.toolCalls > 0 || turn.viewed ? detailsCustomId(turn.sessionId, turn.turnId) : undefined;
  const footer: APIMessageTopLevelComponent[] = [
    ...(detailsId ? [{ type: ComponentType.ActionRow, components: [detailsButton(detailsId, emoji)] } as APIMessageTopLevelComponent] : []),
  ];
  if (footer.length === 0) return { footer: null, separate: false };
  const last = messages[messages.length - 1];
  if (last && fitsFooter(last.components, footer)) {
    last.components = [...last.components, ...footer];
    return { footer, separate: false };
  }
  return { footer, separate: true };
}

/** Post a turn's answer. Returns the ids of the messages sent, in order. */
export async function postAnswer(opts: {
  rest: DiscordRest;
  target: AnswerTarget;
  /** Where it goes instead of `target.channelId` (an interaction's response, where the bot isn't). */
  out?: Outlet;
  markdown: string;
  /** The turn's earlier replies (not posted already): in a Collapsible above the answer. */
  earlier?: string;
  turn: TurnSummary;
  cwd?: string;
  denyRoots: string[];
  /** A sandboxed session's folders: its pictures upload only from there. */
  allowRoots?: readonly string[];
  /** A sandboxed session's shell folders: where its `~` and `/tmp` really are. */
  shellDirs?: ShellDirs;
  log: (msg: string) => void;
  /** Synced application emoji by key (`details`, `check`); undefined: unicode. */
  emoji?: (key: string) => string | undefined;
}): Promise<string[]> {
  const { rest, target, turn } = opts;
  const out = opts.out ?? channelOutlet(rest, target.channelId);
  // Only so many messages fit where it goes: the rest is the response.md.
  const room = out.room();
  const files = { cwd: opts.cwd, denyRoots: opts.denyRoots, allowRoots: opts.allowRoots, shellDirs: opts.shellDirs, emoji: opts.emoji };
  const taken = new Set<string>();
  let before = opts.earlier?.trim() ? await prepareEarlier(opts.earlier, { ...files, taken }, opts.log) : null;
  const render = async (max: number): Promise<PreparedMessage[]> => {
    const rendered = renderAnswer(opts.markdown, { ...files, taken: new Set(taken) }, Number.isFinite(max) ? { maxMessages: max } : {});
    const prepared = await prepareRendered(rendered, opts.log);
    const last = prepared[prepared.length - 1];
    if (rendered.overflow && last) {
      last.files.push({ name: "response.md", data: new TextEncoder().encode(rendered.overflow.markdown), contentType: "text/markdown" });
    }
    return prepared;
  };
  let prepared = await render(Number.isFinite(room) ? Math.max(1, Math.min(DEFAULT_MAX_MESSAGES, room)) : Infinity);
  // The earlier replies go at the top of the answer's first message, else in one of their own just before it
  // (where messages are counted, the answer gives up one for it; with only one left, they're left out).
  if (before && prepared[0] && joinEarlier(prepared[0], before)) before = null;
  else if (before && Number.isFinite(room) && prepared.length + 1 > room) {
    if (room > 1) prepared = await render(Math.max(1, Math.min(DEFAULT_MAX_MESSAGES, room - 1)));
    else before = null;
  }

  const opening = prepared[0];
  if (target.lead && opening) {
    const lead = textDisplay(target.lead);
    if (fitsFooter(opening.components, lead)) opening.components = [lead, ...opening.components];
  }

  const { footer, separate: separateFooter } = placeDetailsFooter(prepared, turn, opts.emoji);

  const ids: string[] = [];
  if (before) ids.push(await out.send({ ...messageBody(before.components, SUPPRESS_NOTIFICATIONS), allowed_mentions: { parse: [] } }, before.files));
  let answered = false;
  for (const m of prepared) {
    if (m.components.length === 0 && m.files.length === 0) continue;
    // Only the first message notifies (a reply that pings the prompter); the rest of it is silent.
    const first = !answered;
    answered = true;
    const body: RESTPostAPIChannelMessageJSONBody = {
      ...messageBody(m.components, first ? 0 : SUPPRESS_NOTIFICATIONS),
      allowed_mentions: {
        parse: [],
        replied_user: first && !target.noReplyPing,
        ...(first && target.pingUsers?.length ? { users: target.pingUsers } : {}),
      },
      ...(first && target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}),
    };
    ids.push(await out.send(body, m.files));
  }
  // The Details button on its own, where there's still room for it.
  if (separateFooter && footer && ids.length < room) {
    ids.push(
      await out.send({
        ...messageBody(footer, SUPPRESS_NOTIFICATIONS),
        allowed_mentions: { parse: [] },
      }),
    );
  }
  return ids;
}

/** A failed turn that said nothing: a short silent note. */
export async function postErrorNote(rest: DiscordRest | Outlet, target: AnswerTarget, error: string, warning = "⚠️"): Promise<string> {
  const out = "room" in rest ? rest : channelOutlet(rest, target.channelId);
  return out.send({
    ...messageBody([errorNote(error, warning)], SUPPRESS_NOTIFICATIONS),
    allowed_mentions: { parse: [] },
    ...(target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}),
  });
}

/** The note a failed turn that said nothing posts. */
export function errorNote(error: string, warning = "⚠️"): APIMessageTopLevelComponent {
  const short = error.replace(/\s+/g, " ").trim();
  const text = short.length > MAX_ERROR_CHARS ? `${short.slice(0, MAX_ERROR_CHARS - 1)}…` : short;
  return renderNote(`${warning} ${text || "The turn failed."}`);
}
