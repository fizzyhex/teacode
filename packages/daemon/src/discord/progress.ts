// A long turn's progress line (user, 2026-12-16): once a turn has run 10 s, one
// @silent message beside the message that asked shows what it is doing now, the
// label (`title`) of its latest tool call, after the bubbles (`ui:thinking`):
// "🫧 Get message attachments". An icon-only Details button opens the same panel
// the answer's does, with the tools so far; beside it, Preview Page while the
// session has a headless browser tab open (page-preview.ts).
//  - A tool's time counts only while it runs. Once the model has been left to itself
//    for a while (it reads, thinks, or waits for a local server that answers one
//    request at a time), the line says so, with that time: a one-second command
//    before a minute of waiting is not a one-minute command.
//  - Only for turns that call tools: until the first one, nothing shows.
//  - One message, edited as new labels come, at most one edit per EDIT_GAP_MS
//    (the latest label wins; Discord's edit limits stay far off).
//  - Deleted when the turn ends, however it ends: the answer has its own Details.
//  - It stays under the turn's first reply when that goes out early (service.ts
//    `postLive`): posted after it, or taken down and posted again under it.
//  - Where the bot isn't (answer-only mode) it is a follow-up of the interaction,
//    only while the answer keeps its room (Outlet.asideRoom); else none shows.

import { ButtonStyle, ComponentType, type APIButtonComponent } from "discord-api-types/v10";
import { detailsCustomId, type AnswerTarget } from "./answer.ts";
import type { EmojiSet } from "./emoji/sync.ts";
import { buttonEmoji, glyph } from "./glyphs.ts";
import type { Outlet } from "./outlet.ts";
import { describe } from "./presence.ts";
import { actionRow, SUPPRESS_NOTIFICATIONS } from "./render/components.ts";
import { escapeText } from "./render/inline.ts";

/** A turn shows its progress line once it has run this long. */
export const PROGRESS_AFTER_MS = 10_000;
/** The least time between two edits of a progress line. */
export const EDIT_GAP_MS = 2_500;
/** A tool running this long shows how long it has been going; a model left to itself this long is said to be the one at work. */
export const DURATION_AFTER_MS = 10_000;
/** What the line says while the model is at work: before it has sent anything, and after. */
export const WAITING_LABEL = "Waiting for the model";
export const THINKING_LABEL = "Thinking";
/** How often a shown duration is brought up to date. */
export const TICK_MS = 5_000;
/** The longest label shown. */
const MAX_LABEL_CHARS = 120;

/** Where a session's running turn would show its progress line, or null where it can't. */
export interface ProgressPlace {
  out: Outlet;
  target: AnswerTarget;
}

export interface ProgressDeps {
  place(sessionId: string): ProgressPlace | null;
  emoji(): EmojiSet;
  /** More buttons after Details (Preview Page, while there's a page to preview). */
  buttons?(sessionId: string, turnId: string): APIButtonComponent[];
  /** The sites the turn has opened so far (viewing.ts `viewingLine`), or "": a second line under the label. */
  viewing?(sessionId: string): string;
  track<T>(p: Promise<T>): Promise<T>;
  log(msg: string): void;
  afterMs?: number;
  editGapMs?: number;
  durationAfterMs?: number;
  tickMs?: number;
}

interface Line {
  turnId: string;
  /** The latest tool label, since when it has run, and the text the message shows. */
  label: string | null;
  labelAt: number;
  /** The tools running now, by id; since when there are none, and whether the model has sent anything since. */
  running: Set<string>;
  idleAt: number;
  modelSpoke: boolean;
  shown: string | null;
  /** The custom_ids of the extra buttons the message shows. */
  shownButtons: string;
  /** The turn has run long enough. */
  due: boolean;
  /** Over: nothing more is posted or edited, and what was posted comes down. */
  ended: boolean;
  /** No progress line for this turn (nowhere to post, or no room). */
  skipped: boolean;
  out?: Outlet;
  /** The post in flight, then the message's id (null: the post failed). */
  posting?: Promise<string | null>;
  /** What the post waits for first (a message it goes under; the line it replaces coming down). */
  hold?: Promise<unknown>;
  lastEditAt: number;
  timer?: ReturnType<typeof setTimeout>;
  editTimer?: ReturnType<typeof setTimeout>;
  editing?: Promise<unknown>;
  ticker?: ReturnType<typeof setInterval>;
}

/**
 * How a label ends (user, 2026-12-16): mostly "...", now and then ":p" or ";3"
 * instead, rarely both. Picked from the label itself, so an edit never swaps
 * one label's ending for another. A label already ending in punctuation keeps it.
 */
export function labelTail(label: string, emoji?: EmojiSet): string {
  if (/[.!?…,:;)\]}>"'*~-]$/.test(label)) return "";
  let h = 2166136261;
  for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 16777619);
  const roll = (h >>> 0) % 100;
  if (roll < 6) return " :p";
  if (roll < 12) return " ;3";
  if (roll < 15) return "... :p";
  if (roll < 18) return "... ;3";
  // Now and then one of the emotes instead (user, 2026-12-16), when they're uploaded.
  if (roll < 30 && emoji) {
    const e = emoteText(emoji, EMOTES[(h >>> 8) % EMOTES.length]!);
    if (e) return ` ${e}`;
  }
  return "...";
}

/** The emotes a label may end with: one emoji, or a wide one's two halves. */
export const EMOTES = ["coffee", "shush", "muscles", "camera", "newspaper", "gaming", "wine"] as const;
const WIDE = new Set<string>(["camera", "newspaper", "gaming", "wine"]);

/** An emote as message text (a wide one's halves side by side), or "" when it isn't uploaded. */
export function emoteText(emoji: EmojiSet, name: string): string {
  if (!WIDE.has(name)) return emoji.get(`ui:${name}`) ?? "";
  const l = emoji.get(`ui:${name}_l`);
  const r = emoji.get(`ui:${name}_r`);
  return l && r ? `${l}${r}` : "";
}

/** How long a tool has run: "42s", "3m 05s", "1h 02m". */
export function formatRun(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** The text of a progress line: the bubbles and the label, on one line; with how long it has run, once that's a while. */
export function progressText(emoji: EmojiSet, label: string, runMs?: number): string {
  const one = label.replace(/\s+/g, " ").trim();
  const clipped = one.length > MAX_LABEL_CHARS ? `${one.slice(0, MAX_LABEL_CHARS - 1)}…` : one;
  const run = runMs !== undefined ? ` \`${formatRun(runMs)}\`` : "";
  return `${glyph(emoji, "thinking")} ${escapeText(clipped)}${labelTail(clipped, emoji)}${run}`.trim();
}

/** An icon-only Details button. */
function detailsIcon(customId: string, emoji: EmojiSet): APIButtonComponent {
  return { type: ComponentType.Button, style: ButtonStyle.Secondary, custom_id: customId, emoji: buttonEmoji(emoji, "details") ?? { name: "📋" } };
}

export class ProgressLines {
  private readonly lines = new Map<string, Line>();

  constructor(private readonly deps: ProgressDeps) {}

  private get gap(): number {
    return this.deps.editGapMs ?? EDIT_GAP_MS;
  }

  /** A main turn started: its line may show once it has run long enough. */
  started(sessionId: string, turnId: string): void {
    this.end(sessionId);
    const line: Line = { turnId, label: null, labelAt: 0, running: new Set(), idleAt: 0, modelSpoke: false, shown: null, shownButtons: "", due: false, ended: false, skipped: false, lastEditAt: 0 };
    this.lines.set(sessionId, line);
    line.timer = setTimeout(() => {
      line.due = true;
      this.update(sessionId, line);
    }, this.deps.afterMs ?? PROGRESS_AFTER_MS);
    (line.timer as { unref?: () => void }).unref?.();
  }

  /** The main turn called a tool, labelled `label`. */
  tool(sessionId: string, toolId: string, label: string): void {
    const line = this.lines.get(sessionId);
    if (!line || line.ended || !label.trim()) return;
    if (label !== line.label || line.running.size === 0) line.labelAt = Date.now();
    line.running.add(toolId);
    line.label = label;
    this.update(sessionId, line);
  }

  /** That tool is done, or goes on in the background: with none left, it's the model's turn. */
  toolDone(sessionId: string, toolId: string): void {
    const line = this.lines.get(sessionId);
    if (!line?.running.delete(toolId) || line.running.size > 0) return;
    line.idleAt = Date.now();
    line.modelSpoke = false;
  }

  /** The model sent something (thinking, or text). */
  modelActive(sessionId: string): void {
    const line = this.lines.get(sessionId);
    if (line) line.modelSpoke = true;
  }

  /** What the line's extra buttons are may have changed (a page opened or closed): the line follows. */
  refresh(sessionId: string): void {
    const line = this.lines.get(sessionId);
    if (line?.posting) this.scheduleEdit(sessionId, line);
  }

  /**
   * A message going out with `posted` that the line belongs under: a line not up yet
   * waits for it; one already up comes down once it's out and goes up again under it.
   */
  below(sessionId: string, posted: Promise<unknown>): void {
    const line = this.lines.get(sessionId);
    if (!line || line.ended) return;
    const after = posted.catch(() => {});
    if (!line.posting) {
      line.hold = Promise.all([line.hold, after]);
      return;
    }
    const old = line.posting;
    const out = line.out;
    const editing = line.editing;
    clearTimeout(line.editTimer);
    line.editTimer = undefined;
    line.posting = undefined;
    line.editing = undefined;
    line.shown = null;
    line.hold = this.deps
      .track(
        (async () => {
          await after;
          const id = await old;
          await editing?.catch(() => {});
          if (id && out) await out.remove(id);
        })(),
      )
      .catch((err: unknown) => this.deps.log(`discord: moving the progress line failed: ${describe(err)}`));
    this.update(sessionId, line);
  }

  /** The turn is over (answered, stopped or failed): its line comes down. */
  finished(sessionId: string, turnId: string): void {
    const line = this.lines.get(sessionId);
    if (line?.turnId === turnId) this.end(sessionId);
  }

  /** The bot stops: nothing more is posted (what's up stays: the token may be gone). */
  stopAll(): void {
    for (const line of this.lines.values()) this.quiet(line);
    this.lines.clear();
  }

  private quiet(line: Line): void {
    line.ended = true;
    clearTimeout(line.timer);
    clearTimeout(line.editTimer);
    clearInterval(line.ticker);
  }

  private end(sessionId: string): void {
    const line = this.lines.get(sessionId);
    if (!line) return;
    this.lines.delete(sessionId);
    this.quiet(line);
    if (!line.posting) return;
    void this.deps.track(
      (async () => {
        const id = await line.posting;
        await line.editing?.catch(() => {});
        if (id && line.out) await line.out.remove(id);
      })(),
    ).catch((err: unknown) => this.deps.log(`discord: removing the progress line failed: ${describe(err)}`));
  }

  /**
   * What the line says now: the latest label, and its time once it has run a while; the model
   * instead, once no tool has run for that long; under it, the sites viewed.
   */
  private text(sessionId: string, line: Line): string {
    const idle = line.running.size === 0;
    const run = Date.now() - (idle ? line.idleAt : line.labelAt);
    const long = run >= (this.deps.durationAfterMs ?? DURATION_AFTER_MS);
    const said = idle && long ? (line.modelSpoke ? THINKING_LABEL : WAITING_LABEL) : line.label!;
    const label = progressText(this.deps.emoji(), said, long ? run : undefined);
    const viewing = this.deps.viewing?.(sessionId) ?? "";
    return viewing ? `${label}\n-# ${viewing}` : label;
  }

  private extra(sessionId: string, line: Line): APIButtonComponent[] {
    return this.deps.buttons?.(sessionId, line.turnId) ?? [];
  }

  private static buttonsKey(buttons: APIButtonComponent[]): string {
    return buttons.map((b) => ("custom_id" in b ? b.custom_id : "")).join(",");
  }

  private body(sessionId: string, line: Line, content: string): Record<string, unknown> {
    const id = detailsCustomId(sessionId, line.turnId);
    const extra = this.extra(sessionId, line);
    line.shownButtons = ProgressLines.buttonsKey(extra);
    const buttons = [...(id ? [detailsIcon(id, this.deps.emoji())] : []), ...extra];
    return { content, components: buttons.length ? [actionRow(buttons)] : [] };
  }

  /** Whether the message shows what the line says now. */
  private current(sessionId: string, line: Line): boolean {
    return this.text(sessionId, line) === line.shown && ProgressLines.buttonsKey(this.extra(sessionId, line)) === line.shownButtons;
  }

  /** While the line is up, its time is kept current (an edit only when the text changed). */
  private tick(sessionId: string, line: Line): void {
    if (line.ticker || line.ended) return;
    line.ticker = setInterval(() => this.scheduleEdit(sessionId, line), this.deps.tickMs ?? TICK_MS);
    (line.ticker as { unref?: () => void }).unref?.();
  }

  private update(sessionId: string, line: Line): void {
    if (line.ended || line.skipped || !line.due || !line.label) return;
    if (!line.posting) return this.post(sessionId, line);
    this.scheduleEdit(sessionId, line);
  }

  private post(sessionId: string, line: Line): void {
    const place = this.deps.place(sessionId);
    if (!place || !place.out.asideRoom()) {
      line.skipped = true;
      return;
    }
    const { out, target } = place;
    line.out = out;
    const content = this.text(sessionId, line);
    line.shown = content;
    line.lastEditAt = Date.now();
    this.tick(sessionId, line);
    const hold = line.hold;
    line.posting = this.deps
      .track(
        (async () => {
          await hold;
          // Over while it waited: nothing goes up.
          if (line.ended) return "";
          return out.send(
          {
            ...this.body(sessionId, line, content),
            flags: SUPPRESS_NOTIFICATIONS,
            allowed_mentions: { parse: [], replied_user: false },
            ...(target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}),
          },
          [],
          { aside: true },
          );
        })(),
      )
      .then(
        (id) => {
          // A newer label may have come while it was posted.
          if (!line.ended) this.scheduleEdit(sessionId, line);
          return id || null;
        },
        (err: unknown) => {
          this.deps.log(`discord: progress line failed: ${describe(err)}`);
          line.skipped = true;
          return null;
        },
      );
  }

  /** The latest text goes up after the gap since the last edit; texts in between are skipped. */
  private scheduleEdit(sessionId: string, line: Line): void {
    if (line.ended || line.editTimer || !line.label || this.current(sessionId, line)) return;
    const wait = Math.max(0, line.lastEditAt + this.gap - Date.now());
    line.editTimer = setTimeout(() => {
      line.editTimer = undefined;
      void this.edit(sessionId, line);
    }, wait);
    (line.editTimer as { unref?: () => void }).unref?.();
  }

  private async edit(sessionId: string, line: Line): Promise<void> {
    const id = await line.posting;
    if (!id || line.ended || !line.out || !line.label) return;
    if (this.current(sessionId, line)) return;
    const content = this.text(sessionId, line);
    line.shown = content;
    line.lastEditAt = Date.now();
    line.editing = this.deps
      .track(line.out.edit(id, { ...this.body(sessionId, line, content), allowed_mentions: { parse: [] } }))
      .catch((err: unknown) => this.deps.log(`discord: progress line edit failed: ${describe(err)}`));
    await line.editing;
    // A label that came during the edit goes up next.
    this.scheduleEdit(sessionId, line);
  }
}
