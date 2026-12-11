// The gateway connection: one shard, plain JSON, no compression. Reconnecting and
// resuming are @discordjs/ws's job; we only start it, stop it and hear dispatches.

import type { REST } from "@discordjs/rest";
import { SimpleShardingStrategy, WebSocketManager, WebSocketShardEvents } from "@discordjs/ws";
import { GatewayIntentBits, type GatewayDispatchPayload } from "discord-api-types/v10";

export const GATEWAY_INTENTS =
  GatewayIntentBits.Guilds |
  GatewayIntentBits.GuildMessages |
  GatewayIntentBits.DirectMessages |
  GatewayIntentBits.MessageContent;

export interface Gateway {
  connect(): Promise<void>;
  /** Close the socket for good (no reconnect); resolves once it is closed. */
  destroy(): Promise<void>;
}

export function createGateway(opts: {
  token: string;
  rest: REST;
  onDispatch: (payload: GatewayDispatchPayload) => void;
  onError?: (err: Error) => void;
}): Gateway {
  const ws = new WebSocketManager({
    token: opts.token,
    intents: GATEWAY_INTENTS,
    rest: opts.rest,
    version: "10",
    shardCount: 1,
    buildStrategy: (m) => new SimpleShardingStrategy(m),
  });
  ws.on(WebSocketShardEvents.Dispatch, (payload) => opts.onDispatch(payload));
  ws.on(WebSocketShardEvents.Error, (err) => opts.onError?.(err));
  let destroyed = false;
  let connecting: Promise<unknown> | null = null;
  return {
    connect() {
      const p = ws.connect();
      connecting = p.catch(() => {});
      return p;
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
