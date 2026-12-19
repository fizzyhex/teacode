// Stand-ins for Discord voice and the speech models, for tests and the rig:
//  - startFakeVoiceServer: Discord's voice gateway (v8, over WSS) and UDP media
//    server, enough for @discordjs/voice to connect, receive two speakers and
//    send (transport encryption aead_aes256_gcm_rtpsize; DAVE off);
//  - selfSignedCert: a localhost certificate for its WSS, made here (no files);
//  - energyVad / scriptedAsr / toneTts: engines with no models.

import { createCipheriv, createDecipheriv, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createSocket } from "node:dgram";
import OpusScript from "opusscript";
import { monoToStereoInt16, stereoInt16ToMono, type AsrEngine, type TtsEngine, type VadEngine, type VadStream } from "../worker/engines.ts";

// --- A self-signed certificate (DER by hand: node:crypto can't make X.509) ---

function der(tag: number, body: Uint8Array): Buffer {
  const len = body.length;
  const head = len < 0x80 ? [tag, len] : len < 0x100 ? [tag, 0x81, len] : [tag, 0x82, len >> 8, len & 0xff];
  return Buffer.concat([Buffer.from(head), body]);
}
const seq = (...parts: Uint8Array[]) => der(0x30, Buffer.concat(parts));
const oid = (dotted: string) => {
  const p = dotted.split(".").map(Number);
  const bytes = [p[0]! * 40 + p[1]!];
  for (const n of p.slice(2)) {
    const enc = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) enc.unshift((v & 0x7f) | 0x80);
    bytes.push(...enc);
  }
  return der(0x06, Buffer.from(bytes));
};
const utc = (d: Date) => der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, "")}Z`));
const name = (cn: string) => seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from(cn)))));

/** A certificate and key (PEM) for localhost and 127.0.0.1, valid for a day. */
export function selfSignedCert(): { cert: string; key: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const ecdsaSha256 = seq(oid("1.2.840.10045.4.3.2"));
  const now = Date.now();
  const san = seq(der(0x82, Buffer.from("localhost")), der(0x87, Buffer.from([127, 0, 0, 1])));
  const extensions = der(0xa3, seq(seq(oid("2.5.29.17"), der(0x04, san))));
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.concat([Buffer.from([0x01]), randomBytes(8)])),
    ecdsaSha256,
    name("localhost"),
    seq(utc(new Date(now - 60_000)), utc(new Date(now + 86_400_000))),
    name("localhost"),
    spki,
    extensions,
  );
  const signature = sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" });
  const cert = seq(tbs, ecdsaSha256, der(0x03, Buffer.concat([Buffer.from([0]), signature])));
  const pem = (label: string, b: Buffer) => `-----BEGIN ${label}-----\n${b.toString("base64").replace(/(.{64})/g, "$1\n").trim()}\n-----END ${label}-----\n`;
  return { cert: pem("CERTIFICATE", cert), key: createPrivateKey(privateKey.export({ type: "pkcs8", format: "pem" })).export({ type: "pkcs8", format: "pem" }).toString() };
}

// --- A fake Discord voice server ---------------------------------------------

export interface FakeSpeaker {
  userId: string;
  ssrc: number;
  /** Opus packets, one per 20 ms. */
  frames: Buffer[];
}

export interface FakeVoiceServer {
  /** For VOICE_SERVER_UPDATE's `endpoint`. */
  endpoint: string;
  /** Announce the speakers and send their audio in real time. */
  play(speakers: FakeSpeaker[]): Promise<void>;
  /** Opus packets the client sent (transport-decrypted), with when they came. */
  received: { at: number; opus: Buffer }[];
  /** Packets that failed to decrypt. */
  bad: number;
  close(): void;
}

export async function startFakeVoiceServer(): Promise<FakeVoiceServer> {
  const tls = selfSignedCert();
  const secret = randomBytes(32);
  const udp = createSocket("udp4");
  await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
  const udpPort = (udp.address() as { port: number }).port;
  let client: { port: number; address: string } | null = null;
  const received: { at: number; opus: Buffer }[] = [];
  let bad = 0;
  udp.on("message", (m, rinfo) => {
    // IP discovery: echo the client's address and port back.
    if (m.length === 74 && m.readUInt16BE(0) === 1) {
      const res = Buffer.alloc(74);
      res.writeUInt16BE(2, 0);
      res.writeUInt16BE(70, 2);
      res.writeUInt32BE(m.readUInt32BE(4), 4);
      res.write(rinfo.address, 8, "utf8");
      res.writeUInt16BE(rinfo.port, 72);
      client = { port: rinfo.port, address: rinfo.address };
      udp.send(res, rinfo.port, rinfo.address);
      return;
    }
    if (m.length <= 12 || (m[1]! & 0x7f) !== 120) return;
    const header = m.subarray(0, 12);
    const nonce = Buffer.alloc(12);
    m.copy(nonce, 0, m.length - 4);
    try {
      const d = createDecipheriv("aes-256-gcm", secret, nonce);
      d.setAAD(header);
      d.setAuthTag(m.subarray(m.length - 20, m.length - 4));
      received.push({ at: performance.now(), opus: Buffer.concat([d.update(m.subarray(12, m.length - 20)), d.final()]) });
    } catch {
      bad++;
    }
  });
  let seqAck = 0;
  let socket: { send(data: string): void } | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    tls,
    fetch(req, srv) {
      return srv.upgrade(req) ? undefined : new Response("voice gateway", { status: 400 });
    },
    websocket: {
      open(ws) {
        socket = ws;
        ws.send(JSON.stringify({ op: 8, d: { heartbeat_interval: 5000 } }));
      },
      message(ws, raw) {
        const p = JSON.parse(String(raw)) as { op: number; d: { t?: number; data?: { mode: string } } };
        if (p.op === 0) {
          ws.send(JSON.stringify({ op: 2, d: { ssrc: 4242, ip: "127.0.0.1", port: udpPort, modes: ["aead_aes256_gcm_rtpsize", "aead_xchacha20_poly1305_rtpsize"] } }));
        } else if (p.op === 1) {
          ws.send(JSON.stringify({ op: 4, seq: ++seqAck, d: { mode: p.d.data?.mode, secret_key: [...secret], dave_protocol_version: 0 } }));
        } else if (p.op === 3) {
          ws.send(JSON.stringify({ op: 6, d: { t: p.d.t } }));
        }
      },
    },
  });
  return {
    endpoint: `127.0.0.1:${server.port}`,
    received,
    get bad() {
      return bad;
    },
    async play(speakers) {
      if (!socket || !client) throw new Error("no client connected");
      for (const s of speakers) socket.send(JSON.stringify({ op: 5, seq: ++seqAck, d: { user_id: s.userId, ssrc: s.ssrc, speaking: 1 } }));
      await Bun.sleep(30);
      const n = Math.max(...speakers.map((s) => s.frames.length));
      let counter = 1;
      for (let i = 0; i < n; i++) {
        for (const s of speakers) {
          const f = s.frames[i];
          if (!f) continue;
          const h = Buffer.alloc(12);
          h[0] = 0x80;
          h[1] = 120;
          h.writeUInt16BE(i & 0xffff, 2);
          h.writeUInt32BE((i * 960) >>> 0, 4);
          h.writeUInt32BE(s.ssrc, 8);
          const nonce = Buffer.alloc(12);
          nonce.writeUInt32BE(counter++, 0);
          const c = createCipheriv("aes-256-gcm", secret, nonce);
          c.setAAD(h);
          udp.send(Buffer.concat([h, c.update(f), c.final(), c.getAuthTag(), nonce.subarray(0, 4)]), client.port, client.address);
        }
        await Bun.sleep(20);
      }
    },
    close() {
      server.stop(true);
      udp.close();
    },
  };
}

// --- Engines with no models ------------------------------------------------------

/** A loudness detector with Silero's timing rules: speech after `minSpeechMs` above `threshold`, ended by `minSilenceMs` below. */
export function energyVad(opts: { threshold?: number; minSpeechMs: () => number; minSilenceMs: () => number }): VadEngine {
  const threshold = opts.threshold ?? 0.02;
  return {
    create(): VadStream {
      let speaking = false;
      let loudMs = 0;
      let quietMs = 0;
      let current: Float32Array[] = [];
      const done: Float32Array[] = [];
      const finish = () => {
        const all = new Float32Array(current.reduce((n, c) => n + c.length, 0));
        let o = 0;
        for (const c of current) {
          all.set(c, o);
          o += c.length;
        }
        done.push(all);
        current = [];
        speaking = false;
      };
      return {
        accept(samples) {
          // 10 ms steps at 16 kHz.
          for (let o = 0; o < samples.length; o += 160) {
            const win = samples.subarray(o, o + 160);
            let sum = 0;
            for (const v of win) sum += v * v;
            const loud = Math.sqrt(sum / Math.max(1, win.length)) > threshold;
            const ms = (win.length / 16_000) * 1000;
            if (loud) {
              loudMs += ms;
              quietMs = 0;
            } else {
              quietMs += ms;
              if (!speaking) loudMs = 0;
            }
            if (speaking || loudMs > 0) current.push(win.slice());
            if (!speaking && loudMs >= opts.minSpeechMs()) speaking = true;
            if (!speaking && loudMs === 0) current = [];
            if (speaking && quietMs >= opts.minSilenceMs()) finish();
          }
        },
        get speaking() {
          return speaking;
        },
        take() {
          return done.splice(0);
        },
        flush() {
          if (speaking) finish();
        },
      };
    },
  };
}

/**
 * A recogniser that names the tone it hears (`tone 440`), or, given `lines`,
 * reads a line's index from the tone (440 + 20·i Hz). Takes `delayMs`.
 */
export function scriptedAsr(opts: { lines?: string[]; delayMs?: number } = {}): AsrEngine {
  return {
    async transcribe(samples) {
      if (opts.delayMs) await Bun.sleep(opts.delayMs);
      // Zero crossings over the loud part give the pitch.
      let from = 0;
      let to = samples.length;
      while (from < to && Math.abs(samples[from]!) < 0.05) from++;
      while (to > from && Math.abs(samples[to - 1]!) < 0.05) to--;
      let crossings = 0;
      for (let i = from + 1; i < to; i++) if ((samples[i - 1]! < 0) !== (samples[i]! < 0)) crossings++;
      const hz = Math.round(crossings / 2 / (Math.max(1, to - from) / 16_000) / 20) * 20;
      if (opts.lines) return opts.lines[Math.round((hz - 440) / 20)] ?? "";
      return `tone ${hz}`;
    },
  };
}

/** The frequency scriptedAsr reads as line `i`. */
export const lineTone = (i: number) => 440 + 20 * i;

/** A voice that says anything as a tone, 60 ms a character, streamed in 100 ms pieces after `firstMs`. */
export function toneTts(opts: { firstMs?: number; msPerChar?: number; hz?: number } = {}): TtsEngine {
  const rate = 24_000;
  return {
    sampleRate: rate,
    async synth(text, onAudio, signal) {
      if (opts.firstMs) await Bun.sleep(opts.firstMs);
      const total = Math.round(((text.length * (opts.msPerChar ?? 60)) / 1000) * rate);
      for (let o = 0; o < total && !signal.aborted; o += rate / 10) {
        const n = Math.min(rate / 10, total - o);
        onAudio(tone(opts.hz ?? 300, n, rate, o));
        await Bun.sleep(0);
      }
    },
  };
}

/** `n` samples of a sine at `hz`. */
export function tone(hz: number, n: number, rate: number, offset = 0, amp = 0.3): Float32Array {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.sin((2 * Math.PI * hz * (offset + i)) / rate) * amp;
  return out;
}

/** Mono 48 kHz audio as 20 ms Opus packets (what a Discord client sends). */
export function opusFrames(mono48k: Float32Array): Buffer[] {
  const enc = new OpusScript(48_000, 2, OpusScript.Application.VOIP);
  const frames: Buffer[] = [];
  for (let o = 0; o + 960 <= mono48k.length; o += 960) frames.push(Buffer.from(enc.encode(monoToStereoInt16(mono48k.subarray(o, o + 960)), 960)));
  enc.delete();
  return frames;
}

/** Opus packets back to mono 48 kHz audio. */
export function decodeOpus(packets: Buffer[]): Float32Array {
  const dec = new OpusScript(48_000, 2);
  const parts = packets.map((p) => {
    try {
      return stereoInt16ToMono(dec.decode(p));
    } catch {
      return new Float32Array(0);
    }
  });
  dec.delete();
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
