// `teacode-daemon voice-worker` (from source: `bun run discord/voice/worker/main.ts`):
// the voice worker process. JSON lines in on stdin, out on stdout
// (protocol.ts); stderr is its log. It ends when the daemon closes its stdin.

import { createRequire } from "node:module";
import { cloneVoice, elevenLabsTts } from "../elevenlabs.ts";
import { DEFAULT_VOICE_KNOBS, type VoiceKnobs } from "../knobs.ts";
import { lineParser, type DaemonToVoice, type VoiceToDaemon } from "../protocol.ts";
import { makeClip, type OpusEncoderClass } from "./clip.ts";
import { VoiceCore } from "./core.ts";
import type { DiscordLink } from "./discord-link.ts";
import type { Engines } from "./engines.ts";
import { loadSherpa, sherpaAsr, sherpaTts, sherpaVad } from "./sherpa.ts";
import type { SoundBank } from "./sfx.ts";
import { loadSounds } from "./sounds.ts";

interface Call {
  core: VoiceCore;
  link: DiscordLink;
}

export async function runVoiceWorker(): Promise<void> {
  const write = (msg: VoiceToDaemon) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };
  const log = (msg: string) => write({ t: "log", msg });
  let knobs: VoiceKnobs = { ...DEFAULT_VOICE_KNOBS };
  let engines: Engines | null = null;
  let linkModule: typeof import("./discord-link.ts") | null = null;
  let opus: typeof import("opusscript") | null = null;
  let sounds: SoundBank | undefined;
  const calls = new Map<string, Call>();

  async function init(msg: Extract<DaemonToVoice, { t: "init" }>): Promise<void> {
    knobs = msg.knobs;
    try {
      // @discordjs/voice loads DAVE through davey-binding.cjs, which reads this.
      process.env.TEACODE_DAVEY_NODE = msg.runtime.daveyNode;
      const sherpa = loadSherpa(msg.runtime.sherpaJs);
      opus = createRequire(import.meta.url)(msg.runtime.opusJs) as typeof import("opusscript");
      // Fail here, at start, rather than when the first call is joined.
      new opus(48_000, 2, opus.Application.VOIP).delete();
      if (!msg.models.vad || !msg.models.asr) throw new Error("the voice detector and speech recogniser aren't installed");
      const threads = msg.threads ?? 2;
      const [asr, tts] = await Promise.all([
        sherpaAsr(sherpa, msg.models.asr.path, threads),
        msg.models.tts ? sherpaTts(sherpa, msg.models.tts.path, threads) : Promise.resolve(undefined),
      ]);
      engines = { vad: sherpaVad(sherpa, msg.models.vad.path, () => knobs), asr, ...(tts ? { tts } : {}) };
      linkModule = await import("./discord-link.ts");
      // The working sounds are a nicety: voice works without them.
      sounds = await loadSounds().catch((err: unknown) => {
        log(`working sounds didn't load: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      });
      write({ t: "ready", versions: { sherpa: sherpa.version ?? "", bun: Bun.version } });
    } catch (err) {
      write({ t: "initFailed", error: err instanceof Error ? err.message : String(err) });
    }
  }

  function handle(msg: DaemonToVoice): void {
    const call = "guildId" in msg ? calls.get(msg.guildId) : undefined;
    switch (msg.t) {
      case "init":
        void init(msg);
        return;
      case "knobs":
        knobs = msg.knobs;
        for (const c of calls.values()) c.core.setKnobs(knobs);
        return;
      case "join": {
        if (!engines || !linkModule || !opus) return void write({ t: "status", guildId: msg.guildId, state: "destroyed", error: "voice isn't ready" });
        call?.core.destroy();
        const guildId = msg.guildId;
        const link = new linkModule.DiscordLink({
          guildId,
          channelId: msg.channelId,
          opus,
          sendPayload: (payload) => write({ t: "gateway", guildId, payload }),
          status: (state, error) => write({ t: "status", guildId, state, ...(error ? { error } : {}) }),
          log,
        });
        const core = new VoiceCore({ guildId, link, engines, knobs, mode: msg.mode, send: write, cloneVoice, ...(sounds ? { sounds } : {}) });
        calls.set(guildId, { core, link });
        return;
      }
      case "mode":
        call?.core.setMode(msg.mode);
        return;
      case "voiceState":
        call?.link.voiceStateUpdate(msg.data);
        return;
      case "userLeft":
        call?.link.userLeft(msg.userId);
        return;
      case "voiceServer":
        call?.link.voiceServerUpdate(msg.data);
        return;
      case "leave":
        if (call) {
          call.core.destroy();
          calls.delete(msg.guildId);
        }
        return;
      case "say":
        call?.core.say(msg.replyId, msg.text, Boolean(msg.final));
        return;
      case "hush":
        call?.core.hush(msg.replyId, msg.reason);
        return;
      case "skip":
        call?.core.mouth.skipBefore(msg.replyId, msg.index);
        return;
      case "voice":
        call?.core.setTts(msg.elevenlabs ? elevenLabsTts(msg.elevenlabs) : null);
        return;
      case "clone":
        call?.core.clone(msg);
        return;
      case "sfx":
        call?.core.sfx(msg);
        return;
      case "cancelClone":
        call?.core.cancelClone(msg.cloneId);
        return;
      case "clip": {
        const tts = msg.elevenlabs ? elevenLabsTts(msg.elevenlabs) : engines?.tts;
        const fail = (error: string) => write({ t: "clip", clipId: msg.clipId, error });
        if (!opus) return fail("voice isn't ready");
        if (!tts) return fail("there's no voice to speak with: install one, or pick a clone with /voice switch");
        // A local voice leaves out audio tags itself (sherpa.ts).
        makeClip(tts, msg.text, opus as unknown as OpusEncoderClass, new AbortController().signal)
          .then((c) => write({ t: "clip", clipId: msg.clipId, ogg: Buffer.from(c.ogg).toString("base64"), durationSecs: c.durationSecs, waveform: c.waveform }))
          .catch((err: unknown) => fail(err instanceof Error ? err.message : String(err)));
        return;
      }
      case "shutdown":
        return void end(0);
    }
  }

  let ending = false;
  const end = (code: number) => {
    if (ending) return;
    ending = true;
    for (const c of calls.values()) c.core.destroy();
    calls.clear();
    // Let the last lines (and the leave's gateway payload) out first.
    setTimeout(() => process.exit(code), 100);
  };
  const parse = lineParser<DaemonToVoice>(
    (msg) => {
      try {
        handle(msg);
      } catch (err) {
        log(`voice worker: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    (line) => process.stderr.write(`[voice-worker] bad line: ${line.slice(0, 200)}\n`),
  );
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => parse(chunk));
  process.stdin.on("end", () => end(0));
  process.stdin.on("error", () => end(1));
  process.on("SIGTERM", () => end(0));
  process.on("SIGINT", () => end(0));
  process.on("uncaughtException", (err) => log(`voice worker: ${err.message}`));
}

if (import.meta.main) await runVoiceWorker();
