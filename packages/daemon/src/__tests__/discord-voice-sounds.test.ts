// The agent's working sounds (typing, task cues) and saved voice clones.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloneMessage, NARRATE_SCRIPT } from "../discord/commands/voice.ts";
import { componentChars, LIMITS } from "../discord/render/components.ts";
import { currentClone, findClone, forgetClone, listClones, pickVoice, saveClone } from "../discord/voice/clones.ts";
import { voiceKnobs } from "../discord/voice/knobs.ts";
import { FRAME_SAMPLES } from "../discord/voice/worker/engines.ts";
import { Mouth } from "../discord/voice/worker/mouth.ts";
import { SoundBed, type SoundBank } from "../discord/voice/worker/sfx.ts";
import { loadSounds } from "../discord/voice/worker/sounds.ts";
import { readSettings, writeSettings } from "../storage/settings.ts";

const filled = (v: number, n: number) => new Float32Array(n).fill(v);
/** Phrases told apart by their level; a 0.06 s gap at most between them. */
const bank = (): SoundBank => ({
  typing: [filled(0.1, FRAME_SAMPLES * 3), filled(0.2, FRAME_SAMPLES * 3), filled(0.3, FRAME_SAMPLES * 3)],
  complete: [filled(0.5, FRAME_SAMPLES * 2)],
  fail: [filled(-0.5, FRAME_SAMPLES * 2)],
});
const levels = { sfxVolume: 1, sfxDuck: 0.5, typingGapMinMs: 40, typingGapMaxMs: 40 };
const peak = (f: Float32Array | null) => (f ? Math.max(...Array.from(f, Math.abs)) : 0);

describe("the sound bed", () => {
  test("typing fades in, plays phrases in a varied order with pauses, and fades out to nothing", () => {
    let seed = 0;
    const bed = new SoundBed(bank(), () => levels, () => ((seed = (seed * 9301 + 49297) % 233280) / 233280));
    expect(bed.frame(false)).toBeNull();
    bed.typing(true);
    const first = bed.frame(false)!;
    // A ramp, not a step: the frame starts silent and ends louder.
    expect(Math.abs(first[0]!)).toBeLessThan(Math.abs(first[FRAME_SAMPLES - 1]!));
    const levelsHeard: number[] = [];
    let quietFrames = 0;
    for (let i = 0; i < 200; i++) {
      const f = bed.frame(false)!;
      expect(f).not.toBeNull();
      const p = peak(f);
      if (p === 0) quietFrames++;
      else if (levelsHeard.at(-1) !== Math.round(p * 10)) levelsHeard.push(Math.round(p * 10));
    }
    expect(quietFrames).toBeGreaterThan(0);
    // Never the same phrase twice in a row, and more than one of them.
    for (let i = 1; i < levelsHeard.length; i++) expect(levelsHeard[i]).not.toBe(levelsHeard[i - 1]);
    expect(new Set(levelsHeard).size).toBeGreaterThan(1);
    bed.typing(false);
    let frames = 0;
    while (bed.frame(false) !== null) frames++;
    expect(frames).toBeGreaterThan(5);
    expect(frames).toBeLessThan(15);
  });

  test("cues play over typing, and everything sits lower under speech", () => {
    const bed = new SoundBed({ ...bank(), typing: [] }, () => levels);
    bed.cue("complete");
    expect(peak(bed.frame(false))).toBeCloseTo(0.5);
    expect(peak(bed.frame(true))).toBeCloseTo(0.25);
    expect(bed.frame(false)).toBeNull();
    bed.cue("fail");
    expect(bed.frame(false)![0]).toBeCloseTo(-0.5);
  });

  test("the shipped sounds load: six typing phrases, four completes, two fails", async () => {
    const s = await loadSounds();
    expect([s.typing.length, s.complete.length, s.fail.length]).toEqual([6, 4, 2]);
    for (const a of [...s.typing, ...s.complete, ...s.fail]) {
      expect(a.length).toBeGreaterThan(48_000 * 0.4);
      expect(peak(a)).toBeGreaterThan(0.05);
      expect(peak(a)).toBeLessThanOrEqual(1);
    }
  });
});

describe("the mouth with working sounds", () => {
  function mouth() {
    const out: { frames: number; speaking: boolean[]; silences: number } = { frames: 0, speaking: [], silences: 0 };
    const m = new Mouth(
      undefined,
      voiceKnobs(),
      () => 0,
      { frame: () => void out.frames++, speaking: (on) => void out.speaking.push(on), silence: () => void out.silences++ },
      { playing: () => {}, said: () => {}, dropped: () => {}, log: () => {} },
      () => true,
    );
    return { m, out };
  }

  test("sounds go out on their own with the speaking ring on, then a short silence turns it off; they never count as talking", () => {
    const { m, out } = mouth();
    const bed = new SoundBed(bank(), () => levels);
    m.setBed(bed);
    bed.cue("complete");
    m.tick();
    expect(out.speaking).toEqual([true]);
    expect(m.playing).toBe(false);
    m.tick();
    expect(out.frames).toBe(2);
    for (let i = 0; i < 8; i++) m.tick();
    expect(out.speaking).toEqual([true, false]);
    expect(out.silences).toBeGreaterThan(0);
  });
});

describe("/clone's reply", () => {
  test("the narrate script fits in one message even for the longest name and duration", () => {
    expect(NARRATE_SCRIPT.startsWith("Alright, so yeah")).toBe(true);
    const msg = cloneMessage("x".repeat(32), 120);
    expect(msg.reduce((n, c) => n + componentChars(c), 0)).toBeLessThanOrEqual(LIMITS.text);
    expect(JSON.stringify(msg)).toContain("Narrate this script");
  });
});

describe("saved voice clones", () => {
  let home = "";
  afterEach(() => {
    if (home) rmSync(home, { recursive: true, force: true });
    home = "";
  });

  test("a new clone is saved and picked; the same person again replaces theirs; a namesake gets (2)", () => {
    home = mkdtempSync(join(tmpdir(), "tc-clones-"));
    writeSettings(home, { voice: { enabled: true, elevenLabsKey: "k" } });
    expect(saveClone(home, { name: "Alice", voiceId: "v1", userId: "u1" }).replaced).toBeNull();
    expect(currentClone(home)?.voiceId).toBe("v1");
    const again = saveClone(home, { name: "Alice", voiceId: "v2", userId: "u1" });
    expect(again.replaced?.voiceId).toBe("v1");
    expect(listClones(home).map((c) => c.voiceId)).toEqual(["v2"]);
    const other = saveClone(home, { name: "alice", voiceId: "v3", userId: "u2" });
    expect(other.clone.name).toBe("alice (2)");
    expect(findClone(home, "ALICE (2)")?.voiceId).toBe("v3");
    // The key and the rest of the voice settings stay.
    expect(readSettings(home).voice).toMatchObject({ enabled: true, elevenLabsKey: "k", current: "v3" });
  });

  test("switching and deleting: deleting the voice in use goes back to the agent's own", () => {
    home = mkdtempSync(join(tmpdir(), "tc-clones-"));
    writeSettings(home, { voice: { enabled: true } });
    saveClone(home, { name: "Alice", voiceId: "v1", userId: "u1" });
    saveClone(home, { name: "Bob", voiceId: "v2", userId: "u2" });
    pickVoice(home, "v1");
    expect(currentClone(home)?.name).toBe("Alice");
    pickVoice(home, null);
    expect(currentClone(home)).toBeNull();
    pickVoice(home, "v2");
    forgetClone(home, "v2");
    expect(currentClone(home)).toBeNull();
    expect(listClones(home).map((c) => c.name)).toEqual(["Alice"]);
  });
});
