// Whether Discord voice can run on this device, and its opt-in install: the
// Settings row (`dependencies.status` `voice`), the Install button
// (`dependencies.install` `voice`, downloading in the background) and Remove.
// Nothing downloads until the owner asks.

import { readSettings, writeSettings, type VoiceSettings } from "../../storage/settings.ts";
import { voiceKnobs } from "./knobs.ts";
import { DEFAULT_VOICE_MODELS, voiceModel } from "./models.ts";
import type { DaemonToVoice } from "./protocol.ts";
import { installVoice, modelFiles, modelInstalled, removeVoice, runtimePaths } from "./runtime.ts";

export interface VoiceInstallInfo {
  state: "off" | "installing" | "ready" | "failed";
  fraction?: number;
  detail: string;
  downloadMb: number;
  speaks: boolean;
}

interface Job {
  step: string;
  fraction: number;
  done: Promise<void>;
}

const jobs = new Map<string, Job>();
const failures = new Map<string, string>();

function picks(v: VoiceSettings | undefined): { asr: string; tts: string } {
  return { asr: v?.asr ?? DEFAULT_VOICE_MODELS.asr, tts: v?.tts ?? DEFAULT_VOICE_MODELS.tts };
}

/** What voice can do here now: listen (runtime, detector, recogniser) and speak (a voice too). */
export function voiceAbility(home: string, v: VoiceSettings | undefined = readSettings(home).voice): { listen: boolean; speak: boolean } {
  if (!v?.enabled || jobs.has(home) || !runtimePaths(home)) return { listen: false, speak: false };
  const p = picks(v);
  const listen = modelInstalled(home, DEFAULT_VOICE_MODELS.vad) && modelInstalled(home, p.asr);
  return { listen, speak: listen && (modelInstalled(home, p.tts) || Boolean(v.elevenLabsKey)) };
}

/** The worker's init for this device's install, or why voice can't run. */
export function voiceInit(home: string): Extract<DaemonToVoice, { t: "init" }> | string {
  const v = readSettings(home).voice;
  if (!v?.enabled) return "voice isn't turned on on this device (Settings → Voice).";
  const runtime = runtimePaths(home);
  if (!runtime || !voiceAbility(home, v).listen) return "voice isn't installed on this device (Settings → Voice).";
  const p = picks(v);
  const tts = modelFiles(home, p.tts);
  return {
    t: "init",
    runtime,
    models: { vad: modelFiles(home, DEFAULT_VOICE_MODELS.vad), asr: modelFiles(home, p.asr), ...(tts ? { tts } : {}) },
    knobs: voiceKnobs(v.knobs),
    threads: v.threads ?? 2,
  };
}

export function voiceInstallInfo(home: string): VoiceInstallInfo {
  const v = readSettings(home).voice;
  const p = picks(v);
  const missing = [DEFAULT_VOICE_MODELS.vad, p.asr, p.tts].filter((id) => !modelInstalled(home, id));
  const downloadMb = missing.reduce((n, id) => n + (voiceModel(id)?.mb ?? 0), 0) + (runtimePaths(home) ? 0 : 30);
  const job = jobs.get(home);
  if (job) return { state: "installing", fraction: job.fraction, detail: `${job.step}…`, downloadMb, speaks: false };
  const failed = failures.get(home);
  if (v?.enabled && failed) return { state: "failed", detail: `Install failed: ${failed}`, downloadMb, speaks: false };
  const can = voiceAbility(home, v);
  if (!v?.enabled || !can.listen) {
    return {
      state: "off",
      detail: `Off — adds Discord voice calls: the agent joins a voice channel, transcribes everyone and can talk back (about ${Math.max(downloadMb, 1)} MB, runs on the CPU).`,
      downloadMb,
      speaks: false,
    };
  }
  return {
    state: "ready",
    detail: can.speak ? "Ready — /voice join in Discord to bring the agent into a call." : "Ready to listen — no voice to speak with is installed.",
    downloadMb,
    speaks: can.speak,
  };
}

/** Install (in the background) and turn voice on; `changed` is called as it goes and when it ends. */
export function startVoiceInstall(home: string, changed: () => void, log: (msg: string) => void = () => {}): { ok: boolean; output: string } {
  if (jobs.has(home)) return { ok: true, output: "Voice is already installing." };
  const prev = readSettings(home).voice;
  writeSettings(home, { voice: { ...(prev ?? {}), enabled: true } });
  failures.delete(home);
  const job: Job = { step: "Starting", fraction: 0, done: Promise.resolve() };
  jobs.set(home, job);
  let lastTell = 0;
  job.done = installVoice(home, picks(prev), (p) => {
    job.step = p.step;
    job.fraction = p.fraction;
    const now = Date.now();
    if (now - lastTell > 1_000) {
      lastTell = now;
      changed();
    }
  })
    .catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      failures.set(home, msg);
      log(`voice: install failed: ${msg}`);
    })
    .finally(() => {
      jobs.delete(home);
      changed();
    });
  return { ok: true, output: "Installing voice in the background." };
}

/** Turn voice off and delete its downloads (the ElevenLabs key stays until cleared). */
export function removeVoiceInstall(home: string): { ok: boolean; output: string } {
  if (jobs.has(home)) return { ok: false, output: "Voice is still installing; try again when it's done." };
  const prev = readSettings(home).voice;
  writeSettings(home, { voice: { ...(prev ?? {}), enabled: false } });
  failures.delete(home);
  try {
    removeVoice(home);
    return { ok: true, output: "Removed voice." };
  } catch (err) {
    return { ok: false, output: `Couldn't remove every voice file: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Waits for an install under way (tests). */
export async function voiceInstalling(home: string): Promise<void> {
  await jobs.get(home)?.done;
}
