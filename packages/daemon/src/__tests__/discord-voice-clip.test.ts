// Voice clips: Ogg Opus that players (and Discord) accept, with the waveform
// and length a voice message's attachment carries.

import { describe, expect, test } from "bun:test";
import OpusScript from "opusscript";
import { inProcessVoiceTransport } from "../discord/voice/host.ts";
import { makeClip, oggCrc, oggOpus, waveform, type OpusEncoderClass } from "../discord/voice/worker/clip.ts";

const tone = (seconds: number, rate = 48_000) => Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 440 * i) / rate));

/** The Ogg pages of a file: header fields and packets. */
function pages(bytes: Uint8Array) {
  const buf = Buffer.from(bytes);
  const out: { flags: number; granule: bigint; seq: number; crcOk: boolean; packets: Buffer[] }[] = [];
  let at = 0;
  while (at < buf.length) {
    expect(buf.toString("ascii", at, at + 4)).toBe("OggS");
    const n = buf[at + 26]!;
    const lacing = [...buf.subarray(at + 27, at + 27 + n)];
    const size = 27 + n + lacing.reduce((a, b) => a + b, 0);
    const page = Buffer.from(buf.subarray(at, at + size));
    const crc = page.readUInt32LE(22);
    page.writeUInt32LE(0, 22);
    const packets: Buffer[] = [];
    let p = at + 27 + n;
    let cur: Buffer[] = [];
    for (const l of lacing) {
      cur.push(buf.subarray(p, p + l));
      p += l;
      if (l < 255) {
        packets.push(Buffer.concat(cur));
        cur = [];
      }
    }
    out.push({ flags: buf[at + 5]!, granule: buf.readBigUInt64LE(at + 6), seq: buf.readUInt32LE(at + 18), crcOk: oggCrc(page) === crc, packets });
    at += size;
  }
  return out;
}

describe("voice clips", () => {
  test("Ogg Opus: headers, checksums, a true length, and packets that decode", () => {
    const samples = tone(2.5);
    const ps = pages(oggOpus(samples, OpusScript as unknown as OpusEncoderClass));
    expect(ps.every((p) => p.crcOk)).toBe(true);
    expect(ps.map((p) => p.seq)).toEqual(ps.map((_, i) => i));
    expect(ps[0]!.flags).toBe(0x02);
    expect(ps[0]!.packets[0]!.toString("ascii", 0, 8)).toBe("OpusHead");
    expect(ps[1]!.packets[0]!.toString("ascii", 0, 8)).toBe("OpusTags");
    expect(ps.at(-1)!.flags).toBe(0x04);
    expect(ps.at(-1)!.granule).toBe(BigInt(312 + samples.length));
    const audio = ps.slice(2).flatMap((p) => p.packets);
    expect(audio.length).toBe(Math.ceil(samples.length / 960));
    const dec = new OpusScript(48_000, 1);
    expect(dec.decode(audio[10]!).length).toBe(960 * 2);
    dec.delete();
  });

  test("the waveform: 256 points, the loudest at 255", () => {
    const w = Buffer.from(waveform(tone(8)), "base64");
    expect(w.length).toBe(256);
    expect(Math.max(...w)).toBe(255);
    expect(Buffer.from(waveform(tone(0.05)), "base64").length).toBe(3);
  });

  test("made from a voice at any rate, its length in seconds", async () => {
    const tts = { sampleRate: 24_000, synth: async (_t: string, onAudio: (s: Float32Array) => void) => onAudio(tone(1.2, 24_000)) };
    const clip = await makeClip(tts, "hello", OpusScript as unknown as OpusEncoderClass, new AbortController().signal);
    expect(clip.durationSecs).toBe(1.2);
    expect(pages(clip.ogg).at(-1)!.granule).toBe(BigInt(312 + 57_600));
  });

  test("a voice that makes nothing fails", async () => {
    const tts = { sampleRate: 24_000, synth: async () => {} };
    await expect(makeClip(tts, "hello", OpusScript as unknown as OpusEncoderClass, new AbortController().signal)).rejects.toThrow("no sound");
  });
});
