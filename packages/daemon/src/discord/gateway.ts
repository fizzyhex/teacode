// The gateway connection: one shard, plain JSON, no compression. Reconnecting and
// resuming are @discordjs/ws's job; we only start it, stop it and hear dispatches.

import type { REST } from "@discordjs/rest";
import { SimpleShardingStrategy, WebSocketManager, WebSocketShardEvents } from "@discordjs/ws";
import { GatewayIntentBits, type GatewayDispatchPayload, type GatewaySendPayload } from "discord-api-types/v10";

export const GATEWAY_INTENTS =
  GatewayIntentBits.Guilds |
  GatewayIntentBits.GuildMessages |
  GatewayIntentBits.DirectMessages |
  GatewayIntentBits.MessageContent |
  // Who is in which voice channel (voice calls: /voice join finds the caller's channel, hears who left).
  GatewayIntentBits.GuildVoiceStates;

export interface Gateway {
  /** What it identified with. */
  readonly intents: number;
  connect(): Promise<void>;
  /** A payload to Discord (voice: opcode 4, joining or leaving a voice channel). */
  send(payload: GatewaySendPayload): Promise<void>;
  /** Close the socket for good (no reconnect); resolves once it is closed. */
  destroy(): Promise<void>;
}

export function createGateway(opts: {
  token: string;
  rest: REST;
  onDispatch: (payload: GatewayDispatchPayload) => void;
  onError?: (err: Error) => void;
  /** Default GATEWAY_INTENTS; automations add theirs (discord/automations). */
  intents?: number;
  /** Discord closed the socket (4014: a privileged intent isn't switched on for the app). */
  onClosed?: (code: number) => void;
}): Gateway {
  const intents = opts.intents ?? GATEWAY_INTENTS;
  const ws = new WebSocketManager({
    token: opts.token,
    intents,
    rest: opts.rest,
    version: "10",
    shardCount: 1,
    buildStrategy: (m) => new SimpleShardingStrategy(m),
  });
  ws.on(WebSocketShardEvents.Dispatch, (payload) => opts.onDispatch(payload));
  ws.on(WebSocketShardEvents.Error, (err) => opts.onError?.(err));
  let destroyed = false;
  ws.on(WebSocketShardEvents.Closed, (code) => {
    if (!destroyed) opts.onClosed?.(code);
  });
  let connecting: Promise<unknown> | null = null;
  return {
    intents,
    connect() {
      const p = ws.connect();
      connecting = p.catch(() => {});
      return p;
    },
    async send(payload) {
      if (!destroyed) await ws.send(0, payload);
    },
    async destroy() {
      if (destroyed) return;
      destroyed = true;
      // Destroying a shard mid-handshake can leave its close waiting forever: let
      // the handshake finish first (Discord answers in well under a second).
      if (connecting) await within(connecting, SETTLE_MS);
      await within(Promise.resolve(ws.destroy()), SETTLE_MS);
      ws.removeAllListeners();
    },
  };
}

/** The most stop waits for the handshake, then for the close. */
const SETTLE_MS = 5_000;

async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p.catch(() => {}), new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}
