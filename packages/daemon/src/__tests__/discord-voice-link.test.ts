// Discord voice, the transport: our adapter drives @discordjs/voice against a
// fake Discord voice server (voice gateway v8 over WSS, UDP, AES-GCM transport
// encryption), hears two speakers separately, and speaks back. DAVE (Discord's
// end-to-end encryption) is checked on its own with real messages from Discord:
// the fake server can't play Discord's MLS external sender.

import { afterEach, describe, expect, test } from "bun:test";
import OpusScript from "opusscript";
import { DEFAULT_VOICE_KNOBS, voiceKnobs } from "../discord/voice/knobs.ts";
import type { VoiceToDaemon } from "../discord/voice/protocol.ts";
import * as F from "../discord/voice/testing/dave-fixtures.ts";
import { energyVad, scriptedAsr, startFakeVoiceServer, tone, toneTts, type FakeVoiceServer } from "../discord/voice/testing/fakes.ts";
import { VoiceCore } from "../discord/voice/worker/core.ts";
import { DiscordLink } from "../discord/voice/worker/discord-link.ts";
import { monoToStereoInt16 } from "../discord/voice/worker/engines.ts";

// The fake server's certificate is made per run.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** `ms` of a tone as 20 ms Opus packets. */
function opusTone(hz: number, ms: number): Buffer[] {
  const enc = new OpusScript(48_000, 2, OpusScript.Application.VOIP);
  const frames: Buffer[] = [];
  for (let i = 0; i < ms / 20; i++) frames.push(Buffer.from(enc.encode(monoToStereoInt16(tone(hz, 960, 48_000, i * 960)), 960)));
  enc.delete();
  return frames;
}

describe("Discord voice transport", () => {
  test("joins through the gateway adapter, hears each speaker separately, and speaks", async () => {
    const server: FakeVoiceServer = await startFakeVoiceServer();
    cleanups.push(() => server.close());
    const sent: unknown[] = [];
    const statuses: string[] = [];
    const link = new DiscordLink({
      guildId: "800",
      channelId: "900",
      opus: OpusScript,
      sendPayload: (p) => sent.push(p),
      status: (s) => statuses.push(s),
      log: () => {},
    });
    const events: VoiceToDaemon[] = [];
    const knobs = voiceKnobs({ vadMinSilenceMs: 200, vadMinSpeechMs: 100, speakAfterSilenceMs: 100 });
    const core = new VoiceCore({
      guildId: "800",
      link,
      engines: { vad: energyVad({ minSpeechMs: () => knobs.vadMinSpeechMs, minSilenceMs: () => knobs.vadMinSilenceMs }), asr: scriptedAsr(), tts: toneTts() },
      knobs,
      mode: "talk",
      send: (m) => events.push(m),
    });
    cleanups.push(() => core.destroy());

    // What our gateway does after sending opcode 4: pass Discord's two dispatches on.
    expect(sent).toEqual([expect.objectContaining({ op: 4, d: expect.objectContaining({ guild_id: "800", channel_id: "900", self_deaf: false }) })]);
    link.voiceStateUpdate({ guild_id: "800", channel_id: "900", user_id: "777", session_id: "s", deaf: false, mute: false, self_deaf: false, self_mute: false, suppress: false, self_video: false, request_to_speak_timestamp: null });
    link.voiceServerUpdate({ guild_id: "800", token: "t", endpoint: server.endpoint });
    for (let i = 0; i < 100 && !statuses.includes("ready"); i++) await Bun.sleep(20);
    expect(statuses).toContain("ready");

    await server.play([
      { userId: "111", ssrc: 1001, frames: opusTone(440, 800) },
      { userId: "222", ssrc: 1002, frames: opusTone(660, 500) },
    ]);
    for (let i = 0; i < 100 && events.filter((e) => e.t === "utterance").length < 2; i++) await Bun.sleep(20);
    const heard = events.filter((e): e is Extract<VoiceToDaemon, { t: "utterance" }> => e.t === "utterance");
    expect(heard.map((u) => [u.userId, u.text]).sort()).toEqual([
      ["111", "tone 440"],
      ["222", "tone 660"],
    ]);
    expect(events.filter((e) => e.t === "speech").length).toBe(4);

    // Speaking: 30 characters of tone (1.8 s) reach the server as Opus.
    core.say("r1", "Hello there, this is the agent.", true);
    for (let i = 0; i < 200 && !events.some((e) => e.t === "said"); i++) await Bun.sleep(20);
    expect(events.find((e) => e.t === "said")).toMatchObject({ replyId: "r1", spoken: ["Hello there, this is the agent."] });
    await Bun.sleep(150);
    expect(server.bad).toBe(0);
    // 1.86 s of audio (93 frames), then the five silence frames.
    expect(server.received.length).toBeGreaterThanOrEqual(90);
    const dec = new OpusScript(48_000, 2);
    expect(dec.decode(server.received[10]!.opus).length).toBe(3840);
    dec.delete();
  }, 20_000);

  test("DAVE: the native binding loads through our alias and runs Discord's MLS handshake", async () => {
    // Through tsconfig's alias to davey-binding.cjs, as @discordjs/voice loads it.
    const specifier = "@snazzah/davey";
    const davey = (await import(specifier)) as unknown as {
      DAVESession: new (v: number, user: string, channel: string) => {
        setExternalSender(b: Buffer): void;
        getSerializedKeyPackage(): Buffer;
        processProposals(op: number, b: Buffer): { commit?: Buffer; welcome?: Buffer };
        processCommit(b: Buffer): void;
        encryptOpus(b: Buffer): Buffer;
        decrypt(user: string, media: number, b: Buffer): Buffer;
        getUserIds(): string[];
        ready: boolean;
      };
    };
    const s = new davey.DAVESession(1, F.MY_USER_ID, F.CHANNEL_ID);
    s.setExternalSender(F.EXTERNAL_SENDER);
    expect(s.getSerializedKeyPackage().length).toBeGreaterThan(300);
    const { commit, welcome } = s.processProposals(0, F.APPENDING_PROPOSALS);
    expect(commit && welcome).toBeTruthy();
    s.processCommit(commit!);
    expect(s.ready).toBe(true);
    expect(s.getUserIds().sort()).toEqual([F.MY_USER_ID, F.OTHER_USER_ID].sort());
    const opus = Buffer.from([0xfc, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const sealed = s.encryptOpus(opus);
    expect(sealed.equals(opus)).toBe(false);
    // The other member's key doesn't open our frame: decryption really runs.
    expect(() => s.decrypt(F.OTHER_USER_ID, 0, sealed)).toThrow();
  });

  test("the knobs have one home", () => {
    expect(voiceKnobs({ replyDelayMs: 99, nonsense: 5 } as never).replyDelayMs).toBe(99);
    expect(voiceKnobs({}).vadMinSilenceMs).toBe(DEFAULT_VOICE_KNOBS.vadMinSilenceMs);
  });
});
