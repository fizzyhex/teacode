// How hard the agent thinks in a call it talks in: a level of its own (set with
// `/voice effort`, device-wide), since a spoken reply has to come quickly. It
// applies to the turns speech starts; typed turns keep the session's level.

import type { ReasoningLevel } from "@teacode/protocol";
import { readSettings, writeSettings, type VoiceSettings } from "../../storage/settings.ts";

/** A level, or "session": the session's own, as typed turns use. */
export type VoiceReasoning = ReasoningLevel | "session";

export const VOICE_REASONING_DEFAULT: ReasoningLevel = "medium";

const ORDER: readonly ReasoningLevel[] = ["none", "low", "medium", "high", "xhigh"];

export function voiceReasoning(voice: VoiceSettings | undefined): VoiceReasoning {
  return voice?.reasoning ?? VOICE_REASONING_DEFAULT;
}

export function setVoiceReasoning(home: string, level: VoiceReasoning): void {
  const v = readSettings(home).voice ?? { enabled: false };
  writeSettings(home, { voice: { ...v, reasoning: level } });
}

/** `want` among the levels a model has: itself, else the nearest (the lower on a tie). */
export function nearestLevel(want: ReasoningLevel, levels: readonly ReasoningLevel[]): ReasoningLevel | undefined {
  if (levels.includes(want)) return want;
  const at = ORDER.indexOf(want);
  return [...levels].sort((a, b) => Math.abs(ORDER.indexOf(a) - at) - Math.abs(ORDER.indexOf(b) - at) || ORDER.indexOf(a) - ORDER.indexOf(b))[0];
}
