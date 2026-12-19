// ElevenLabs, with the owner's own key (opt-in per device, like Openverse):
// streaming speech in a cloned voice, and instant voice clones made from a
// user's gathered speech (/clone). The worker streams; the daemon checks keys.
//
// API: https://elevenlabs.io/docs/api-reference (text-to-speech/stream,
// voices/ivc/create). Audio comes back as raw 16-bit PCM, so it needs no
// decoder: the first bytes can play while the rest is still being made.

import type { TtsEngine } from "./worker/engines.ts";
import { wavFile } from "./worker/engines.ts";

export const ELEVENLABS_API = "https://api.elevenlabs.io";
/** Fast (about 200 ms to the first audio once warm) and takes audio tags ("[whisper]"). */
export const ELEVENLABS_DEFAULT_MODEL = "eleven_v4_turbo";
const PCM_RATE = 24_000;
/** A stream that sends nothing for this long is given up on (a cold start can take five seconds). */
const STALL_MS = 15_000;

function api(): string {
  return process.env.TEACODE_ELEVENLABS_API ?? ELEVENLABS_API;
}

async function failure(res: Response): Promise<Error> {
  let detail = "";
  try {
    const body = (await res.json()) as { detail?: { message?: string } | string | { msg?: string }[] };
    detail = typeof body.detail === "string" ? body.detail : Array.isArray(body.detail) ? (body.detail[0]?.msg ?? "") : (body.detail?.message ?? "");
  } catch {
    // Not JSON
  }
  const why = res.status === 401 ? "the key was refused" : res.status === 429 ? "ElevenLabs is rate-limiting this key" : `ElevenLabs answered ${res.status}`;
  return new Error(detail ? `${why}: ${detail}` : why);
}

/** Speech in an ElevenLabs voice, streamed. */
export function elevenLabsTts(opts: { apiKey: string; voiceId: string; modelId?: string; fetch?: typeof fetch }): TtsEngine {
  const doFetch = opts.fetch ?? fetch;
  return {
    sampleRate: PCM_RATE,
    async synth(text, onAudio, outer) {
      // Its own signal, so a stalled stream can be cut without stopping the reply.
      const ctl = new AbortController();
      const stop = () => ctl.abort();
      if (outer.aborted) ctl.abort();
      outer.addEventListener("abort", stop, { once: true });
      let stalled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          stalled = true;
          ctl.abort();
        }, STALL_MS);
      };
      const signal = ctl.signal;
      wait();
      try {
        const res = await doFetch(`${api()}/v1/text-to-speech/${encodeURIComponent(opts.voiceId)}/stream?output_format=pcm_${PCM_RATE}`, {
          method: "POST",
          headers: { "xi-api-key": opts.apiKey, "content-type": "application/json", accept: "audio/pcm" },
          body: JSON.stringify({ text, model_id: opts.modelId ?? ELEVENLABS_DEFAULT_MODEL }),
          signal,
        });
        if (!res.ok || !res.body) throw await failure(res);
        let carry: Uint8Array | null = null;
        for await (const piece of res.body as unknown as AsyncIterable<Uint8Array>) {
          if (signal.aborted) break;
          let bytes = piece;
          if (carry) {
            bytes = new Uint8Array(carry.length + piece.length);
            bytes.set(carry);
            bytes.set(piece, carry.length);
            carry = null;
          }
          const whole = bytes.length - (bytes.length % 2);
          if (whole < bytes.length) carry = bytes.slice(whole);
          const view = new DataView(bytes.buffer, bytes.byteOffset, whole);
          const out = new Float32Array(whole / 2);
          for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32768;
          if (out.length) onAudio(out);
          wait();
        }
      } catch (err) {
        if (stalled) throw new Error(`ElevenLabs sent nothing for ${STALL_MS / 1000} s`);
        throw err;
      } finally {
        clearTimeout(timer);
        outer.removeEventListener("abort", stop);
      }
      if (stalled) throw new Error(`ElevenLabs sent nothing for ${STALL_MS / 1000} s`);
    },
  };
}

/** An instant voice clone from speech (48 kHz mono); resolves to its voice id. */
export async function cloneVoice(opts: { apiKey: string; name: string; wav48k: Float32Array; fetch?: typeof fetch }): Promise<string> {
  const form = new FormData();
  form.append("name", opts.name);
  form.append("description", "Made by teacode's /clone");
  form.append("files", new Blob([new Uint8Array(wavFile(opts.wav48k, 48_000))], { type: "audio/wav" }), "speech.wav");
  const res = await (opts.fetch ?? fetch)(`${api()}/v1/voices/add`, { method: "POST", headers: { "xi-api-key": opts.apiKey }, body: form });
  if (!res.ok) throw await failure(res);
  const body = (await res.json()) as { voice_id?: string; requires_verification?: boolean };
  if (!body.voice_id) throw new Error("ElevenLabs made no voice");
  if (body.requires_verification) throw new Error("ElevenLabs wants this voice verified before it can be used");
  return body.voice_id;
}

/** Delete a voice from the account (one already gone counts as deleted). */
export async function deleteVoice(opts: { apiKey: string; voiceId: string; fetch?: typeof fetch }): Promise<void> {
  const res = await (opts.fetch ?? fetch)(`${api()}/v1/voices/${encodeURIComponent(opts.voiceId)}`, {
    method: "DELETE",
    headers: { "xi-api-key": opts.apiKey },
  });
  if (!res.ok && res.status !== 404) throw await failure(res);
}

/** Whether a key works: its account's character allowance, or why not. */
export async function checkElevenLabsKey(apiKey: string, doFetch: typeof fetch = fetch): Promise<{ ok: true; tier?: string } | { ok: false; error: string }> {
  try {
    const res = await doFetch(`${api()}/v1/user/subscription`, { headers: { "xi-api-key": apiKey } });
    if (!res.ok) return { ok: false, error: (await failure(res)).message };
    const body = (await res.json()) as { tier?: string };
    return { ok: true, ...(body.tier ? { tier: body.tier } : {}) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
