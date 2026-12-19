// Every timing and size that shapes how the voice agent takes turns, in one
// place. The naturalness hill-climb tunes these (with the voice writing guide,
// voice.md): change a default here, or pass overrides to the rig
// (`bun evals/voice/rig.ts --knob replyDelayMs=200`).
//
// Times are milliseconds. "Speech" means the voice detector (Silero VAD) heard
// someone talking, not that Discord sent packets: Discord clients send noise
// and breathing too, and stop sending entirely in silence.

export interface VoiceKnobs {
  // --- Hearing -------------------------------------------------------------
  /** Silero VAD's speech probability threshold (0..1). Higher: fewer false starts, misses quiet speech. */
  vadThreshold: number;
  /** Silence that ends an utterance. Shorter: faster replies, but pauses mid-sentence split it. */
  vadMinSilenceMs: number;
  /** Speech shorter than this is ignored (coughs, clicks). */
  vadMinSpeechMs: number;
  /** An utterance this long is cut and transcribed anyway, so a monologue still reaches the agent. */
  vadMaxSpeechMs: number;
  /** Discord sends nothing while someone is silent: after this gap, silence is fed to their detector. */
  packetGapMs: number;

  // --- Taking a turn -------------------------------------------------------
  /**
   * After an utterance ends and nobody is talking, how long to wait before the
   * agent gets a turn to consider speaking. Speech in this window restarts it.
   */
  replyDelayMs: number;
  /** The least time between the starts of two of the agent's turns (keeps model calls down in a busy call). */
  minTurnGapMs: number;
  /** Utterances shorter than this many words don't give the agent a turn by themselves ("mm", "yeah"); they wait and go in with the next turn. */
  minWordsForTurn: number;

  // --- Speaking ------------------------------------------------------------
  /** The agent starts a reply only after this much silence from everyone (it never talks over people). */
  speakAfterSilenceMs: number;
  /** A reply still unspoken this long after it was written is dropped (the moment has passed). */
  staleReplyMs: number;
  /** The first spoken chunk is cut at the first sentence end past this many characters (low: speaks sooner). */
  firstChunkMinChars: number;
  /** Later chunks gather sentences up to about this many characters (fewer, smoother TTS calls). */
  chunkTargetChars: number;
  /** A chunk with no sentence end is cut at a comma or space past this many characters. */
  chunkMaxChars: number;
  /** Silence between spoken chunks of one reply. */
  interChunkGapMs: number;

  // --- Being interrupted (barge-in) -----------------------------------------
  /** Someone talking this long over the agent pauses it. Lower: pauses sooner, and for more coughs. */
  bargeInMinSpeechMs: number;
  /** Paused, it stops for good once they've talked this long without a break. */
  bargeInConfirmMs: number;
  /** ...or once what they said comes out as at least this many words (or a one-word "stop", "wait"). */
  bargeInMinWords: number;
  /** Paused, and they've been quiet this long with no words to show for it: it was noise, and it carries on. */
  falseInterruptionMs: number;
  /** The longest it stays paused before carrying on. */
  bargeInMaxPauseMs: number;
  /** Carrying on, it goes back this far, so the words cut off are heard again. */
  resumeRewindMs: number;
  /** After a barge-in, the agent waits at least this long before it may speak again. */
  bargeInCooldownMs: number;

  // --- Working sounds (typing, task cues) -------------------------------------
  /** Level of the typing and cue sounds (1: as recorded in voice/sounds/; 0: off). */
  sfxVolume: number;
  /** How loud they stay under the agent's speech (0..1 of sfxVolume). */
  sfxDuck: number;
  /** Shortest and longest pause between typing phrases. */
  typingGapMinMs: number;
  typingGapMaxMs: number;
  /** A completed tool call's cue waits this long: another call starting meanwhile replaces it (a burst gets one cue, at its end). */
  completeCueDelayMs: number;
  /** The least time between two cues. */
  cueGapMs: number;
}

export const DEFAULT_VOICE_KNOBS: VoiceKnobs = {
  vadThreshold: 0.5,
  vadMinSilenceMs: 400,
  vadMinSpeechMs: 160,
  vadMaxSpeechMs: 20_000,
  packetGapMs: 60,

  replyDelayMs: 600,
  minTurnGapMs: 1_500,
  minWordsForTurn: 2,

  speakAfterSilenceMs: 300,
  staleReplyMs: 20_000,
  firstChunkMinChars: 12,
  chunkTargetChars: 160,
  chunkMaxChars: 240,
  interChunkGapMs: 0,

  bargeInMinSpeechMs: 180,
  bargeInConfirmMs: 1_500,
  bargeInMinWords: 2,
  falseInterruptionMs: 1_000,
  bargeInMaxPauseMs: 5_000,
  resumeRewindMs: 400,
  bargeInCooldownMs: 1_000,

  sfxVolume: 1,
  sfxDuck: 0.45,
  typingGapMinMs: 120,
  typingGapMaxMs: 900,
  completeCueDelayMs: 700,
  cueGapMs: 1_500,
};

/** DEFAULT_VOICE_KNOBS with `overrides` (unknown keys and non-numbers are ignored). */
export function voiceKnobs(overrides: Partial<Record<keyof VoiceKnobs, unknown>> = {}): VoiceKnobs {
  const out: VoiceKnobs = { ...DEFAULT_VOICE_KNOBS };
  for (const [k, v] of Object.entries(overrides)) {
    if (k in out && typeof v === "number" && Number.isFinite(v)) (out as unknown as Record<string, number>)[k] = v;
  }
  return out;
}
