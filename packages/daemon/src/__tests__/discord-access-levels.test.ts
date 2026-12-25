import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiscordStore } from "../discord/store.ts";
import { discordHarness, GUEST, OWNER, STRANGER, text, until, type Harness } from "./support/discord-harness.ts";

// owner / friend / none (S4): the migration from view/chat/drive, sessions made
// sandboxed, the owner-only sandbox switch, and where a friend's message goes
// when the session it would reach runs outside the sandbox.

const ALT = { id: "9", username: "alt", global_name: "Alt", avatar: null };
const NOT_INSTALLED = { ok: false as const, code: "not-installed" as const, reason: "run srt-setup first" };

let h: Harness;
beforeEach(async () => {
  h = await discordHarness();
  await h.configured();
  h.adapter.plan = () => text("Hi.");
});
afterEach(async () => {
  await h.close();
});

const store = () => h.server.discord.store!;
const bodyText = (x: unknown): string => JSON.stringify(x);
const answered = async (m: Record<string, any>) => {
  return until(() => h.posted.find((p) => p.body.message_reference?.message_id === m.id), "answer");
};
const note = (needle: string) => until(() => h.posted.find((p) => bodyText(p.body).includes(needle)), `note with ${needle}`);

function command(name: string, options: Record<string, string | boolean> = {}, over: Record<string, any> = {}, sub?: string, group?: string): string {
  const opts = Object.entries(options).map(([n, value]) => ({ name: n, type: typeof value === "boolean" ? 5 : 3, value }));
  let tail: Record<string, unknown>[] = opts;
  if (sub) tail = [{ type: 1, name: sub, options: opts }];
  if (group) tail = [{ type: 2, name: group, options: tail }];
  return h.interaction(2, { id: "cmd", name, type: 1, options: tail }, over);
}

/** The text of an interaction's first response. */
async function said(id: string): Promise<string> {
  const cb = await h.callback(id);
  return String(cb.data?.content ?? bodyText(cb.data?.components ?? ""));
}

/** The owner talks in C1: the channel's session is made (sandboxed). */
async function sharedSession(): Promise<string> {
  const m = h.message();
  h.fake.dispatch("MESSAGE_CREATE", m);
  await answered(m);
  await h.server.discord.idle();
  return (await h.engine.listSessions())[0]!.id;
}

describe("migration", () => {
  test("chat and drive grants become friend, view becomes none (L1); the rest stay", async () => {
    const dir = await mkdtemp(join(tmpdir(), "teacode-access-mig-"));
    try {
      const path = join(dir, "discord.db");
      new DiscordStore(path).close();
      const raw = new Database(path);
      const { user_version: version } = raw.query("PRAGMA user_version").get() as { user_version: number };
      const insert = raw.query("INSERT INTO access (guild_id, kind, subject_id, level, created_at) VALUES (?, ?, ?, ?, ?)");
      for (const [n, level] of ["view", "chat", "drive"].entries()) insert.run("G1", "user", `u${n}`, level, "now");
      insert.run("G1", "role", "r1", "chat", "now");
      // Back to just before the friend migration. Of those after it, thread choices, Fine Tune, turn files and btw_state are
      // idempotent; /btw's first migration and the picks' stamp add columns, so drop them first to be added again.
      raw.exec("ALTER TABLE clipboard DROP COLUMN markdown; ALTER TABLE pastes DROP COLUMN markdown; ALTER TABLE session_prefs DROP COLUMN since;");
      raw.exec(`PRAGMA user_version = ${version - 7}`);
      raw.close();

      const migrated = new DiscordStore(path);
      expect(Object.fromEntries(migrated.listAccess("G1").map((a) => [a.subjectId, a.level]))).toEqual({ u0: "none", u1: "friend", u2: "friend", r1: "friend" });
      // A view-only user stays without access, even with a role their row used to override.
      expect(migrated.accessLevel("G1", "u0")).toBe("none");
      expect(migrated.accessLevel("G1", "u0", ["r1"])).toBe("none");
      expect(migrated.accessLevel("G1", "u1")).toBe("friend");
      migrated.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("levels", () => {
  test("a user's own row beats their roles: none blocks a role's friend", async () => {
    store().setAccess("G1", "role", "R1", "friend");
    expect(store().accessLevel("G1", GUEST.id, ["R1"])).toBe("friend");
    store().setAccess("G1", "user", GUEST.id, "none");
    expect(store().accessLevel("G1", GUEST.id, ["R1"])).toBe("none");
    const m = h.message({ author: GUEST, member: { roles: ["R1"], nick: null } });
    h.fake.dispatch("MESSAGE_CREATE", m);
    await h.server.discord.idle();
    expect(await h.engine.listSessions()).toHaveLength(0);
    // Without the user row the role makes them a friend again.
    store().setAccess("G1", "user", GUEST.id, null);
    h.fake.dispatch("MESSAGE_CREATE", h.message({ author: GUEST, member: { roles: ["R1"], nick: null } }));
    await until(async () => (await h.engine.listSessions()).length === 1, "a session");
  });

  test("a user the owner marked an owner acts as the owner, in every server", async () => {
    store().setAccess("*", "user", ALT.id, "owner");
    const m = h.message({ author: ALT });
    h.fake.dispatch("MESSAGE_CREATE", m);
    await answered(m);
    const [s] = await h.engine.listSessions();
    expect((await h.engine.getSession(s!.id))!.messages[0]!.author).toMatchObject({ id: "owner", kind: "owner", name: "Alt" });
    // And may run owner-only commands.
    const id = command("teacode", { who: GUEST.id, level: "friend" }, { user: ALT }, "grant", "access");
    expect(await said(id)).toContain("is a friend");
    expect(store().accessLevel("G1", GUEST.id)).toBe("friend");
  });

  test("/teacode access grants owner, friend and none, and lists them", async () => {
    expect(await said(command("teacode", { who: ALT.id, level: "owner" }, {}, "grant", "access"))).toContain("is an owner");
    expect(store().isOwnerMarked(ALT.id)).toBe(true);
    expect(await said(command("teacode", { who: GUEST.id, level: "friend" }, {}, "grant", "access"))).toContain("is a friend");
    expect(await said(command("teacode", { who: STRANGER.id, level: "none" }, {}, "grant", "access"))).toContain("is blocked");
    const list = await said(command("teacode", {}, {}, "list", "access"));
    expect(list).toContain(`<@${ALT.id}> is an owner`);
    expect(list).toContain(`<@${GUEST.id}> is a friend`);
    expect(list).toContain(`<@${STRANGER.id}> is blocked`);
    // Demoting an owner replaces the mark; a friend can't grant anything.
    await said(command("teacode", { who: ALT.id, level: "friend" }, {}, "grant", "access"));
    expect(store().isOwnerMarked(ALT.id)).toBe(false);
    expect(await said(command("teacode", { who: ALT.id, level: "owner" }, { user: GUEST }, "grant", "access"))).toContain("Only the owner");
  });
});

describe("sandboxed by default", () => {
  test("a channel's session is created sandboxed before the first turn", async () => {
    const id = await sharedSession();
    expect(h.sandbox.calls).toEqual([{ id, on: true }]);
    expect(h.sandbox.sandboxed.has(id)).toBe(true);
  });

  test("/personal and /fork make sandboxed sessions", async () => {
    const shared = await sharedSession();
    await said(command("personal"));
    const personal = store().personal("C1", OWNER.id)!;
    expect(h.sandbox.sandboxed.has(personal.sessionId)).toBe(true);
    store().setAccess("G1", "user", GUEST.id, "friend");
    await said(command("fork", {}, { user: GUEST }));
    const forked = store().personal("C1", GUEST.id)!.sessionId;
    expect(h.sandbox.sandboxed.has(forked)).toBe(true);
    expect(h.sandbox.forks.map((f) => f.from)).toContain(shared);
  });

  test("a friend is refused with the reason when the sandbox can't run, and no session is made", async () => {
    store().setAccess("G1", "user", GUEST.id, "friend");
    h.sandbox.state = NOT_INSTALLED;
    h.fake.dispatch("MESSAGE_CREATE", h.message({ author: GUEST }));
    await note("run srt-setup first");
    expect(await h.engine.listSessions()).toHaveLength(0);
  });

  test("the owner fails closed too, and a missing sandbox core is the same", async () => {
    h.sandbox.state = NOT_INSTALLED;
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    await note("run srt-setup first");
    expect(await h.engine.listSessions()).toHaveLength(0);
  });

  test("owner `sandbox: off` creates the session unsandboxed, even when the sandbox is down", async () => {
    h.sandbox.state = NOT_INSTALLED;
    const id = command("prompt", { text: "go on", sandbox: false });
    await h.callback(id);
    await until(async () => (await h.engine.listSessions()).length === 1, "a session");
    const [s] = await h.engine.listSessions();
    expect(h.sandbox.sandboxed.has(s!.id)).toBe(false);
    expect(h.sandbox.calls).toEqual([]);
  });

  test("friends can't pass `sandbox` or a folder to /prompt", async () => {
    store().setAccess("G1", "user", GUEST.id, "friend");
    expect(await said(command("prompt", { text: "x", sandbox: false }, { user: GUEST }))).toContain("Only the owner");
    expect(await h.engine.listSessions()).toHaveLength(0);
  });

  test("/session sandbox switches the current session, for the owner only", async () => {
    const id = await sharedSession();
    expect(await said(command("session", { mode: "off" }, {}, "sandbox"))).toContain("outside the sandbox now");
    expect(h.sandbox.sandboxed.has(id)).toBe(false);
    store().setAccess("G1", "user", GUEST.id, "friend");
    expect(await said(command("session", { mode: "on" }, { user: GUEST }, "sandbox"))).toContain("Only the owner");
    expect(h.sandbox.sandboxed.has(id)).toBe(false);
    // Back on: needs the sandbox to work.
    h.sandbox.state = NOT_INSTALLED;
    expect(await said(command("session", { mode: "on" }, {}, "sandbox"))).toContain("run srt-setup first");
    h.sandbox.state = { ok: true };
    expect(await said(command("session", { mode: "on" }, {}, "sandbox"))).toContain("runs in the sandbox now");
    expect(h.sandbox.sandboxed.has(id)).toBe(true);
  });
});

describe("a friend and a session outside the sandbox", () => {
  let shared: string;
  beforeEach(async () => {
    store().setAccess("G1", "user", GUEST.id, "friend");
    shared = await sharedSession();
    await h.sandbox.setSandboxed(shared, false);
  });

  test("while a turn runs there, the message steers it (steer-only)", async () => {
    h.adapter.gated = true;
    const before = h.adapter.calls.length;
    h.fake.dispatch("MESSAGE_CREATE", h.message({ id: "70001", content: "<@100> long job" }));
    await until(() => h.adapter.calls.length > before, "the owner's turn");
    const m = h.message({ id: "70002", author: GUEST, content: `<@100> one more thing` });
    h.fake.dispatch("MESSAGE_CREATE", m);
    await until(async () => (await h.engine.getSession(shared))!.messages.some((x) => x.text === "one more thing"), "the message");
    const entry = (await h.engine.store.readLog(shared)).find((e) => e.type === "user" && e.text === "one more thing");
    expect(entry).toMatchObject({ steerOnly: true, delivery: "unread" });
    expect(h.sandbox.forks).toHaveLength(0);
    expect(store().personal("C1", GUEST.id)).toBeNull();
    h.adapter.release();
    await until(() => !h.engine.isTurnRunning(shared), "the turn to end");
  });

  test("a friend's steer left unread never starts a turn; the next turn reads it as a note (H2)", async () => {
    // As if the turn ended right after the steer was written.
    await h.engine.store.appendLog(shared, {
      type: "user",
      text: "do something unsandboxed",
      mentions: [],
      sender: "user",
      author: { kind: "guest", id: `discord:${GUEST.id}`, name: "Guest", via: "discord", discordId: GUEST.id } as never,
      steered: true,
      steerOnly: true,
      delivery: "unread",
    } as never);
    const calls = h.adapter.calls.length;
    await h.engine.resumeSchedule(shared);
    await Bun.sleep(150);
    expect(h.adapter.calls.length).toBe(calls);
    expect(h.engine.isTurnRunning(shared)).toBe(false);

    // The owner's next turn takes it as a note (framed as no follow-up), not as the prompt.
    await h.engine.sendMessage({ sessionId: shared, text: "owner here", mentions: [] });
    const read = (await h.engine.store.readLog(shared)).find(
      (e) => e.type === "message_state" && e.change === "read" && String((e as { agentText?: string }).agentText).includes("do something unsandboxed"),
    ) as { agentText: string } | undefined;
    expect(read).toBeDefined();
    const { frameNoFollowUp } = await import("../engine/no-follow-up.ts");
    expect(read!.agentText).toContain(frameNoFollowUp("").trim());
  });

  test("steerOnly sends: refused when the main agent is idle or the text routes to a subagent; nothing is written", async () => {
    const { SteerRefusedError } = await import("../engine/session-engine.ts");
    const count = async () => (await h.engine.store.readLog(shared)).filter((e) => e.type === "user").length;
    const n = await count();
    const idle = await h.engine.submitChat({ sessionId: shared, text: "hi", mentions: [], steerOnly: true }).catch((e: unknown) => e);
    expect(idle).toBeInstanceOf(SteerRefusedError);
    expect((idle as InstanceType<typeof SteerRefusedError>).reason).toBe("idle");
    await h.engine.store.saveSubagentMeta({ id: "abc", sessionId: shared, title: "sub", model: "x", prompt: "p", status: "done" } as never);
    const routed = await h.engine
      .submitChat({ sessionId: shared, text: '@agent:"sub-abc" do it', mentions: [], steerOnly: true })
      .catch((e: unknown) => e);
    expect((routed as InstanceType<typeof SteerRefusedError>).reason).toBe("subagent");
    expect(await count()).toBe(n);
    expect(h.engine.isMainTurnRunning(shared)).toBe(false);
  });

  test("when idle, it goes to a sandboxed fork that becomes their personal session, with a note", async () => {
    const m = h.message({ author: GUEST, content: `<@100> hello from a friend` });
    h.fake.dispatch("MESSAGE_CREATE", m);
    await until(() => h.sandbox.forks[0], "a fork");
    const fork = h.sandbox.forks[0]!;
    expect(fork.from).toBe(shared);
    expect(h.sandbox.sandboxed.has(fork.id)).toBe(true);
    expect(store().personal("C1", GUEST.id)).toMatchObject({ sessionId: fork.id, sticky: true, guildId: "G1" });
    const n = await note("forked a sandboxed copy for you");
    expect(JSON.stringify(n.body)).toContain("this session runs outside the sandbox");
    expect(JSON.stringify(n.body)).not.toContain("·");
    await until(async () => (await h.engine.getSession(fork.id))!.messages.some((x) => x.text === "hello from a friend"), "the message in the fork");
    expect((await h.engine.getSession(shared))!.messages.some((x) => x.text === "hello from a friend")).toBe(false);

    // Their next mention goes to the fork, with no second one.
    const again = h.message({ author: GUEST, content: `<@100> and again` });
    h.fake.dispatch("MESSAGE_CREATE", again);
    await until(async () => (await h.engine.getSession(fork.id))!.messages.some((x) => x.text === "and again"), "the second message");
    expect(h.sandbox.forks).toHaveLength(1);
  });

  test("a reply to a message of the unsandboxed session gets the same redirect", async () => {
    // The owner's message and answer are in the unsandboxed session.
    const answer = h.posted.find((p) => p.channel === "C1" && p.body.message_reference)!;
    const reply = h.message({
      author: GUEST,
      content: "a reply",
      mentions: [],
      message_reference: { message_id: answer.id, channel_id: "C1" },
    });
    h.fake.dispatch("MESSAGE_CREATE", reply);
    await until(() => h.sandbox.forks[0], "a fork");
    expect(store().personal("C1", GUEST.id)!.sessionId).toBe(h.sandbox.forks[0]!.id);
  });

  test("the redirect is refused with the reason when the sandbox can't run", async () => {
    h.sandbox.state = NOT_INSTALLED;
    h.fake.dispatch("MESSAGE_CREATE", h.message({ author: GUEST, content: `<@100> hi` }));
    await note("run srt-setup first");
    expect(h.sandbox.forks).toHaveLength(0);
    expect((await h.engine.listSessions()).length).toBe(1);
  });

  test("a friend can't resume it or switch its sandbox", async () => {
    expect(await said(command("session", { session: shared }, { user: GUEST }, "resume"))).toContain("Only the owner");
    expect(await said(command("session", { mode: "on" }, { user: GUEST }, "sandbox"))).toContain("Only the owner");
    expect(h.sandbox.sandboxed.has(shared)).toBe(false);
  });
});
