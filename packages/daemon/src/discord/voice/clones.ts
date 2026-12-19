// Saved voice clones (/clone, /voice switch, /voice delete): one list for the
// device, kept in settings.json with the ElevenLabs key they belong to. A
// person cloned again replaces their old clone. The voice picked stays picked
// across calls.

import { readSettings, writeSettings, type VoiceClone } from "../../storage/settings.ts";

export type { VoiceClone };

/** `/voice switch`'s choice for the agent's own (local) voice. */
export const OWN_VOICE = "teacode:own-voice";

export function listClones(home: string): VoiceClone[] {
  return readSettings(home).voice?.clones ?? [];
}

/** The clone the agent talks in (null: its own voice). */
export function currentClone(home: string): VoiceClone | null {
  const v = readSettings(home).voice;
  return v?.current ? (v.clones?.find((c) => c.voiceId === v.current) ?? null) : null;
}

/** A clone by name (any case) or voice id. */
export function findClone(home: string, nameOrId: string): VoiceClone | null {
  const q = nameOrId.trim().toLowerCase();
  return listClones(home).find((c) => c.voiceId === nameOrId || c.name.toLowerCase() === q) ?? null;
}

/**
 * Save a new clone and pick it. The same person's older clone is replaced
 * (returned, so its ElevenLabs voice can be deleted); another person with the
 * same name gets "Name (2)".
 */
export function saveClone(home: string, made: { name: string; voiceId: string; userId?: string }): { clone: VoiceClone; replaced: VoiceClone | null } {
  const v = readSettings(home).voice ?? { enabled: false };
  const clones = [...(v.clones ?? [])];
  const i = made.userId ? clones.findIndex((c) => c.userId === made.userId) : -1;
  const replaced = i >= 0 ? clones.splice(i, 1)[0]! : null;
  let name = made.name.trim() || "Clone";
  for (let n = 2; clones.some((c) => c.name.toLowerCase() === name.toLowerCase()); n++) name = `${made.name.trim()} (${n})`;
  const clone: VoiceClone = { name, voiceId: made.voiceId, ...(made.userId ? { userId: made.userId } : {}), createdAt: new Date().toISOString() };
  clones.push(clone);
  writeSettings(home, { voice: { ...v, clones, current: clone.voiceId } });
  return { clone, replaced };
}

/** Pick the voice the agent talks in (null: its own). */
export function pickVoice(home: string, voiceId: string | null): void {
  const v = readSettings(home).voice ?? { enabled: false };
  const { current: _old, ...rest } = v;
  writeSettings(home, { voice: voiceId ? { ...rest, current: voiceId } : rest });
}

/** Forget a clone (and stop using it). */
export function forgetClone(home: string, voiceId: string): void {
  const v = readSettings(home).voice;
  if (!v) return;
  const clones = (v.clones ?? []).filter((c) => c.voiceId !== voiceId);
  const { current, clones: _c, ...rest } = v;
  writeSettings(home, {
    voice: { ...rest, ...(clones.length ? { clones } : {}), ...(current && current !== voiceId ? { current } : {}) },
  });
}
