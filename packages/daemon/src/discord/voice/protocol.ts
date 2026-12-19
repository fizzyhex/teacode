// What the daemon and the voice worker (worker/main.ts) say to each other: one
// JSON object per line on the worker's stdin and stdout. The worker holds the
// voice connections and does the audio work (Opus, DAVE, speech detection,
// transcription, speech); the daemon decides what the agent hears and says.
//
// Why a separate process: sherpa-onnx and DAVE are native add-ons, and
// transcription and speech are seconds of CPU at a time. In the worker a crash
// or a stall costs the call, never the daemon (its gateway heartbeats, its HTTP
// server, everyone's turns).

import type { VoiceKnobs } from "./knobs.ts";

export { lineParser } from "../../sandbox/protocol.ts";

/** Where the opt-in voice runtime put its native parts (see runtime.ts). */
export interface VoiceRuntimePaths {
  /** davey's .node (DAVE end-to-end encryption). */
  daveyNode: string;
  /** sherpa-onnx-node's entry file. */
  sherpaJs: string;
  /** opusscript's entry file (it loads its .wasm from beside it). */
  opusJs: string;
}

/** A speech model on disk, as models.ts lays it out. */
export interface VoiceModelFiles {
  id: string;
  kind: "vad" | "asr" | "tts";
  /** The model's folder (or file, for the VAD). */
  path: string;
}

export interface ElevenLabsVoice {
  apiKey: string;
  voiceId: string;
  /** ElevenLabs model id; default eleven_v4_turbo (fast, and takes audio tags). */
  modelId?: string;
}

export type DaemonToVoice =
  | {
      t: "init";
      runtime: VoiceRuntimePaths;
      models: { vad?: VoiceModelFiles; asr?: VoiceModelFiles; tts?: VoiceModelFiles };
      knobs: VoiceKnobs;
      /** CPU threads per speech model (transcription, speech). */
      threads?: number;
    }
  | { t: "knobs"; knobs: VoiceKnobs }
  | {
      t: "join";
      guildId: string;
      channelId: string;
      /** The bot's own user id. */
      userId: string;
      /** listen: never speaks (replies go to the text chat). */
      mode: "talk" | "listen";
    }
  | { t: "mode"; guildId: string; mode: "talk" | "listen" }
  /** Discord's VOICE_STATE_UPDATE for the bot itself, and VOICE_SERVER_UPDATE, passed on. */
  | { t: "voiceState"; guildId: string; data: unknown }
  | { t: "voiceServer"; guildId: string; data: unknown }
  /** Someone left the call. */
  | { t: "userLeft"; guildId: string; userId: string }
  | { t: "leave"; guildId: string }
  /** A piece of a reply to say: `final` closes the reply. */
  | { t: "say"; guildId: string; replyId: string; text: string; final?: boolean }
  /** Drop a reply (or everything queued, without `replyId`) and stop talking. */
  | { t: "hush"; guildId: string; replyId?: string; reason: "stale" | "replaced" | "stopped" }
  /** The turn ended: chunks before `index` (its last message's first) that haven't started are passed over. */
  | { t: "skip"; guildId: string; replyId: string; index: number }
  /** Say replies in this ElevenLabs voice from now on (null: back to the local voice). */
  | { t: "voice"; guildId: string; elevenlabs: ElevenLabsVoice | null }
  /** Gather `seconds` of the user's speech, then make an ElevenLabs instant voice clone from it. */
  | { t: "clone"; guildId: string; userId: string; name: string; seconds: number; apiKey: string; cloneId: string }
  /** A voice clip (worker/clip.ts), in this voice (null: the local one). */
  | { t: "clip"; clipId: string; text: string; elevenlabs: ElevenLabsVoice | null }
  | { t: "cancelClone"; guildId: string; cloneId: string }
  /** The agent's working sounds: typing on or off while it works, or a cue for a tool call that completed or failed. */
  | { t: "sfx"; guildId: string; typing?: boolean; cue?: "complete" | "fail" }
  | { t: "shutdown" };

export type VoiceToDaemon =
  | { t: "ready"; versions: Record<string, string> }
  | { t: "initFailed"; error: string }
  /** A gateway payload (opcode 4) for the daemon's gateway to send. */
  | { t: "gateway"; guildId: string; payload: unknown }
  | { t: "status"; guildId: string; state: "connecting" | "ready" | "disconnected" | "destroyed"; error?: string }
  /** Someone started or stopped talking (the voice detector, not Discord's packets). */
  | { t: "speech"; guildId: string; userId: string; state: "start" | "end"; at: number }
  | { t: "utterance"; guildId: string; userId: string; text: string; startedAt: number; endedAt: number; transcribeMs: number }
  /** The agent's audio: a chunk of a reply started or finished playing. */
  | { t: "playing"; guildId: string; replyId: string; chunk: number; text: string; state: "start" | "end"; at: number }
  /** A reply finished: everything queued for it was said (`spoken`: the chunks that played). */
  | { t: "said"; guildId: string; replyId: string; spoken: string[]; at: number }
  /** Someone talked over the agent and it stopped. `spoken`: what it got out, `unspoken`: what it didn't. */
  | { t: "bargeIn"; guildId: string; replyId: string; userId: string; spoken: string[]; unspoken: string[]; at: number; stopMs: number }
  /** A reply was dropped before it was said (`hush`, or the moment passed). */
  | { t: "dropped"; guildId: string; replyId: string; reason: string; unspoken: string[] }
  | { t: "clone"; guildId: string; cloneId: string; state: "listening" | "making" | "done" | "failed"; seconds?: number; voiceId?: string; error?: string }
  /** A clip made (`ogg` in base64), or why not. */
  | { t: "clip"; clipId: string; ogg?: string; durationSecs?: number; waveform?: string; error?: string }
  | { t: "log"; msg: string };
