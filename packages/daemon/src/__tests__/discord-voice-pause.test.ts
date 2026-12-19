// Talked over, the agent pauses; noise and it carries on, words (or a long
// talk-over) and it stops. At a turn's end it skips to the last message.

import { describe, expect, test } from "bun:test";
import { DEFAULT_VOICE_KNOBS, voiceKnobs } from "../discord/voice/knobs.ts";
import type { VoiceToDaemon } from "../discord/voice/protocol.ts";
import { meantIt, VoiceCore } from "../discord/voice/worker/core.ts";
import type { AsrEngine, TtsEngine, VadEngine } from "../discord/voice/worker/engines.ts";

/** A call on a hand-driven clock: one user whose "voice" is switched on and off. */
function call(heardText: () => string) {
  let t = 10_000;
  let talking = false;
  let pendingUtterance = false;
  const vad: VadEngine = {
    create: () => ({
      accept() {
        if (!talking && this.speaking) pendingUtterance = true;
        this.speaking = talking;
      },
      speaking: false,
      take: () => (pendingUtterance ? ((pendingUtterance = false), [new Float32Array(16_000)]) : []),
    }),
  } as unknown as VadEngine;
  const asr: AsrEngine = { transcribe: async () => heardText() } as AsrEngine;
  // Two seconds of audio per chunk, made at once.
  const tts: TtsEngine = {
    sampleRate: 48_000,
    synth: async (_text, onAudio) => onAudio(new Float32Array(96_000).fill(0.25)),
  };
  let onAudio: (userId: string, mono: Float32Array) => void = () => {};
  let speechFrames = 0;
  const events: VoiceToDaemon[] = [];
  const core = new VoiceCore({
    guildId: "g",
    link: {
      frame: () => void speechFrames++,
      silence() {},
      speaking() {},
      onAudio: (cb: (userId: string, mono: Float32Array) => void) => void (onAudio = cb),
      destroy() {},
    } as never,
    engines: { vad, asr, tts },
    knobs: voiceKnobs({}),
    mode: "talk",
    send: (m) => events.push(m),
    now: () => t,
    clock: false,
  });
  /** `ms` of the clock, with the user talking or not. */
  const run = async (ms: number, userTalking = false) => {
    talking = userTalking;
    for (let i = 0; i < ms / 20; i++) {
      t += 20;
      if (userTalking) onAudio("u1", new Float32Array(960));
      core.tick();
      await Bun.sleep(0);
    }
  };
  return {
    core,
    events,
    run,
    get frames() {
      return speechFrames;
    },
  };
}

const said = (events: VoiceToDaemon[]) => events.find((e): e is Extract<VoiceToDaemon, { t: "said" }> => e.t === "said");

describe("talked over", () => {
  test("a sound that comes to nothing pauses it, and it carries on", async () => {
    const c = call(() => "");
    c.core.say("r1", "The first part of what I'm saying.", true);
    await c.run(400);
    const before = c.frames;
    expect(before).toBeGreaterThan(5);
    await c.run(300, true); // a cough
    const paused = c.frames;
    await c.run(400);
    expect(c.frames).toBe(paused); // still paused while it waits for words
    await c.run(1_200);
    expect(c.frames).toBeGreaterThan(paused); // carried on
    await c.run(2_500);
    expect(c.events.some((e) => e.t === "bargeIn")).toBe(false);
    expect(said(c.events)?.spoken).toEqual(["The first part of what I'm saying."]);
  });

  test("words said over it stop it", async () => {
    const c = call(() => "hold on a second");
    c.core.say("r1", "The first part of what I'm saying.", true);
    await c.run(400);
    await c.run(500, true);
    await c.run(1_000);
    const stop = c.events.find((e) => e.t === "bargeIn");
    expect(stop).toMatchObject({ replyId: "r1", userId: "u1", unspoken: ["The first part of what I'm saying."] });
    const frames = c.frames;
    await c.run(1_000);
    expect(c.frames).toBe(frames);
  });

  test("talking on over it stops it before any words are made", async () => {
    const c = call(() => "");
    c.core.say("r1", "The first part of what I'm saying.", true);
    await c.run(400);
    await c.run(DEFAULT_VOICE_KNOBS.bargeInConfirmMs + 200, true);
    expect(c.events.some((e) => e.t === "bargeIn")).toBe(true);
  });

  test("words enough to mean it", () => {
    expect(meantIt("hold on", 2)).toBe(true);
    expect(meantIt("Stop!", 2)).toBe(true);
    expect(meantIt("mm", 2)).toBe(false);
    expect(meantIt("", 2)).toBe(false);
  });
});

describe("the turn's end", () => {
  test("what's still to come before its last message is passed over; the part playing finishes", async () => {
    const c = call(() => "");
    c.core.say("r1", "Give me a sec.", false);
    c.core.say("r1", "Still looking.", false);
    c.core.say("r1", "Found it.", false);
    await c.run(400);
    c.core.mouth.skipBefore("r1", 2);
    c.core.say("r1", "", true);
    await c.run(6_000);
    expect(said(c.events)?.spoken).toEqual(["Give me a sec.", "Found it."]);
  });
});
