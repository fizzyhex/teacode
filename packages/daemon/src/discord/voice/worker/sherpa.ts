// sherpa-onnx engines: Silero VAD per speaker, an offline recogniser, and an
// offline voice. sherpa-onnx-node is loaded from the opt-in voice runtime
// folder by path (it isn't part of the daemon binary: it's native code plus
// onnxruntime). Decoding and synthesis use its async calls, which run on
// libuv's thread pool, so the worker's 20 ms clock keeps time meanwhile.

import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import type { VoiceKnobs } from "../knobs.ts";
import { asrConfig, ttsConfig } from "../models.ts";
import { readWav, SPEECH_RATE, withoutAudioTags, type AsrEngine, type TtsEngine, type VadEngine, type VadStream } from "./engines.ts";

// sherpa-onnx-node has no types; these are the parts used.
interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  isEmpty(): boolean;
  isDetected(): boolean;
  front(external?: boolean): { samples: Float32Array; start: number };
  pop(): void;
  flush(): void;
}
interface SherpaStream {
  acceptWaveform(w: { sampleRate: number; samples: Float32Array }): void;
}
interface SherpaRecognizer {
  createStream(): SherpaStream;
  decodeAsync(s: SherpaStream): Promise<unknown>;
  getResult(s: SherpaStream): { text: string };
}
interface SherpaTts {
  sampleRate: number;
  generateAsync(req: Record<string, unknown>): Promise<{ samples: Float32Array; sampleRate: number }>;
}
export interface Sherpa {
  version?: string;
  Vad: new (config: unknown, bufferSeconds: number) => SherpaVad;
  OfflineRecognizer: { createAsync(config: unknown): Promise<SherpaRecognizer> };
  OfflineTts: { createAsync(config: unknown): Promise<SherpaTts> };
  GenerationConfig: new (opts: Record<string, unknown>) => unknown;
}

export function loadSherpa(entry: string): Sherpa {
  return createRequire(import.meta.url)(entry) as Sherpa;
}

/** Silero's window: 512 samples (32 ms) at 16 kHz. */
const WINDOW = 512;

export function sherpaVad(sherpa: Sherpa, modelPath: string, knobs: () => VoiceKnobs): VadEngine {
  return {
    create(): VadStream {
      const k = knobs();
      const vad = new sherpa.Vad(
        {
          sileroVad: {
            model: modelPath,
            threshold: k.vadThreshold,
            minSilenceDuration: k.vadMinSilenceMs / 1000,
            minSpeechDuration: k.vadMinSpeechMs / 1000,
            maxSpeechDuration: k.vadMaxSpeechMs / 1000,
            windowSize: WINDOW,
          },
          sampleRate: SPEECH_RATE,
          numThreads: 1,
          provider: "cpu",
          debug: 0,
        },
        60,
      );
      let pending = new Float32Array(0);
      const done: Float32Array[] = [];
      const drain = () => {
        while (!vad.isEmpty()) {
          done.push(new Float32Array(vad.front(false).samples));
          vad.pop();
        }
      };
      return {
        accept(samples) {
          const all = new Float32Array(pending.length + samples.length);
          all.set(pending);
          all.set(samples, pending.length);
          let o = 0;
          for (; o + WINDOW <= all.length; o += WINDOW) vad.acceptWaveform(all.subarray(o, o + WINDOW));
          pending = all.slice(o);
          drain();
        },
        get speaking() {
          return vad.isDetected();
        },
        take() {
          return done.splice(0);
        },
        flush() {
          vad.flush();
          drain();
        },
      };
    },
  };
}

export async function sherpaAsr(sherpa: Sherpa, modelDir: string, threads: number): Promise<AsrEngine> {
  const rec = await sherpa.OfflineRecognizer.createAsync(asrConfig(modelDir, threads));
  return {
    async transcribe(samples) {
      const s = rec.createStream();
      s.acceptWaveform({ sampleRate: SPEECH_RATE, samples });
      await rec.decodeAsync(s);
      return rec.getResult(s).text;
    },
  };
}

export async function sherpaTts(sherpa: Sherpa, modelDir: string, threads: number, opts: { speed?: number; speaker?: number } = {}): Promise<TtsEngine> {
  const { config, reference } = ttsConfig(modelDir, threads);
  const tts = await sherpa.OfflineTts.createAsync(config);
  let generationConfig: unknown;
  if (reference) {
    const w = readWav(readFileSync(reference));
    generationConfig = new sherpa.GenerationConfig({
      referenceAudio: w.samples,
      referenceSampleRate: w.sampleRate,
      numSteps: 5,
      extra: { max_reference_audio_len: 10 },
    });
  }
  // One synthesis at a time: a second would only share the same cores.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    sampleRate: tts.sampleRate,
    synth(text, onAudio, signal) {
      const said = withoutAudioTags(text);
      const run = queue.then(async () => {
        if (signal.aborted || !said) return;
        await tts.generateAsync({
          text: said,
          sid: opts.speaker ?? 0,
          speed: opts.speed ?? 1,
          ...(generationConfig ? { generationConfig } : {}),
          // Streams audio as it's made; returning 0 stops the synthesis.
          onProgress: (info: { samples: Float32Array }) => {
            if (signal.aborted) return 0;
            onAudio(new Float32Array(info.samples));
            return 1;
          },
        });
      });
      queue = run.catch(() => {});
      return run;
    },
  };
}
