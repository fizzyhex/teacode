// The speech models Discord voice can use: sherpa-onnx's published builds,
// downloaded on request into `<home>/voice/models/<id>`. Each entry says what
// it adds (for Settings) and how sherpa-onnx loads it (for the worker).
//
// Picked by CPU benchmarks on the owner's test box (see the handoff,
// .claude/handoff/discord-voice.md): transcription and speech must run on the
// CPU there, because the GPU belongs to the model server.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download";

export interface VoiceModelSpec {
  id: string;
  kind: "vad" | "asr" | "tts";
  /** For Settings: what it is, in a few words. */
  label: string;
  /** Download size, for Settings. */
  mb: number;
  url: string;
  /** A .tar.bz2 to unpack into its folder; else a single file. */
  archive: boolean;
  licence: string;
}

export const VOICE_MODELS: VoiceModelSpec[] = [
  {
    id: "silero-vad",
    kind: "vad",
    label: "Silero voice detector",
    mb: 1,
    url: `${RELEASES}/asr-models/silero_vad.onnx`,
    archive: false,
    licence: "MIT",
  },
  {
    id: "parakeet-tdt-0.6b-v2-int8",
    kind: "asr",
    label: "Parakeet TDT 0.6B (English, most accurate, slower)",
    mb: 482,
    url: `${RELEASES}/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2`,
    archive: true,
    licence: "CC-BY-4.0",
  },
  {
    id: "parakeet-tdt-110m-int8",
    kind: "asr",
    label: "Parakeet TDT 110M (English, small and fast)",
    mb: 108,
    url: `${RELEASES}/asr-models/sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8.tar.bz2`,
    archive: true,
    licence: "CC-BY-4.0",
  },
  {
    id: "pocket-tts-int8",
    kind: "tts",
    label: "Pocket TTS (English, natural, streams)",
    mb: 98,
    url: `${RELEASES}/tts-models/sherpa-onnx-pocket-tts-int8-2026-01-26.tar.bz2`,
    archive: true,
    licence: "CC-BY-4.0",
  },
  {
    id: "kokoro-int8-multi-lang-v1_1",
    kind: "tts",
    label: "Kokoro (many voices, slower on CPU)",
    mb: 147,
    url: `${RELEASES}/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2`,
    archive: true,
    licence: "Apache-2.0",
  },
];

/**
 * What "Install voice" fetches when the owner picks nothing else. On the test
 * box's CPU (2 threads), Parakeet 110M transcribes an utterance in about a
 * quarter of a second at 4.9% WER; the 0.6B is more accurate (3.4%) but takes
 * about a second, which the agent's reply would wait on. Pocket is the only
 * voice that starts in about a second and keeps ahead of playback there.
 */
export const DEFAULT_VOICE_MODELS = { vad: "silero-vad", asr: "parakeet-tdt-110m-int8", tts: "pocket-tts-int8" } as const;

export function voiceModel(id: string): VoiceModelSpec | undefined {
  return VOICE_MODELS.find((m) => m.id === id);
}

/** `<home>/voice/models/<id>` (the VAD: a single file in it). */
export function modelDir(home: string, id: string): string {
  return join(home, "voice", "models", id);
}

/** The folder an archive unpacked to (archives hold one top folder), or the folder itself. */
export function modelRoot(dir: string): string {
  if (!existsSync(dir)) return dir;
  const entries = readdirSync(dir, { withFileTypes: true });
  const sub = entries.filter((e) => e.isDirectory());
  return sub.length === 1 && entries.length === 1 ? join(dir, sub[0]!.name) : dir;
}

const find = (dir: string, re: RegExp): string | undefined => {
  const f = readdirSync(dir).find((n) => re.test(n));
  return f ? join(dir, f) : undefined;
};

/** sherpa-onnx's OfflineRecognizer config for a model folder. */
export function asrConfig(dir: string, threads: number): Record<string, unknown> {
  const root = modelRoot(dir);
  const tokens = find(root, /tokens\.txt$/) ?? "";
  let model: Record<string, unknown>;
  if (find(root, /^joiner/)) {
    model = { transducer: { encoder: find(root, /^encoder/), decoder: find(root, /^decoder/), joiner: find(root, /^joiner/) }, modelType: "nemo_transducer" };
  } else if (/sense-voice/i.test(root)) {
    model = { senseVoice: { model: find(root, /^model.*int8\.onnx$/) ?? find(root, /^model.*\.onnx$/), language: "en", useInverseTextNormalization: 1 } };
  } else if (/whisper/i.test(root)) {
    model = { whisper: { encoder: find(root, /encoder\.int8\.onnx$/), decoder: find(root, /decoder\.int8\.onnx$/), language: "", task: "transcribe" } };
  } else if (/moonshine/i.test(root)) {
    model = { moonshine: { preprocessor: find(root, /^preprocess/), encoder: find(root, /^encode/), uncachedDecoder: find(root, /^uncached/), cachedDecoder: find(root, /^cached/) } };
  } else {
    throw new Error(`Don't know how to load the speech recogniser in ${root}`);
  }
  return {
    featConfig: { sampleRate: 16000, featureDim: 80 },
    decodingMethod: "greedy_search",
    modelConfig: { ...model, tokens, numThreads: threads, provider: "cpu", debug: 0 },
  };
}

/** sherpa-onnx's OfflineTts config for a model folder, and what each request needs. */
export function ttsConfig(dir: string, threads: number): { config: Record<string, unknown>; reference?: string } {
  const root = modelRoot(dir);
  const tokens = find(root, /^tokens\.txt$/) ?? "";
  let model: Record<string, unknown>;
  let reference: string | undefined;
  if (/pocket/i.test(root)) {
    model = {
      pocket: {
        lmFlow: find(root, /^lm_flow/),
        lmMain: find(root, /^lm_main/),
        encoder: find(root, /^encoder/),
        decoder: find(root, /^decoder/),
        textConditioner: find(root, /^text_conditioner/),
        vocabJson: join(root, "vocab.json"),
        tokenScoresJson: join(root, "token_scores.json"),
      },
    };
    // Pocket TTS speaks in the voice of a short reference recording.
    reference = existsSync(join(root, "test_wavs")) ? find(join(root, "test_wavs"), /^bria\.wav$/) : undefined;
  } else if (/kokoro/i.test(root)) {
    const lexicon = [find(root, /^lexicon-us-en\.txt$/), find(root, /^lexicon-zh\.txt$/)].filter(Boolean).join(",");
    model = { kokoro: { model: find(root, /^model.*\.onnx$/), voices: find(root, /^voices\.bin$/), tokens, ...(lexicon ? { lexicon, lang: "en-us" } : {}) } };
  } else {
    throw new Error(`Don't know how to load the voice in ${root}`);
  }
  return { config: { model: { ...model, numThreads: threads, provider: "cpu", debug: 0 }, maxNumSentences: 1 }, ...(reference ? { reference } : {}) };
}
