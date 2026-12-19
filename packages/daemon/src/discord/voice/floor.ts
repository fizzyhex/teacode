// When the agent gets a turn in a voice call. It joins in freely (it isn't only
// answering when named), but it never takes a turn while someone is talking,
// and lines aren't sent one model call each: what was said since its last turn
// goes in together once the conversation pauses. Whether it then speaks is the
// model's call (it can stay quiet); this only decides when it gets to consider.
//
// Pure logic on an injected clock and timer, so tests and the rig drive it.

import type { VoiceKnobs } from "./knobs.ts";

export interface HeardLine {
  userId: string;
  text: string;
  startedAt: number;
  endedAt: number;
}

export interface FloorTimers {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const realTimers: FloorTimers = {
  now: () => performance.timeOrigin + performance.now(),
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface FloorActions {
  /** Give the agent a turn with these lines (said since its last one, in order). */
  turn(lines: HeardLine[]): void;
  /** The floor freed itself: a turn it handed over never started. */
  stalled?(why: string): void;
}

/** How long a handed-over turn may take to start before the floor stops waiting for it. */
export const TURN_START_TIMEOUT_MS = 30_000;

export class VoiceFloor {
  private pending: HeardLine[] = [];
  private readonly talking = new Set<string>();
  private busy = false;
  private lastTurnAt = -Infinity;
  private lastSpeechEndAt = -Infinity;
  private timer: unknown = null;
  private startWatch: unknown = null;

  constructor(
    private knobs: () => VoiceKnobs,
    private readonly actions: FloorActions,
    private readonly timers: FloorTimers = realTimers,
  ) {}

  /** Lines waiting for the agent's next turn. */
  get waiting(): readonly HeardLine[] {
    return this.pending;
  }

  speech(userId: string, state: "start" | "end", at?: number): void {
    if (state === "start") {
      this.talking.add(userId);
      this.cancel();
    } else {
      this.talking.delete(userId);
      this.lastSpeechEndAt = Math.max(this.lastSpeechEndAt, at ?? this.timers.now());
      this.schedule();
    }
  }

  heard(line: HeardLine): void {
    this.pending.push(line);
    this.schedule();
  }

  /** A person left: they aren't talking any more. */
  gone(userId: string): void {
    this.talking.delete(userId);
    this.schedule();
  }

  /** A turn runs in the session (ours, or one a typed message started). */
  turnStarted(): void {
    this.unwatch();
    this.busy = true;
    this.lastTurnAt = this.timers.now();
    this.cancel();
  }

  turnEnded(): void {
    this.unwatch();
    this.busy = false;
    this.schedule();
  }

  close(): void {
    this.cancel();
    this.unwatch();
    this.pending = [];
  }

  /** Who the floor is waiting on, for the voice log. */
  describe(): string {
    return `${this.pending.length} line(s) waiting, ${this.busy ? "busy" : "free"}, ${this.talking.size} talking`;
  }

  private unwatch(): void {
    if (this.startWatch !== null) this.timers.clear(this.startWatch);
    this.startWatch = null;
  }

  private cancel(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    this.cancel();
    if (this.pending.length === 0 || this.busy || this.talking.size > 0) return;
    const k = this.knobs();
    const now = this.timers.now();
    const lastEnd = Math.max(this.lastSpeechEndAt, ...this.pending.map((l) => l.endedAt));
    const due = Math.max(lastEnd + k.replyDelayMs, this.lastTurnAt + k.minTurnGapMs);
    this.timer = this.timers.set(() => this.fire(), Math.max(0, due - now));
  }

  private fire(): void {
    this.timer = null;
    if (this.pending.length === 0 || this.busy || this.talking.size > 0) return;
    const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
    // Lines too slight for a turn of their own ("yeah") wait, and go in with the next one.
    if (!this.pending.some((l) => words(l.text) >= this.knobs().minWordsForTurn)) return;
    const lines = this.pending;
    this.pending = [];
    // Marked busy at once: the engine's turn.started comes a moment later.
    this.busy = true;
    this.lastTurnAt = this.timers.now();
    // A turn that never starts (the message went nowhere) mustn't hold the floor for the rest of the call.
    this.unwatch();
    this.startWatch = this.timers.set(() => {
      this.startWatch = null;
      if (!this.busy) return;
      this.busy = false;
      this.actions.stalled?.(`a turn handed over ${TURN_START_TIMEOUT_MS / 1000} s ago never started`);
      this.schedule();
    }, TURN_START_TIMEOUT_MS);
    this.actions.turn(lines);
  }
}
