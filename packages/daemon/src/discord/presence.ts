// While a turn works on a Discord message: the typing indicator in its channel, where
// it's feedback (owner, 2026-12-18): once when the message arrives, then renewed only
// while the agent reasons or writes its answer (`active`), at most once a TYPING_RENEW_MS.
// Through tool work and other quiet stretches it lapses (Discord's lasts ~10 s a call and
// can't be taken back). No streaming edits; long turns have their progress line
// (progress.ts). Every call may fail (missing permissions, rate limits): that never
// stops the turn.
// Reactions go only on follow-ups: messages sent while a turn already runs, which the
// engine records unread. Each wears its own: `ui:working` (a spinner) while it waits,
// `ui:thinking` (the bubbles) once the agent has read it, off when the turn that read it
// ends or when it's retracted. That is at most one react, one swap and one unreact per
// follow-up; with the unicode fallback (🍵 for both) nothing is swapped. The message that
// starts a turn gets none. A send that fails gets ⚠️ (nothing else would say so); a failed
// turn doesn't (its answer is an error note).
// A follow-up's delivery is known by the engine's message id, which the sender learns only
// once its send returns, and the turn may have read it (even ended) by then: deliveries
// are kept by id until the Discord message is tied to them (`sent`).

import type { InteractionOutlet } from "./outlet.ts";
import type { DiscordRest } from "./rest.ts";

/** The unicode reactions, until the application emoji (`ui:working`, `ui:thinking`, `ui:warning`) are synced. */
export const WORKING_EMOJI = "🍵";

type ReactionKey = "working" | "thinking" | "warning";
export const ERROR_EMOJI = "⚠️";
/** Discord shows typing for ~10 s per call: renewed no sooner than this. */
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
  /** The channels typing shows in, and when it was last asked for there. */
  typing: Map<string, number>;
}

/**
 * A message the engine recorded unread, by its id: how far it got, and the Discord
 * message it came from once known. `done`: the turn that read it ended.
 */
interface FollowUp {
  trigger?: Trigger;
  delivery: "unread" | "read" | "done";
  /** Not tied to a Discord message and already past one turn's end: forgotten at the next. */
  stale?: boolean;
}

export class Presence {
  private readonly sessions = new Map<string, Working>();
  /** Per session, follow-ups by the engine's message id. */
  private readonly followUps = new Map<string, Map<string, FollowUp>>();
  /** What each Discord message wears now (by `channel/message`), and the calls changing it, in order. */
  private readonly worn = new Map<string, { trigger: Trigger; emoji: string }>();
  private readonly queue = new Map<string, Promise<void>>();
  /** Channels where typing failed with a refusal: don't keep asking. */
  private readonly noTyping = new Set<string>();

  constructor(
    private readonly rest: DiscordRest,
    private readonly opts: {
      /** Least time between typing calls in a channel (tests: shorter). */
      typingRenewMs?: number;
      now?: () => number;
      log?: (msg: string) => void;
      /** A reaction's route form (`name:id` once the emoji are synced). */
      reaction?: (key: ReactionKey) => string;
    } = {},
  ) {}

  private reaction(key: ReactionKey): string {
    return this.opts.reaction?.(key) || (key === "warning" ? ERROR_EMOJI : WORKING_EMOJI);
  }

  /** Discord messages waiting on the session's current (or next) turn, oldest first. */
  triggers(sessionId: string): readonly Trigger[] {
    return this.sessions.get(sessionId)?.triggers ?? [];
  }

  /** A Discord message is being sent into the session: typing shows once, there. */
  start(sessionId: string, trigger: Trigger): void {
    let w = this.sessions.get(sessionId);
    if (!w) {
      w = { triggers: [], typing: new Map() };
      this.sessions.set(sessionId, w);
    }
    w.triggers.push(trigger);
    if (trigger.answerOnly) return;
    this.type(w, trigger.answerChannelId ?? trigger.channelId);
  }

  /** The session's agent is reasoning or writing its answer: typing is renewed where it shows, when due. */
  active(sessionId: string): void {
    const w = this.sessions.get(sessionId);
    if (w) for (const channel of w.typing.keys()) this.type(w, channel);
  }

  /**
   * The send of `trigger` returned the engine's id for it. If the engine recorded it unread
   * (a follow-up), it wears the reaction for wherever its delivery got meanwhile.
   */
  sent(sessionId: string, trigger: Trigger, messageId: string): void {
    if (trigger.answerOnly) return;
    const f = this.followUps.get(sessionId)?.get(messageId);
    if (!f) return;
    f.trigger = trigger;
    this.settle(sessionId, messageId, f);
  }

  /** The engine recorded a message unread: a follow-up, whoever sent it. */
  recorded(sessionId: string, messageId: string): void {
    let m = this.followUps.get(sessionId);
    if (!m) this.followUps.set(sessionId, (m = new Map()));
    if (!m.has(messageId)) m.set(messageId, { delivery: "unread" });
  }

  /** A follow-up's delivery changed: read by the agent, or (null) retracted. */
  delivery(sessionId: string, messageId: string, state: "unread" | "read" | null): void {
    const f = this.followUps.get(sessionId)?.get(messageId);
    if (!f) return;
    if (state === null) f.delivery = "done";
    // Queued for the agent's next step and back to unread are both still waiting; read is final.
    else if (f.delivery === "unread") f.delivery = state;
    this.settle(sessionId, messageId, f);
  }

  /** A turn of the session ended: what it read comes off; what it didn't keeps waiting. */
  turnEnded(sessionId: string): void {
    const m = this.followUps.get(sessionId);
    if (!m) return;
    for (const [id, f] of [...m]) {
      if (f.delivery === "read") f.delivery = "done";
      if (f.delivery !== "done") continue;
      // Not tied to a Discord message yet: kept through one turn end, for a send that returns late.
      if (!f.trigger && !f.stale) {
        f.stale = true;
        continue;
      }
      this.settle(sessionId, id, f);
    }
  }

  /** Apply a follow-up's state to its Discord message, and forget it once it's done. */
  private settle(sessionId: string, messageId: string, f: FollowUp): void {
    if (f.delivery === "done" && f.trigger) this.followUps.get(sessionId)?.delete(messageId);
    if (f.trigger) this.sync(f.trigger);
  }

  /**
   * Make a Discord message wear what its follow-ups say: the spinner while any waits, the
   * bubbles once read, nothing after. (One message can be sent on twice, as a held prompt.)
   */
  private sync(trigger: Trigger): void {
    const key = `${trigger.channelId}/${trigger.messageId}`;
    let want: ReactionKey | null = null;
    for (const m of this.followUps.values()) {
      for (const f of m.values()) {
        const t = f.trigger;
        if (!t || t.channelId !== trigger.channelId || t.messageId !== trigger.messageId) continue;
        if (f.delivery === "unread") want = "working";
        else if (f.delivery === "read" && !want) want = "thinking";
      }
    }
    const next = want ? this.reaction(want) : null;
    const old = this.worn.get(key)?.emoji ?? null;
    if (next === old) return;
    if (next) this.worn.set(key, { trigger, emoji: next });
    else this.worn.delete(key);
    this.enqueue(key, async () => {
      if (old) await this.rest.unreact(trigger.channelId, trigger.messageId, old).catch((err: unknown) => this.opts.log?.(`discord: unreact failed: ${describe(err)}`));
      if (next) await this.rest.react(trigger.channelId, trigger.messageId, next).catch((err: unknown) => this.opts.log?.(`discord: react failed: ${describe(err)}`));
    });
  }

  /** One Discord message's reaction calls run in order, so an unreact never overtakes its react. */
  private enqueue(key: string, step: () => Promise<void>): void {
    const run = (this.queue.get(key) ?? Promise.resolve()).then(step);
    this.queue.set(key, run);
    void run.then(() => {
      if (this.queue.get(key) === run) this.queue.delete(key);
    });
  }

  /** One typing call in `channel`, unless one went within the renew gap (or typing was refused there). */
  private type(w: Working, channelId: string): void {
    if (this.noTyping.has(channelId)) return;
    const now = this.opts.now?.() ?? Date.now();
    const last = w.typing.get(channelId);
    if (last !== undefined && now - last < (this.opts.typingRenewMs ?? TYPING_RENEW_MS)) return;
    w.typing.set(channelId, now);
    this.rest.typing(channelId).catch((err: unknown) => {
      if (refused(err)) {
        this.noTyping.add(channelId);
        w.typing.delete(channelId);
      }
      this.opts.log?.(`discord: typing failed: ${describe(err)}`);
    });
  }

  /** The turn's answer is going out: no more typing, and its triggers handed back. */
  finish(sessionId: string): Trigger[] {
    const w = this.sessions.get(sessionId);
    if (!w) return [];
    this.sessions.delete(sessionId);
    return w.triggers;
  }

  /** One trigger that never reached the session; `failed`: the send failed, and it gets ⚠️. */
  drop(sessionId: string, trigger: Trigger, failed: boolean): void {
    const w = this.sessions.get(sessionId);
    const i = w ? w.triggers.indexOf(trigger) : -1;
    if (!w || i < 0) return;
    w.triggers.splice(i, 1);
    if (failed && !trigger.answerOnly) {
      const key = `${trigger.channelId}/${trigger.messageId}`;
      const warning = this.reaction("warning");
      this.enqueue(key, () => this.rest.react(trigger.channelId, trigger.messageId, warning).then(
        () => undefined,
        (err: unknown) => this.opts.log?.(`discord: react failed: ${describe(err)}`),
      ));
    }
    if (w.triggers.length === 0) this.sessions.delete(sessionId);
  }

  /** The session is gone: its follow-ups with it (their reactions stay where they are). */
  forget(sessionId: string): void {
    this.followUps.delete(sessionId);
  }

  stopAll(): void {
    this.sessions.clear();
    this.followUps.clear();
    this.worn.clear();
  }
}

function refused(err: unknown): boolean {
  const status = (err as { status?: number })?.status;
  return status === 403 || status === 404;
}

export function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
