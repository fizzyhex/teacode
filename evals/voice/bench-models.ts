// CPU benchmark of sherpa-onnx speech models for teacode's Discord voice.
//   bun evals/voice/bench-models.ts --sherpa <path to sherpa-onnx-node/sherpa-onnx.js> --models <dir of unpacked sherpa-onnx models> --testset <dir of 16 kHz WAVs + transcripts.json> [--threads 2] [--limit 40] [--only name,...]
// ASR: word error rate and decode time on real speech (LibriSpeech sample) plus
// TTS-rendered conversational lines. TTS: time to first audio, real-time factor,
// and round-trip intelligibility (WER of the best ASR on its output).
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (n: string, d?: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : d;
};
const sherpa = createRequire(import.meta.path)(flag("sherpa")!);
const modelsDir = flag("models")!;
const testDir = flag("testset")!;
const threads = Number(flag("threads", "2"));
const limit = Number(flag("limit", "40"));
const only = flag("only")?.split(",");

const CONVERSATION = [
  "Hey, did anyone catch the match last night?",
  "I think we should push the release to Thursday.",
  "Can you remind me what the second option was?",
  "That's a good point, but the numbers don't add up.",
  "My cat knocked the router off the shelf again.",
  "We need about forty two gigabytes for the new build.",
  "Honestly I'd rather order pizza than cook tonight.",
  "Does the meeting start at half past three or four?",
  "Okay, let me share my screen for a second.",
  "Wait, say that again, I missed the last part.",
  "The weather in Edinburgh has been awful all week.",
  "Could you look up how long the train to Leeds takes?",
];

function norm(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\bforty two\b/g, "42")
    .split(/\s+/)
    .filter(Boolean);
}
function wer(ref: string, hyp: string): { errors: number; words: number } {
  const r = norm(ref), h = norm(hyp);
  const d = Array.from({ length: r.length + 1 }, (_, i) => [i, ...Array(h.length).fill(0)]);
  for (let j = 1; j <= h.length; j++) d[0]![j] = j;
  for (let i = 1; i <= r.length; i++)
    for (let j = 1; j <= h.length; j++)
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (r[i - 1] === h[j - 1] ? 0 : 1));
  return { errors: d[r.length]![h.length]!, words: r.length };
}

function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const out = new Float32Array(Math.floor((samples.length * to) / from));
  for (let i = 0; i < out.length; i++) {
    const x = (i * from) / to, i0 = Math.floor(x), f = x - i0;
    out[i] = (samples[i0] ?? 0) * (1 - f) + (samples[i0 + 1] ?? 0) * f;
  }
  return out;
}

const find = (dir: string, re: RegExp) => readdirSync(dir).find((f) => re.test(f));

function asrConfig(dir: string): { kind: "offline" | "online"; config: any } | null {
  const p = (f?: string) => (f ? join(dir, f) : "");
  const tokens = p(find(dir, /tokens\.txt$/));
  const base = { featConfig: { sampleRate: 16000, featureDim: 80 }, decodingMethod: "greedy_search" };
  if (/streaming-zipformer/.test(dir)) {
    return {
      kind: "online",
      config: {
        ...base,
        modelConfig: {
          transducer: { encoder: p(find(dir, /^encoder.*int8\.onnx$/) ?? find(dir, /^encoder.*\.onnx$/)), decoder: p(find(dir, /^decoder.*\.onnx$/)), joiner: p(find(dir, /^joiner.*int8\.onnx$/) ?? find(dir, /^joiner.*\.onnx$/)) },
          tokens, numThreads: threads, provider: "cpu",
        },
        enableEndpoint: 1,
      },
    };
  }
  let model: any;
  if (find(dir, /^joiner/)) model = { transducer: { encoder: p(find(dir, /^encoder/)), decoder: p(find(dir, /^decoder/)), joiner: p(find(dir, /^joiner/)) }, modelType: "nemo_transducer" };
  else if (/sense-voice/.test(dir)) model = { senseVoice: { model: p(find(dir, /^model.*int8\.onnx$/) ?? find(dir, /^model.*\.onnx$/)), language: "en", useInverseTextNormalization: 1 } };
  else if (/whisper/.test(dir)) model = { whisper: { encoder: p(find(dir, /encoder\.int8\.onnx$/)), decoder: p(find(dir, /decoder\.int8\.onnx$/)), language: "", task: "transcribe" } };
  else if (/moonshine/.test(dir)) model = { moonshine: { preprocessor: p(find(dir, /^preprocess/)), encoder: p(find(dir, /^encode/)), uncachedDecoder: p(find(dir, /^uncached/)), cachedDecoder: p(find(dir, /^cached/)) } };
  else return null;
  return { kind: "offline", config: { ...base, modelConfig: { ...model, tokens, numThreads: threads, provider: "cpu" } } };
}

function ttsConfig(dir: string): any | null {
  const p = (f?: string) => (f ? join(dir, f) : "");
  const tokens = p(find(dir, /^tokens\.txt$/));
  const dataDir = existsSync(join(dir, "espeak-ng-data")) ? join(dir, "espeak-ng-data") : "";
  let model: any;
  if (/kokoro/.test(dir)) {
    const lex = [find(dir, /^lexicon-us-en\.txt$/), find(dir, /^lexicon-zh\.txt$/)].filter(Boolean).map((f) => p(f)).join(",");
    model = { kokoro: { model: p(find(dir, /^model.*\.onnx$/)), voices: p(find(dir, /^voices\.bin$/)), tokens, dataDir, ...(lex ? { lexicon: lex, lang: "en-us" } : {}) } };
  } else if (/kitten/.test(dir)) model = { kitten: { model: p(find(dir, /^model.*\.onnx$/)), voices: p(find(dir, /^voices\.bin$/)), tokens, dataDir } };
  else if (/piper|vits/.test(dir)) model = { vits: { model: p(find(dir, /\.onnx$/)), tokens, dataDir } };
  else if (/pocket/.test(dir)) model = { pocket: { lmFlow: p(find(dir, /^lm_flow/)), lmMain: p(find(dir, /^lm_main/)), encoder: p(find(dir, /^encoder/)), decoder: p(find(dir, /^decoder/)), textConditioner: p(find(dir, /^text_conditioner/)), vocabJson: p("vocab.json"), tokenScoresJson: p("token_scores.json") } };
  else return null;
  return { model: { ...model, numThreads: threads, provider: "cpu", debug: 0 }, maxNumSentences: 1 };
}

async function makeRecognizer(dir: string) {
  const c = asrConfig(dir);
  if (!c) return null;
  if (c.kind === "online") {
    const rec = new sherpa.OnlineRecognizer(c.config);
    return {
      async decode(samples: Float32Array): Promise<string> {
        const s = rec.createStream();
        // Fed in 100 ms chunks as audio arrives; only the work after the last chunk is latency.
        for (let i = 0; i < samples.length; i += 1600) {
          s.acceptWaveform({ sampleRate: 16000, samples: samples.subarray(i, i + 1600) });
          while (rec.isReady(s)) rec.decode(s);
        }
        const tail = new Float32Array(8000);
        const t0 = performance.now();
        s.acceptWaveform({ sampleRate: 16000, samples: tail });
        s.inputFinished();
        while (rec.isReady(s)) rec.decode(s);
        lastTail = performance.now() - t0;
        return rec.getResult(s).text;
      },
      streaming: true,
    };
  }
  const rec = await sherpa.OfflineRecognizer.createAsync(c.config);
  return {
    async decode(samples: Float32Array): Promise<string> {
      const s = rec.createStream();
      s.acceptWaveform({ sampleRate: 16000, samples });
      await rec.decodeAsync(s);
      return rec.getResult(s).text;
    },
    streaming: false,
  };
}
let lastTail = 0;

const out: any = { threads, cpu: (await import("node:os")).cpus()[0]?.model, asr: [], tts: [] };
const dirs = readdirSync(modelsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).filter((d) => !only || only.some((o) => d.includes(o)));
const real = (JSON.parse(readFileSync(join(testDir, "transcripts.json"), "utf8")) as { file: string; text: string }[]).slice(0, limit).map((r) => {
  const w = sherpa.readWave(join(testDir, r.file));
  return { text: r.text, samples: resample(w.samples, w.sampleRate, 16000) as Float32Array };
});

// TTS first: its output is also ASR test material (conversational lines).
const synth: { voice: string; text: string; samples: Float32Array }[] = [];
for (const d of dirs) {
  const cfg = ttsConfig(join(modelsDir, d));
  if (!cfg) continue;
  try {
    const t0 = performance.now();
    const tts = await sherpa.OfflineTts.createAsync(cfg);
    const loadMs = performance.now() - t0;
    const firsts: number[] = [], rtfs: number[] = [];
    let gen: any = undefined;
    if (/pocket/.test(d)) { const w = sherpa.readWave(join(modelsDir, d, "test_wavs", "bria.wav")); gen = new sherpa.GenerationConfig({ referenceAudio: w.samples, referenceSampleRate: w.sampleRate, numSteps: 5, extra: { max_reference_audio_len: 10 } }); }
    for (const text of CONVERSATION) {
      const s0 = performance.now();
      let first = 0;
      const audio = await tts.generateAsync({ text, sid: 0, speed: 1.0, ...(gen ? { generationConfig: gen } : {}), onProgress: () => { if (!first) first = performance.now() - s0; return 1; } });
      const total = performance.now() - s0;
      firsts.push(first || total);
      rtfs.push(total / 1000 / (audio.samples.length / audio.sampleRate));
      synth.push({ voice: d, text, samples: resample(audio.samples, audio.sampleRate, 16000) });
    }
    const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]!;
    out.tts.push({ model: d, sampleRate: tts.sampleRate, speakers: tts.numSpeakers, loadMs: Math.round(loadMs), firstAudioMedMs: Math.round(med(firsts)), firstAudioMaxMs: Math.round(Math.max(...firsts)), rtfMed: +med(rtfs).toFixed(3) });
    console.error("tts", d, JSON.stringify(out.tts.at(-1)));
  } catch (e) {
    out.tts.push({ model: d, error: (e as Error).message });
  }
}

for (const d of dirs) {
  let rec: Awaited<ReturnType<typeof makeRecognizer>>;
  try {
    const t0 = performance.now();
    rec = await makeRecognizer(join(modelsDir, d));
    if (!rec) continue;
    const loadMs = performance.now() - t0;
    let errs = 0, words = 0, audioS = 0, decMs = 0;
    const lat: number[] = [];
    for (const u of real) {
      const s0 = performance.now();
      const hyp = await rec.decode(u.samples);
      const ms = rec.streaming ? lastTail : performance.now() - s0;
      decMs += performance.now() - s0;
      audioS += u.samples.length / 16000;
      lat.push(ms);
      const w = wer(u.text, hyp);
      errs += w.errors;
      words += w.words;
    }
    const perVoice: Record<string, { errors: number; words: number }> = {};
    const shortLat: number[] = [];
    for (const u of synth) {
      const s0 = performance.now();
      const hyp = await rec.decode(u.samples);
      shortLat.push(rec.streaming ? lastTail : performance.now() - s0);
      const w = wer(u.text, hyp);
      const v = (perVoice[u.voice] ??= { errors: 0, words: 0 });
      v.errors += w.errors;
      v.words += w.words;
    }
    const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0;
    out.asr.push({
      model: d,
      streaming: rec.streaming,
      loadMs: Math.round(loadMs),
      realWerPct: +((100 * errs) / words).toFixed(2),
      realRtf: +(decMs / 1000 / audioS).toFixed(3),
      realLatencyMedMs: Math.round(med(lat)),
      shortLatencyMedMs: Math.round(med(shortLat)),
      synthWerPct: Object.fromEntries(Object.entries(perVoice).map(([k, v]) => [k, +((100 * v.errors) / v.words).toFixed(1)])),
    });
    console.error("asr", d, JSON.stringify(out.asr.at(-1)));
  } catch (e) {
    out.asr.push({ model: d, error: (e as Error).message });
  }
}
console.log(JSON.stringify(out, null, 1));
