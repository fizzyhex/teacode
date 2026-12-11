// While a turn works on a Discord message: a reaction on that message and the typing
// indicator in its channel (renewed until the turn ends). No streaming edits. Every
// call may fail (missing permissions, rate limits): that never stops the turn.

import type { DiscordRest } from "./rest.ts";

/** P6 swaps these for application emojis. */
export const WORKING_EMOJI = "☕";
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
}

interface Working {
  triggers: Trigger[];
  typing: Map<string, ReturnType<typeof setInterval>>;
}

export class Presence {
  private readonly sessions = new Map<string, Working>();
  /** Channels where typing failed with a refusal: don't keep asking. */
  private readonly noTyping = new Set<string>();

  constructor(
    private readonly rest: DiscordRest,
    private readonly opts: { typingRenewMs?: number; log?: (msg: string) => void } = {},
  ) {}

  /** Discord messages waiting on the session's current (or next) turn, oldest first. */
  triggers(sessionId: string): readonly Trigger[] {
    return this.sessions.get(sessionId)?.triggers ?? [];
  }

  start(sessionId: string, trigger: Trigger): void {
    let w = this.sessions.get(sessionId);
    if (!w) {
      w = { triggers: [], typing: new Map() };
      this.sessions.set(sessionId, w);
    }
    w.triggers.push(trigger);
    this.quietly("react", this.rest.react(trigger.channelId, trigger.messageId, WORKING_EMOJI));
    const channel = trigger.answerChannelId ?? trigger.channelId;
    if (!w.typing.has(channel)) this.startTyping(w, channel);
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
    for (const t of w.typing.values()) clearInterval(t);
    for (const t of w.triggers) {
      this.quietly("unreact", this.rest.unreact(t.channelId, t.messageId, WORKING_EMOJI));
      if (failed) this.quietly("react", this.rest.react(t.channelId, t.messageId, ERROR_EMOJI));
    }
    return w.triggers;
  }

  /** One trigger that never reached the session (the send failed). */
  drop(sessionId: string, trigger: Trigger, failed: boolean): void {
    const w = this.sessions.get(sessionId);
    const i = w ? w.triggers.indexOf(trigger) : -1;
    if (!w || i < 0) return;
    w.triggers.splice(i, 1);
    this.quietly("unreact", this.rest.unreact(trigger.channelId, trigger.messageId, WORKING_EMOJI));
    if (failed) this.quietly("react", this.rest.react(trigger.channelId, trigger.messageId, ERROR_EMOJI));
    if (w.triggers.length === 0) {
      for (const t of w.typing.values()) clearInterval(t);
      this.sessions.delete(sessionId);
    }
  }

  stopAll(): void {
    for (const w of this.sessions.values()) for (const t of w.typing.values()) clearInterval(t);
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
