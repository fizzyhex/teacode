// The mouth: turns a reply's text chunks into audio and plays it, 20 ms at a
// time. It speaks only into a silence (never over someone), synthesises each
// chunk as soon as its text arrives (so audio is ready when the floor is), and
// stops within a frame when someone talks over it (barge-in, decided by core.ts).

import type { VoiceKnobs } from "../knobs.ts";
import { DISCORD_RATE, FRAME_MS, FRAME_SAMPLES, monoToStereoInt16, resample, type TtsEngine } from "./engines.ts";
import type { SoundBed } from "./sfx.ts";

export interface MouthEvents {
  playing(replyId: string, chunk: number, text: string, state: "start" | "end", at: number): void;
  said(replyId: string, spoken: string[], at: number): void;
  dropped(replyId: string, reason: string, unspoken: string[]): void;
  log(msg: string): void;
}

export interface MouthOutput {
  /** One 20 ms frame: 48 kHz interleaved 16-bit stereo. */
  frame(pcm: Buffer): void;
  /** Discord's speaking flag (others' clients show the ring). */
  speaking(on: boolean): void;
  /** 20 ms of nothing after speech, so the receiver's decoder fades out instead of guessing. */
  silence(): void;
}

interface Chunk {
  index: number;
  text: string;
  /** 48 kHz mono audio made so far, not yet played. */
  audio: Float32Array[];
  offset: number;
  synthDone: boolean;
  failed?: boolean;
  started: boolean;
}

interface Reply {
  id: string;
  chunks: Chunk[];
  final: boolean;
  createdAt: number;
  started: boolean;
  /** Index of the chunk playing. */
  playing: number;
  spoken: string[];
  abort: AbortController;
  synthesizing?: Promise<void>;
}

/** Whether the floor is free for the agent to start a reply. */
export type FloorCheck = (now: number) => boolean;

const SILENCE_FRAMES = 5;

export class Mouth {
  private readonly replies: Reply[] = [];
  private tts: TtsEngine | undefined;
  private talking = false;
  private silenceLeft = 0;
  private gapUntil = 0;
  /** The working sounds (typing, cues), mixed under speech; null: none. */
  private bed: SoundBed | null = null;
  private bedOn = false;

  constructor(
    tts: TtsEngine | undefined,
    private knobs: VoiceKnobs,
    private readonly now: () => number,
    private readonly out: MouthOutput,
    private readonly events: MouthEvents,
    private readonly floorFree: FloorCheck,
  ) {
    this.tts = tts;
  }

  setKnobs(k: VoiceKnobs): void {
    this.knobs = k;
  }

  /** Speak with another voice from the next chunk on (ElevenLabs, or back to the local one). */
  setTts(tts: TtsEngine | undefined): void {
    this.tts = tts;
  }

  setBed(bed: SoundBed | null): void {
    this.bed = bed;
  }

  get canSpeak(): boolean {
    return Boolean(this.tts);
  }

  /** Audio is going out (or a reply has started and is between chunks). */
  get playing(): boolean {
    return this.talking;
  }

  /** The reply being said, if any. */
  get current(): string | null {
    const r = this.replies[0];
    return r?.started ? r.id : null;
  }

  say(replyId: string, text: string, final: boolean): void {
    let r = this.replies.find((x) => x.id === replyId);
    if (!r) {
      r = { id: replyId, chunks: [], final: false, createdAt: this.now(), started: false, playing: 0, spoken: [], abort: new AbortController() };
      this.replies.push(r);
    }
    if (text.trim()) {
      r.chunks.push({ index: r.chunks.length, text: text.trim(), audio: [], offset: 0, synthDone: false, started: false });
      this.synthesize(r);
    }
    if (final) r.final = true;
    // A reply with nothing to say is done at once.
    if (r.final && r.chunks.length === 0) this.finish(r, false);
  }

  /** Drop a reply (or all of them) and stop talking now. Returns what was dropped unsaid. */
  hush(replyId: string | undefined, reason: string): { replyId: string; spoken: string[]; unspoken: string[] }[] {
    const gone: { replyId: string; spoken: string[]; unspoken: string[] }[] = [];
    for (const r of [...this.replies]) {
      if (replyId && r.id !== replyId) continue;
      const unspoken = r.chunks.slice(r.started ? r.playing : 0).map((c) => c.text);
      // A chunk cut off mid-way counts as unspoken: the listener lost its end.
      gone.push({ replyId: r.id, spoken: [...r.spoken], unspoken });
      this.drop(r, reason, unspoken);
    }
    return gone;
  }

  close(): void {
    for (const r of [...this.replies]) r.abort.abort();
    this.replies.length = 0;
    this.bed?.clear();
    if (this.talking || this.bedOn) this.out.speaking(false);
    this.talking = false;
    this.bedOn = false;
  }

  /**
   * The 20 ms clock (core.ts drives it in real time): speech, with the working
   * sounds mixed under it (quieter while it talks), or the sounds alone.
   * Only speech counts as talking: the sounds never hold the floor or get barged in on.
   */
  tick(): void {
    const speech = this.speechStep(this.now());
    const bed = this.bed?.frame(this.talking) ?? null;
    if (speech instanceof Float32Array) {
      if (bed) for (let i = 0; i < speech.length; i++) speech[i]! += bed[i]!;
      return this.out.frame(monoToStereoInt16(speech));
    }
    if (bed) {
      if (!this.bedOn && !this.talking) this.out.speaking(true);
      this.bedOn = true;
      return this.out.frame(monoToStereoInt16(bed));
    }
    if (this.bedOn) {
      this.bedOn = false;
      // The sounds ended with nothing said: a short silence, then the speaking ring goes off.
      if (!this.talking && this.silenceLeft === 0) this.silenceLeft = SILENCE_FRAMES;
    }
    if (speech === "silence") {
      this.out.silence();
      if (this.silenceLeft === 0 && !this.talking) this.out.speaking(false);
    }
  }

  /** This frame's speech: audio, a trailing silence frame, or nothing. */
  private speechStep(now: number): Float32Array | "silence" | null {
    if (this.silenceLeft > 0) {
      this.silenceLeft--;
      return "silence";
    }
    this.expire(now);
    const r = this.replies[0];
    if (!r) return null;
    if (!r.started) {
      if (r.chunks.length === 0 || !this.floorFree(now)) return null;
      // Wait for the first chunk to have something to say: starting into an underrun stutters.
      if (r.chunks[0]!.audio.length === 0 && !r.chunks[0]!.synthDone) return null;
      r.started = true;
      this.talking = true;
      if (!this.bedOn) this.out.speaking(true);
    }
    if (now < this.gapUntil) return null;
    const chunk = r.chunks[r.playing];
    if (!chunk) {
      if (r.final) this.finish(r, true);
      return null;
    }
    if (!chunk.started) {
      chunk.started = true;
      this.events.playing(r.id, chunk.index, chunk.text, "start", now);
    }
    const frame = this.take(chunk);
    if (frame) return frame;
    if (!chunk.synthDone) return null; // still being made: an underrun
    this.events.playing(r.id, chunk.index, chunk.text, "end", now);
    if (!chunk.failed) r.spoken.push(chunk.text);
    r.playing++;
    if (this.knobs.interChunkGapMs > 0) this.gapUntil = now + this.knobs.interChunkGapMs;
    if (r.playing >= r.chunks.length && r.final) this.finish(r, true);
    return null;
  }

  /** The next 960 samples of a chunk's audio, padded at its very end; null if not made yet. */
  private take(c: Chunk): Float32Array | null {
    const avail = c.audio.reduce((n, a) => n + a.length, 0) - c.offset;
    if (avail <= 0 || (avail < FRAME_SAMPLES && !c.synthDone)) return null;
    const out = new Float32Array(FRAME_SAMPLES);
    let need = Math.min(FRAME_SAMPLES, avail);
    let o = 0;
    while (need > 0) {
      const head = c.audio[0]!;
      const n = Math.min(need, head.length - c.offset);
      out.set(head.subarray(c.offset, c.offset + n), o);
      o += n;
      need -= n;
      c.offset += n;
      if (c.offset >= head.length) {
        c.audio.shift();
        c.offset = 0;
      }
    }
    return out;
  }

  private synthesize(r: Reply): void {
    if (r.synthesizing) return;
    const tts = this.tts;
    if (!tts) return;
    r.synthesizing = (async () => {
      for (;;) {
        const chunk = r.chunks.find((c) => !c.synthDone);
        if (!chunk || r.abort.signal.aborted) break;
        const engine = this.tts ?? tts;
        try {
          await engine.synth(
            chunk.text,
            (samples) => {
              if (!r.abort.signal.aborted && samples.length > 0) chunk.audio.push(resample(samples, engine.sampleRate, DISCORD_RATE));
            },
            r.abort.signal,
          );
        } catch (err) {
          if (!r.abort.signal.aborted) {
            chunk.failed = true;
            this.events.log(`speech failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        chunk.synthDone = true;
      }
      r.synthesizing = undefined;
      // Text that came while the last chunk was being made.
      if (!r.abort.signal.aborted && r.chunks.some((c) => !c.synthDone)) this.synthesize(r);
    })();
  }

  private expire(now: number): void {
    for (const r of [...this.replies]) {
      if (r.started || now - r.createdAt < this.knobs.staleReplyMs) continue;
      this.drop(r, "stale", r.chunks.map((c) => c.text));
    }
  }

  private drop(r: Reply, reason: string, unspoken: string[]): void {
    r.abort.abort();
    const i = this.replies.indexOf(r);
    if (i >= 0) this.replies.splice(i, 1);
    if (r.started) this.stopAudio();
    this.events.dropped(r.id, reason, unspoken);
  }

  private finish(r: Reply, played: boolean): void {
    const i = this.replies.indexOf(r);
    if (i >= 0) this.replies.splice(i, 1);
    if (played) this.stopAudio();
    this.events.said(r.id, r.spoken, this.now());
  }

  private stopAudio(): void {
    if (!this.talking) return;
    this.talking = false;
    this.gapUntil = 0;
    this.silenceLeft = SILENCE_FRAMES;
  }
}

/** Frames due on a 20 ms clock started at `t0`, given how many have gone. */
export function framesDue(t0: number, now: number, done: number): number {
  return Math.max(0, Math.floor((now - t0) / FRAME_MS) - done);
}
