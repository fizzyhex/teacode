// End-to-end check of the voice worker process with real speech models, no Discord:
// a fake Discord voice server sends two people's recorded speech; the worker
// (from source, or a compiled teacode-daemon's `voice-worker`) transcribes it
// with sherpa-onnx and speaks a reply, which the server receives.
//
//   bun evals/voice/worker-smoke.ts --home <teacode home with voice installed> \
//       --wav a.wav --wav b.wav [--exe dist/daemon/bun-windows-x64/teacode-daemon.exe]

import { readFileSync } from "node:fs";
import { voiceWorkerCommand, processVoiceTransport } from "../../packages/daemon/src/discord/voice/host.ts";
import { DEFAULT_VOICE_KNOBS } from "../../packages/daemon/src/discord/voice/knobs.ts";
import { DEFAULT_VOICE_MODELS } from "../../packages/daemon/src/discord/voice/models.ts";
import type { VoiceToDaemon } from "../../packages/daemon/src/discord/voice/protocol.ts";
import { modelFiles, runtimePaths } from "../../packages/daemon/src/discord/voice/runtime.ts";
import { opusFrames, startFakeVoiceServer } from "../../packages/daemon/src/discord/voice/testing/fakes.ts";
import { readWav, resample } from "../../packages/daemon/src/discord/voice/worker/engines.ts";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const all = (n: string) => args.flatMap((a, i) => (a === `--${n}` ? [args[i + 1]!] : []));
const one = (n: string) => all(n)[0];
const home = one("home");
if (!home) throw new Error("--home is required");
const wavs = all("wav");
const exe = one("exe");

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
const runtime = runtimePaths(home);
if (!runtime) throw new Error(`voice isn't installed in ${home}`);
const installed = readdirSync(join(home, "voice", "models"));
const pick = (kind: "asr" | "tts", preferred: string) => (installed.includes(preferred) ? preferred : installed.find((m) => (kind === "asr" ? /parakeet|moonshine|whisper|sense/ : /pocket|kokoro/).test(m)));

const server = await startFakeVoiceServer();
const t = processVoiceTransport(exe ? [exe, "voice-worker"] : voiceWorkerCommand(), { ...process.env, NODE_TLS_REJECT_UNAUTHORIZED: "0" });
const events: (VoiceToDaemon & { got: number })[] = [];
const t0 = performance.now();
t.onMessage((m) => events.push({ ...m, got: performance.now() - t0 }));
t.onExit((why) => console.error(why));
const waitFor = async (pred: (e: VoiceToDaemon) => boolean, ms: number) => {
  for (let i = 0; i < ms / 20; i++) {
    const hit = events.find(pred);
    if (hit) return hit;
    await Bun.sleep(20);
  }
  throw new Error(`timed out; events: ${JSON.stringify(events.slice(-5))}`);
};

t.send({
  t: "init",
  runtime,
  models: {
    vad: modelFiles(home, DEFAULT_VOICE_MODELS.vad),
    asr: modelFiles(home, pick("asr", DEFAULT_VOICE_MODELS.asr)!),
    tts: modelFiles(home, pick("tts", DEFAULT_VOICE_MODELS.tts)!),
  },
  knobs: DEFAULT_VOICE_KNOBS,
});
const ready = await waitFor((e) => e.t === "ready" || e.t === "initFailed", 60_000);
if (ready.t === "initFailed") throw new Error(ready.error);
t.send({ t: "join", guildId: "800", channelId: "900", userId: "777", mode: "talk" });
await waitFor((e) => e.t === "gateway", 5_000);
t.send({ t: "voiceState", guildId: "800", data: { guild_id: "800", channel_id: "900", user_id: "777", session_id: "s", deaf: false, mute: false, self_deaf: false, self_mute: false, suppress: false, self_video: false, request_to_speak_timestamp: null } });
t.send({ t: "voiceServer", guildId: "800", data: { guild_id: "800", token: "t", endpoint: server.endpoint } });
await waitFor((e) => e.t === "status" && e.state === "ready", 10_000);

const speakers = wavs.map((path, i) => {
  const w = readWav(readFileSync(path));
  return { userId: String(111 * (i + 1)), ssrc: 1001 + i, frames: opusFrames(resample(w.samples, w.sampleRate, 48_000)) };
});
const playStart = performance.now() - t0;
await server.play(speakers);
const playEnd = performance.now() - t0;
for (const s of speakers) await waitFor((e) => e.t === "utterance" && e.userId === s.userId, 30_000);
const heard = events.filter((e) => e.t === "utterance");

const sayAt = performance.now() - t0;
const before = server.received.length;
t.send({ t: "say", guildId: "800", replyId: "r1", text: "Hello from the voice worker. I heard both of you.", final: true });
const said = await waitFor((e) => e.t === "said", 30_000);
const firstFrame = server.received[before];
await Bun.sleep(200);
console.log(
  JSON.stringify(
    {
      worker: exe ? "compiled" : "source",
      versions: ready.t === "ready" ? ready.versions : {},
      readyMs: Math.round(ready.got),
      playMs: Math.round(playEnd - playStart),
      heard: heard.map((e) => e.t === "utterance" && { user: e.userId, text: e.text, transcribeMs: Math.round(e.transcribeMs), afterAudioEndMs: Math.round(e.got - playEnd) }),
      spoken: said.t === "said" ? said.spoken : [],
      firstAudioAfterSayMs: firstFrame ? Math.round(firstFrame.at - t0 - sayAt) : null,
      framesSent: server.received.length - before,
      badPackets: server.bad,
    },
    null,
    1,
  ),
);
t.send({ t: "leave", guildId: "800" });
await Bun.sleep(200);
t.close();
server.close();
process.exit(0);
