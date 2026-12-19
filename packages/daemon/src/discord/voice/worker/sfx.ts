// The agent's working sounds, mixed into what it sends to the call: typing
// while it works (tool calls, writing files), and a short cue when a tool call
// completes or fails.
//
// Typing is a handful of phrases cut from one recording at its natural pauses
// (sounds/typing-*.wav). They play in a random order with short random gaps, so
// the bed never repeats the same way, and it fades in and out instead of
// starting or stopping mid-keystroke. The cues are one-shots played over it.
// Everything is 48 kHz mono, the rate the mouth sends at.

import { FRAME_SAMPLES } from "./engines.ts";

export interface SoundBank {
  /** Typing phrases (each a few seconds, cut at pauses). */
  typing: Float32Array[];
  /** A tool call completed. */
  complete: Float32Array[];
  /** A tool call failed. */
  fail: Float32Array[];
}

export interface SoundLevels {
  /** Overall level of the working sounds (1: as recorded in sounds/). */
  sfxVolume: number;
  /** How loud they stay while the agent is talking (0..1 of sfxVolume). */
  sfxDuck: number;
  /** Shortest and longest pause between typing phrases. */
  typingGapMinMs: number;
  typingGapMaxMs: number;
}

const FRAME_MS = 20;
/** Fades, in frames: typing comes in over 100 ms and goes out over 200 ms. */
const FADE_IN = 5;
const FADE_OUT = 10;
/** At most this many cues sound at once; another one waits out the oldest. */
const MAX_CUES = 2;

interface Playing {
  audio: Float32Array;
  offset: number;
}

export class SoundBed {
  private want = false;
  private gain = 0;
  private phrase: Playing | null = null;
  private lastPhrase = -1;
  private gapFrames = 0;
  private readonly cues: Playing[] = [];
  private lastCue: Record<"complete" | "fail", number> = { complete: -1, fail: -1 };

  constructor(
    private readonly bank: SoundBank,
    private readonly levels: () => SoundLevels,
    private readonly random: () => number = Math.random,
  ) {}

  /** Typing on (the agent is working) or off (it fades out). */
  typing(on: boolean): void {
    this.want = on && this.bank.typing.length > 0;
  }

  get typingOn(): boolean {
    return this.want;
  }

  /** A one-shot: a tool call completed or failed. */
  cue(kind: "complete" | "fail"): void {
    const list = this.bank[kind];
    if (list.length === 0) return;
    const i = this.pick(list.length, this.lastCue[kind]);
    this.lastCue[kind] = i;
    if (this.cues.length >= MAX_CUES) this.cues.shift();
    this.cues.push({ audio: list[i]!, offset: 0 });
  }

  /** Whether anything is (or is about to be) heard. */
  get active(): boolean {
    return this.want || this.gain > 0 || this.cues.length > 0;
  }

  /** Stop everything at once (leaving the call). */
  clear(): void {
    this.want = false;
    this.gain = 0;
    this.phrase = null;
    this.cues.length = 0;
  }

  /**
   * The next 20 ms (960 samples), or null when there's nothing to play.
   * `talking`: the agent is speaking, so the sounds sit lower under it.
   */
  frame(talking: boolean): Float32Array | null {
    if (!this.active) return null;
    const lv = this.levels();
    const level = lv.sfxVolume * (talking ? lv.sfxDuck : 1);
    const out = new Float32Array(FRAME_SAMPLES);
    this.typingInto(out, level, lv);
    for (const c of [...this.cues]) {
      const n = Math.min(FRAME_SAMPLES, c.audio.length - c.offset);
      for (let i = 0; i < n; i++) out[i]! += c.audio[c.offset + i]! * level;
      c.offset += n;
      if (c.offset >= c.audio.length) this.cues.splice(this.cues.indexOf(c), 1);
    }
    return out;
  }

  private typingInto(out: Float32Array, level: number, lv: SoundLevels): void {
    const from = this.gain;
    const to = this.want ? Math.min(1, from + 1 / FADE_IN) : Math.max(0, from - 1 / FADE_OUT);
    this.gain = to;
    if (from === 0 && to === 0) {
      this.phrase = null;
      return;
    }
    let o = 0;
    while (o < FRAME_SAMPLES) {
      if (this.gapFrames > 0) {
        // A pause between phrases: this frame's rest stays quiet.
        this.gapFrames--;
        return;
      }
      if (!this.phrase) {
        const i = this.pick(this.bank.typing.length, this.lastPhrase);
        this.lastPhrase = i;
        this.phrase = { audio: this.bank.typing[i]!, offset: 0 };
      }
      const p = this.phrase;
      const n = Math.min(FRAME_SAMPLES - o, p.audio.length - p.offset);
      for (let i = 0; i < n; i++) {
        // The fade moves across the frame, so it's a ramp, not a step.
        const g = from + ((to - from) * (o + i)) / FRAME_SAMPLES;
        out[o + i] = p.audio[p.offset + i]! * g * level;
      }
      o += n;
      p.offset += n;
      if (p.offset >= p.audio.length) {
        this.phrase = null;
        const span = Math.max(0, lv.typingGapMaxMs - lv.typingGapMinMs);
        this.gapFrames = Math.round((lv.typingGapMinMs + this.random() * span) / FRAME_MS);
      }
    }
  }

  /** A random index, not `last` when there's a choice. */
  private pick(n: number, last: number): number {
    if (n <= 1) return 0;
    const i = Math.floor(this.random() * (n - 1));
    return i >= last && last >= 0 ? i + 1 : i;
  }
}

/** 16-bit PCM mono WAV (as in sounds/) to samples in -1..1. */
export function decodeWav(buf: ArrayBuffer): Float32Array {
  const v = new DataView(buf);
  if (v.getUint32(0, false) !== 0x52494646 || v.getUint32(8, false) !== 0x57415645) throw new Error("not a WAV file");
  let p = 12;
  let channels = 1;
  let bits = 16;
  while (p + 8 <= v.byteLength) {
    const id = v.getUint32(p, false);
    const size = v.getUint32(p + 4, true);
    if (id === 0x666d7420) {
      channels = v.getUint16(p + 10, true);
      bits = v.getUint16(p + 22, true);
    } else if (id === 0x64617461) {
      if (bits !== 16 || channels !== 1) throw new Error("expected 16-bit mono");
      const n = Math.floor(Math.min(size, v.byteLength - p - 8) / 2);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = v.getInt16(p + 8 + i * 2, true) / 32768;
      return out;
    }
    p += 8 + size + (size % 2);
  }
  throw new Error("no audio in the WAV file");
}
