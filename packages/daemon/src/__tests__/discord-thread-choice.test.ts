import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { discordHarness, EPHEMERAL, GUEST, OWNER, STRANGER, until, type Harness } from "./support/discord-harness.ts";

// A thread that starts off an earlier session asks what to do with it: Continue,
// Fork or New session (discord/thread-choice.ts), against a fake Discord.

let h: Harness;
/** Threads Discord would say exist (made with its own "Create Thread"): id -> parent. */
let threads: Map<string, string>;
let snowflake: number;

beforeEach(async () => {
  h = await discordHarness();
  threads = new Map();
  snowflake = 20_000;
  h.fake.route("GET", "/channels/:id", (c) => {
    const id = c.params.id!;
    const parent = threads.get(id) ?? (id.startsWith("T") ? "C1" : undefined);
    return parent ? { id, type: 11, name: "a-thread", parent_id: parent, guild_id: "G1" } : { id, type: 0, name: "general", guild_id: "G1" };
  });
  h.fake.route("POST", "/channels/:c/messages/:m/threads", (c) => ({ id: `T${c.params.m}`, type: 11, parent_id: c.params.c }));
  h.fake.route("POST", "/channels/:c/threads", () => ({ id: `T${++snowflake}`, type: 11 }));
  h.fake.route("PUT", "/channels/:t/thread-members/:u", () => undefined);
});
afterEach(async () => {
  await h.close();
});

const store = () => h.server.discord.store!;
const json = (x: unknown) => JSON.stringify(x);

/** `/name` with string options. */
function command(name: string, options: Record<string, string> = {}, over: Record<string, any> = {}) {
  return h.interaction(
    2,
    { id: "cmd", name, type: 1, options: Object.entries(options).map(([k, v]) => ({ name: k, type: 3, value: v })) },
    over,
  );
}

/** A mention in C1 and its answer: the channel's session, bound to C1. */
async function channelSession(): Promise<string> {
  const before = h.posted.length;
  h.fake.dispatch("MESSAGE_CREATE", h.message());
  await until(() => h.posted.slice(before).find((p) => p.channel === "C1"), "answer");
  return store().scope("C1")!.sessionId;
}

const controlIn = (thread: string) =>
  until(() => h.posted.find((p) => p.channel === thread && json(p.body.components ?? []).includes("what should this thread do")), `buttons in ${thread}`);
const buttons = (body: Record<string, any>): { label: string; custom_id: string; style: number }[] =>
  (body.components as any[]).flatMap((c) => (c.type === 1 ? c.components : []));
const lastEdit = (messageId: string) => until(() => h.edits.get(messageId)?.at(-1), `edit of ${messageId}`);
const editText = (e: Record<string, any>) => e.components[0].content as string;
const answerIn = (thread: string) => until(() => h.posted.find((p) => p.channel === thread && json(p.body).includes("Hello from")), `answer in ${thread}`);
const texts = async (sessionId: string) => (await h.engine.getSession(sessionId))!.messages.map((m) => m.text);

/** `/thread text` in C1: the echo, its thread, and the buttons posted there. */
async function threadWithText(user = OWNER, text = "look into the crash") {
  const id = command("thread", { text, name: "Crash" }, { user });
  const cb = await h.callback(id);
  const echo = h.posted.find((p) => p.body === cb.data)!;
  const thread = `T${echo.id}`;
  return { thread, echo, control: await controlIn(thread) };
}

/** `/thread` with no text: a standalone thread and its buttons. */
async function standaloneThread(user = OWNER) {
  const id = command("thread", { name: "Plans" }, { user });
  const cb = await h.callback(id);
  expect(cb.type).toBe(4);
  const thread = /<#(T\d+)>/.exec(cb.data.content)![1]!;
  return { thread, control: await controlIn(thread) };
}

const press = (thread: string, choice: "c" | "f" | "n", user: { id: string } = OWNER) =>
  h.press(`tc:t:${thread}:${choice}`, user, { channel: { id: thread, type: 11 } });

describe("/thread in a channel with a session", () => {
  test("offers Continue, Fork and New session, holds the prompt, and moves nothing yet", async () => {
    await h.configured();
    const sid = await channelSession();
    const { thread, control } = await threadWithText();
    expect(json(control.body.components)).toContain("-# this channel has a session going. what should this thread do?");
    expect(buttons(control.body).map((b) => b.label)).toEqual(["Continue", "Fork", "New session"]);
    expect(buttons(control.body).every((b) => b.style === 2)).toBe(true);
    expect(store().scope(thread)).toBeNull();
    expect(store().scope("C1")?.sessionId).toBe(sid);
    expect(await texts(sid)).toEqual(["hello there"]);
    expect(h.fake.callsTo("PUT", `/channels/${thread}/thread-members/${OWNER.id}`)).toHaveLength(1);
  });

  test("Continue: the thread takes the session over, the held prompt goes in, the channel starts afresh", async () => {
    await h.configured();
    const sid = await channelSession();
    const { thread, control } = await threadWithText();
    const cb = await h.callback(press(thread, "c"));
    expect(cb.type).toBe(6);
    expect(editText(await lastEdit(control.id))).toBe("-# continuing #general's session.");
    expect(buttons({ components: (await lastEdit(control.id)).components })).toEqual([]);
    expect(store().scope(thread)).toMatchObject({ kind: "thread", sessionId: sid });
    expect(store().scope("C1")).toBeNull();
    expect(store().threadChoice(thread)).toBeNull();
    await answerIn(thread);
    expect(await texts(sid)).toEqual(["hello there", "look into the crash"]);
    // The channel's next mention starts fresh.
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    await until(() => store().scope("C1"), "a new channel session");
    expect(store().scope("C1")!.sessionId).not.toBe(sid);
  });

  test("Fork: the thread gets a sandboxed copy, the channel keeps its session", async () => {
    await h.configured();
    const sid = await channelSession();
    const { thread, control } = await threadWithText();
    await h.callback(press(thread, "f"));
    expect(editText(await lastEdit(control.id))).toBe("-# forked from #general's session.");
    const forked = store().scope(thread)!.sessionId;
    expect(forked).not.toBe(sid);
    expect(h.sandbox.forks.map((f) => f.from)).toEqual([sid]);
    expect(h.sandbox.sandboxed.has(forked)).toBe(true);
    expect(store().scope("C1")?.sessionId).toBe(sid);
    await answerIn(thread);
    expect(await texts(forked)).toEqual(["hello there", "look into the crash"]);
    expect(await texts(sid)).toEqual(["hello there"]);
  });

  test("New session: a fresh sandboxed session for the thread, the channel keeps its own", async () => {
    await h.configured();
    const sid = await channelSession();
    const { thread, control } = await threadWithText();
    await h.callback(press(thread, "n"));
    expect(editText(await lastEdit(control.id))).toBe("-# started a new session.");
    const fresh = store().scope(thread)!.sessionId;
    expect(fresh).not.toBe(sid);
    expect(h.sandbox.sandboxed.has(fresh)).toBe(true);
    expect(h.sandbox.forks).toHaveLength(0);
    expect(store().scope("C1")?.sessionId).toBe(sid);
    await answerIn(thread);
    expect(await texts(fresh)).toEqual(["look into the crash"]);
  });

  test("without text, typing in the thread picks Continue", async () => {
    await h.configured();
    const sid = await channelSession();
    const { thread, control } = await standaloneThread();
    expect(store().threadChoice(thread)).not.toBeNull();
    h.fake.dispatch("MESSAGE_CREATE", h.message({ channel_id: thread, content: "go on", mentions: [] }));
    await answerIn(thread);
    expect(editText(await lastEdit(control.id))).toBe("-# continuing #general's session.");
    expect(store().scope(thread)?.sessionId).toBe(sid);
    expect(store().scope("C1")).toBeNull();
    expect(await texts(sid)).toEqual(["hello there", "go on"]);
  });

  test("only the thread's creator or the owner may press; others are refused", async () => {
    await h.configured();
    await channelSession();
    store().setAccess("G1", "user", GUEST.id, "friend");
    const { thread } = await threadWithText();
    for (const user of [GUEST, STRANGER]) {
      const cb = await h.callback(press(thread, "c", user));
      expect(cb.type).toBe(4);
      expect(cb.data.flags & EPHEMERAL).toBe(EPHEMERAL);
      expect(cb.data.content).toBe("-# Only whoever started this thread or the owner can pick.");
    }
    expect(store().threadChoice(thread)).not.toBeNull();
    expect(store().scope(thread)).toBeNull();
  });

  test("a second press is told it's already been picked", async () => {
    await h.configured();
    await channelSession();
    const { thread, control } = await threadWithText();
    await h.callback(press(thread, "n"));
    await lastEdit(control.id);
    const cb = await h.callback(press(thread, "f"));
    expect(cb.data.content).toBe("-# That's already been picked.");
  });

  test("nobody picks in time: the prompt is dropped and the message says so", async () => {
    await h.configured();
    h.server.discord.setThreadChoiceTtl(150);
    const sid = await channelSession();
    const { thread, control } = await threadWithText();
    expect(editText(await lastEdit(control.id))).toBe("-# nothing was picked, so that message wasn't sent.");
    expect(store().threadChoice(thread)).toBeNull();
    expect(store().scope(thread)).toBeNull();
    expect(await texts(sid)).toEqual(["hello there"]);
    const cb = await h.callback(press(thread, "c"));
    expect(cb.data.content).toBe("-# That's already been picked.");
  });

  test("a choice survives a restart of the bot", async () => {
    const c = await h.configured();
    const sid = await channelSession();
    const { thread, control } = await threadWithText();
    await c.call("discord.disable");
    const identified = h.fake.waitForIdentify();
    await c.call("discord.enable");
    await identified;
    expect(store().threadChoice(thread)).not.toBeNull();
    await h.callback(press(thread, "c"));
    expect(editText(await lastEdit(control.id))).toBe("-# continuing #general's session.");
    await answerIn(thread);
    expect(await texts(sid)).toEqual(["hello there", "look into the crash"]);
  });
});

describe("friends", () => {
  test("an unsandboxed idle session: no Continue, and typing forks it into the sandbox", async () => {
    await h.configured();
    const sid = await channelSession();
    h.sandbox.sandboxed.delete(sid);
    store().setAccess("G1", "user", GUEST.id, "friend");
    const { thread, control } = await standaloneThread(GUEST);
    expect(buttons(control.body).map((b) => b.label)).toEqual(["Fork", "New session"]);
    h.fake.dispatch("MESSAGE_CREATE", h.message({ channel_id: thread, author: GUEST, content: "hi", mentions: [] }));
    await answerIn(thread);
    expect(editText(await lastEdit(control.id))).toBe("-# forked from #general's session.");
    const forked = store().scope(thread)!.sessionId;
    expect(forked).not.toBe(sid);
    expect(h.sandbox.forks.map((f) => f.from)).toEqual([sid]);
    expect(h.sandbox.sandboxed.has(forked)).toBe(true);
    expect(store().scope("C1")?.sessionId).toBe(sid);
  });

  test("a session running a turn can still be continued (steered)", async () => {
    await h.configured();
    const sid = await channelSession();
    h.sandbox.sandboxed.delete(sid);
    // The owner's turn, held open: the main agent is running.
    h.adapter.gated = true;
    const before = h.adapter.calls.length;
    h.fake.dispatch("MESSAGE_CREATE", h.message({ id: "80001", content: "<@100> keep going" }));
    await until(() => h.adapter.calls.length > before, "the owner's turn");
    store().setAccess("G1", "user", GUEST.id, "friend");
    const { thread, control } = await threadWithText(GUEST);
    expect(buttons(control.body).map((b) => b.label)).toEqual(["Continue", "Fork", "New session"]);
    await h.callback(press(thread, "c", GUEST));
    expect(store().scope(thread)?.sessionId).toBe(sid);
    expect(editText(await lastEdit(control.id))).toBe("-# continuing #general's session.");
    h.adapter.release();
  });

  test("a friend settling the owner's thread doesn't carry out its sandbox: off or folder (M4)", async () => {
    await h.configured();
    const sid = await channelSession();
    expect(h.sandbox.sandboxed.has(sid)).toBe(true);
    store().setAccess("G1", "user", GUEST.id, "friend");
    // The owner's /thread with no text, `sandbox: off` and a folder: held until a pick.
    const id = h.interaction(2, {
      id: "cmd",
      name: "thread",
      type: 1,
      options: [
        { name: "name", type: 3, value: "Plans" },
        { name: "sandbox", type: 5, value: false },
        { name: "folder", type: 3, value: h.root },
      ],
    });
    const cb = await h.callback(id);
    const thread = /<#(T\d+)>/.exec(cb.data.content)![1]!;
    await controlIn(thread);
    const cwdBefore = (await h.engine.store.loadMeta(sid))!.cwd;
    // The friend types first: that settles it (Continue: the channel's session is sandboxed).
    h.fake.dispatch("MESSAGE_CREATE", h.message({ channel_id: thread, author: GUEST, content: "hi", mentions: [] }));
    await answerIn(thread);
    expect(store().scope(thread)?.sessionId).toBe(sid);
    expect(h.sandbox.sandboxed.has(sid)).toBe(true);
    expect(h.sandbox.calls.filter((c) => !c.on)).toEqual([]);
    expect((await h.engine.store.loadMeta(sid))!.cwd).toBe(cwdBefore);
  });

  test("the owner may pick for a friend's thread, and a friend can't continue what ran dry", async () => {
    await h.configured();
    const sid = await channelSession();
    h.sandbox.sandboxed.delete(sid);
    store().setAccess("G1", "user", GUEST.id, "friend");
    const { thread, control } = await threadWithText(GUEST);
    // The friend pressing Continue anyway (a stale button) is refused.
    const refused = await h.callback(press(thread, "c", GUEST));
    expect(refused.data.content).toBe("-# That session runs outside the sandbox. Fork it or start a new one.");
    await h.callback(press(thread, "n", OWNER));
    expect(editText(await lastEdit(control.id))).toBe("-# started a new session.");
    expect(store().scope(thread)?.sessionId).not.toBe(sid);
  });
});

describe("a thread made with Discord's own Create Thread", () => {
  test("on a teacode answer: the first mention offers that answer's session", async () => {
    await h.configured();
    const shared = await channelSession();
    // The owner's personal session answers somewhere else than the channel's.
    await h.callback(command("personal"));
    const before = h.posted.length;
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const answer = await until(
      () => h.posted.slice(before).find((p) => p.channel === "C1" && store().message(p.id)?.role === "answer"),
      "personal answer",
    );
    const personal = store().message(answer.id)!.sessionId;
    expect(personal).not.toBe(shared);

    threads.set(answer.id, "C1");
    const m = h.message({ channel_id: answer.id, content: `<@100> dig into that` });
    h.fake.dispatch("MESSAGE_CREATE", m);
    const control = await controlIn(answer.id);
    expect(json(control.body.components)).toContain("-# that answer is from a session. what should this thread do?");
    expect(store().scope(answer.id)).toBeNull();
    expect(h.posted.filter((p) => p.channel === answer.id && json(p.body).includes("Hello from"))).toHaveLength(0);

    await h.callback(press(answer.id, "c"));
    expect(editText(await lastEdit(control.id))).toBe("-# continuing the session from that answer.");
    expect(store().scope(answer.id)).toMatchObject({ kind: "thread", sessionId: personal });
    // The channel's shared session stays where it was.
    expect(store().scope("C1")?.sessionId).toBe(shared);
    const reply = await answerIn(answer.id);
    expect(reply.body.message_reference?.message_id).toBe(m.id);
    expect(await texts(personal)).toContain("dig into that");
  });

  test("a thread off an unknown message falls back to the channel's session; Fork keeps the channel's", async () => {
    await h.configured();
    const sid = await channelSession();
    threads.set("5555", "C1");
    h.fake.dispatch("MESSAGE_CREATE", h.message({ channel_id: "5555", content: `<@100> start here` }));
    const control = await controlIn("5555");
    expect(json(control.body.components)).toContain("-# this channel has a session going. what should this thread do?");
    await h.callback(press("5555", "f"));
    expect(editText(await lastEdit(control.id))).toBe("-# forked from #general's session.");
    expect(store().scope("5555")?.sessionId).not.toBe(sid);
    expect(store().scope("C1")?.sessionId).toBe(sid);
    await answerIn("5555");
  });

  test("a thread typed in before pressing picks Continue for the first message and sends the rest as usual", async () => {
    await h.configured();
    const sid = await channelSession();
    threads.set("5556", "C1");
    h.fake.dispatch("MESSAGE_CREATE", h.message({ channel_id: "5556", content: `<@100> first` }));
    await controlIn("5556");
    h.fake.dispatch("MESSAGE_CREATE", h.message({ channel_id: "5556", content: "second", mentions: [] }));
    await until(async () => (await texts(sid)).includes("second"), "the second message");
    expect(store().scope("5556")?.sessionId).toBe(sid);
    expect(await texts(sid)).toEqual(["hello there", "first", "second"]);
  });
});

describe("no session to start off", () => {
  test("/thread in a channel without a session: a new one, no buttons", async () => {
    await h.configured();
    const id = command("thread", { text: "fresh start", name: "Fresh" });
    const cb = await h.callback(id);
    const echo = h.posted.find((p) => p.body === cb.data)!;
    const thread = `T${echo.id}`;
    await answerIn(thread);
    expect(store().scope(thread)).toMatchObject({ kind: "thread" });
    expect(h.posted.some((p) => p.channel === thread && json(p.body).includes("what should this thread do"))).toBe(false);
    expect(store().threadChoices()).toEqual([]);
  });

  test("a native thread in a channel without a session: today's new session, no buttons", async () => {
    await h.configured();
    threads.set("5557", "C1");
    h.fake.dispatch("MESSAGE_CREATE", h.message({ channel_id: "5557", content: `<@100> hello` }));
    await answerIn("5557");
    expect(store().scope("5557")).not.toBeNull();
    expect(h.posted.some((p) => p.channel === "5557" && json(p.body).includes("what should this thread do"))).toBe(false);
  });
});
