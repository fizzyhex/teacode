import { FakeSandbox } from "./support/fake-sandbox.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { parseAdapters } from "../discord/commands/models.ts";
import { applicationCommands } from "../discord/commands/register.ts";
import { startFakeDiscord, type FakeDiscord, type RestCall } from "./support/fake-discord.ts";
import { sleep, TestClient } from "./support/rpc-client.ts";

// Slash commands, autocomplete, the /prompt form and the Reply menu (P3a),
// against a fake Discord and a real daemon.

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
const DEEP: ModelInfo = {
  ...MODEL,
  id: "deep-test",
  displayName: "Deep Test",
  agentAlias: "Deep",
  supportsReasoning: true,
  defaultReasoning: "medium",
};
/** A model whose server scales an adapter per request. */
const NANO: ModelInfo = { ...MODEL, id: "nano-test", displayName: "Nano Test", agentAlias: "Nano", adapters: [{ name: "Nano-Open", label: "Open" }] };

const OWNER = { id: "1", username: "owner", global_name: "Owner Person", avatar: null };
const GUEST = { id: "2", username: "guest", global_name: "Guest", avatar: null };
const STRANGER = { id: "3", username: "stranger", global_name: null, avatar: null };
const BOT = { id: "100", username: "teabot", global_name: "Teabot", avatar: null, bot: true };
const EPHEMERAL = 1 << 6;

class ScriptedAdapter implements ModelProviderAdapter {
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
/** Messages the bot posted (REST, interaction responses and follow-ups), in order. */
let posted: Array<{ id: string; channel: string; body: Record<string, any> }>;
/** Interaction callbacks by interaction id. */
let callbacks: Map<string, Record<string, any>[]>;
/** Edits of deferred responses by interaction token. */
let edits: Map<string, Record<string, any>[]>;
/** Channel each interaction (by token) happened in. */
let interactionChannel: Map<string, string>;

async function until<T>(check: () => T | Promise<T>, what: string, timeoutMs = 8_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await check();
    if (v) return v as NonNullable<T>;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** The test preload's own isolated dirs, put back after each test. */
const savedEnv = { chat: process.env.TEACODE_CHAT_DIR, tmp: process.env.TEACODE_TMP_DIR };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-discord-cmd-"));
  home = join(root, "home");
  process.env.TEACODE_CHAT_DIR = join(root, "chat");
  process.env.TEACODE_TMP_DIR = join(root, "tmp");
  clients = [];
  snowflake = 7000;
  posted = [];
  callbacks = new Map();
  edits = new Map();
  interactionChannel = new Map();
  fake = startFakeDiscord({ heartbeatInterval: 30_000 });
  fake.route("GET", "/users/@me", () => BOT);
  fake.route("GET", "/oauth2/applications/@me", () => ({ id: "555", name: "teacode", owner: { id: OWNER.id, username: "owner" }, flags: 0 }));
  fake.route("GET", "/channels/:id", (c) => ({ id: c.params.id, type: 0, name: c.params.id!.startsWith("T") ? "a-thread" : "general" }));
  fake.route("POST", "/channels/:id/messages", (c) => {
    const id = String(++snowflake);
    const json = c.body instanceof FormData ? JSON.parse(String(c.body.get("payload_json"))) : c.body;
    posted.push({ id, channel: c.params.id!, body: json as Record<string, any> });
    return { id, channel_id: c.params.id };
  });
  fake.route("POST", "/channels/:id/typing", () => undefined);
  fake.route("PUT", "/channels/:c/messages/:m/reactions/:e/@me", () => undefined);
  fake.route("DELETE", "/channels/:c/messages/:m/reactions/:e/@me", () => undefined);
  fake.route("PUT", "/applications/:app/commands", (c) => c.body);
  fake.route("POST", "/channels/:c/messages/:m/threads", (c) => ({ id: `T${c.params.m}`, type: 11, parent_id: c.params.c }));
  fake.route("POST", "/channels/:c/threads", () => ({ id: `T${++snowflake}`, type: 11 }));
  fake.route("PUT", "/channels/:t/thread-members/:u", () => undefined);
  fake.route("POST", "/interactions/:id/:token/callback", (c) => {
    const list = callbacks.get(c.params.id!) ?? [];
    list.push(c.body as Record<string, any>);
    callbacks.set(c.params.id!, list);
    const b = c.body as Record<string, any>;
    if (b.type === 4) {
      const id = String(++snowflake);
      posted.push({ id, channel: interactionChannel.get(c.params.token!) ?? "?", body: b.data });
      return { interaction: { id: c.params.id }, resource: { type: 4, message: { id } } };
    }
    return undefined;
  });
  // `@original` goes out percent-encoded.
  fake.route("PATCH", "/webhooks/:app/:token/messages/:message", (c) => {
    const list = edits.get(c.params.token!) ?? [];
    list.push(c.body as Record<string, any>);
    edits.set(c.params.token!, list);
    return { id: String(++snowflake) };
  });
  fake.route("POST", "/webhooks/:app/:token", (c) => {
    const list = edits.get(c.params.token!) ?? [];
    list.push(c.body as Record<string, any>);
    edits.set(c.params.token!, list);
    return { id: String(++snowflake) };
  });
  adapter = new ScriptedAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
  registry.registerModels([MODEL, DEEP]);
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
  for (const [key, value] of [["TEACODE_CHAT_DIR", savedEnv.chat], ["TEACODE_TMP_DIR", savedEnv.tmp]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

async function configured(commandDeferMs?: number, extra: Record<string, unknown> = {}): Promise<TestClient> {
  server = new DaemonRpcServer(engine, {
    home,
    port: 0,
    hostname: "127.0.0.1",
    sweepIntervalMs: 60_000,
    tailscale: null,
    pwa: null,
    idleProbe: null,
    pushSettleMs: 0,
    discord: { api: fake.api, settleMs: 20, typingRenewMs: 80, sandbox: new FakeSandbox(engine), ...(commandDeferMs ? { commandDeferMs } : {}), ...extra },
  });
  url = server.start().url;
  const { token } = server.access.addDevice("Desk", "desktop");
  const c = await TestClient.connect(url, token);
  clients.push(c);
  const identified = fake.waitForIdentify();
  await c.call("discord.configure", { token: "bot-token" });
  await identified;
  return c;
}

const store = () => server.discord.store!;

let nextInteraction = 0;
function interaction(type: number, data: Record<string, unknown>, over: Record<string, any> = {}) {
  const id = `i${++nextInteraction}`;
  const user = over.user ?? OWNER;
  const channel = over.channel ?? { id: "C1", type: 0 };
  const dm = over.dm === true;
  interactionChannel.set(`tok-${id}`, channel.id);
  const payload: Record<string, unknown> = {
    id,
    application_id: "555",
    type,
    token: `tok-${id}`,
    version: 1,
    channel,
    channel_id: channel.id,
    data,
    authorizing_integration_owners: dm ? { "1": user.id } : { "0": "G1" },
    ...(dm ? { user } : { guild_id: "G1", member: { user, roles: over.roles ?? [], permissions: "0", nick: null } }),
  };
  fake.dispatch("INTERACTION_CREATE", payload);
  return id;
}

/**
 * An interaction where only the user installed the app: a server without the bot
 * (G9, channel C9), or (`groupDm`) a group DM.
 */
function absentInteraction(type: number, data: Record<string, unknown>, over: Record<string, any> = {}) {
  const id = `i${++nextInteraction}`;
  const user = over.user ?? OWNER;
  const channel = over.channel ?? (over.groupDm ? { id: "GD1", type: 3 } : { id: "C9", type: 0, name: "elsewhere" });
  interactionChannel.set(`tok-${id}`, channel.id);
  fake.dispatch("INTERACTION_CREATE", {
    id,
    application_id: "555",
    type,
    token: `tok-${id}`,
    version: 1,
    channel,
    channel_id: channel.id,
    data,
    authorizing_integration_owners: { "1": user.id },
    ...(over.message ? { message: over.message } : {}),
    ...(over.groupDm ? { context: 2, user } : { context: 0, guild_id: "G9", member: { user, roles: [], permissions: "0", nick: null } }),
  });
  return id;
}

const absentPrompt = (text: string, over: Record<string, any> = {}) =>
  absentInteraction(2, { id: "cmd", name: over.name ?? "prompt", type: 1, options: [{ name: "text", type: 3, value: text }] }, over);

/** `/name` with options (`sub` / `group` nest them). */
function command(name: string, options: Record<string, unknown> = {}, over: Record<string, any> = {}) {
  let opts: unknown[] = Object.entries(options).map(([k, v]) => ({
    name: k,
    type: typeof v === "boolean" ? 5 : 3,
    value: v,
  }));
  if (over.sub) opts = [{ name: over.sub, type: 1, options: opts }];
  if (over.group) opts = [{ name: over.group, type: 2, options: opts }];
  return interaction(2, { id: "cmd", name, type: 1, options: opts, ...(over.resolved ? { resolved: over.resolved } : {}) }, over);
}

const firstCallback = (id: string) => until(() => callbacks.get(id)?.[0], `callback for ${id}`);
async function note(id: string): Promise<string> {
  const cb = await firstCallback(id);
  expect(cb.type).toBe(4);
  expect(cb.data.flags & EPHEMERAL).toBe(EPHEMERAL);
  return cb.data.content as string;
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
const answers = (channel: string) => sends(channel).filter((p) => p.body.message_reference || JSON.stringify(p.body).includes("Hello from"));
const textOf = (p: { body: Record<string, any> }) => JSON.stringify([p.body.content ?? "", p.body.components ?? []]);
const reactions = (messageId: string) =>
  fake.callsTo("PUT", `/channels/:c/messages/${messageId}/reactions/:e/@me`).map((c) => decodeURIComponent(c.path.split("/")[6]!));

async function only(title: string) {
  const list = (await engine.listSessions()).filter((s) => s.title === title);
  expect(list).toHaveLength(1);
  return list[0]!;
}

/** A mention in C1, waiting for its answer; returns the answer. */
async function mention(over: Record<string, unknown> = {}) {
  const before = sends().length;
  const m = message(over);
  fake.dispatch("MESSAGE_CREATE", m);
  const answer = await until(() => sends().slice(before).find((p) => p.body.message_reference?.message_id === m.id), "answer");
  return { trigger: m, answer };
}

describe("registration", () => {
  test("builds the tree from the catalog and only re-sends it when it changed", async () => {
    const c = await configured();
    const put = await until(() => fake.callsTo("PUT", "/applications/555/commands")[0], "commands registered");
    const body = put.body as Record<string, any>[];
    expect(body.map((x) => x.name)).toEqual(["prompt", "thread", "personal", "fork", "btw", "session", "teacode", "workspace", "voice", "clone", "paste", "Reply", "Share", "Fine Tune"]);
    for (const cmd of body) {
      expect(cmd.integration_types).toEqual([0, 1]);
      // All but threads and voice answer through their own response: DMs between people too.
      expect(cmd.contexts).toEqual(["thread", "voice", "clone"].includes(cmd.name) ? [0, 1] : [0, 1, 2]);
    }
    expect(body.find((x) => x.name === "Share")).toMatchObject({ type: 3 });
    expect(body.find((x) => x.name === "Reply")).toMatchObject({ type: 3 });
    expect(body.find((x) => x.name === "Fine Tune")).toMatchObject({ type: 3 });
    const session = body.find((x) => x.name === "session")!;
    expect(session.options.map((o: any) => o.name)).toEqual(["stop", "channel", "personal", "clear", "compact", "model", "rename", "new", "sandbox", "resume"]);
    const prompt = body.find((x) => x.name === "prompt")!;
    expect(prompt.options.find((o: any) => o.name === "model")).toMatchObject({ type: 3, autocomplete: true });
    // Four optional attachments on each prompt command.
    for (const name of ["prompt", "thread"]) {
      const cmd = body.find((x) => x.name === name)!;
      expect(cmd.options.filter((o: any) => o.type === 11).map((o: any) => o.name)).toEqual(["attachment0", "attachment1", "attachment2", "attachment3"]);
      expect(cmd.options.some((o: any) => o.type === 11 && o.required)).toBe(false);
    }
    expect(body).toEqual(applicationCommands() as Record<string, any>[]);

    // A restart with the same commands doesn't send them again.
    const identified = fake.waitForIdentify();
    await c.call("discord.configure", { token: "bot-token" });
    await identified;
    await sleep(150);
    expect(fake.callsTo("PUT", "/applications/555/commands")).toHaveLength(1);
  });
});

describe("/prompt", () => {
  test("with text: a silent echo that the answer replies to, with the model as the mention", async () => {
    await configured();
    const id = command("prompt", { text: "fix the bug", model: "mock/deep-test", effort: "high" });
    const cb = await firstCallback(id);
    expect(cb.type).toBe(4);
    // Just text: a standard message, not Components V2.
    expect(cb.data.flags).toBe(SUPPRESS_NOTIFICATIONS);
    expect(cb.data.content).toBe("> fix the bug\n-# Deep Test (high)");
    expect(cb.data.components).toEqual([]);
    expect(fake.callsTo("POST", `/interactions/${id}/:token/callback`)[0]!.query.get("with_response")).toBe("true");
    const echo = posted.find((p) => p.body === cb.data)!;
    const answer = await until(() => sends("C1").find((p) => p.body.message_reference?.message_id === echo.id), "answer");
    // A short plain reply: a plain message that notifies (no flags).
    expect(answer.body.flags).toBeUndefined();
    expect(answer.body.content).toBe("Hello from teacode");
    // It started the turn: no reaction (only follow-ups wear one).
    expect(reactions(echo.id)).toEqual([]);
    const session = await only("#general");
    const msg = (await engine.getSession(session.id))!.messages[0]!;
    expect(msg.text).toBe("fix the bug");
    expect(msg.mentions[0]).toMatchObject({ provider: "mock", model: "deep-test", reasoning: "high" });
    // The echo is the session's: a reply to it goes there.
    expect(store().message(echo.id)).toMatchObject({ sessionId: session.id, role: "trigger", userId: OWNER.id });
  });

  test("without text: a form with the prompt, model and effort; its submit is the prompt", async () => {
    await configured();
    const id = command("prompt", { model: "mock/deep-test" });
    const cb = await firstCallback(id);
    expect(cb.type).toBe(9);
    const form = cb.data;
    expect(form.title).toBe("Ask teacode");
    expect(form.components.map((c: any) => [c.type, c.label, c.component.type])).toEqual([
      [18, "Prompt", 4],
      [18, "Model", 3],
      [18, "Effort", 3],
      [18, "Sandbox", 3],
    ]);
    expect(form.components[0].component.style).toBe(2);
    const modelOptions = form.components[1].component.options;
    expect(modelOptions[0]).toMatchObject({ value: "mock/deep-test", default: true });
    expect(modelOptions.length).toBeLessThanOrEqual(25);
    expect(form.components[2].component.options.map((o: any) => o.value)).toEqual(["none", "low", "medium", "high", "xhigh"]);

    const submit = interaction(5, {
      custom_id: form.custom_id,
      components: [
        { type: 18, id: 1, component: { type: 4, custom_id: "text", value: "from the form" } },
        { type: 18, id: 2, component: { type: 3, custom_id: "model", values: ["mock/deep-test"] } },
        { type: 18, id: 3, component: { type: 3, custom_id: "effort", values: ["low"] } },
      ],
    });
    const echoCb = await firstCallback(submit);
    expect(echoCb.data.content).toBe("> from the form\n-# Deep Test (low)");
    const session = await until(async () => (await engine.listSessions())[0], "session");
    await until(() => sends("C1").find((p) => p.body.message_reference), "answer");
    const msg = (await engine.getSession(session.id))!.messages[0]!;
    expect(msg.text).toBe("from the form");
    expect(msg.mentions[0]).toMatchObject({ model: "deep-test", reasoning: "low" });

    // A form is used once.
    const again = interaction(5, { custom_id: form.custom_id, components: [] });
    expect(await note(again)).toBe("-# That form expired. Run /prompt again.");
  });

  test("attachments: pictures go to the session as a message's do; with no text they are the prompt", async () => {
    await configured();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2]);
    fake.route("GET", "/cdn/:name", () => new Response(png, { headers: { "content-type": "image/png" } }));
    const att = (id: string, filename: string, contentType: string) => ({
      id,
      filename,
      size: png.byteLength,
      url: `${fake.api}/cdn/${filename}`,
      proxy_url: "",
      content_type: contentType,
    });
    const resolved = { attachments: { a1: att("a1", "one.png", "image/png"), a2: att("a2", "two.png", "image/png") } };
    const id = command("prompt", { text: "what's this", attachment0: "a1", attachment2: "a2" }, { resolved });
    const cb = await firstCallback(id);
    expect(cb.data.content).toBe("> what's this\n-# 📎 one.png, two.png");
    const session = await until(async () => (await engine.listSessions())[0], "session");
    await until(() => sends("C1").find((p) => p.body.message_reference), "answer");
    const msg = (await engine.getSession(session.id))!.messages[0]!;
    expect(msg.text).toBe("what's this");
    expect(msg.attachments?.map((a) => a.kind)).toEqual(["image", "image"]);

    // No text: the pictures are the prompt (no form).
    const bare = command("prompt", { attachment1: "a1" }, { resolved: { attachments: { a1: att("a1", "one.png", "image/png") } } });
    const bareCb = await firstCallback(bare);
    expect(bareCb.type).toBe(4);
    expect(bareCb.data.content).toBe("-# 📎 one.png");
    await until(async () => (await engine.getSession(session.id))!.messages[1], "second prompt");
    const second = (await engine.getSession(session.id))!.messages[1]!;
    expect(second.text).toBe("");
    expect(second.attachments).toHaveLength(1);

    // Only a file that isn't a picture, and no text: refused.
    const doc = command("prompt", { attachment0: "d1" }, { resolved: { attachments: { d1: att("d1", "notes.txt", "text/plain") } } });
    expect(await note(doc)).toBe("-# Only pictures can go with a prompt.");
  });

  test("an unknown model or a guest's folder is refused before anything is posted", async () => {
    await configured();
    expect(await note(command("prompt", { text: "x", model: "nope" }))).toBe("-# No model called nope.");
    store().setAccess("G1", "user", GUEST.id, "friend");
    expect(await note(command("prompt", { text: "x", folder: root }, { user: GUEST }))).toBe("-# Only the owner can do that.");
    expect(await engine.listSessions()).toHaveLength(0);
  });
});

describe("/thread", () => {
  test("in a channel with a session: the thread asks first, and Continue takes the session; the channel starts afresh", async () => {
    await configured();
    await mention();
    const shared = await only("#general");
    const id = command("thread", { text: "look into the crash", name: "Crash" });
    const cb = await firstCallback(id);
    const echo = posted.find((p) => p.body === cb.data)!;
    const made = await until(() => fake.callsTo("POST", `/channels/C1/messages/${echo.id}/threads`)[0], "thread");
    expect(made.body).toMatchObject({ name: "Crash" });
    const thread = `T${echo.id}`;
    // Nothing moves until a button is pressed (see discord-thread-choice.test.ts for the rest).
    const control = await until(() => sends(thread).find((p) => textOf(p).includes("what should this thread do")), "buttons");
    expect(store().scope(thread)).toBeNull();
    expect(store().scope("C1")?.sessionId).toBe(shared.id);
    await firstCallback(interaction(3, { custom_id: `tc:t:${thread}:c`, component_type: 2 }, { channel: { id: thread, type: 11 } }));
    await until(() => store().scope(thread), "the thread's session");
    expect(control.id).toBeTruthy();
    expect(store().scope(thread)).toMatchObject({ kind: "thread", sessionId: shared.id });
    expect(store().scope("C1")).toBeNull();
    expect(fake.callsTo("PUT", `/channels/${thread}/thread-members/${OWNER.id}`)).toHaveLength(1);
    // The answer goes in the thread.
    const answer = await until(() => sends(thread).find((p) => p !== control), "answer in the thread");
    expect(textOf(answer)).toContain("Hello from");
    expect((await engine.getSession(shared.id))!.messages.map((m) => m.text)).toEqual(["hello there", "look into the crash"]);
    // The thread talks to it without mentions; the channel's next mention makes a new session.
    fake.dispatch("MESSAGE_CREATE", message({ channel_id: thread, content: "and more", mentions: [] }));
    await until(() => sends(thread)[2], "second answer in the thread");
    await mention();
    expect((await engine.listSessions()).filter((s) => s.title === "#general")).toHaveLength(2);
  });

  test("/thread pictures: typed by their bytes (a WebP named .png, no type given); one that fails is named in the echo", async () => {
    await configured();
    const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1, 2]);
    fake.route("GET", "/cdn/:name", (call) => (call.params.name === "gone.png" ? new Response("no", { status: 404 }) : new Response(webp)));
    const att = (id: string, filename: string) => ({ id, filename, size: webp.byteLength, url: `${fake.api}/cdn/${filename}`, proxy_url: "" });
    const resolved = { attachments: { a1: att("a1", "puff.png"), a2: att("a2", "gone.png") } };
    const id = command("thread", { text: "render this", attachment0: "a1", attachment1: "a2" }, { resolved });
    const cb = await firstCallback(id);
    expect(cb.data.content).toBe("> render this\n-# 📎 puff.png, ⚠️ couldn't attach gone.png");
    const fresh = await until(async () => (await engine.listSessions())[0], "session");
    const msg = await until(async () => (await engine.getSession(fresh.id))!.messages[0], "prompt");
    expect(msg.attachments?.map((a) => a.mimeType)).toEqual(["image/webp"]);
  });

  test("without text: a standalone thread; inside a thread: refused; in a DM: just a prompt", async () => {
    await configured();
    const id = command("thread", { name: "Plans" });
    const n = await note(id);
    const created = await until(() => fake.callsTo("POST", "/channels/C1/threads")[0], "thread");
    expect(created.body).toMatchObject({ name: "Plans", type: 11 });
    expect(n).toMatch(/^-# Started <#T\d+>$/);
    const thread = /<#(T\d+)>/.exec(n)![1]!;
    expect(store().scope(thread)).toMatchObject({ kind: "thread" });

    expect(await note(command("thread", { text: "x" }, { channel: { id: thread, type: 11 } }))).toBe("-# Already in a thread.");

    const dm = command("thread", { text: "hi from a DM" }, { dm: true, channel: { id: "D1", type: 1 } });
    const cb = await firstCallback(dm);
    expect(cb.data.content).toBe("> hi from a DM");
    await until(() => sends("D1").find((p) => p.body.message_reference), "DM answer");
    expect(fake.callsTo("POST", "/channels/D1/threads")).toHaveLength(0);
  });
});

describe("personal sessions", () => {
  test("/personal: your mentions go to your own session; its first answer says so, once", async () => {
    await configured();
    expect(await note(command("personal"))).toBe("-# Your messages here now go to your own session.");
    const own = await only("Owner Person in #general");
    const first = await mention();
    expect(textOf(first.answer)).toContain("-# <@1>'s personal session");
    expect((await engine.getSession(own.id))!.messages).toHaveLength(1);
    const second = await mention({ content: `<@${BOT.id}> again` });
    expect(textOf(second.answer)).not.toContain("personal");
    expect((await engine.getSession(own.id))!.messages).toHaveLength(2);

    expect(await note(command("personal", { off: true }))).toBe("-# Your messages here go to the shared session again.");
    await mention();
    expect((await engine.listSessions()).find((s) => s.title === "#general")).toBeDefined();

    expect(await note(command("personal", {}, { dm: true, channel: { id: "D1", type: 1 } }))).toBe("-# A DM is already just yours.");
  });

  test("/fork: a copy of the channel's session becomes yours", async () => {
    await configured();
    expect(await note(command("fork"))).toBe("-# Nothing to fork yet.");
    await mention();
    const shared = await only("#general");
    const confirm = await firstCallback(command("fork"));
    expect(confirm.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    expect(confirm.data.content).toBe(
      "-# forked! when we chat next, your messages will route to a session separate from the rest of the channel.\n-# or run `/session channel` at any time!",
    );
    const fork = await only("#general (fork)");
    const { answer } = await mention({ content: `<@${BOT.id}> in my copy` });
    expect(textOf(answer)).toContain("-# <@1>'s personal session");
    expect((await engine.getSession(fork.id))!.messages.map((m) => m.text)).toEqual(["hello there", "in my copy"]);
    expect((await engine.getSession(shared.id))!.messages).toHaveLength(1);
  });
});

describe("turns no Discord message started, in a personal session", () => {
  /** A notify wakes the session; resolves with what it posted in C1. */
  async function woken(sessionId: string, words: string) {
    const before = sends("C1").length;
    adapter.plan = () => text(words);
    await engine.notifyAgent({ sessionId, message: "DRIVER_TICK 1/90" });
    return until(() => sends("C1").slice(before).find((p) => textOf(p).includes(words)), "the woken turn's answer");
  }

  test("a notify-woken turn answers in its channel, replying to the user's latest message there, without a ping", async () => {
    await configured();
    await note(command("personal"));
    await mention();
    const { trigger } = await mention({ content: `<@${BOT.id}> keep going` });
    const own = await only("Owner Person in #general");
    // Bound to no channel: only the personal row leads there.
    expect(store().scopesOf(own.id)).toEqual([]);
    const answer = await woken(own.id, "Tick handled.");
    expect(answer.body.message_reference).toEqual({ message_id: trigger.id, fail_if_not_exists: false });
    expect(answer.body.allowed_mentions).toEqual({ parse: [], replied_user: false });
    expect(store().message(answer.id)).toMatchObject({ role: "answer", sessionId: own.id });
  });

  test("with no message of theirs on record, it posts plainly in the channel", async () => {
    await configured();
    await note(command("personal"));
    const { trigger } = await mention();
    const own = await only("Owner Person in #general");
    store().forgetMessage(trigger.id);
    const answer = await woken(own.id, "Tick handled, plainly.");
    expect(answer.body.message_reference).toBeUndefined();
  });

  test("a forked session's woken turn answers in its channel too", async () => {
    await configured();
    await mention();
    await firstCallback(command("fork"));
    const fork = await only("#general (fork)");
    const { trigger } = await mention({ content: `<@${BOT.id}> in my copy` });
    const answer = await woken(fork.id, "Fork tick handled.");
    expect(answer.body.message_reference).toEqual({ message_id: trigger.id, fail_if_not_exists: false });
    expect(answer.body.allowed_mentions.replied_user).toBe(false);
  });

  test("several personal rows on one session: the most recently prompted channel", async () => {
    await configured();
    await note(command("personal"));
    await mention();
    const own = await only("Owner Person in #general");
    const row = store().personal("C1", OWNER.id)!;
    // The same session is also theirs in C2, prompted there later.
    store().setPersonal({ ...row, scopeId: "C2" });
    store().recordMessage({ messageId: "M2", channelId: "C2", sessionId: own.id, role: "trigger", turnId: null, userId: OWNER.id });
    expect(store().homeOf(own.id)).toMatchObject({ scopeId: "C2", replyTo: "M2" });
  });
});

describe("leaving a fork", () => {
  const press = (customId: string, user = OWNER) => interaction(3, { custom_id: customId, component_type: 2 }, { user });
  async function forked() {
    await configured();
    await mention();
    const confirm = await firstCallback(command("fork"));
    const button = confirm.data.components[0].components[0];
    expect(button).toMatchObject({ type: 2, style: 2, label: "switch back", custom_id: "tc:fk:C1:1" });
    return { shared: await only("#general"), fork: await only("#general (fork)"), customId: button.custom_id as string };
  }
  const talksTo = async (id: string) => {
    const n = (await engine.getSession(id))!.messages.length;
    await mention({ content: `<@${BOT.id}> where am i` });
    return (await engine.getSession(id))!.messages.length === n + 1;
  };

  test("/session channel goes back to the channel's session, /session personal back to the fork", async () => {
    const { shared, fork } = await forked();
    expect(await note(command("session", {}, { sub: "channel" }))).toBe(
      "-# your messages here go to the channel's session now.\n-# `/session personal` takes you back to yours.",
    );
    expect(await talksTo(shared.id)).toBe(true);
    expect(await note(command("session", {}, { sub: "channel" }))).toBe("-# your messages here already go to the channel's session.");
    expect(await note(command("session", {}, { sub: "personal" }))).toBe("-# your messages here go to your own session again.");
    expect(await talksTo(fork.id)).toBe(true);
    expect(await note(command("session", {}, { sub: "personal" }))).toBe("-# your messages here already go to your own session.");
    // No fork or personal session yet: a new one, as /personal makes.
    store().setAccess("G1", "user", GUEST.id, "friend");
    expect(await note(command("session", {}, { sub: "personal", user: GUEST }))).toBe("-# your messages here go to your own session now.");
    expect(await note(command("session", {}, { sub: "channel", dm: true, channel: { id: "D1", type: 1 } }))).toBe("-# A DM is already just yours.");
    expect(await note(command("session", {}, { sub: "personal", channel: { id: "T1", type: 11, parent_id: "C1" } }))).toBe(
      "-# Personal sessions are for channels; a thread has its own.",
    );
  });

  test("switch back: its maker is back in the channel's session and the confirmation says so; anyone else is told it isn't theirs", async () => {
    const { shared, customId } = await forked();
    const other = press(customId, GUEST);
    const refused = await firstCallback(other);
    expect(refused).toMatchObject({ type: 4, data: { content: "-# that's someone else's fork.", flags: EPHEMERAL } });
    expect(store().personal("C1", OWNER.id)?.sticky).toBe(true);

    const mine = press(customId);
    const updated = await firstCallback(mine);
    expect(updated.type).toBe(7);
    expect(updated.data).toEqual({
      content: "-# you're back in the channel's session.\n-# `/session personal` returns to your fork.",
      components: [],
      allowed_mentions: { parse: [] },
    });
    expect(store().personal("C1", OWNER.id)?.sticky).toBe(false);
    expect(await talksTo(shared.id)).toBe(true);
  });

  test("switch back still works after a restart", async () => {
    const { shared, customId } = await forked();
    // The bot restarts: nothing of the fork's confirmation is kept in memory.
    const c = clients[0]!;
    await c.call("discord.disable");
    const identified = fake.waitForIdentify();
    await c.call("discord.enable");
    await identified;
    const updated = await firstCallback(press(customId));
    expect(updated.type).toBe(7);
    expect(store().personal("C1", OWNER.id)?.sticky).toBe(false);
    expect(await talksTo(shared.id)).toBe(true);
  });
});

describe("a model's adapter", () => {
  const model = (options: Record<string, string>) => firstCallback(command("session", options, { sub: "model" }));

  test("goes on with the model switch, stays with the session's model, and into a new session", async () => {
    await configured();
    engine.registry.registerModels([NANO]);
    await mention();
    const shared = await only("#general");
    const set = async (id: string) => (await engine.store.loadMeta(id))?.adapters;

    // Off until someone turns it on.
    expect((await model({ model: "mock/nano-test" })).data.content).toBe("-# Switched to Nano Test");
    await mention({ content: `<@${BOT.id}> one` });
    expect(adapter.calls.at(-1)!.adapters).toBeUndefined();

    expect((await model({ model: "mock/nano-test", adapter: "0.5" })).data.content).toBe("-# Switched to Nano Test with Open 0.5");
    await mention({ content: `<@${BOT.id}> two` });
    expect(adapter.calls.at(-1)!.adapters).toEqual({ "Nano-Open": 0.5 });

    // Away and back without a word on it: as it was.
    expect((await model({ model: "mock/deep-test" })).data.content).toBe("-# Switched to Deep Test");
    expect((await model({ model: "mock/nano-test" })).data.content).toBe("-# Switched to Nano Test with Open 0.5");

    await firstCallback(command("session", {}, { sub: "new" }));
    const fresh = store().scope("C1")!.sessionId;
    expect(fresh).not.toBe(shared.id);
    expect(await set(fresh)).toEqual({ "mock/nano-test": { "Nano-Open": 0.5 } });

    expect((await model({ model: "mock/nano-test", adapter: "off" })).data.content).toBe("-# Switched to Nano Test");
    expect(await set(fresh)).toBeUndefined();
  });

  test("a strength out of range, or a model without one, changes nothing", async () => {
    await configured();
    engine.registry.registerModels([NANO]);
    await mention();
    const shared = await only("#general");
    expect((await model({ model: "mock/nano-test", adapter: "1.5" })).data.content).toBe("-# An adapter is off, or a strength from 0 to 1.");
    expect((await model({ model: "mock/deep-test", adapter: "1" })).data.content).toBe("-# Deep Test has no adapter.");
    expect(store().defaultMention(shared.id)).toBeNull();
    expect((await engine.store.loadMeta(shared.id))?.adapters).toBeUndefined();
  });

  test("the option's words", () => {
    const two: ModelInfo = { ...NANO, adapters: [{ name: "Nano-Open", label: "Open" }, { name: "Nano-Terse", label: "Terse" }] };
    expect(parseAdapters(NANO, undefined, "on")).toEqual({ "Nano-Open": 1 });
    expect(parseAdapters(NANO, undefined, "0,25")).toEqual({ "Nano-Open": 0.25 });
    expect(parseAdapters(NANO, undefined, "open .75")).toEqual({ "Nano-Open": 0.75 });
    expect(parseAdapters(NANO, undefined, "0x1")).toBeString();
    expect(parseAdapters(NANO, undefined, "")).toBeString();
    expect(parseAdapters(two, { "Nano-Open": 0.5 }, "Terse 1")).toEqual({ "Nano-Open": 0.5, "Nano-Terse": 1 });
    expect(parseAdapters(two, { "Nano-Open": 0.5 }, "Open off")).toEqual({ "Nano-Open": 0 });
    expect(parseAdapters(two, { "Nano-Open": 0.5 }, "off")).toEqual({});
    expect(parseAdapters(two, undefined, "0.5")).toBe("Say which adapter: Open, Terse.");
  });
});

describe("/session", () => {
  test("model, rename, stop, clear and new act on the session you talk to", async () => {
    await configured();
    await mention();
    const shared = await only("#general");

    const sw = await firstCallback(command("session", { model: "mock/deep-test", effort: "high" }, { sub: "model" }));
    expect(sw.data).toMatchObject({ content: "-# Switched to Deep Test (high)", flags: SUPPRESS_NOTIFICATIONS });
    await mention({ content: `<@${BOT.id}> next` });
    const msgs = (await engine.getSession(shared.id))!.messages;
    expect(msgs[1]!.mentions[0]).toMatchObject({ model: "deep-test", reasoning: "high" });
    // A message that names its own model keeps it.
    await mention({ content: `<@${BOT.id}> @Claude you` });
    expect((await engine.getSession(shared.id))!.messages[2]!.mentions.map((m) => m.model ?? m.agent)).not.toContain("deep-test");

    expect(await note(command("session", { title: "Bug hunt" }, { sub: "rename" }))).toBe("-# Renamed");
    expect((await engine.getSession(shared.id))!.title).toBe("Bug hunt");
    expect(await note(command("session", {}, { sub: "stop" }))).toBe("-# Nothing's running.");
    expect(await note(command("session", { keep: true }, { sub: "clear" }))).toBe("-# Cleared");

    expect(await note(command("session", {}, { sub: "new" }))).toBe("-# done!");
    const fresh = store().scope("C1")!.sessionId;
    expect(fresh).not.toBe(shared.id);
    // The model picked here carries over to the channel's new session.
    expect(store().defaultMention(fresh)).toMatchObject({ model: "deep-test", reasoning: "high" });
    await mention({ content: `<@${BOT.id}> after new` });
    expect((await engine.getSession(fresh))!.messages[0]!.mentions[0]).toMatchObject({ model: "deep-test" });
    expect(await note(command("session", { session: shared.id }, { sub: "resume" }))).toBe("-# Now talking to Bug hunt");
    expect(store().scope("C1")!.sessionId).toBe(shared.id);
  });

  test("a slow command is deferred within the 3 s, then its placeholder is edited", async () => {
    await configured(50);
    await mention();
    adapter.gated = true;
    const id = command("session", {}, { sub: "compact" });
    const cb = await firstCallback(id);
    expect(cb).toEqual({ type: 5, data: { flags: EPHEMERAL } });
    adapter.release();
    const edit = await until(() => edits.get(`tok-${id}`)?.[0], "edited placeholder", 15_000);
    expect(edit.content).toBe("-# Compacted");
    expect(fake.callsTo("PATCH", `/webhooks/555/tok-${id}/messages/:m`)[0]!.path).toMatch(/(@|%40)original$/);
    expect(callbacks.get(id)).toHaveLength(1);
  });
});

describe("access", () => {
  test("refusals: strangers, guests below the level, owner-only commands", async () => {
    await configured();
    expect(await note(command("prompt", { text: "hi" }, { user: STRANGER }))).toBe("-# You don't have access to teacode here.");
    store().setAccess("G1", "user", GUEST.id, "friend");
    expect(await note(command("session", { title: "x" }, { sub: "rename", user: GUEST }))).toBe("-# Only the owner can do that.");
    expect(await note(command("teacode", { mode: "auto" }, { sub: "approvals", user: GUEST }))).toBe("-# Only the owner can do that.");
    // A user-installed command in a server without the bot: the access checks are the same.
    expect(await note(absentPrompt("hi", { user: STRANGER }))).toBe("-# You don't have access to teacode here.");
  });

  test("/teacode access grant, list and revoke change who is heard", async () => {
    await configured();
    const resolvedUser = { users: { [GUEST.id]: GUEST } };
    expect(await note(command("teacode", { who: GUEST.id, level: "friend" }, { group: "access", sub: "grant", resolved: resolvedUser }))).toBe(
      "-# <@2> is a friend",
    );
    await mention({ author: GUEST });
    const session = await only("#general");
    expect((await engine.getSession(session.id))!.messages[0]!.author).toMatchObject({ id: "discord:2", kind: "guest" });

    const roles = { roles: { R1: { id: "R1", name: "devs" } } };
    expect(await note(command("teacode", { who: "R1", level: "friend" }, { group: "access", sub: "grant", resolved: roles }))).toBe("-# <@&R1> are friends");
    expect(await note(command("teacode", {}, { group: "access", sub: "list" }))).toBe("-# <@2> is a friend\n-# <@&R1> are friends");

    expect(await note(command("teacode", { who: GUEST.id }, { group: "access", sub: "revoke", resolved: resolvedUser }))).toBe("-# Revoked <@2>");
    fake.dispatch("MESSAGE_CREATE", message({ author: GUEST, content: `<@${BOT.id}> still there?` }));
    await sleep(250);
    expect((await engine.getSession(session.id))!.messages).toHaveLength(1);

    expect(await note(command("teacode", { mode: "auto" }, { sub: "approvals" }))).toBe("-# Approvals: auto review");
    expect((await engine.approvals.info()).config.mode).toBe("auto");
  });
});

describe("the Reply menu", () => {
  test("sends the message, with a link and its pictures; the answer replies to it", async () => {
    await configured();
    fake.route("GET", "/cdn/pic.png", () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2]), { headers: { "content-type": "image/png" } }));
    const target = {
      id: "M9",
      channel_id: "C1",
      author: GUEST,
      content: "is this right?",
      mentions: [],
      attachments: [{ id: "a1", filename: "pic.png", size: 10, url: `${fake.api}/cdn/pic.png`, proxy_url: "", content_type: "image/png" }],
      embeds: [],
      type: 0,
      timestamp: new Date().toISOString(),
    };
    const id = interaction(2, { id: "cmd", name: "Reply", type: 3, target_id: "M9", resolved: { messages: { M9: target } } });
    expect(await note(id)).toBe("-# On it");
    const answer = await until(() => sends("C1").find((p) => p.body.message_reference?.message_id === "M9"), "answer");
    expect(answer.body.allowed_mentions).toEqual({ parse: [], replied_user: false, users: [OWNER.id] });
    expect(textOf(answer)).toContain("-# asked by <@1>");
    expect(reactions("M9")).toEqual([]);
    const session = await only("#general");
    const msg = (await engine.getSession(session.id))!.messages[0]!;
    expect(msg.text).toBe("Guest wrote:\n> is this right?\nhttps://discord.com/channels/G1/C1/M9");
    expect(msg.attachments).toHaveLength(1);
    // The target isn't the session's: replies to it don't route.
    expect(store().message("M9")).toBeNull();
  });
});

describe("autocomplete", () => {
  const ask = (name: string, focused: string, options: Record<string, string>, over: Record<string, any> = {}) =>
    interaction(
      4,
      {
        id: "cmd",
        name,
        type: 1,
        options: [
          ...(over.sub
            ? [
                {
                  name: over.sub,
                  type: 1,
                  options: Object.entries(options).map(([k, v]) => ({ name: k, type: 3, value: v, ...(k === focused ? { focused: true } : {}) })),
                },
              ]
            : Object.entries(options).map(([k, v]) => ({ name: k, type: 3, value: v, ...(k === focused ? { focused: true } : {}) }))),
        ],
      },
      over,
    );
  const choices = async (id: string) => {
    const cb = await firstCallback(id);
    expect(cb.type).toBe(8);
    return cb.data.choices as { name: string; value: string }[];
  };

  test("models, effort, folders and sessions; never a path for a guest", async () => {
    await configured();
    const work = join(root, "work", "teacode");
    await mkdir(work, { recursive: true });
    await engine.createSession({ cwd: work, title: "Work" });

    expect(await choices(ask("prompt", "model", { model: "deep" }))).toEqual([{ name: "Deep Test (mock)", value: "mock/deep-test" }]);
    expect((await choices(ask("prompt", "model", { model: "" }))).map((c) => c.value)).toEqual(["mock/claude-test", "mock/deep-test"]);
    expect((await choices(ask("prompt", "effort", { model: "mock/deep-test", effort: "h" }))).map((c) => c.value)).toEqual(["high"]);
    expect(await choices(ask("prompt", "effort", { model: "mock/claude-test", effort: "" }))).toEqual([]);

    engine.registry.registerModels([NANO]);
    expect((await choices(ask("session", "adapter", { model: "mock/nano-test", adapter: "" }, { sub: "model" }))).map((c) => c.value)).toEqual(["Open off", "Open 0.25", "Open 0.5", "Open 0.75", "Open 1"]);
    expect((await choices(ask("session", "adapter", { model: "mock/nano-test", adapter: "0.6" }, { sub: "model" }))).map((c) => c.value)).toEqual(["Open 0.6"]);
    expect(await choices(ask("session", "adapter", { model: "mock/deep-test", adapter: "" }, { sub: "model" }))).toEqual([]);

    expect((await choices(ask("prompt", "folder", { folder: "" }))).map((c) => c.value)).toEqual([work]);
    const typed = await choices(ask("prompt", "folder", { folder: join(root, "work", "tea") }));
    expect(typed.map((c) => c.value)).toEqual([work]);
    expect((await choices(ask("session", "session", { session: "Wor" }, { sub: "resume" }))).map((c) => c.name)).toEqual(["Work"]);

    store().setAccess("G1", "user", GUEST.id, "friend");
    expect(await choices(ask("prompt", "folder", { folder: "" }, { user: GUEST }))).toEqual([]);
    expect(await choices(ask("prompt", "folder", { folder: root }, { user: GUEST }))).toEqual([]);
    // A guest is offered the owner's list: until it is set, the daemon's default model alone.
    expect(await choices(ask("prompt", "model", { model: "" }, { user: GUEST }))).toEqual([{ name: "Claude Test (mock)", value: "mock/claude-test" }]);
    expect(await choices(ask("prompt", "model", { model: "" }, { user: STRANGER }))).toEqual([]);
  });
});

describe("where the bot isn't (answer-only mode)", () => {
  const json = (c: RestCall): Record<string, any> =>
    (c.body instanceof FormData ? JSON.parse(String(c.body.get("payload_json"))) : c.body) as Record<string, any>;
  const originals = (id: string) => fake.calls.filter((c) => c.method === "PATCH" && new RegExp(`^/webhooks/555/tok-${id}/messages/(@|%40)original$`).test(c.path));
  const followups = (id: string) => fake.calls.filter((c) => c.method === "POST" && c.path === `/webhooks/555/tok-${id}`);
  /** Anything the bot tried in the place it isn't: posts, typing, reactions, lookups. */
  const intrusions = () => fake.calls.filter((c) => /^\/channels\/(C9|GD1)(\/|$)/.test(c.path) || c.path.startsWith("/guilds/G9"));

  beforeEach(() => {
    fake.route("DELETE", "/webhooks/:app/:token/messages/:message", () => undefined);
    fake.route("DELETE", "/channels/:c/messages/:m", () => undefined);
    fake.route("POST", "/users/@me/channels", (c) => ({ id: "DM1", type: 1, recipients: [{ id: (c.body as { recipient_id: string }).recipient_id }] }));
  });
  // Answers stay where they were asked: the bot never opens a DM for one.
  afterEach(() => expect(fake.callsTo("POST", "/users/@me/channels")).toEqual([]));

  const buttonOf = (c: RestCall): Record<string, any> => json(c).components[0].components[0];
  /** Someone in the group DM or server presses a button on message `messageId`. */
  const pressOn = (customId: string, messageId: string, over: Record<string, any> = {}) => absentInteraction(3, { custom_id: customId, component_type: 2 }, { ...over, message: { id: messageId } });
  const noteOf = note;
  const askFor = (sessionId: string, n: number) =>
    engine.registry.permissions.confirm(
      { sessionId, providerId: "mock", title: `Step ${n}`, kind: "execute", command: `step ${n}` },
      undefined,
    );

  test("/prompt: a public defer, then the answer in the response itself; nothing in the channel", async () => {
    await configured();
    const id = absentPrompt("what's up");
    expect(await firstCallback(id)).toEqual({ type: 5, data: {} });
    const edit = await until(() => originals(id)[0], "the answer in the response");
    // No echo of the prompt (user, 2026-12-15); a short reply is one standard message.
    expect(json(edit).content).toBe("Hello from teacode");
    expect(followups(id)).toHaveLength(0);
    await sleep(150);
    expect(intrusions()).toEqual([]);
    // The channel's session, named from the interaction (the bot can't look the channel up).
    const session = await only("#elsewhere");
    expect(store().scope("C9")).toMatchObject({ sessionId: session.id, guildId: "G9" });
    expect(store().botAbsent("G9")).toBe(true);
  });

  test("a short multi-line reply goes as one message", async () => {
    await configured();
    adapter.plan = () => text("one\ntwo\nthree");
    const id = absentPrompt("count");
    const edit = await until(() => originals(id)[0], "the answer");
    expect(json(edit).content).toBe("one\ntwo\nthree");
    await sleep(150);
    expect(followups(id)).toHaveLength(0);
    expect(intrusions()).toEqual([]);
  });

  test("a long answer: the response, then follow-ups within the budget", async () => {
    await configured();
    const para = (n: number) => `Paragraph ${n}: ${"lorem ipsum dolor sit amet ".repeat(55).trim()}`;
    adapter.plan = () => text(Array.from({ length: 8 }, (_, n) => para(n)).join("\n\n"));
    const id = absentPrompt("write a lot");
    await until(() => originals(id)[0], "the answer's first message");
    await until(() => followups(id).length >= 1, "its follow-ups");
    await sleep(200);
    // Three messages, as in a channel: past them, the whole answer as response.md.
    expect(originals(id)).toHaveLength(1);
    expect(followups(id)).toHaveLength(2);
    expect(JSON.stringify(json(originals(id)[0]!))).toContain("Paragraph 0");
    expect(json(followups(id)[1]!).attachments).toEqual([{ id: 0, filename: "response.md" }]);
    expect(intrusions()).toEqual([]);
  });

  test("with the follow-ups spent, a card waits under a button in the same place", async () => {
    await configured();
    const para = (n: number) => `Paragraph ${n}: ${"lorem ipsum dolor sit amet ".repeat(55).trim()}`;
    adapter.plan = () => text(Array.from({ length: 4 }, (_, n) => para(n)).join("\n\n"));
    adapter.gated = true;
    const id = absentPrompt("busy turn", { groupDm: true });
    await until(() => adapter.calls.length > 0, "the turn");
    const { sessionId } = store().scope("GD1")!;
    for (let n = 1; n <= 4; n++) {
      void askFor(sessionId, n);
      await until(() => followups(id).length >= n, `card ${n}`);
    }
    // The fifth follow-up is the note; the card waits for a press on it.
    void askFor(sessionId, 5);
    const more = await until(() => followups(id)[4], "the note");
    expect(json(more).content).toBe("-# waiting for your input, but this interaction has reached Discord's limit of 5 follow-up messages.");
    expect(buttonOf(more).label).toBe("Renew");
    expect(JSON.stringify(fake.calls.map((c) => c.body))).not.toContain("Step 5");

    const press = pressOn(buttonOf(more).custom_id, "note", { groupDm: true, user: GUEST });
    expect(await firstCallback(press)).toEqual({ type: 6 });
    const card = await until(() => followups(press)[0], "the card, through the press");
    expect(JSON.stringify(json(card))).toContain("Step 5");
    // The note is gone, and the answer still has the first response.
    expect(fake.calls.some((c) => c.method === "DELETE" && new RegExp(`^/webhooks/555/tok-${press}/messages/(@|%40)original$`).test(c.path))).toBe(true);
    engine.registry.permissions.cancelSession(sessionId);
    adapter.release();
    expect(JSON.stringify(json(await until(() => originals(id)[0], "the answer")))).toContain("Paragraph 0");
    await sleep(150);
    expect(followups(id)).toHaveLength(5);
    expect(intrusions()).toEqual([]);
  });

  test("the note held for another message changes when the turn comes to wait on an approval, and back", async () => {
    const calls: { method: string; path: string; body: any }[] = [];
    let n = 0;
    const call = (method: string) => async (path: string, o: any = {}) => (calls.push({ method, path, body: o.body }), { id: `m${++n}` });
    const { InteractionOutlet, Offers } = await import("../discord/outlet.ts");
    const rest = { rest: { post: call("POST"), patch: call("PATCH"), delete: call("DELETE") } } as any;
    const out = new InteractionOutlet({ rest, applicationId: "555", token: "tok", channelId: "C", offers: new Offers(), log: () => {} });
    for (let k = 0; k < 5; k++) await out.send({ content: `widget ${k}` }, [], { aside: true });
    const limit = "this interaction has reached Discord's limit of 5 follow-up messages.";
    expect(calls[4]!.body.content).toBe(`-# ${limit}`);
    const card = await out.send({ content: "approve?" }, [], { aside: true, needsInput: true });
    expect(calls[5]).toMatchObject({ method: "PATCH", body: { content: `-# waiting for your input, but ${limit}` } });
    expect(calls[5]!.path).toEndWith("/messages/m5");
    await out.remove(card);
    expect(calls[6]).toMatchObject({ method: "PATCH", body: { content: `-# ${limit}` } });
    expect(calls).toHaveLength(7);
    await out.settle();
  });

  test("each card pressed carries the turn on: any number of approvals, no note", async () => {
    await configured();
    adapter.gated = true;
    const id = absentPrompt("many steps", { groupDm: true });
    await until(() => adapter.calls.length > 0, "the turn");
    const { sessionId } = store().scope("GD1")!;
    const cards = () => fake.calls.filter((c) => c.method === "POST" && /^\/webhooks\/555\/tok-/.test(c.path));
    for (let n = 1; n <= 8; n++) {
      const answered = askFor(sessionId, n);
      const card = await until(() => cards()[n - 1], `card ${n}`);
      expect(JSON.stringify(json(card))).toContain(`Step ${n}`);
      const customId = /"custom_id":"([^"]+:0)"/.exec(JSON.stringify(json(card)))![1]!;
      expect(await firstCallback(pressOn(customId, `card${n}`, { groupDm: true }))).toEqual({ type: 6 });
      await answered;
    }
    adapter.release();
    expect(json(await until(() => originals(id)[0], "the answer")).content).toContain("Hello from teacode");
    expect(JSON.stringify(cards().map(json))).not.toContain("this interaction has");
    expect(intrusions()).toEqual([]);
  });

  test("an approval card is a follow-up whose buttons work; it goes when answered", async () => {
    await configured();
    adapter.gated = true;
    const id = absentPrompt("do it");
    await until(() => adapter.calls.length > 0, "the turn");
    const session = await only("#elsewhere");
    void engine.registry.permissions.confirm({ sessionId: session.id, providerId: "mock", title: "Run a command", kind: "execute", command: "make" }, undefined);
    const card = await until(() => followups(id)[0], "the card");
    expect(JSON.stringify(json(card))).toContain("Run a command");
    // The response is kept for the answer.
    expect(originals(id)).toHaveLength(0);
    engine.registry.permissions.cancelSession(session.id);
    await until(() => fake.calls.find((c) => c.method === "DELETE" && c.path.startsWith(`/webhooks/555/tok-${id}/messages/`)), "the card removed");
    adapter.release();
    expect(json(await until(() => originals(id)[0], "the answer")).content).toContain("Hello from teacode");
    expect(intrusions()).toEqual([]);
  });

  test("a turn outliving the token: a button on the response brings the answer there", async () => {
    await configured(undefined, { answerOnlyMs: 300 });
    adapter.gated = true;
    const id = absentPrompt("think hard");
    const note = await until(() => originals(id)[0], "the note on the response");
    expect(json(note).content).toBe("-# this interaction has timed out after 15 minutes.");
    expect(buttonOf(note).label).toBe("Renew");
    const { sessionId } = store().scope("C9")!;
    adapter.release();
    // Its answer waits (turn over, answer settled) before anyone presses.
    await until(async () => (await engine.store.readLog(sessionId)).some((e) => e.type === "turn"), "the turn's end");
    await sleep(100);
    await server.discord.idle();
    expect(originals(id)).toHaveLength(1);

    const { custom_id } = buttonOf(note);
    const press = pressOn(custom_id, "note", { user: GUEST });
    expect(await firstCallback(press)).toEqual({ type: 6 });
    const answer = json(await until(() => originals(press)[0], "the answer in the note's place"));
    expect(answer).toMatchObject({ content: "Hello from teacode", components: [] });
    // Its button was good for one press.
    expect(await noteOf(pressOn(custom_id, "note"))).toBe("-# this button has expired or already been used. try sending your prompt again?");
    expect(originals(press)).toHaveLength(1);
    expect(intrusions()).toEqual([]);
  });

  test("pressed before the answer is ready: it says so, then the answer replaces that", async () => {
    await configured(undefined, { answerOnlyMs: 1_000 });
    adapter.gated = true;
    const id = absentPrompt("think harder");
    const note = await until(() => originals(id)[0], "the note on the response");
    const press = pressOn(buttonOf(note).custom_id, "note");
    expect(json(await until(() => originals(press)[0], "word that it's still going"))).toMatchObject({ content: "-# still working...", components: [] });
    adapter.release();
    expect(json(await until(() => originals(press)[1], "the answer")).content).toBe("Hello from teacode");
    await sleep(150);
    expect(originals(press)).toHaveLength(2);
    expect(followups(press)).toHaveLength(0);
    expect(intrusions()).toEqual([]);
  });

  test("the Reply menu: the message from the interaction, the answer in its response", async () => {
    await configured();
    const target = { id: "M9", channel_id: "C9", author: GUEST, content: "is this right?", mentions: [], attachments: [], embeds: [], type: 0, timestamp: new Date().toISOString() };
    const id = absentInteraction(2, { id: "cmd", name: "Reply", type: 3, target_id: "M9", resolved: { messages: { M9: target } } });
    expect(await firstCallback(id)).toEqual({ type: 5, data: {} });
    const edit = await until(() => originals(id)[0], "the answer");
    expect(json(edit).content).toBe("-# re: https://discord.com/channels/G9/C9/M9\nHello from teacode");
    const session = await only("#elsewhere");
    expect((await engine.getSession(session.id))!.messages[0]!.text).toBe("Guest wrote:\n> is this right?\nhttps://discord.com/channels/G9/C9/M9");
    await sleep(150);
    expect(intrusions()).toEqual([]);
  });

  test("a group DM works the same way", async () => {
    await configured();
    const id = absentPrompt("hey all", { groupDm: true });
    expect(json(await until(() => originals(id)[0], "the answer")).content).toBe("Hello from teacode");
    expect(store().botAbsent("GD1")).toBe(true);
    await sleep(150);
    expect(intrusions()).toEqual([]);
  });

  /** `/name sub` where only the user installed the app. */
  const absentCommand = (name: string, sub: string | null, options: Record<string, unknown> = {}, over: Record<string, any> = {}) => {
    const opts = Object.entries(options).map(([k, v]) => ({ name: k, type: typeof v === "boolean" ? 5 : 3, value: v }));
    let nested: unknown[] = sub ? [{ name: sub, type: 1, options: opts }] : opts;
    if (over.group) nested = [{ name: over.group, type: 2, options: nested }];
    return absentInteraction(2, { id: "cmd", name, type: 1, options: nested }, over);
  };

  for (const place of [
    { name: "a server without the bot", over: {}, scope: "C9" },
    { name: "a DM between people", over: { groupDm: true }, scope: "GD1" },
  ]) {
    test(`a friend from another server can ask, clear and start over in ${place.name}`, async () => {
      await configured();
      const over = { ...place.over, user: GUEST };
      const refused = absentCommand("session", "clear", {}, over);
      expect(await note(refused)).toContain("-# ");
      expect(store().scope(place.scope)).toBeNull();

      store().setAccess("G1", "user", GUEST.id, "friend");
      const asked = absentPrompt("remember PINEAPPLE", over);
      expect(json(await until(() => originals(asked)[0], "the answer")).content).toBe("Hello from teacode");
      const { sessionId } = store().scope(place.scope)!;
      expect((await engine.getSession(sessionId))!.messages).toHaveLength(1);
      // A friend's session is sandboxed here as anywhere (the adapter's stand-in sandbox says so).
      expect(await (server.discord as unknown as { isSandboxed(id: string): Promise<boolean> }).isSandboxed(sessionId)).toBe(true);
      await server.discord.idle();

      let said = "";
      for (let i = 0; i < 50 && said !== "-# Cleared"; i++) {
        said = await note(absentCommand("session", "clear", {}, over));
        if (said !== "-# Cleared") await sleep(20);
      }
      expect(said).toBe("-# Cleared");
      expect((await engine.getSession(sessionId))!.messages).toEqual([]);

      expect(await note(absentCommand("session", "new", {}, over))).toBe("-# done!");
      expect(store().scope(place.scope)!.sessionId).not.toBe(sessionId);

      // Their own session beside the shared one, and back.
      expect(await note(absentCommand("personal", null, {}, over))).toBe("-# Your messages here now go to your own session.");
      expect(store().personal(place.scope, GUEST.id)).toMatchObject({ sticky: true });
      expect(await note(absentCommand("session", "channel", {}, over))).toContain("go to the channel's session now");
      // What's the owner's stays the owner's.
      expect(await note(absentCommand("session", "rename", { title: "x" }, over))).toBe("-# Only the owner can do that.");
      expect(intrusions()).toEqual([]);
    });
  }

  test("friends count from server to server only where the bot isn't; a block anywhere wins there", async () => {
    await configured();
    const s = store();
    s.setAccess("G1", "user", GUEST.id, "friend");
    s.setBotAbsent("G9", true);
    expect(s.accessLevel(null, GUEST.id)).toBe("friend");
    expect(s.accessLevel("G9", GUEST.id)).toBe("friend");
    // A server the bot is in keeps its own list.
    expect(s.accessLevel("G2", GUEST.id)).toBeNull();
    s.setBotAbsent("G9", false);
    expect(s.accessLevel("G9", GUEST.id)).toBeNull();
    s.setBotAbsent("G9", true);
    s.setAccess("G2", "user", GUEST.id, "none");
    expect(s.accessLevel(null, GUEST.id)).toBe("none");
    expect(s.accessLevel("G9", GUEST.id)).toBe("none");
    expect(s.accessLevel("G1", GUEST.id)).toBe("friend");
    // Allowed here by name: that decides here.
    s.setAccess("G9", "user", GUEST.id, "friend");
    expect(s.accessLevel("G9", GUEST.id)).toBe("friend");
  });

  test("/teacode access where the bot isn't: lists friends from elsewhere, and revoking one says it isn't enough", async () => {
    await configured();
    store().setAccess("G1", "user", GUEST.id, "friend");
    const access = (sub: string, options: Record<string, unknown> = {}) => absentCommand("teacode", sub, options, { groupDm: true, group: "access" });
    expect(await note(access("list"))).toBe(`-# <@${GUEST.id}> is a friend (from another server)`);
    expect(await note(access("revoke", { who: GUEST.id }))).toContain("is still a friend here, from another server");
    expect(await note(access("grant", { who: GUEST.id, level: "none" }))).toContain("is blocked");
    expect(store().accessLevel(null, GUEST.id)).toBe("none");
    expect(store().accessLevel("G1", GUEST.id)).toBe("friend");
  });

  test("/thread says why it can't; the rest answer through their own response", async () => {
    await configured();
    expect(await note(absentPrompt("x", { name: "thread" }))).toBe("-# Threads need teacode in this server; use /prompt.");
    const personal = absentInteraction(2, { id: "cmd", name: "personal", type: 1, options: [] });
    expect(await note(personal)).toBe("-# Your messages here now go to your own session.");
    expect(intrusions()).toEqual([]);
  });
});
