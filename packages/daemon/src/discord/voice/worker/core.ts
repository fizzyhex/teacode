// One voice call as the worker runs it: a link (Discord's, or the rig's fake),
// the hearing and the mouth, on one 20 ms clock. It reports what it hears and
// says to the daemon (protocol.ts) and takes what to say back.

import type { VoiceKnobs } from "../knobs.ts";
import type { VoiceToDaemon } from "../protocol.ts";
import { FRAME_MS, type Engines, type TtsEngine } from "./engines.ts";
import { Hearing } from "./hearing.ts";
import { Mouth, framesDue } from "./mouth.ts";
import { SoundBed, type SoundBank } from "./sfx.ts";

/** What a call is carried over: Discord (discord-link.ts) or the rig's fake (evals/voice). */
export interface VoiceLink {
  /** Each speaker's audio as it comes: mono, 48 kHz, about 20 ms at a time. */
  onAudio(cb: (userId: string, mono48k: Float32Array) => void): void;
  /** A speaker left the call. */
  onGone?(cb: (userId: string) => void): void;
  /** One 20 ms frame of the agent's audio: 48 kHz interleaved 16-bit stereo. */
  frame(pcm: Buffer): void;
  silence(): void;
  speaking(on: boolean): void;
  destroy(): void;
}

export interface CoreOptions {
  guildId: string;
  link: VoiceLink;
  engines: Engines;
  knobs: VoiceKnobs;
  mode: "talk" | "listen";
  send: (msg: VoiceToDaemon) => void;
  /** The working sounds (sounds.ts); absent: none. */
  sounds?: SoundBank;
  now?: () => number;
  /** Make an ElevenLabs voice from gathered speech (worker/elevenlabs.ts); absent in tests. */
  cloneVoice?: (opts: { apiKey: string; name: string; wav48k: Float32Array }) => Promise<string>;
  /** Off: the caller drives tick() (tests). */
  clock?: boolean;
}

export class VoiceCore {
  readonly hearing: Hearing;
  readonly mouth: Mouth;
  private mode: "talk" | "listen";
  private knobs: VoiceKnobs;
  private readonly now: () => number;
  private readonly send: (msg: VoiceToDaemon) => void;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cooldownUntil = 0;
  /** Someone talking over the agent: it's paused until it's clear whether they meant to. */
  private interruption: { userId: string; onset: number; at: number; quietSince?: number } | null = null;
  private readonly localTts: TtsEngine | undefined;
  private readonly bed: SoundBed | null;

  constructor(private readonly opts: CoreOptions) {
    this.mode = opts.mode;
    this.knobs = opts.knobs;
    this.now = opts.now ?? (() => performance.timeOrigin + performance.now());
    this.send = opts.send;
    const guildId = opts.guildId;
    this.localTts = opts.engines.tts;
    this.hearing = new Hearing(opts.engines, this.knobs, this.now, {
      speech: (userId, state, at) => this.send({ t: "speech", guildId, userId, state, at }),
      utterance: (u) => {
        this.heardWhilePaused(u);
        this.send({ t: "utterance", guildId, ...u });
      },
      log: (msg) => this.send({ t: "log", msg }),
    });
    this.mouth = new Mouth(
      opts.engines.tts,
      this.knobs,
      this.now,
      { frame: (pcm) => opts.link.frame(pcm), speaking: (on) => opts.link.speaking(on), silence: () => opts.link.silence() },
      {
        playing: (replyId, chunk, text, state, at) => this.send({ t: "playing", guildId, replyId, chunk, text, state, at }),
        said: (replyId, spoken, at) => this.send({ t: "said", guildId, replyId, spoken, at }),
        dropped: (replyId, reason, unspoken) => this.send({ t: "dropped", guildId, replyId, reason, unspoken }),
        log: (msg) => this.send({ t: "log", msg }),
      },
      (now) => this.floorFree(now),
    );
    this.bed = opts.sounds ? new SoundBed(opts.sounds, () => this.knobs) : null;
    this.mouth.setBed(this.bed);
    opts.link.onAudio((userId, mono) => this.hearing.hear(userId, mono));
    opts.link.onGone?.((userId) => this.hearing.forget(userId));
    if (opts.clock !== false) this.startClock();
  }

  setMode(mode: "talk" | "listen"): void {
    this.mode = mode;
    if (mode === "listen") {
      this.mouth.hush(undefined, "stopped");
      this.bed?.clear();
    }
  }

  setKnobs(k: VoiceKnobs): void {
    this.knobs = k;
    this.hearing.setKnobs(k);
    this.mouth.setKnobs(k);
  }

  /** Speak in this voice (null: the local one). */
  setTts(tts: TtsEngine | null): void {
    this.mouth.setTts(tts ?? this.localTts);
  }

  say(replyId: string, text: string, final: boolean): void {
    if (this.mode !== "talk") {
      if (final) this.send({ t: "dropped", guildId: this.opts.guildId, replyId, reason: "listening", unspoken: text ? [text] : [] });
      return;
    }
    this.mouth.say(replyId, text, final);
  }

  /** Typing on or off, or a task cue: only while the agent talks in the call. */
  sfx(msg: { typing?: boolean; cue?: "complete" | "fail" }): void {
    if (!this.bed || this.mode !== "talk" || this.knobs.sfxVolume <= 0) return void this.bed?.typing(false);
    if (msg.typing !== undefined) this.bed.typing(msg.typing);
    if (msg.cue) this.bed.cue(msg.cue);
  }

  hush(replyId: string | undefined, reason: string): void {
    this.mouth.hush(replyId, reason);
  }

  clone(msg: { userId: string; name: string; seconds: number; apiKey: string; cloneId: string }): void {
    const guildId = this.opts.guildId;
    const report = (m: Omit<Extract<VoiceToDaemon, { t: "clone" }>, "t" | "guildId" | "cloneId">) =>
      this.send({ t: "clone", guildId, cloneId: msg.cloneId, ...m });
    report({ state: "listening", seconds: 0 });
    let lastReported = 0;
    this.hearing.capture(
      msg.userId,
      msg.cloneId,
      msg.seconds,
      (wav48k) => {
        report({ state: "making", seconds: msg.seconds });
        if (!this.opts.cloneVoice) return report({ state: "failed", error: "voice cloning isn't available here" });
        this.opts
          .cloneVoice({ apiKey: msg.apiKey, name: msg.name, wav48k })
          .then((voiceId) => report({ state: "done", voiceId }))
          .catch((err: unknown) => report({ state: "failed", error: err instanceof Error ? err.message : String(err) }));
      },
      (got) => {
        // A progress report every few seconds of speech.
        if (got - lastReported >= 5) {
          lastReported = got;
          report({ state: "listening", seconds: Math.floor(got) });
        }
      },
    );
  }

  cancelClone(cloneId: string): void {
    this.hearing.cancelCapture(cloneId);
  }

  /** One step of the 20 ms clock. */
  tick(): void {
    this.hearing.tick();
    this.checkBargeIn();
    this.mouth.tick();
  }

  destroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.mouth.close();
    this.hearing.close();
    this.opts.link.destroy();
  }

  private floorFree(now: number): boolean {
    if (this.mode !== "talk" || now < this.cooldownUntil) return false;
    if (this.hearing.anyoneTalking()) return false;
    return now - this.hearing.lastSpeechEnd >= this.knobs.speakAfterSilenceMs;
  }

  /**
   * Someone talking over the agent pauses it at once. It stops for good when
   * they meant it: they keep talking (bargeInConfirmMs), or what they said
   * comes out as words (heardWhilePaused). A sound that comes to nothing (a
   * cough, a door, the agent's own voice through someone's speakers) and it
   * carries on from a little before where it paused.
   */
  private checkBargeIn(): void {
    const now = this.now();
    if (this.interruption) return this.whilePaused(now);
    const replyId = this.mouth.current;
    if (!replyId || !this.mouth.playing) return;
    const over = this.hearing.talking().find((t) => now - t.onset >= this.knobs.bargeInMinSpeechMs);
    if (!over || !this.mouth.pause()) return;
    this.interruption = { userId: over.userId, onset: over.onset, at: now };
  }

  private whilePaused(now: number): void {
    const i = this.interruption!;
    // The reply went (hushed, or the call's mode changed): nothing to come back to.
    if (!this.mouth.current || !this.mouth.isPaused) {
      this.interruption = null;
      return;
    }
    const talking = this.hearing.talking();
    const long = talking.find((t) => now - t.onset >= this.knobs.bargeInConfirmMs);
    if (long) return this.stopFor(long.userId, now, long.onset);
    if (talking.length > 0) {
      i.quietSince = undefined;
      return;
    }
    i.quietSince ??= now;
    const waited = now - i.at >= this.knobs.bargeInMaxPauseMs;
    // What they said may still be on its way to words.
    if (this.hearing.transcribing > 0 && !waited) return;
    if (now - i.quietSince < this.knobs.falseInterruptionMs && !waited) return;
    this.interruption = null;
    this.mouth.resume();
    this.send({ t: "log", msg: `carried on: what ${i.userId} said over it came to nothing` });
  }

  /** Paused, and what someone said comes out as words: they meant it. */
  private heardWhilePaused(u: { userId: string; text: string; startedAt: number; endedAt: number }): void {
    const i = this.interruption;
    if (!i || u.endedAt < i.onset || !meantIt(u.text, this.knobs.bargeInMinWords)) return;
    this.stopFor(u.userId, this.now(), u.startedAt);
  }

  private stopFor(userId: string, now: number, onset: number): void {
    this.interruption = null;
    const replyId = this.mouth.current;
    if (!replyId) return;
    const [gone] = this.mouth.hush(replyId, "bargeIn");
    this.cooldownUntil = now + this.knobs.bargeInCooldownMs;
    this.send({
      t: "bargeIn",
      guildId: this.opts.guildId,
      replyId,
      userId,
      spoken: gone?.spoken ?? [],
      unspoken: gone?.unspoken ?? [],
      at: now,
      stopMs: now - onset,
    });
  }

  private startClock(): void {
    const t0 = this.now();
    let done = 0;
    // A 5 ms timer catching up on the 20 ms frames due: setInterval alone drifts.
    this.timer = setInterval(() => {
      const due = framesDue(t0, this.now(), done);
      // Far behind (the process stalled): skip ahead rather than burst.
      const n = due > 10 ? 1 : due;
      if (due > 10) done += due - 1;
      for (let i = 0; i < n; i++) {
        done++;
        this.tick();
      }
    }, FRAME_MS / 4);
  }
}

/** Words enough to mean an interruption: `minWords` of them, or one that asks it to stop. */
export function meantIt(text: string, minWords: number): boolean {
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  if (words.length >= minWords) return true;
  return words.length === 1 && /^(stop|wait|hold|hang|shush|quiet|pause|enough|no|nope)$/.test(words[0]!);
}
