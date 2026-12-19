// The speech engines the voice worker runs on, as interfaces: the real ones
// are sherpa-onnx's (sherpa.ts) and ElevenLabs' (elevenlabs.ts); tests and the
// rig can give their own. Plus the small audio helpers they share.

/** Discord's audio: 48 kHz, 20 ms Opus frames. */
export const DISCORD_RATE = 48_000;
export const FRAME_MS = 20;
export const FRAME_SAMPLES = (DISCORD_RATE * FRAME_MS) / 1000; // 960
/** The speech models' rate. */
export const SPEECH_RATE = 16_000;

/** One speaker's voice detector. */
export interface VadStream {
  /** Feed 16 kHz mono audio. */
  accept(samples: Float32Array): void;
  /** Speech is going on now. */
  readonly speaking: boolean;
  /** Finished utterances since the last call (16 kHz mono). */
  take(): Float32Array[];
  /** End any utterance in progress now (it comes out of take()). */
  flush(): void;
}

export interface VadEngine {
  create(): VadStream;
}

export interface AsrEngine {
  /** 16 kHz mono speech to text. */
  transcribe(samples: Float32Array): Promise<string>;
}

/**
 * Audio tags ("[whisper]", "[laughs]") are for ElevenLabs; a local voice
 * would read them out, so they come out of what it's given.
 */
export function withoutAudioTags(text: string): string {
  return text.replace(/\[[a-z][a-z' -]{0,30}\]/gi, " ").replace(/\s+/g, " ").trim();
}

export interface TtsEngine {
  /** The rate of the audio it makes. */
  readonly sampleRate: number;
  /**
   * Say `text`: audio comes to `onAudio` as it's made (mono, `sampleRate`).
   * Resolves when done; `signal` stops it early.
   */
  synth(text: string, onAudio: (samples: Float32Array) => void, signal: AbortSignal): Promise<void>;
}

export interface Engines {
  vad: VadEngine;
  asr: AsrEngine;
  /** None: this device can only listen. */
  tts?: TtsEngine;
}

/** Linear resampling: plenty for speech going to Opus or to a recogniser. */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const out = new Float32Array(Math.floor((samples.length * to) / from));
  const step = from / to;
  for (let i = 0; i < out.length; i++) {
    const x = i * step;
    const i0 = Math.floor(x);
    const f = x - i0;
    const a = samples[i0] ?? 0;
    const b = samples[i0 + 1] ?? a;
    out[i] = a + (b - a) * f;
  }
  return out;
}

/** Interleaved 16-bit stereo PCM (what Opus decodes to) to mono float. */
export function stereoInt16ToMono(pcm: Uint8Array | Buffer): Float32Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const frames = Math.floor(pcm.byteLength / 4);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) out[i] = (view.getInt16(i * 4, true) + view.getInt16(i * 4 + 2, true)) / 65536;
  return out;
}

/** Mono float to interleaved 16-bit stereo PCM. */
export function monoToStereoInt16(samples: Float32Array): Buffer {
  const out = Buffer.alloc(samples.length * 4);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]!));
    const s = Math.round(v * 32767);
    out.writeInt16LE(s, i * 4);
    out.writeInt16LE(s, i * 4 + 2);
  }
  return out;
}

/** A WAV file (16-bit mono) of float samples. */
export function wavFile(samples: Float32Array, rate: number): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** A WAV file's samples as mono float (PCM 16-bit or 32-bit float; channels averaged). */
export function readWav(buf: Uint8Array): { samples: Float32Array; sampleRate: number } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const tag = (o: number) => String.fromCharCode(buf[o]!, buf[o + 1]!, buf[o + 2]!, buf[o + 3]!);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("not a WAV file");
  let o = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | null = null;
  while (o + 8 <= buf.byteLength) {
    const id = tag(o);
    const size = view.getUint32(o + 4, true);
    if (id === "fmt ") {
      fmt = { format: view.getUint16(o + 8, true), channels: view.getUint16(o + 10, true), rate: view.getUint32(o + 12, true), bits: view.getUint16(o + 22, true) };
    } else if (id === "data" && fmt) {
      const bytes = fmt.bits / 8;
      const frames = Math.floor(Math.min(size, buf.byteLength - o - 8) / (bytes * fmt.channels));
      const out = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let c = 0; c < fmt.channels; c++) {
          const p = o + 8 + (i * fmt.channels + c) * bytes;
          sum += fmt.format === 3 ? view.getFloat32(p, true) : bytes === 2 ? view.getInt16(p, true) / 32768 : view.getInt32(p, true) / 2147483648;
        }
        out[i] = sum / fmt.channels;
      }
      return { samples: out, sampleRate: fmt.rate };
    }
    o += 8 + size + (size % 2);
  }
  throw new Error("WAV file has no audio");
}
