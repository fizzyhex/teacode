// Hearing: each speaker's audio through their own voice detector, then the
// recogniser. Discord sends every speaker's audio separately, so who said what
// needs no diarization: an utterance is one user's by construction.

import type { VoiceKnobs } from "../knobs.ts";
import { DISCORD_RATE, FRAME_MS, FRAME_SAMPLES, resample, SPEECH_RATE, type Engines, type VadStream } from "./engines.ts";

export interface HearingEvents {
  speech(userId: string, state: "start" | "end", at: number): void;
  utterance(u: { userId: string; text: string; startedAt: number; endedAt: number; transcribeMs: number }): void;
  log(msg: string): void;
}

interface Capture {
  id: string;
  /** Seconds of speech wanted. */
  seconds: number;
  frames: Float32Array[];
  got: number;
  done: (samples48k: Float32Array) => void;
}

interface Speaker {
  vad: VadStream;
  /** When their last audio arrived (Discord sends nothing in silence). */
  lastAudioAt: number;
  /** When silence was last fed for them, so it is fed in real time. */
  lastFillAt: number;
  speaking: boolean;
  /** Estimated start of the current (or last) speech. */
  onset: number;
  /** The last 300 ms of their audio (48 kHz), so a capture keeps the start of each utterance. */
  recent: Float32Array[];
  capture?: Capture;
}

const RECENT_FRAMES = 15;
/** The least time a transcription gets before it's given up on (it gets three times its audio's length otherwise). */
const TRANSCRIBE_MIN_LIMIT_MS = 20_000;

export class Hearing {
  private readonly speakers = new Map<string, Speaker>();
  private queue: Promise<void> = Promise.resolve();
  /** When anyone last stopped talking. */
  lastSpeechEnd = 0;
  /** Utterances waiting for (or in) the recogniser. */
  transcribing = 0;
  closed = false;

  constructor(
    private readonly engines: Pick<Engines, "vad" | "asr">,
    private knobs: VoiceKnobs,
    private readonly now: () => number,
    private readonly events: HearingEvents,
  ) {}

  setKnobs(k: VoiceKnobs): void {
    this.knobs = k;
  }

  /** 20 ms (or so) of one speaker's audio: mono, 48 kHz. */
  hear(userId: string, mono48k: Float32Array): void {
    if (this.closed) return;
    const at = this.now();
    const s = this.speaker(userId, at);
    s.lastAudioAt = at;
    s.lastFillAt = at;
    s.recent.push(mono48k);
    if (s.recent.length > RECENT_FRAMES) s.recent.shift();
    if (s.capture && s.speaking) this.captureFrame(s, mono48k);
    this.feed(userId, s, resample(mono48k, DISCORD_RATE, SPEECH_RATE), at);
  }

  /** Called every frame: a speaker Discord has gone quiet for gets silence, so their utterance can end. */
  tick(): void {
    if (this.closed) return;
    const at = this.now();
    for (const [userId, s] of this.speakers) {
      if (at - s.lastAudioAt < this.knobs.packetGapMs) continue;
      // Silence in real time, up to now, while anything could still be ending.
      const due = Math.floor((at - s.lastFillAt) / FRAME_MS);
      if (due <= 0 || (!s.speaking && at - s.lastAudioAt > this.knobs.vadMinSilenceMs + 1_000)) continue;
      s.lastFillAt += due * FRAME_MS;
      this.feed(userId, s, new Float32Array(due * (FRAME_SAMPLES / 3)), at);
    }
  }

  /** Who is talking now, earliest first, with when they started. */
  talking(): { userId: string; onset: number }[] {
    return [...this.speakers.entries()]
      .filter(([, s]) => s.speaking)
      .map(([userId, s]) => ({ userId, onset: s.onset }))
      .sort((a, b) => a.onset - b.onset);
  }

  anyoneTalking(): boolean {
    for (const s of this.speakers.values()) if (s.speaking) return true;
    return false;
  }

  /** Gather `seconds` of a user's speech (their audio only); `done` gets it at 48 kHz. */
  capture(userId: string, id: string, seconds: number, done: (samples48k: Float32Array) => void, progress?: (got: number) => void): void {
    const s = this.speaker(userId, this.now());
    s.capture = { id, seconds, frames: [], got: 0, done };
    this.progress.set(id, progress ?? (() => {}));
  }

  cancelCapture(id: string): void {
    for (const s of this.speakers.values()) if (s.capture?.id === id) s.capture = undefined;
    this.progress.delete(id);
  }

  private readonly progress = new Map<string, (got: number) => void>();

  forget(userId: string): void {
    const s = this.speakers.get(userId);
    this.speakers.delete(userId);
    // Gone mid-sentence: they've stopped talking, or the call would wait on them for good.
    if (s?.speaking) this.events.speech(userId, "end", this.now());
  }

  close(): void {
    this.closed = true;
    this.speakers.clear();
  }

  private speaker(userId: string, at: number): Speaker {
    let s = this.speakers.get(userId);
    if (!s) {
      s = { vad: this.engines.vad.create(), lastAudioAt: at, lastFillAt: at, speaking: false, onset: 0, recent: [] };
      this.speakers.set(userId, s);
    }
    return s;
  }

  private feed(userId: string, s: Speaker, samples16k: Float32Array, at: number): void {
    s.vad.accept(samples16k);
    const speaking = s.vad.speaking;
    if (speaking && !s.speaking) {
      s.speaking = true;
      s.onset = at - this.knobs.vadMinSpeechMs;
      // The capture keeps the start the detector needed to be sure.
      if (s.capture) for (const f of s.recent) this.captureFrame(s, f);
      this.events.speech(userId, "start", s.onset);
    } else if (!speaking && s.speaking) {
      s.speaking = false;
      const end = at - this.knobs.vadMinSilenceMs;
      this.lastSpeechEnd = Math.max(this.lastSpeechEnd, end);
      this.events.speech(userId, "end", end);
    }
    for (const utterance of s.vad.take()) this.transcribe(userId, utterance, s.onset, Math.max(s.onset, at - this.knobs.vadMinSilenceMs));
  }

  private captureFrame(s: Speaker, frame: Float32Array): void {
    const c = s.capture;
    if (!c) return;
    c.frames.push(frame);
    c.got += frame.length / DISCORD_RATE;
    this.progress.get(c.id)?.(c.got);
    if (c.got < c.seconds) return;
    s.capture = undefined;
    this.progress.delete(c.id);
    const all = new Float32Array(c.frames.reduce((n, f) => n + f.length, 0));
    let o = 0;
    for (const f of c.frames) {
      all.set(f, o);
      o += f.length;
    }
    c.done(all);
  }

  /** One at a time, in the order they ended: transcription is seconds of CPU. */
  private transcribe(userId: string, samples: Float32Array, startedAt: number, endedAt: number): void {
    this.transcribing++;
    this.queue = this.queue.then(async () => {
      if (this.closed) return;
      const t0 = this.now();
      // One that never finishes would hold up everything heard after it.
      const limitMs = Math.max(TRANSCRIBE_MIN_LIMIT_MS, (samples.length / SPEECH_RATE) * 1000 * 3);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const text = (
          await Promise.race([
            this.engines.asr.transcribe(samples),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`gave up after ${Math.round(limitMs / 1000)} s`)), limitMs);
            }),
          ])
        ).trim();
        if (text && !this.closed) this.events.utterance({ userId, text, startedAt, endedAt, transcribeMs: this.now() - t0 });
      } catch (err) {
        this.events.log(`transcription failed: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        clearTimeout(timer);
        this.transcribing--;
      }
    });
  }
}
