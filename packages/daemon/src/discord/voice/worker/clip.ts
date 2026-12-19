// A voice clip: text in the agent's current voice, as a Discord voice message
// wants it (Ogg Opus, plus its length and a 256-point waveform for the
// attachment's `duration_secs` and `waveform`). Made in the voice worker,
// where the voices and the Opus encoder are.

import { DISCORD_RATE, FRAME_SAMPLES, resample, type TtsEngine } from "./engines.ts";

export interface Clip {
  ogg: Uint8Array;
  durationSecs: number;
  /** Base64 of up to 256 bytes, each a moment's loudness (0..255). */
  waveform: string;
}

/** What the clip is encoded with: opusscript's class. */
export interface OpusEncoderClass {
  new (rate: number, channels: number, application: number): { encode(pcm: Buffer, frameSize: number): Buffer; setBitrate(b: number): void; delete(): void };
  Application: { AUDIO: number };
}

/** The longest text a clip is made from. */
export const CLIP_MAX_CHARS = 2_500;

export async function makeClip(tts: TtsEngine, text: string, opus: OpusEncoderClass, signal: AbortSignal): Promise<Clip> {
  const parts: Float32Array[] = [];
  await tts.synth(text, (s) => parts.push(s), signal);
  const made = concat(parts);
  if (made.length === 0) throw new Error("the voice made no sound");
  const samples = resample(made, tts.sampleRate, DISCORD_RATE);
  return { ogg: oggOpus(samples, opus), durationSecs: Math.round((samples.length / DISCORD_RATE) * 100) / 100, waveform: waveform(samples) };
}

function concat(parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** 256 points (fewer for a very short clip) of peak loudness, scaled to the loudest. */
export function waveform(samples: Float32Array): string {
  const points = Math.max(1, Math.min(256, Math.ceil(samples.length / 960)));
  const per = samples.length / points;
  const peaks = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    let peak = 0;
    for (let j = Math.floor(i * per); j < Math.floor((i + 1) * per); j++) peak = Math.max(peak, Math.abs(samples[j]!));
    peaks[i] = peak;
  }
  const loudest = Math.max(...peaks) || 1;
  return Buffer.from(Uint8Array.from(peaks, (p) => Math.round((p / loudest) * 255))).toString("base64");
}

/** Pre-skip in the header: the encoder's lookahead at 48 kHz. */
const PRE_SKIP = 312;

/** Mono 48 kHz audio as an Ogg Opus file (RFC 7845), 20 ms packets. */
export function oggOpus(samples: Float32Array, opus: OpusEncoderClass): Uint8Array {
  const enc = new opus(DISCORD_RATE, 1, opus.Application.AUDIO);
  enc.setBitrate(48_000);
  const packets: Buffer[] = [];
  try {
    for (let at = 0; at < samples.length; at += FRAME_SAMPLES) {
      const pcm = Buffer.alloc(FRAME_SAMPLES * 2);
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        const v = samples[at + i] ?? 0;
        pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32767))), i * 2);
      }
      packets.push(Buffer.from(enc.encode(pcm, FRAME_SAMPLES)));
    }
  } finally {
    enc.delete();
  }
  const serial = (Math.random() * 0xffffffff) >>> 0;
  const pages: Buffer[] = [];
  let seq = 0;
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "ascii");
  head[8] = 1; // version
  head[9] = 1; // channels
  head.writeUInt16LE(PRE_SKIP, 10);
  head.writeUInt32LE(DISCORD_RATE, 12);
  pages.push(oggPage([head], 0n, serial, seq++, 0x02));
  const vendor = Buffer.from("teacode", "ascii");
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write("OpusTags", 0, "ascii");
  tags.writeUInt32LE(vendor.length, 8);
  vendor.copy(tags, 12);
  pages.push(oggPage([tags], 0n, serial, seq++, 0));
  // Up to 50 packets (a second) a page; the last granule is the true length, so players trim the padding.
  for (let i = 0; i < packets.length; i += 50) {
    const batch = packets.slice(i, i + 50);
    const last = i + 50 >= packets.length;
    const granule = last ? BigInt(PRE_SKIP + samples.length) : BigInt(PRE_SKIP + (i + batch.length) * FRAME_SAMPLES);
    pages.push(oggPage(batch, granule, serial, seq++, last ? 0x04 : 0));
  }
  return new Uint8Array(Buffer.concat(pages));
}

function oggPage(packets: Buffer[], granule: bigint, serial: number, seq: number, flags: number): Buffer {
  const lacing: number[] = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) {
      lacing.push(255);
      n -= 255;
    }
    lacing.push(n);
  }
  const header = Buffer.alloc(27 + lacing.length);
  header.write("OggS", 0, "ascii");
  header[4] = 0;
  header[5] = flags;
  header.writeBigUInt64LE(granule, 6);
  header.writeUInt32LE(serial, 14);
  header.writeUInt32LE(seq, 18);
  header.writeUInt32LE(0, 22);
  header[26] = lacing.length;
  for (let i = 0; i < lacing.length; i++) header[27 + i] = lacing[i]!;
  const page = Buffer.concat([header, ...packets]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();

export function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]!) >>> 0;
  return crc >>> 0;
}
