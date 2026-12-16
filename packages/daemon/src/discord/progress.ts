// A long turn's progress line (user, 2026-12-16): once a turn has run 10 s, one
// @silent message beside the message that asked shows what it is doing now, the
// label (`title`) of its latest tool call, after the bubbles (`ui:thinking`):
// "🫧 Get message attachments". An icon-only Details button opens the same panel
// the answer's does, with the tools so far.
//  - Only for turns that call tools: until the first one, nothing shows.
//  - One message, edited as new labels come, at most one edit per EDIT_GAP_MS
//    (the latest label wins; Discord's edit limits stay far off).
//  - Deleted when the turn ends, however it ends: the answer has its own Details.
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
  track<T>(p: Promise<T>): Promise<T>;
  log(msg: string): void;
  afterMs?: number;
  editGapMs?: number;
}

interface Line {
  turnId: string;
  /** The latest tool label, and the one the message shows. */
  label: string | null;
  shown: string | null;
  /** The turn has run long enough. */
  due: boolean;
  /** Over: nothing more is posted or edited, and what was posted comes down. */
  ended: boolean;
  /** No progress line for this turn (nowhere to post, or no room). */
  skipped: boolean;
  out?: Outlet;
  /** The post in flight, then the message's id (null: the post failed). */
  posting?: Promise<string | null>;
  lastEditAt: number;
  timer?: ReturnType<typeof setTimeout>;
  editTimer?: ReturnType<typeof setTimeout>;
  editing?: Promise<unknown>;
}

/**
 * How a label ends (user, 2026-12-16): mostly "...", now and then ":p" or ";3"
 * instead, rarely both. Picked from the label itself, so an edit never swaps
 * one label's ending for another. A label already ending in punctuation keeps it.
 */
export function labelTail(label: string): string {
  if (/[.!?…,:;)\]}>"'*~-]$/.test(label)) return "";
  let h = 2166136261;
  for (let i = 0; i < label.length; i++) h = Math.imul(h ^ label.charCodeAt(i), 16777619);
  const roll = (h >>> 0) % 100;
  if (roll < 6) return " :p";
  if (roll < 12) return " ;3";
  if (roll < 15) return "... :p";
  if (roll < 18) return "... ;3";
  return "...";
}

/** The text of a progress line: the bubbles and the label, on one line. */
export function progressText(emoji: EmojiSet, label: string): string {
  const one = label.replace(/\s+/g, " ").trim();
  const clipped = one.length > MAX_LABEL_CHARS ? `${one.slice(0, MAX_LABEL_CHARS - 1)}…` : one;
  return `${glyph(emoji, "thinking")} ${escapeText(clipped)}${labelTail(clipped)}`.trim();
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
    const line: Line = { turnId, label: null, shown: null, due: false, ended: false, skipped: false, lastEditAt: 0 };
    this.lines.set(sessionId, line);
    line.timer = setTimeout(() => {
      line.due = true;
      this.update(sessionId, line);
    }, this.deps.afterMs ?? PROGRESS_AFTER_MS);
    (line.timer as { unref?: () => void }).unref?.();
  }

  /** The main turn called a tool, labelled `label`. */
  tool(sessionId: string, label: string): void {
    const line = this.lines.get(sessionId);
    if (!line || line.ended || !label.trim()) return;
    line.label = label;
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

  private body(sessionId: string, line: Line, label: string): Record<string, unknown> {
    const emoji = this.deps.emoji();
    const id = detailsCustomId(sessionId, line.turnId);
    return { content: progressText(emoji, label), components: id ? [actionRow([detailsIcon(id, emoji)])] : [] };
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
    const label = line.label!;
    line.shown = label;
    line.lastEditAt = Date.now();
    line.posting = this.deps
      .track(
        out.send(
          {
            ...this.body(sessionId, line, label),
            flags: SUPPRESS_NOTIFICATIONS,
            allowed_mentions: { parse: [], replied_user: false },
            ...(target.replyTo ? { message_reference: { message_id: target.replyTo, fail_if_not_exists: false } } : {}),
          },
          [],
          { aside: true },
        ),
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

  /** The latest label goes up after the gap since the last edit; labels in between are skipped. */
  private scheduleEdit(sessionId: string, line: Line): void {
    if (line.ended || line.editTimer || line.label === line.shown) return;
    const wait = Math.max(0, line.lastEditAt + this.gap - Date.now());
    line.editTimer = setTimeout(() => {
      line.editTimer = undefined;
      void this.edit(sessionId, line);
    }, wait);
    (line.editTimer as { unref?: () => void }).unref?.();
  }

  private async edit(sessionId: string, line: Line): Promise<void> {
    const id = await line.posting;
    if (!id || line.ended || !line.out || !line.label || line.label === line.shown) return;
    const label = line.label;
    line.shown = label;
    line.lastEditAt = Date.now();
    line.editing = this.deps
      .track(line.out.edit(id, { ...this.body(sessionId, line, label), allowed_mentions: { parse: [] } }))
      .catch((err: unknown) => this.deps.log(`discord: progress line edit failed: ${describe(err)}`));
    await line.editing;
    // A label that came during the edit goes up next.
    this.scheduleEdit(sessionId, line);
  }
}
