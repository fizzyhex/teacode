/**
 * A real daemon with the Discord adapter on, against a fake Discord: for the
 * status-card and Share/paste tests. Isolated: TEACODE_CHAT_DIR and
 * TEACODE_TMP_DIR point into a temp root (put back by `close`), with a temp home.
 *
 *   const h = await discordHarness();
 *   await h.configured();
 *   h.fake.dispatch("MESSAGE_CREATE", h.message());
 *   ...
 *   await h.close();
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../../storage/session-store.ts";
import { ModelRegistry } from "../../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../../models/types.ts";
import { SessionEngine } from "../../engine/session-engine.ts";
import { DaemonRpcServer, type RpcServerOptions } from "../../server/rpc-server.ts";
import type { BuiltEmoji } from "../../discord/emoji/build.ts";
import { EMOJI_CATALOG } from "../../discord/emoji/catalog.ts";
import { startFakeDiscord, type FakeDiscord } from "./fake-discord.ts";
import { FakeSandbox } from "./fake-sandbox.ts";
import { sleep, TestClient } from "./rpc-client.ts";

export const MODEL: ModelInfo = {
  id: "claude-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Claude Test",
  agentAlias: "Claude",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

export const OWNER = { id: "1", username: "owner", global_name: "Owner Person", avatar: null };
export const GUEST = { id: "2", username: "guest", global_name: "Guest", avatar: null };
export const STRANGER = { id: "3", username: "stranger", global_name: null, avatar: null };
export const BOT = { id: "100", username: "teabot", global_name: "Teabot", avatar: null, bot: true };
export const EPHEMERAL = 1 << 6;

export const text = (t: string): StreamChunk[] => [
  { type: "text_delta", delta: t },
  { type: "done", stopReason: "stop" },
];

/** Each model call: wait while `gated`, then play `plan(index)`. */
export class ScriptedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  gated = false;
  plan: (index: number) => StreamChunk[] = () => text("Hello from teacode");
  private gates: Array<() => void> = [];

  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    const index = this.calls.length;
    this.calls.push(req);
    if (this.gated) {
      await new Promise<void>((resolve) => {
        this.gates.push(resolve);
        req.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    }
    if (req.signal?.aborted) return;
    for (const c of this.plan(index)) yield c;
  }

  release(): void {
    this.gated = false;
    for (const g of this.gates.splice(0)) g();
  }
}

export async function until<T>(check: () => T | Promise<T>, what: string, timeoutMs = 8_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Tiny stand-in images for some catalog keys (the sync only needs a name and a hash). */
export function fakeEmoji(keys: string[]): BuiltEmoji[] {
  return keys.map((key) => {
    const spec = EMOJI_CATALOG.find((e) => e.key === key);
    if (!spec) throw new Error(`no emoji ${key}`);
    return { spec, image: new Uint8Array([1, 2, 3]), mime: spec.animated ? "image/gif" : "image/png", hash: `h-${key}` } as BuiltEmoji;
  });
}

export interface Posted {
  id: string;
  channel: string;
  body: Record<string, any>;
}

export interface Harness {
  root: string;
  home: string;
  fake: FakeDiscord;
  adapter: ScriptedAdapter;
  engine: SessionEngine;
  /** The sandbox the adapter sees: every session it makes is sandboxed here. */
  sandbox: FakeSandbox;
  server: DaemonRpcServer;
  /** Messages the bot created (REST and interaction responses), in order. */
  posted: Posted[];
  /** Interaction callbacks by interaction id. */
  callbacks: Map<string, Record<string, any>[]>;
  /** Message edits (PATCH) and deletes, by message id. */
  edits: Map<string, Record<string, any>[]>;
  deleted: string[];
  /** Follow-ups by interaction token. */
  followups: Map<string, Record<string, any>[]>;
  /** The daemon's HTTP root (agent API), once configured. */
  http: string;
  /** `extra`: more server options (e.g. discordAutomations). */
  configured(discord?: RpcServerOptions["discord"], extra?: Partial<RpcServerOptions>): Promise<TestClient>;
  message(over?: Record<string, unknown>): Record<string, any>;
  /** Dispatch an interaction; returns its id. `over`: user, channel, dm, roles, guild, absent (user install, bot not in the server). */
  interaction(type: number, data: Record<string, unknown>, over?: Record<string, any>): string;
  /** A button press (or select, with `values`) on a message. */
  press(customId: string, user: { id: string }, over?: Record<string, any>): string;
  callback(id: string): Promise<Record<string, any>>;
  close(): Promise<void>;
}

export async function discordHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "teacode-discord-h-"));
  const home = join(root, "home");
  const saved = { chat: process.env.TEACODE_CHAT_DIR, tmp: process.env.TEACODE_TMP_DIR };
  process.env.TEACODE_CHAT_DIR = join(root, "chat");
  process.env.TEACODE_TMP_DIR = join(root, "tmp");
  let snowflake = 9000;
  let nextInteraction = 0;
  const posted: Posted[] = [];
  const callbacks = new Map<string, Record<string, any>[]>();
  const edits = new Map<string, Record<string, any>[]>();
  const followups = new Map<string, Record<string, any>[]>();
  const deleted: string[] = [];
  const interactionChannel = new Map<string, string>();
  const ephemeralTokens = new Set<string>();
  const clients: TestClient[] = [];

  const fake = startFakeDiscord({ heartbeatInterval: 30_000 });
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => m.set(k, [...(m.get(k) ?? []), v]);
  fake.route("GET", "/users/@me", () => BOT);
  fake.route("GET", "/oauth2/applications/@me", () => ({ id: "555", name: "teacode", owner: { id: OWNER.id, username: "owner" }, flags: 0 }));
  fake.route("GET", "/channels/:id", (c) => ({ id: c.params.id, type: 0, name: "general", guild_id: "G1" }));
  fake.route("GET", "/guilds/:g/members/:u", (c) => ({ user: { id: c.params.u }, roles: [] }));
  fake.route("POST", "/channels/:id/messages", (c) => {
    const id = String(++snowflake);
    const json = c.body instanceof FormData ? JSON.parse(String(c.body.get("payload_json"))) : c.body;
    posted.push({ id, channel: c.params.id!, body: json as Record<string, any> });
    return { id, channel_id: c.params.id };
  });
  fake.route("PATCH", "/channels/:c/messages/:m", (c) => {
    push(edits, c.params.m!, c.body as Record<string, any>);
    return { id: c.params.m };
  });
  fake.route("DELETE", "/channels/:c/messages/:m", (c) => {
    deleted.push(c.params.m!);
    return undefined;
  });
  fake.route("POST", "/channels/:id/typing", () => undefined);
  fake.route("PUT", "/channels/:c/messages/:m/reactions/:e/@me", () => undefined);
  fake.route("DELETE", "/channels/:c/messages/:m/reactions/:e/@me", () => undefined);
  fake.route("PUT", "/applications/:app/commands", (c) => c.body);
  fake.route("POST", "/interactions/:id/:token/callback", (c) => {
    const b = (c.body instanceof FormData ? JSON.parse(String(c.body.get("payload_json"))) : c.body) as Record<string, any>;
    push(callbacks, c.params.id!, c.body instanceof FormData ? { ...b, files: [...c.body.keys()].filter((k) => k.startsWith("files")) } : b);
    if (b.type === 4) {
      const id = String(++snowflake);
      const forced = ephemeralTokens.has(c.params.token!) ? EPHEMERAL : 0;
      posted.push({ id, channel: interactionChannel.get(c.params.token!) ?? "?", body: b.data });
      return { interaction: { id: c.params.id }, resource: { type: 4, message: { id, flags: (b.data?.flags ?? 0) | forced } } };
    }
    return undefined;
  });
  fake.route("POST", "/webhooks/:app/:token", (c) => {
    push(followups, c.params.token!, c.body as Record<string, any>);
    return { id: String(++snowflake) };
  });
  fake.route("PATCH", "/webhooks/:app/:token/messages/:message", (c) => {
    push(followups, c.params.token!, c.body as Record<string, any>);
    return { id: String(++snowflake) };
  });

  const adapter = new ScriptedAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
  registry.registerModels([MODEL]);
  const engine = new SessionEngine({
    store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }),
    registry,
  });

  const h: Harness = {
    root,
    home,
    fake,
    adapter,
    engine,
    sandbox: new FakeSandbox(engine),
    server: null as unknown as DaemonRpcServer,
    posted,
    callbacks,
    edits,
    deleted,
    followups,
    http: "",
    async configured(discord = {}, extra = {}) {
      h.server = new DaemonRpcServer(engine, {
        home,
        port: 0,
        hostname: "127.0.0.1",
        sweepIntervalMs: 60_000,
        tailscale: null,
        pwa: null,
        idleProbe: null,
        pushSettleMs: 0,
        discord: { api: fake.api, settleMs: 20, typingRenewMs: 80, emojiBuild: async () => [], chunkDelayMs: () => 5, sandbox: h.sandbox, ...discord },
        ...extra,
      });
      const url = h.server.start().url;
      h.http = url.replace(/^ws/, "http");
      const { token } = h.server.access.addDevice("Desk", "desktop");
      const c = await TestClient.connect(url, token);
      clients.push(c);
      const identified = fake.waitForIdentify();
      await c.call("discord.configure", { token: "bot-token" });
      await identified;
      return c;
    },
    message(over = {}) {
      return {
        id: String(++snowflake),
        channel_id: "C1",
        guild_id: "G1",
        author: OWNER,
        member: { roles: [], nick: null },
        content: `<@${BOT.id}> hello there`,
        mentions: [BOT],
        mention_roles: [],
        attachments: [],
        embeds: [],
        type: 0,
        timestamp: new Date().toISOString(),
        ...over,
      };
    },
    interaction(type, data, over = {}) {
      const id = `i${++nextInteraction}`;
      const user = over.user ?? OWNER;
      const channel = over.channel ?? { id: "C1", type: 0 };
      const dm = over.dm === true;
      const guild = over.guild ?? "G1";
      interactionChannel.set(`tok-${id}`, channel.id);
      if (over.forceEphemeral) ephemeralTokens.add(`tok-${id}`);
      fake.dispatch("INTERACTION_CREATE", {
        id,
        application_id: "555",
        type,
        token: `tok-${id}`,
        version: 1,
        channel,
        channel_id: channel.id,
        data,
        authorizing_integration_owners: dm || over.absent ? { "1": user.id } : { "0": guild },
        ...(over.message ? { message: over.message } : {}),
        ...(dm ? { user } : { guild_id: guild, member: { user, roles: over.roles ?? [], permissions: "0", nick: null } }),
      });
      return id;
    },
    press(customId, user, over = {}) {
      return h.interaction(
        3,
        { custom_id: customId, component_type: over.values ? 3 : 2, ...(over.values ? { values: over.values } : {}) },
        { user, message: over.message ?? { id: "m", flags: 0 }, ...over },
      );
    },
    callback(id) {
      return until(() => callbacks.get(id)?.[0], `callback for ${id}`);
    },
    async close() {
      for (const c of clients) c.close();
      await h.server?.stop();
      await engine.shutdown();
      fake.stop();
      for (const [key, value] of [["TEACODE_CHAT_DIR", saved.chat], ["TEACODE_TMP_DIR", saved.tmp]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true }).catch(() => {});
    },
  };
  return h;
}
