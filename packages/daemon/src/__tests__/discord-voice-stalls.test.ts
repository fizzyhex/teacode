// A voice call never stalls for good: a turn that never starts, a speaker who
// leaves mid-sentence, a transcription or a speech stream that hangs each give
// way (and say so in the voice log, ~/.teacode/voice/voice.log).

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { elevenLabsTts } from "../discord/voice/elevenlabs.ts";
import { TURN_START_TIMEOUT_MS, VoiceFloor, type FloorTimers, type HeardLine } from "../discord/voice/floor.ts";
import { DEFAULT_VOICE_KNOBS } from "../discord/voice/knobs.ts";
import { voiceLogger } from "../discord/voice/voice-log.ts";
import { Hearing } from "../discord/voice/worker/hearing.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function manualTimers(): FloorTimers & { advance(ms: number): void; readonly t: number } {
  let t = 0;
  let seq = 0;
  const due = new Map<number, { at: number; fn: () => void }>();
  return {
    get t() {
      return t;
    },
    now: () => t,
    set: (fn, ms) => {
      due.set(++seq, { at: t + ms, fn });
      return seq;
    },
    clear: (h) => void due.delete(h as number),
    advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const next = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        due.delete(next[0]);
        t = next[1].at;
        next[1].fn();
      }
      t = end;
    },
  };
}

const line = (text: string, endedAt: number): HeardLine => ({ userId: "a", text, startedAt: endedAt - 1000, endedAt });

describe("the floor", () => {
  test("a handed-over turn that never starts frees it, and the next lines get a turn", () => {
    const timers = manualTimers();
    const turns: HeardLine[][] = [];
    const stalls: string[] = [];
    const floor = new VoiceFloor(() => DEFAULT_VOICE_KNOBS, { turn: (l) => turns.push(l), stalled: (w) => stalls.push(w) }, timers);
    floor.heard(line("what's the time over there", 0));
    timers.advance(10_000);
    expect(turns).toHaveLength(1);
    // No turn.started ever comes.
    floor.heard(line("hello, can you hear me", timers.t));
    timers.advance(TURN_START_TIMEOUT_MS);
    expect(stalls).toHaveLength(1);
    timers.advance(10_000);
    expect(turns).toHaveLength(2);
    expect(turns[1]!.map((l) => l.text)).toEqual(["hello, can you hear me"]);
  });

  test("a turn that starts is waited for however long it runs", () => {
    const timers = manualTimers();
    const turns: HeardLine[][] = [];
    const stalls: string[] = [];
    const floor = new VoiceFloor(() => DEFAULT_VOICE_KNOBS, { turn: (l) => turns.push(l), stalled: (w) => stalls.push(w) }, timers);
    floor.heard(line("look something up for me", 0));
    timers.advance(10_000);
    floor.turnStarted();
    floor.heard(line("while you're at it", timers.t));
    timers.advance(TURN_START_TIMEOUT_MS * 4);
    expect(stalls).toHaveLength(0);
    expect(turns).toHaveLength(1);
    floor.turnEnded();
    timers.advance(10_000);
    expect(turns).toHaveLength(2);
  });
});

describe("hearing", () => {
  const speakingVad = () => ({ accept() {}, speaking: true, take: () => [] as Float32Array[] });

  test("a speaker who leaves mid-sentence has stopped talking", () => {
    const events: string[] = [];
    const h = new Hearing(
      { vad: { create: speakingVad }, asr: { transcribe: async () => "" } } as never,
      DEFAULT_VOICE_KNOBS,
      () => 0,
      { speech: (u, s) => events.push(`${u} ${s}`), utterance: () => {}, log: () => {} },
    );
    h.hear("a", new Float32Array(960));
    expect(events).toEqual(["a start"]);
    h.forget("a");
    expect(events).toEqual(["a start", "a end"]);
  });
});

describe("speech from ElevenLabs", () => {
  test("a stream that goes quiet fails instead of holding the reply", async () => {
    const stalling = (async (_url: unknown, init?: RequestInit) =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new Uint8Array(4));
            init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
          },
        }),
      )) as typeof fetch;
    const tts = elevenLabsTts({ apiKey: "k", voiceId: "v", fetch: stalling });
    const realSet = globalThis.setTimeout;
    // Time passes at once.
    globalThis.setTimeout = ((fn: () => void) => realSet(fn, 5)) as typeof setTimeout;
    try {
      const got: number[] = [];
      const err = await tts.synth("hello", (s) => got.push(s.length), new AbortController().signal).catch((e: Error) => e);
      expect(got).toEqual([2]);
      expect(String(err)).toContain("ElevenLabs sent nothing");
    } finally {
      globalThis.setTimeout = realSet;
    }
  });
});

describe("the voice log", () => {
  test("lines are kept on disk, the previous file once it's big", () => {
    const home = mkdtempSync(join(tmpdir(), "tc-voice-log-"));
    dirs.push(home);
    const seen: string[] = [];
    const log = voiceLogger(home, (m) => seen.push(m));
    log("voice: joining 1 in 2 (talk)");
    expect(seen).toEqual(["voice: joining 1 in 2 (talk)"]);
    const file = join(home, "voice", "voice.log");
    expect(readFileSync(file, "utf8")).toMatch(/^\d{4}-\d\d-\d\dT.* voice: joining 1 in 2 \(talk\)\n$/);
    writeFileSync(file, "x".repeat(1_000_001));
    log("voice: leaving 1 (left)");
    expect(existsSync(`${file}.1`)).toBe(true);
    expect(readFileSync(file, "utf8")).toContain("voice: leaving 1 (left)");
  });
});
