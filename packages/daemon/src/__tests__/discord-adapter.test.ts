import { FakeSandbox } from "./support/fake-sandbox.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer, type RpcServerOptions } from "../server/rpc-server.ts";
import { readSettings, writeSettings } from "../storage/settings.ts";
import { INSTALL_PERMISSIONS } from "../discord/setup.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { startFakeDiscord, type FakeDiscord, type RestCall } from "./support/fake-discord.ts";
import { sleep, TestClient } from "./support/rpc-client.ts";

// The Discord adapter (P2) against a fake Discord and a real daemon.

const MODEL: ModelInfo = {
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

const OWNER = { id: "1", username: "owner", global_name: "Owner Person", avatar: "abc" };
const GUEST = { id: "2", username: "guest", global_name: "Guest", avatar: null };
const STRANGER = { id: "3", username: "stranger", global_name: null, avatar: null };
const BOT = { id: "100", username: "teabot", global_name: "Teabot", avatar: null, bot: true };
const EPHEMERAL = 1 << 6;

/** Each model call: wait while `gated`, then play `plan(index)`. */
class ScriptedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  gated = false;
  plan: (index: number) => StreamChunk[] = () => text("Hello from **teacode**");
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

const text = (t: string): StreamChunk[] => [
  { type: "text_delta", delta: t },
  { type: "done", stopReason: "stop" },
];

let root: string;
let home: string;
let fake: FakeDiscord;
let adapter: ScriptedAdapter;
let engine: SessionEngine;
let server: DaemonRpcServer;
let url: string;
let clients: TestClient[];
let snowflake: number;
let app: Record<string, unknown>;
/** Messages the bot created, in order, with the ids the fake gave them. */
let posted: Array<{ id: string; channel: string; body: Record<string, any> }>;

async function until<T>(check: () => T | Promise<T>, what: string, timeoutMs = 8_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}

function makeServer(extra: RpcServerOptions["discord"] = {}) {
  server = new DaemonRpcServer(engine, {
    home,
    port: 0,
    hostname: "127.0.0.1",
    sweepIntervalMs: 60_000,
    tailscale: null,
    pwa: null,
    idleProbe: null,
    pushSettleMs: 0,
    // No emoji to build or sync here (discord-status.test.ts covers that).
    discord: { api: fake.api, settleMs: 20, typingRenewMs: 80, emojiBuild: async () => [], sandbox: new FakeSandbox(engine), ...extra },
  });
  url = server.start().url;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-discord-"));
  home = join(root, "home");
  clients = [];
  snowflake = 5000;
  posted = [];
  app = { id: "555", name: "teacode", owner: { id: OWNER.id, username: "owner" }, flags: 0 };
  fake = startFakeDiscord({ heartbeatInterval: 30_000 });
  fake.route("GET", "/users/@me", () => BOT);
  fake.route("GET", "/oauth2/applications/@me", () => app);
  fake.route("GET", "/channels/:id", (c) => ({ id: c.params.id, type: 0, name: "general" }));
  fake.route("POST", "/channels/:id/messages", (c) => {
    const id = String(++snowflake);
    const json = c.body instanceof FormData ? JSON.parse(String(c.body.get("payload_json"))) : c.body;
    posted.push({ id, channel: c.params.id!, body: json as Record<string, any> });
    return { id, channel_id: c.params.id };
  });
  fake.route("POST", "/channels/:id/typing", () => undefined);
  fake.route("PUT", "/channels/:c/messages/:m/reactions/:e/@me", () => undefined);
  fake.route("DELETE", "/channels/:c/messages/:m/reactions/:e/@me", () => undefined);
  fake.route("POST", "/interactions/:id/:token/callback", () => undefined);
  fake.route("PUT", "/applications/:app/commands", (c) => c.body);
  adapter = new ScriptedAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({
    store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }),
    registry,
  });
});

afterEach(async () => {
  for (const c of clients) c.close();
  await server?.stop();
  await engine.shutdown();
  fake.stop();
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function ownerClient(): Promise<TestClient> {
  const { token } = server.access.addDevice("Desk", "desktop");
  const c = await TestClient.connect(url, token);
  clients.push(c);
  return c;
}

/** Start the daemon and configure the bot through the RPC; resolves once the gateway identified. */
async function configured(extra: RpcServerOptions["discord"] = {}): Promise<{ installUrl: string; botName: string; applicationId: string }> {
  makeServer(extra);
  const c = await ownerClient();
  const identified = fake.waitForIdentify();
  const result = (await c.call("discord.configure", { token: "bot-token" })) as {
    installUrl: string;
    botName: string;
    applicationId: string;
  };
  await identified;
  return result;
}

function message(over: Record<string, unknown> = {}) {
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
}

const sends = (channel?: string) => posted.filter((p) => !channel || p.channel === channel);
const body = (c: RestCall | (typeof posted)[number]) => c.body as Record<string, any>;
const textOf = (c: RestCall | (typeof posted)[number]) => JSON.stringify([body(c).content ?? "", body(c).components ?? []]);
const reactions = (method: "PUT" | "DELETE", messageId: string) =>
  fake.callsTo(method, `/channels/:c/messages/${messageId}/reactions/:e/@me`).map((c) => decodeURIComponent(c.path.split("/")[6]!));

async function sessionsTitled(title: string) {
  return (await engine.listSessions()).filter((s) => s.title === title);
}

describe("discord.configure", () => {
  test("checks the token, finds the app owner, saves it and returns the install link", async () => {
    const result = await configured();
    expect(result.botName).toBe("Teabot");
    expect(result.applicationId).toBe("555");
    expect(result.installUrl).toBe(
      `https://discord.com/oauth2/authorize?client_id=555&scope=bot+applications.commands&permissions=${INSTALL_PERMISSIONS}`,
    );
    const saved = readSettings(home).discord!;
    expect(saved).toMatchObject({ token: "bot-token", ownerIds: ["1"], botUserId: "100", enabled: true, hostDeviceId: server.device.id });
    // Clients never see the token.
    const c = clients[0]!;
    const info = (await c.call("settings.get", {})) as Record<string, unknown>;
    expect(info.discord).toEqual({ enabled: true, hasToken: true, botName: "Teabot", applicationId: "555" });
    expect(JSON.stringify(info)).not.toContain("bot-token");
    expect(await c.call("discord.status", {})).toMatchObject({ enabled: true, running: true, isHost: true });
  });

  test("a team app: its accepted members are the owner", async () => {
    app = {
      id: "555",
      name: "teacode",
      team: {
        id: "9",
        owner_user_id: "7",
        members: [
          { user: { id: "7", username: "a" }, membership_state: 2, team_id: "9", permissions: ["*"] },
          { user: { id: "8", username: "b" }, membership_state: 1, team_id: "9", permissions: ["*"] },
          { user: { id: "6", username: "c" }, membership_state: 2, team_id: "9", permissions: ["*"] },
        ],
      },
      flags: 0,
    };
    await configured();
    expect(readSettings(home).discord!.ownerIds.sort()).toEqual(["6", "7"]);
  });

  test("a bad token is refused and nothing is saved", async () => {
    fake.route("GET", "/users/@me", () => Response.json({ message: "401: Unauthorized", code: 0 }, { status: 401 }));
    makeServer();
    const c = await ownerClient();
    await expect(c.call("discord.configure", { token: "nope" })).rejects.toThrow(/didn't accept/);
    expect(readSettings(home).discord).toBeUndefined();
  });

  test("another device is the Discord host: the bot doesn't start here", async () => {
    writeSettings(home, {
      discord: { token: "t", applicationId: "555", botUserId: "100", ownerIds: ["1"], hostDeviceId: "other-device", enabled: true },
    });
    makeServer();
    await sleep(150);
    expect(server.discord.isRunning).toBe(false);
    expect(fake.received.filter((p) => p.op === 2)).toHaveLength(0);
    expect(server.discord.status()).toMatchObject({ enabled: true, running: false, isHost: false });
  });

  test("stopping the daemon closes the gateway", async () => {
    await configured();
    await until(() => fake.openSockets === 1, "socket");
    await server.stop();
    expect(server.discord.isRunning).toBe(false);
    await until(() => fake.openSockets === 0, "socket closed");
  });

  test("discord.disable stops the bot and keeps the token", async () => {
    await configured();
    const status = await clients[0]!.call("discord.disable", {});
    expect(status).toMatchObject({ enabled: false, running: false, hasToken: true });
    await until(() => fake.openSockets === 0, "socket closed");
  });

  test("discord.enable turns the bot back on with the stored token, without pasting it again", async () => {
    await configured();
    const c = clients[0]!;
    await c.call("discord.disable", {});
    await until(() => fake.openSockets === 0, "socket closed");
    const identified = fake.waitForIdentify();
    const result = (await c.call("discord.enable", {})) as { botName: string; installUrl: string };
    await identified;
    expect(result.botName).toBe("Teabot");
    expect(result.installUrl).toContain("client_id=555");
    expect(await c.call("discord.status", {})).toMatchObject({ enabled: true, running: true, isHost: true, hasToken: true });
  });

  test("discord.enable takes over from another host", async () => {
    writeSettings(home, {
      discord: { token: "bot-token", applicationId: "555", botUserId: "100", ownerIds: ["1"], hostDeviceId: "other-device", enabled: true },
    });
    makeServer();
    const c = await ownerClient();
    expect(await c.call("discord.status", {})).toMatchObject({ isHost: false, running: false, hasToken: true });
    const identified = fake.waitForIdentify();
    await c.call("discord.enable", {});
    await identified;
    expect(readSettings(home).discord).toMatchObject({ hostDeviceId: server.device.id, enabled: true });
    expect(await c.call("discord.status", {})).toMatchObject({ isHost: true, running: true });
  });

  test("discord.enable without a stored token, or with one Discord refuses, changes nothing", async () => {
    makeServer();
    const c = await ownerClient();
    await expect(c.call("discord.enable", {})).rejects.toThrow(/No Discord bot/);
    writeSettings(home, {
      discord: { token: "stale", applicationId: "555", botUserId: "100", ownerIds: ["1"], hostDeviceId: server.device.id, enabled: false },
    });
    fake.route("GET", "/users/@me", () => Response.json({ message: "401: Unauthorized", code: 0 }, { status: 401 }));
    await expect(c.call("discord.enable", {})).rejects.toThrow(/didn't accept/);
    expect(readSettings(home).discord).toMatchObject({ enabled: false, token: "stale" });
  });

  test("discord.forget stops the bot and removes the token, leaving discord.db", async () => {
    await configured();
    const c = clients[0]!;
    await until(() => existsSync(join(home, "discord.db")), "db");
    const status = await c.call("discord.forget", {});
    expect(status).toMatchObject({ enabled: false, running: false, hasToken: false });
    await until(() => fake.openSockets === 0, "socket closed");
    expect(readSettings(home).discord).toBeUndefined();
    expect(JSON.stringify(await c.call("settings.get", {}))).not.toContain("bot-token");
    expect(existsSync(join(home, "discord.db"))).toBe(true);
    expect(await c.call("discord.status", {})).toMatchObject({ enabled: false, hasToken: false });
  });
});

describe("talking to teacode", () => {
  test("a mention makes the channel's session; the answer is a standard reply that pings the prompter", async () => {
    await configured();
    // Structured (a list): one message, not line by line; just markdown, so not Components V2.
    adapter.plan = () => text("Hello from **teacode**\n\n- one\n- two");
    const trigger = message();
    fake.dispatch("MESSAGE_CREATE", trigger);
    const answer = await until(() => sends("C1")[0], "answer");
    const [session] = await sessionsTitled("#general");
    expect(session).toBeDefined();
    expect(body(answer).flags).toBeUndefined();
    expect(body(answer).content).toBe("Hello from **teacode**\n\n- one\n- two");
    expect(body(answer).components).toEqual([]);
    expect(body(answer).message_reference).toEqual({ message_id: trigger.id, fail_if_not_exists: false });
    expect(body(answer).allowed_mentions).toEqual({ parse: [], replied_user: true });
    expect(textOf(answer)).toContain("Hello from **teacode**");
    // No tools: the answer ends with itself (no summary line, no Details button).
    expect(textOf(answer)).not.toMatch(/-# \d/);
    expect(JSON.stringify(body(answer))).not.toContain("tc:d:");
    // The agent read it without the mention, as the owner via Discord.
    const detail = (await engine.getSession(session!.id))!;
    expect(detail.messages[0]).toMatchObject({
      text: "hello there",
      author: { id: "owner", kind: "owner", name: "Owner Person", via: "discord", discordId: "1" },
    });
    expect(detail.messages[0]!.author!.avatarUrl).toContain("/avatars/1/abc.png");
  });

  test("a vendor agent's text before its tools stays in the transcript; only its answer is posted", async () => {
    await configured();
    adapter.plan = () => [
      { type: "text_delta", delta: "Let me look at the files." },
      { type: "external_tool_update", id: "v1", name: "read", title: "Read a.txt", status: "running" },
      { type: "external_tool_update", id: "v1", name: "read", title: "Read a.txt", status: "completed", output: "x" },
      { type: "text_delta", delta: "One more check." },
      { type: "text_break" },
      { type: "text_delta", delta: "All **good**." },
      { type: "done", stopReason: "end_turn" },
    ];
    fake.dispatch("MESSAGE_CREATE", message());
    const answer = await until(() => sends("C1").find((c) => textOf(c).includes("All **good**.")), "answer");
    await sleep(100);
    expect(sends("C1")).toHaveLength(1);
    expect(textOf(answer)).not.toContain("Let me look");
    expect(textOf(answer)).not.toContain("One more check");
    // The transcript keeps all three, in order.
    const [session] = await sessionsTitled("#general");
    const sections = (await engine.getSession(session!.id))!.sections.map((s) => s.content);
    expect(sections).toEqual(["Let me look at the files.", "One more check.", "All **good**."]);
  });

  test("typing once when it arrives, again as the answer is written, not while quiet; the message that started the turn gets no reaction", async () => {
    await configured();
    adapter.gated = true;
    const trigger = message();
    fake.dispatch("MESSAGE_CREATE", trigger);
    await until(() => fake.callsTo("POST", "/channels/C1/typing").length === 1, "typing");
    // Waiting on the model, saying nothing: typing isn't renewed (the renew gap here is 80 ms).
    await sleep(300);
    expect(fake.callsTo("POST", "/channels/C1/typing")).toHaveLength(1);
    adapter.release();
    await until(() => sends("C1")[0], "answer");
    expect(fake.callsTo("POST", "/channels/C1/typing").length).toBeGreaterThanOrEqual(2);
    expect(reactions("PUT", trigger.id)).toEqual([]);
    const typed = fake.callsTo("POST", "/channels/C1/typing").length;
    await sleep(250);
    expect(fake.callsTo("POST", "/channels/C1/typing").length).toBe(typed);
  });

  test("a follow-up wears the spinner while it waits, the bubbles once read, and nothing once its turn ends", async () => {
    await configured();
    adapter.gated = true;
    const first = message();
    fake.dispatch("MESSAGE_CREATE", first);
    await until(() => adapter.calls.length === 1, "turn running");
    const second = message({ content: `<@${BOT.id}> and also this` });
    fake.dispatch("MESSAGE_CREATE", second);
    await until(() => reactions("PUT", second.id).length > 0, "spinner");
    expect(reactions("PUT", second.id)).toEqual(["🍵"]);
    // The model can't take it in mid-turn: the next turn reads it at its start (🍵 for both: no swap).
    adapter.release();
    await until(() => reactions("DELETE", second.id).length > 0, "reaction off");
    expect(reactions("PUT", second.id)).toEqual(["🍵"]);
    expect(reactions("DELETE", second.id)).toEqual(["🍵"]);
    expect(adapter.calls).toHaveLength(2);
    expect(reactions("PUT", first.id)).toEqual([]);
  });

  test("a follow-up retracted while it waits loses its reaction", async () => {
    await configured();
    adapter.gated = true;
    fake.dispatch("MESSAGE_CREATE", message());
    await until(() => adapter.calls.length === 1, "turn running");
    const second = message({ content: `<@${BOT.id}> never mind` });
    fake.dispatch("MESSAGE_CREATE", second);
    await until(() => reactions("PUT", second.id).length > 0, "spinner");
    const [session] = await sessionsTitled("#general");
    const unread = (await engine.getSession(session!.id))!.messages.find((m) => m.delivery === "unread")!;
    await engine.retractMessage({ sessionId: session!.id, messageId: unread.id });
    await until(() => reactions("DELETE", second.id).length > 0, "reaction off");
    expect(reactions("DELETE", second.id)).toEqual(["🍵"]);
    adapter.release();
  });

  test("a failed turn: no ⚠️ on the message, a short silent note says why", async () => {
    await configured();
    adapter.plan = () => {
      throw new Error("model exploded");
    };
    const trigger = message();
    fake.dispatch("MESSAGE_CREATE", trigger);
    const note = await until(() => sends("C1")[0], "note");
    expect(body(note).flags).toBe(SUPPRESS_NOTIFICATIONS);
    expect(body(note).content).toContain("model exploded");
    await sleep(100);
    expect(reactions("PUT", trigger.id)).toEqual([]);
  });

  test("a reply to an answer, bot pinged: the same session, and the agent answers", async () => {
    await configured();
    fake.dispatch("MESSAGE_CREATE", message());
    const first = await until(() => sends("C1")[0], "first answer");
    const [session] = await sessionsTitled("#general");
    const answerId = first.id;
    adapter.plan = () => text("Second answer");
    const reply = message({
      content: "and then?",
      message_reference: { message_id: answerId, channel_id: "C1", guild_id: "G1" },
      mentions: [BOT],
    });
    fake.dispatch("MESSAGE_CREATE", reply);
    const second = await until(() => sends("C1")[1], "second answer");
    expect(textOf(second)).toContain("Second answer");
    expect(body(second).message_reference.message_id).toBe(reply.id);
    expect(await sessionsTitled("#general")).toHaveLength(1);
    const detail = (await engine.getSession(session!.id))!;
    expect(detail.messages.map((m) => m.text)).toEqual(["hello there", "and then?"]);
  });

  test("an earlier answer edited while a turn runs is not posted again with its answer", async () => {
    await configured();
    fake.dispatch("MESSAGE_CREATE", message());
    await until(() => sends("C1")[0], "first answer");
    const [session] = await sessionsTitled("#general");
    const [earlier] = await engine.store.listSections(session!.id);
    adapter.plan = () => text("Second answer");
    adapter.gated = true;
    fake.dispatch("MESSAGE_CREATE", message({ content: "and then?", mentions: [BOT] }));
    await until(() => adapter.calls.length === 2, "second turn");
    // The file watcher reports the edit while the second turn runs.
    let edited = false;
    const off = engine.onEvent((e) => {
      if (e.type === "section.updated" && e.section.id === earlier!.id && e.section.content.includes("edited")) edited = true;
    });
    await Bun.write(earlier!.path, "Hello, edited later");
    await until(() => edited, "the edit reported");
    off();
    adapter.release();
    const second = await until(() => sends("C1")[1], "second answer");
    expect(body(second).content).toBe("Second answer");
    await server.discord.idle();
    expect(sends("C1")).toHaveLength(2);
  });

  test("a reply with the ping off is sent without follow-up", async () => {
    await configured();
    fake.dispatch("MESSAGE_CREATE", message());
    const first = await until(() => sends("C1")[0], "first answer");
    const [session] = await sessionsTitled("#general");
    const calls = adapter.calls.length;
    fake.dispatch(
      "MESSAGE_CREATE",
      message({
        content: "fyi, later",
        message_reference: { message_id: first.id, channel_id: "C1", guild_id: "G1" },
        mentions: [],
      }),
    );
    await until(async () => (await engine.getSession(session!.id))!.messages.length === 2, "note in transcript");
    const note = (await engine.getSession(session!.id))!.messages[1]!;
    expect(note).toMatchObject({ text: "fyi, later", noFollowUp: true, delivery: "unread" });
    await sleep(150);
    expect(adapter.calls.length).toBe(calls);
    expect(sends("C1")).toHaveLength(1);
  });

  test("a DM needs no mention", async () => {
    await configured();
    fake.dispatch("MESSAGE_CREATE", message({ channel_id: "D1", guild_id: undefined, member: undefined, content: "hi bot", mentions: [] }));
    const answer = await until(() => sends("D1")[0], "DM answer");
    expect(textOf(answer)).toContain("Hello from");
    const [session] = await sessionsTitled("DM with Owner Person");
    expect(session).toBeDefined();
    // The next DM goes to the same session.
    fake.dispatch("MESSAGE_CREATE", message({ channel_id: "D1", guild_id: undefined, member: undefined, content: "again", mentions: [] }));
    await until(() => sends("D1")[1], "second DM answer");
    expect((await engine.getSession(session!.id))!.messages.map((m) => m.text)).toEqual(["hi bot", "again"]);
  });

  test("someone without access is ignored, as are bots and webhooks", async () => {
    await configured();
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER }));
    fake.dispatch("MESSAGE_CREATE", message({ author: { ...STRANGER, id: "4", bot: true } }));
    fake.dispatch("MESSAGE_CREATE", message({ webhook_id: "77" }));
    await sleep(250);
    expect(await engine.listSessions()).toHaveLength(0);
    expect(fake.callsTo("PUT", "/channels/:c/messages/:m/reactions/:e/@me")).toHaveLength(0);
    expect(sends()).toHaveLength(0);
  });

  test("a guest with a role grant talks as a guest", async () => {
    await configured();
    server.discord.store!.setAccess("G1", "role", "R1", "friend");
    fake.dispatch("MESSAGE_CREATE", message({ author: GUEST, member: { roles: ["R1"], nick: "Guesty" } }));
    await until(() => sends("C1")[0], "answer");
    const [session] = await sessionsTitled("#general");
    const detail = (await engine.getSession(session!.id))!;
    expect(detail.messages[0]!.author).toMatchObject({ id: "discord:2", kind: "guest", name: "Guesty", via: "discord" });
    // `tc switch` tickets consult the same grants.
    expect(server.discord.canChat("discord:2", session!.id)).toBe(true);
    expect(server.discord.canChat("discord:3", session!.id)).toBe(false);
    // A view-only grant can't send.
    server.discord.store!.setAccess("G1", "user", "3", "none");
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER }));
    await sleep(200);
    expect((await engine.getSession(session!.id))!.messages).toHaveLength(1);
  });

  test("mentions read as names; image attachments reach the session", async () => {
    await configured();
    fake.route("GET", "/cdn/pic.png", () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2]), { headers: { "content-type": "image/png" } }));
    fake.dispatch("GUILD_CREATE", { id: "G1", roles: [{ id: "999", name: "devs" }], channels: [{ id: "777", name: "random" }], threads: [] });
    fake.dispatch(
      "MESSAGE_CREATE",
      message({
        content: `<@${BOT.id}> ask <@2> and <@&999> in <#777> or <#778>`,
        mentions: [BOT, { ...GUEST, member: { nick: "Gee" } }],
        attachments: [
          { id: "a1", filename: "pic.png", size: 10, url: `${fake.api}/cdn/pic.png`, proxy_url: "", content_type: "image/png" },
        ],
      }),
    );
    await until(() => sends("C1")[0], "answer");
    const [session] = await sessionsTitled("#general");
    const m = (await engine.getSession(session!.id))!.messages[0]!;
    // An unknown channel stays as written.
    expect(m.text).toBe("ask @Gee and @devs in #random or <#778>");
    expect(m.attachments).toHaveLength(1);
    expect(m.attachments![0]!.kind).toBe("image");
  });
});

describe("the Details button", () => {
  async function turnWithTool(): Promise<{ customId: string; sessionId: string }> {
    await configured();
    adapter.plan = (i) =>
      i === 0
        ? [
            { type: "tool_call_done", id: "call-1", name: "bash", arguments: { command: "echo hi", title: "Say hi" } },
            { type: "done", stopReason: "toolUse" },
          ]
        : text("Ran it.");
    fake.dispatch("MESSAGE_CREATE", message());
    const answer = await until(() => sends("C1").find((c) => textOf(c).includes("Ran it.")), "answer");
    const match = /"custom_id":"(tc:d:[^"]+)"/.exec(JSON.stringify(body(answer)));
    expect(match).not.toBeNull();
    // The turn's time and tool count are in Details, not under the answer.
    expect(textOf(answer)).not.toContain("tool call");
    const [session] = await sessionsTitled("#general");
    return { customId: match![1]!, sessionId: session!.id };
  }

  const press = (customId: string, user: typeof OWNER | typeof STRANGER, id: string) =>
    fake.dispatch("INTERACTION_CREATE", {
      id,
      application_id: "555",
      type: 3,
      token: `tok-${id}`,
      version: 1,
      guild_id: "G1",
      channel_id: "C1",
      member: { user, roles: [], permissions: "0" },
      data: { custom_id: customId, component_type: 2 },
      message: { id: "m" },
    });

  test("opens the turn's tool runs, just for whoever pressed it", async () => {
    const { customId } = await turnWithTool();
    press(customId, OWNER, "i1");
    const cb = await until(() => fake.callsTo("POST", "/interactions/i1/:token/callback")[0], "callback");
    expect(body(cb).type).toBe(4);
    // Just text: a standard ephemeral message.
    expect(body(cb).data.flags).toBe(EPHEMERAL);
    const shown = JSON.stringify(body(cb).data.content);
    expect(shown).toMatch(/"-# 1 tool call in [^"\n]+\\n/);
    expect(shown).toContain("Say hi");
    expect(shown).toContain("```sh\\necho hi\\n```");
  });

  test("someone without access to the session gets a short refusal", async () => {
    const { customId } = await turnWithTool();
    press(customId, STRANGER, "i2");
    const cb = await until(() => fake.callsTo("POST", "/interactions/i2/:token/callback")[0], "callback");
    expect(body(cb).data).toEqual({ flags: EPHEMERAL, content: "You don't have access to this session." });
  });
});


describe("short replies, line by line", () => {
  const delays: number[] = [];
  const chunked = () => configured({ chunkDelayMs: (chars) => (delays.push(chars), 30) });
  beforeEach(() => {
    delays.length = 0;
  });

  test("one message per line; only the first replies; none are silent; no footer without tools", async () => {
    await chunked();
    adapter.plan = () => text("Sure thing.\n\nIt's on **line two**.\nAnd a third.");
    const trigger = message();
    fake.dispatch("MESSAGE_CREATE", trigger);
    await until(() => sends("C1").length === 3, "three lines");
    await sleep(100);
    const [a, b, c] = sends("C1");
    expect(sends("C1")).toHaveLength(3);
    expect(body(a!)).toEqual({
      content: "Sure thing.",
      allowed_mentions: { parse: [], replied_user: true },
      message_reference: { message_id: trigger.id, fail_if_not_exists: false },
    });
    // Later lines are not @silent: silent messages break up the run in the chat.
    expect(body(b!)).toEqual({ content: "It's on **line two**.", allowed_mentions: { parse: [] } });
    expect(body(c!)).toEqual({ content: "And a third.", allowed_mentions: { parse: [] } });
    // A typing beat before each later line, sized by the line.
    expect(delays).toEqual(["It's on **line two**.".length, "And a third.".length]);
    expect(fake.callsTo("POST", "/channels/C1/typing").length).toBeGreaterThanOrEqual(2);
    // Every line is the session's: a reply to any of them routes there.
    for (const m of [a, b, c]) expect(server.discord.store!.message(m!.id)).toMatchObject({ role: "answer" });
  });

  test("the default beat: ~400 ms plus 30 ms a character, at most 2.5 s", async () => {
    const { chunkDelayMs } = await import("../discord/chunks.ts");
    expect(chunkDelayMs(10)).toBe(1_400);
    expect(chunkDelayMs(500)).toBe(5_000);
  });

  test("with tools, the last line carries the Details button in an action row under it", async () => {
    await chunked();
    adapter.plan = (i) =>
      i === 0
        ? [
            { type: "tool_call_done", id: "call-1", name: "bash", arguments: { command: "echo hi", title: "Say hi" } },
            { type: "done", stopReason: "toolUse" },
          ]
        : text("Ran it.\nAll good.");
    fake.dispatch("MESSAGE_CREATE", message());
    const last = await until(() => sends("C1").find((p) => textOf(p).includes("All good.")), "last line");
    expect(sends("C1")[0]!.body.content).toBe("Ran it.");
    expect(body(last).flags).toBeUndefined();
    expect(body(last).content).toBe("All good.");
    const [row] = body(last).components;
    expect(row.type).toBe(1);
    expect(row.components).toHaveLength(1);
    expect(row.components[0].label).toBe("Details");
    expect(row.components[0].custom_id).toMatch(/^tc:d:/);
  });

  test("structured or long replies keep one message", async () => {
    await chunked();
    adapter.plan = () => text("Here:\n\n```sh\nls\n```");
    fake.dispatch("MESSAGE_CREATE", message());
    const answer = await until(() => sends("C1")[0], "answer");
    await sleep(100);
    expect(sends("C1")).toHaveLength(1);
    // A code block is markdown Discord renders: a standard message.
    expect(body(answer).flags).toBeUndefined();
    expect(body(answer).content).toBe("Here:\n\n```sh\nls\n```");
  });

  test("a new turn in the session stops the lines still to come", async () => {
    await configured({ chunkDelayMs: () => 400 });
    adapter.plan = (i) => (i === 0 ? text("One.\nTwo.\nThree.\nFour.") : text("Next answer, with a list:\n\n- a\n- b"));
    fake.dispatch("MESSAGE_CREATE", message());
    await until(() => sends("C1").some((p) => body(p).content === "One."), "first line");
    fake.dispatch("MESSAGE_CREATE", message({ content: `<@${BOT.id}> next` }));
    await until(() => sends("C1").some((p) => textOf(p).includes("Next answer")), "second answer");
    await sleep(1_000);
    const lines = sends("C1").map((p) => body(p).content).filter(Boolean);
    expect(lines).toContain("One.");
    expect(lines).not.toContain("Three.");
    expect(lines).not.toContain("Four.");
  });
});

describe("coin passes", () => {
  let offset = 0;

  async function withMessage(over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    offset = 0;
    await configured({ now: () => Date.now() + offset });
    const said = message({ author: STRANGER, content: "just words", mentions: [], ...over });
    fake.route("GET", "/channels/:c/messages/:m", () => said);
    return said;
  }

  const coin = (said: Record<string, unknown>, by = OWNER.id, name = "🪙") =>
    fake.dispatch("MESSAGE_REACTION_ADD", { user_id: by, channel_id: "C1", message_id: said.id, guild_id: "G1", emoji: { id: null, name } });

  const ticked = (said: Record<string, unknown>) => reactions("PUT", String(said.id)).includes("✅");

  async function turnOn(): Promise<void> {
    const reconnected = fake.waitForIdentify();
    server.discord.setCoinPasses(true);
    await reconnected;
  }

  test("off (the default): the owner's 🪙 does nothing", async () => {
    const said = await withMessage();
    coin(said);
    await sleep(200);
    expect(ticked(said)).toBe(false);
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER }));
    await sleep(200);
    expect(await engine.listSessions()).toHaveLength(0);
  });

  test("on: the owner's 🪙 on any message gets a ✅, and its author's next message there is answered, no mention needed", async () => {
    const said = await withMessage();
    await turnOn();
    coin(said);
    await until(() => ticked(said), "the ✅");
    expect(sends()).toHaveLength(0);
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER, content: "one", mentions: [] }));
    await until(() => sends("C1")[0], "answer");
    const [session] = await sessionsTitled("#general");
    expect((await engine.getSession(session!.id))!.messages[0]!.author).toMatchObject({ id: "discord:3", kind: "guest" });
    // Spent: the next one is ignored, mention or not.
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER, content: `<@${BOT.id}> two` }));
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER, content: "three", mentions: [] }));
    await sleep(250);
    expect((await engine.getSession(session!.id))!.messages.filter((m) => m.author?.id === "discord:3")).toHaveLength(1);
    expect(server.discord.canChat("discord:3", session!.id)).toBe(false);
  });

  test("elsewhere in the server, the pass needs a mention", async () => {
    const said = await withMessage();
    await turnOn();
    coin(said);
    await until(() => ticked(said), "the ✅");
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER, channel_id: "C2", content: "hi", mentions: [] }));
    await sleep(200);
    expect(await engine.listSessions()).toHaveLength(0);
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER, channel_id: "C2" }));
    await until(() => sends("C2")[0], "answer");
  });

  test("only the owner's 🪙 counts", async () => {
    const said = await withMessage();
    await turnOn();
    server.discord.store!.setAccess("G1", "user", GUEST.id, "friend");
    coin(said, GUEST.id);
    coin(said, OWNER.id, "👍");
    await sleep(200);
    expect(ticked(said)).toBe(false);
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER }));
    await sleep(200);
    expect(await engine.listSessions()).toHaveLength(0);
  });

  test("a pass not used within five minutes is gone", async () => {
    const said = await withMessage();
    await turnOn();
    coin(said);
    await until(() => ticked(said), "the ✅");
    offset = 5 * 60_000 + 1;
    fake.dispatch("MESSAGE_CREATE", message({ author: STRANGER }));
    await sleep(250);
    expect(await engine.listSessions()).toHaveLength(0);
  });
});
