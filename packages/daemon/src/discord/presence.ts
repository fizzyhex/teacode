// While a turn works on a Discord message: a reaction on that message and the typing
// indicator in its channel (renewed until the turn ends). No streaming edits. Every
// call may fail (missing permissions, rate limits): that never stops the turn.
// The reaction says what the turn is doing: `ui:thinking` (the bubbles) while the
// model reasons, `ui:working` (a spinner) otherwise. Each state stays up at least
// DWELL_MS and quick flips in between coalesce, so reactions stay within Discord's
// rate limits; with the unicode fallback (🍵 for both) nothing is swapped at all.
// Only the session's latest trigger wears it: a steer or queued message takes it
// over from the one before (one unreact, one react), and the turn's end takes it
// off wherever it is.

import type { InteractionOutlet } from "./outlet.ts";
import type { DiscordRest } from "./rest.ts";

/** The unicode reactions, until the application emoji (`ui:working`, `ui:thinking`, `ui:warning`) are synced. */
export const WORKING_EMOJI = "🍵";
/** The least time a thinking or working reaction stays before it may swap. */
export const DWELL_MS = 1_500;

export type Activity = "thinking" | "working";
type ReactionKey = Activity | "warning";
export const ERROR_EMOJI = "⚠️";
/** Discord shows typing for ~10 s per call. */
const TYPING_RENEW_MS = 8_000;

export interface Trigger {
  channelId: string;
  messageId: string;
  /** The Discord user who sent it (or, for "Reply", who asked). */
  userId: string;
  /** Where typing shows and the answer goes, when not beside the message (`/thread`: the new thread). */
  answerChannelId?: string;
  /** "Reply" on someone else's message: the answer replies to it without pinging its author, and names who asked. */
  askedBy?: string;
  /**
   * Where the bot isn't (answer-only mode): the interaction the answer goes back through.
   * Such a trigger gets no reaction or typing (the bot can't), its "thinking…" stands in.
   */
  answerOnly?: InteractionOutlet;
}

interface Working {
  triggers: Trigger[];
  /** The reaction on the trigger wearing it (the latest; `name:id`, or unicode), so the same one comes off. */
  reacted: Map<Trigger, string>;
  typing: Map<string, ReturnType<typeof setInterval>>;
  /** What the reaction shows, what the turn is doing now, and when the reaction last changed. */
  shown: Activity;
  want: Activity;
  shownAt: number;
  swap?: ReturnType<typeof setTimeout>;
}

export class Presence {
  private readonly sessions = new Map<string, Working>();
  /** Channels where typing failed with a refusal: don't keep asking. */
  private readonly noTyping = new Set<string>();

  constructor(
    private readonly rest: DiscordRest,
    private readonly opts: {
      typingRenewMs?: number;
      log?: (msg: string) => void;
      /** A reaction's route form (`name:id` once the emoji are synced). */
      reaction?: (key: ReactionKey) => string;
      /** Least time a reaction stays before it swaps (tests: shorter). */
      dwellMs?: number;
    } = {},
  ) {}

  private reaction(key: ReactionKey): string {
    return this.opts.reaction?.(key) || (key === "warning" ? ERROR_EMOJI : WORKING_EMOJI);
  }

  /** The session's turn is thinking, or doing anything else: the reaction follows, after its dwell. */
  activity(sessionId: string, state: Activity): void {
    const w = this.sessions.get(sessionId);
    if (!w) return;
    w.want = state;
    if (w.swap || w.want === w.shown) return;
    const wait = Math.max(0, w.shownAt + (this.opts.dwellMs ?? DWELL_MS) - Date.now());
    w.swap = setTimeout(() => {
      w.swap = undefined;
      this.swap(sessionId, w);
    }, wait);
    (w.swap as { unref?: () => void }).unref?.();
  }

  private swap(sessionId: string, w: Working): void {
    if (this.sessions.get(sessionId) !== w || w.want === w.shown) return;
    const next = this.reaction(w.want);
    w.shown = w.want;
    w.shownAt = Date.now();
    for (const [t, old] of [...w.reacted]) {
      // Both the same (the 🍵 fallback): nothing to swap.
      if (old === next) continue;
      w.reacted.set(t, next);
      // The turn may have ended while the old one came off: then nothing goes back on.
      const add = () => {
        if (this.sessions.get(sessionId) === w && w.reacted.get(t) === next) {
          this.quietly("react", this.rest.react(t.channelId, t.messageId, next));
        }
      };
      if (old) this.rest.unreact(t.channelId, t.messageId, old).then(add, (err: unknown) => {
        this.opts.log?.(`discord: unreact failed: ${describe(err)}`);
        add();
      });
      else add();
    }
  }

  /** Discord messages waiting on the session's current (or next) turn, oldest first. */
  triggers(sessionId: string): readonly Trigger[] {
    return this.sessions.get(sessionId)?.triggers ?? [];
  }

  start(sessionId: string, trigger: Trigger): void {
    let w = this.sessions.get(sessionId);
    if (!w) {
      w = { triggers: [], reacted: new Map(), typing: new Map(), shown: "working", want: "working", shownAt: Date.now() };
      this.sessions.set(sessionId, w);
    }
    w.triggers.push(trigger);
    if (trigger.answerOnly) return;
    this.wear(w, trigger);
    const channel = trigger.answerChannelId ?? trigger.channelId;
    if (!w.typing.has(channel)) this.startTyping(w, channel);
  }

  /** `trigger` takes the reaction over from whichever trigger wore it. */
  private wear(w: Working, trigger: Trigger): void {
    if (trigger.answerOnly) return;
    const next = this.reaction(w.shown);
    for (const [t, old] of [...w.reacted]) {
      if (t === trigger) continue;
      w.reacted.delete(t);
      // The same message again (a held prompt sent on): it keeps what it has.
      if (t.channelId === trigger.channelId && t.messageId === trigger.messageId && old === next) {
        w.reacted.set(trigger, next);
        return;
      }
      this.quietly("unreact", this.rest.unreact(t.channelId, t.messageId, old));
    }
    if (w.reacted.get(trigger) === next) return;
    w.reacted.set(trigger, next);
    this.quietly("react", this.rest.react(trigger.channelId, trigger.messageId, next));
  }

  private startTyping(w: Working, channelId: string): void {
    if (this.noTyping.has(channelId)) return;
    const once = () => {
      this.rest.typing(channelId).catch((err: unknown) => {
        if (refused(err)) {
          this.noTyping.add(channelId);
          const t = w.typing.get(channelId);
          if (t) clearInterval(t);
          w.typing.delete(channelId);
        }
        this.opts.log?.(`discord: typing failed: ${describe(err)}`);
      });
    };
    once();
    const timer = setInterval(once, this.opts.typingRenewMs ?? TYPING_RENEW_MS);
    (timer as { unref?: () => void }).unref?.();
    w.typing.set(channelId, timer);
  }

  /** The turn ended: stop typing, take the reactions off (leaving ⚠️ on error), and hand back its triggers. */
  finish(sessionId: string, failed: boolean): Trigger[] {
    const w = this.sessions.get(sessionId);
    if (!w) return [];
    this.sessions.delete(sessionId);
    clearTimeout(w.swap);
    for (const t of w.typing.values()) clearInterval(t);
    for (const [t, emoji] of w.reacted) this.quietly("unreact", this.rest.unreact(t.channelId, t.messageId, emoji));
    if (failed) for (const t of w.triggers) if (!t.answerOnly) this.quietly("react", this.rest.react(t.channelId, t.messageId, this.reaction("warning")));
    return w.triggers;
  }

  /** One trigger that never reached the session (the send failed). */
  drop(sessionId: string, trigger: Trigger, failed: boolean): void {
    const w = this.sessions.get(sessionId);
    const i = w ? w.triggers.indexOf(trigger) : -1;
    if (!w || i < 0) return;
    w.triggers.splice(i, 1);
    const worn = w.reacted.get(trigger);
    if (worn) {
      this.quietly("unreact", this.rest.unreact(trigger.channelId, trigger.messageId, worn));
      w.reacted.delete(trigger);
    }
    if (failed && !trigger.answerOnly) this.quietly("react", this.rest.react(trigger.channelId, trigger.messageId, this.reaction("warning")));
    // It wore the reaction: the latest one left takes it back.
    const latest = w.triggers.at(-1);
    if (worn && latest) this.wear(w, latest);
    if (w.triggers.length === 0) {
      clearTimeout(w.swap);
      for (const t of w.typing.values()) clearInterval(t);
      this.sessions.delete(sessionId);
    }
  }

  stopAll(): void {
    for (const w of this.sessions.values()) {
      clearTimeout(w.swap);
      for (const t of w.typing.values()) clearInterval(t);
    }
    this.sessions.clear();
  }

  private quietly(what: string, p: Promise<unknown>): void {
    p.catch((err: unknown) => this.opts.log?.(`discord: ${what} failed: ${describe(err)}`));
  }
}

function refused(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 403 || status === 404;
}

export function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
