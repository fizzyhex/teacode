// The real link: a Discord voice connection through @discordjs/voice (which
// does the voice gateway, UDP, transport encryption and DAVE end-to-end
// encryption), driven by teacode's own gateway through its adapter: the
// opcode-4 voice state update goes out through the daemon, and the daemon
// passes Discord's VOICE_STATE_UPDATE and VOICE_SERVER_UPDATE back in.
//
// Imported only once the worker has set TEACODE_DAVEY_NODE (see main.ts):
// loading @discordjs/voice loads DAVE's native binding.

import {
  EndBehaviorType,
  VoiceConnectionStatus,
  joinVoiceChannel,
  type DiscordGatewayAdapterLibraryMethods,
  type VoiceConnection,
} from "@discordjs/voice";
import type OpusScript from "opusscript";
import type { VoiceLink } from "./core.ts";
import { FRAME_SAMPLES, stereoInt16ToMono } from "./engines.ts";

export interface DiscordLinkOptions {
  guildId: string;
  channelId: string;
  /** opusscript, loaded from the voice runtime (see runtime.ts). */
  opus: typeof OpusScript;
  /** The gateway payload (opcode 4) for the daemon to send. */
  sendPayload: (payload: unknown) => void;
  status: (state: "connecting" | "ready" | "disconnected" | "destroyed", error?: string) => void;
  log: (msg: string) => void;
}

export class DiscordLink implements VoiceLink {
  private adapter: DiscordGatewayAdapterLibraryMethods | null = null;
  readonly connection: VoiceConnection;
  private readonly decoders = new Map<string, OpusScript>();
  private readonly encoder: OpusScript;
  private audioCb: ((userId: string, mono: Float32Array) => void) | null = null;
  private goneCb: ((userId: string) => void) | null = null;
  private readonly subscribed = new Set<string>();

  constructor(private readonly opts: DiscordLinkOptions) {
    this.encoder = new opts.opus(48_000, 2, opts.opus.Application.VOIP);
    this.encoder.setBitrate(64_000);
    this.connection = joinVoiceChannel({
      guildId: opts.guildId,
      channelId: opts.channelId,
      // It hears the call (that's the point) and isn't muted.
      selfDeaf: false,
      selfMute: false,
      // For the DAVE lines only (see onDebug): the rest is raw gateway traffic.
      debug: true,
      adapterCreator: (methods) => {
        this.adapter = methods;
        return {
          sendPayload: (payload) => {
            opts.sendPayload(payload);
            return true;
          },
          destroy: () => {
            this.adapter = null;
          },
        };
      },
    });
    const c = this.connection;
    c.on("stateChange", (_old, next) => {
      if (next.status === VoiceConnectionStatus.Ready) opts.status("ready");
      else if (next.status === VoiceConnectionStatus.Connecting || next.status === VoiceConnectionStatus.Signalling) opts.status("connecting");
      else if (next.status === VoiceConnectionStatus.Disconnected) opts.status("disconnected");
      else if (next.status === VoiceConnectionStatus.Destroyed) opts.status("destroyed");
    });
    c.on("error", (err) => opts.log(`voice connection: ${err.message}`));
    c.on("debug", (m) => this.onDebug(m));
    c.receiver.speaking.on("start", (userId) => this.subscribe(userId));
  }

  voiceStateUpdate(data: unknown): void {
    this.adapter?.onVoiceStateUpdate(data as Parameters<DiscordGatewayAdapterLibraryMethods["onVoiceStateUpdate"]>[0]);
  }

  voiceServerUpdate(data: unknown): void {
    this.adapter?.onVoiceServerUpdate(data as Parameters<DiscordGatewayAdapterLibraryMethods["onVoiceServerUpdate"]>[0]);
  }

  /** A user left the call: their decoder goes. */
  userLeft(userId: string): void {
    this.subscribed.delete(userId);
    this.decoders.get(userId)?.delete();
    this.decoders.delete(userId);
    this.goneCb?.(userId);
  }

  onAudio(cb: (userId: string, mono48k: Float32Array) => void): void {
    this.audioCb = cb;
  }

  onGone(cb: (userId: string) => void): void {
    this.goneCb = cb;
  }

  frame(pcm: Buffer): void {
    try {
      this.connection.playOpusPacket(Buffer.from(this.encoder.encode(pcm, FRAME_SAMPLES)));
    } catch (err) {
      this.opts.log(`sending audio failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  silence(): void {
    this.connection.playOpusPacket(Buffer.from([0xf8, 0xff, 0xfe]));
  }

  speaking(on: boolean): void {
    this.connection.setSpeaking(on);
  }

  destroy(): void {
    try {
      this.connection.destroy();
    } catch {
      // Already gone
    }
    for (const d of this.decoders.values()) d.delete();
    this.decoders.clear();
    this.encoder.delete();
  }

  /**
   * End-to-end encryption (DAVE) news for the voice log: transitions, epochs,
   * failures. A run of packets that won't decrypt is the bot hearing nothing,
   * so those are counted, and logged at 1, 10, 100... Raw gateway and state
   * dumps never go in (they can carry the session's token).
   */
  private onDebug(message: string): void {
    const at = message.indexOf("[DAVE] ");
    if (at < 0) return;
    const m = message.slice(at + 7);
    if (m.startsWith("Failed to decrypt")) {
      this.decryptFails++;
      if (Number.isInteger(Math.log10(this.decryptFails))) this.opts.log(`DAVE: ${m} (${this.decryptFails} so far)`);
      return;
    }
    this.opts.log(`DAVE: ${m}`);
  }
  private decryptFails = 0;

  private subscribe(userId: string): void {
    if (this.subscribed.has(userId)) return;
    this.subscribed.add(userId);
    this.opts.log(`listening to ${userId}`);
    const stream = this.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
    stream.on("data", (packet: Buffer) => {
      let dec = this.decoders.get(userId);
      if (!dec) {
        dec = new this.opts.opus(48_000, 2, this.opts.opus.Application.VOIP);
        this.decoders.set(userId, dec);
      }
      try {
        this.audioCb?.(userId, stereoInt16ToMono(dec.decode(packet)));
      } catch {
        // A packet that won't decode (lost, or a stray silence frame): skipped.
      }
    });
    stream.on("end", () => {
      this.opts.log(`${userId}'s audio ended`);
      this.subscribed.delete(userId);
    });
    stream.on("error", (err) => {
      this.opts.log(`${userId}'s audio failed: ${err.message}`);
      this.subscribed.delete(userId);
    });
  }
}
