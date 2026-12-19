// How hard the agent thinks in a call it talks in: `/voice effort`, device-wide.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nearestLevel, setVoiceReasoning, voiceReasoning } from "../discord/voice/effort.ts";
import { parseVoice, readSettings } from "../storage/settings.ts";

const homes: string[] = [];
afterAll(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

describe("the voice reasoning level", () => {
  test("medium until it's set; 'session' follows the session", () => {
    expect(voiceReasoning(undefined)).toBe("medium");
    expect(voiceReasoning(parseVoice({ enabled: true, reasoning: "high" }))).toBe("high");
    expect(voiceReasoning(parseVoice({ enabled: true, reasoning: "session" }))).toBe("session");
    // Anything else reads as unset.
    expect(parseVoice({ enabled: true, reasoning: "max" })?.reasoning).toBeUndefined();
  });

  test("is saved with the rest of the voice settings", () => {
    const home = mkdtempSync(join(tmpdir(), "tc-voice-effort-"));
    homes.push(home);
    setVoiceReasoning(home, "low");
    expect(readSettings(home).voice?.reasoning).toBe("low");
    setVoiceReasoning(home, "session");
    expect(voiceReasoning(readSettings(home).voice)).toBe("session");
  });

  test("a model without the level gets the nearest it has (the lower on a tie)", () => {
    expect(nearestLevel("medium", ["low", "medium", "high"])).toBe("medium");
    expect(nearestLevel("medium", ["low", "high"])).toBe("low");
    expect(nearestLevel("xhigh", ["none", "low", "high"])).toBe("high");
    expect(nearestLevel("none", ["medium", "high"])).toBe("medium");
    expect(nearestLevel("low", [])).toBeUndefined();
  });
});
