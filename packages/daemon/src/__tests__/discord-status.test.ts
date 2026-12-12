import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { GRANT_OPTIONS } from "../discord/proxy/grants.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { Presence } from "../discord/presence.ts";
import type { DiscordRest } from "../discord/rest.ts";
import { discordHarness, EPHEMERAL, fakeEmoji, GUEST, OWNER, STRANGER, until, type Harness } from "./support/discord-harness.ts";
import { sleep } from "./support/rpc-client.ts";

// Review state in Discord (P3b): approval, ask and background-task cards, their
// cleanup at startup, the reaction's emoji (fallback, synced, thinking/working).

let h: Harness;
beforeEach(async () => {
  h = await discordHarness();
});
afterEach(async () => {
  await h.close();
});

/** A mention in C1 and its answer: the channel's session, bound to C1. */
async function boundSession(): Promise<string> {
  h.fake.dispatch("MESSAGE_CREATE", h.message());
  await until(() => h.posted.find((p) => p.channel === "C1"), "answer");
  const [s] = await h.engine.listSessions();
  return s!.id;
}

const json = (x: unknown) => JSON.stringify(x);
const customIds = (body: Record<string, any>): string[] => [...json(body).matchAll(/"custom_id":"([^"]+)"/g)].map((m) => m[1]!);
const cardIn = (needle: string) => until(() => h.posted.find((p) => json(p.body.components ?? []).includes(needle)), `card with ${needle}`);

describe("approval cards", () => {
  test("a Discord-proxy card pings its respondent; anyone else is refused; it goes once answered", async () => {
    await h.configured();
    const sessionId = await boundSession();
    h.server.discord.store!.setAccess("G1", "user", GUEST.id, "friend");
    const decided = h.engine.registry.permissions.confirm(
      {
        sessionId,
        providerId: "discord",
        title: "Discord: create and change things this turn?",
        kind: "discord:additive",
        command: "Create role “Rosewater” in Catppuccin\n(additive; asked once for this turn)",
        respondent: { id: `discord:${GUEST.id}`, name: "Guest" },
      },
      undefined,
      undefined,
      { options: GRANT_OPTIONS },
    );
    const card = await cardIn("Rosewater");
    // Not silent, and only the respondent is pinged.
    expect(card.body.flags).toBe(IS_COMPONENTS_V2);
    expect(card.body.allowed_mentions).toEqual({ parse: [], users: [GUEST.id] });
    const shown = json(card.body.components);
    expect(shown).toContain(`<@${GUEST.id}>`);
    expect(shown).toContain("**Discord: create and change things this turn?**");
    expect(shown).toContain("-# additive; asked once for this turn");
    const ids = customIds(card.body);
    expect(ids).toHaveLength(2);
    // Icons on the buttons (unicode until synced), and the title isn't repeated there.
    expect(shown).toContain('"label":"Allow for this turn"');
    expect(shown).toContain('"emoji":{"name":"✅"}');
    expect(shown).toContain('"emoji":{"name":"✖️"}');
    expect(h.server.discord.store!.message(card.id)).toMatchObject({ role: "status", ref: expect.stringMatching(/^perm:/) });

    const refused = await h.callback(h.press(ids[0]!, STRANGER));
    expect(refused.data).toMatchObject({ flags: EPHEMERAL, content: "-# Only Guest or the owner can answer this." });

    const ack = await h.callback(h.press(ids[0]!, GUEST));
    expect(ack.type).toBe(6);
    expect((await decided).allowed).toBe(true);
    await until(() => h.deleted.includes(card.id), "card deleted");
    expect(h.server.discord.store!.message(card.id)).toBeNull();
  });

  test("another card pings the owner when they're in the server; a friend may answer it, a stranger may not", async () => {
    await h.configured();
    const sessionId = await boundSession();
    h.server.discord.store!.setAccess("G1", "user", GUEST.id, "friend");
    const decided = h.engine.registry.permissions.confirm({ sessionId, providerId: "mock", title: "Run a command", kind: "execute", command: "rm -rf build" }, undefined);
    const card = await cardIn("rm -rf build");
    expect(card.body.allowed_mentions).toEqual({ parse: [], users: [OWNER.id] });
    expect(json(card.body.components)).toContain("```sh\\nrm -rf build\\n```");
    const ids = customIds(card.body);
    const refused = await h.callback(h.press(ids[0]!, STRANGER));
    expect(refused.data.flags).toBe(EPHEMERAL);
    expect(refused.data.content).toBe("-# Only a friend in this session or the owner can answer this.");
    // A friend can grant or deny whatever: the deny option.
    const options = h.engine.registry.permissions.pending(sessionId)[0]!.options;
    const deny = ids[options.findIndex((o) => o.kind === "reject_once")]!;
    expect((await h.callback(h.press(deny, GUEST))).type).toBe(6);
    expect((await decided).allowed).toBe(false);
    await until(() => h.deleted.includes(card.id), "card deleted");
  });

  test("the owner not in the server: the card is silent", async () => {
    h.fake.route("GET", "/guilds/:g/members/:u", () => Response.json({ message: "Unknown Member", code: 10007 }, { status: 404 }));
    await h.configured();
    const sessionId = await boundSession();
    void h.engine.registry.permissions.confirm({ sessionId, providerId: "mock", title: "Edit a file", kind: "edit", path: "src/a.ts" }, undefined);
    const card = await cardIn("src/a.ts");
    expect(card.body.flags).toBe(IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS);
    expect(card.body.allowed_mentions).toEqual({ parse: [] });
    h.engine.registry.permissions.cancelSession(sessionId);
    await until(() => h.deleted.includes(card.id), "cancelled card deleted");
  });
});

describe("ask cards", () => {
  const color = [{ question: "Which color?", header: "Color", options: [{ label: "Red", description: "" }, { label: "Blue", description: "" }], multiSelect: false }];

  test("a button answers it the way ask.answer does; the card goes", async () => {
    await h.configured();
    const sessionId = await boundSession();
    const ask = await h.engine.asks.create({ sessionId, questions: color });
    const card = await cardIn("Which color?");
    expect(json(card.body.components)).toContain("**Color**: Which color?");
    const ids = customIds(card.body);
    expect(ids).toHaveLength(3); // Red, Blue, Other…
    expect(json(card.body.components)).toContain('"label":"Other…"');
    // Someone with no access to the session can't.
    expect((await h.callback(h.press(ids[1]!, STRANGER))).data.content).toBe("-# You don't have access to this session.");
    expect((await h.callback(h.press(ids[1]!, OWNER))).type).toBe(6);
    const answered = await until(async () => {
      const a = await h.engine.asks.get(sessionId, ask.id);
      return a?.status === "answered" ? a : null;
    }, "answered");
    expect(answered.answers).toEqual({ "Which color?": ["Blue"] });
    expect(answered.resolvedBy).toBe("Owner Person");
    await until(() => h.deleted.includes(card.id), "card deleted");
  });

  test("Other opens a form; several questions fill in one by one; a multi-select is a select", async () => {
    await h.configured();
    const sessionId = await boundSession();
    const ask = await h.engine.asks.create({
      sessionId,
      questions: [
        ...color,
        { question: "Which sizes?", header: "Sizes", options: [{ label: "S", description: "small" }, { label: "M", description: "" }], multiSelect: true },
      ],
    });
    const card = await cardIn("Which sizes?");
    const ids = customIds(card.body);
    const other = ids.find((id) => id.endsWith(":0:o"))!;
    const select = ids.find((id) => id.endsWith(":1:s"))!;
    expect(json(card.body.components)).toContain('"type":3');

    const form = await h.callback(h.press(other, OWNER));
    expect(form.type).toBe(9);
    const submit = h.interaction(5, {
      custom_id: form.data.custom_id,
      components: [{ type: 18, component: { type: 4, custom_id: "other", value: "Teal" } }],
    }, { message: { id: card.id, flags: 0 } });
    const updated = await h.callback(submit);
    // One of two answered: the card shows it and keeps the other's select.
    expect(updated.type).toBe(7);
    expect(json(updated.data.components)).toContain("-# Teal");

    expect((await h.callback(h.press(select, OWNER, { values: ["S", "M"] }))).type).toBe(6);
    const answered = await until(async () => {
      const a = await h.engine.asks.get(sessionId, ask.id);
      return a?.status === "answered" ? a : null;
    }, "answered");
    expect(answered.answers).toEqual({ "Which color?": ["Teal"], "Which sizes?": ["S", "M"] });
    await until(() => h.deleted.includes(card.id), "card deleted");
  });

  test("a dismissed ask's card goes", async () => {
    await h.configured();
    const sessionId = await boundSession();
    const ask = await h.engine.asks.create({ sessionId, questions: color });
    const card = await cardIn("Which color?");
    await h.engine.asks.dismiss({ sessionId, askId: ask.id });
    await until(() => h.deleted.includes(card.id), "card deleted");
  });
});

describe("the background-task widget", () => {
  test("one widget lists what runs, edits as it changes (throttled), stops for friends and the owner, goes when empty", async () => {
    await h.configured({ statusThrottleMs: 150 });
    const sessionId = await boundSession();
    h.server.discord.store!.setAccess("G1", "user", GUEST.id, "friend");
    // Awaited at the end: a stopped shell still writes its log, which must land before the temp dir goes.
    const runs: Promise<unknown>[] = [];
    const run = (title: string) =>
      void runs.push(
        h.engine.shells.runShell({ sessionId, command: `sleep 30 # ${title}`, background: true, title, cwd: h.root }).catch(() => {}),
      );
    run("one");
    const widget = await cardIn("sleep 30 # one");
    expect(widget.body.flags).toBe(IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS);
    expect(json(widget.body.components)).not.toContain("Stop background");
    expect(json(widget.body.components)).toContain('"emoji":{"name":"⏹️"}');
    const posted = Date.now();
    run("two");
    const edit = await until(() => h.edits.get(widget.id)?.[0], "widget edited");
    expect(Date.now() - posted).toBeGreaterThanOrEqual(100);
    expect(json(edit.components)).toContain("sleep 30 # two");
    // Still one widget.
    expect(h.posted.filter((p) => json(p.body.components ?? []).includes("sleep 30"))).toHaveLength(1);

    const stops = customIds(edit);
    expect(stops).toHaveLength(2);
    expect((await h.callback(h.press(stops[0]!, STRANGER))).data.content).toBe("-# You don't have access to this session.");
    expect((await h.callback(h.press(stops[0]!, GUEST))).type).toBe(6);
    expect((await h.callback(h.press(stops[1]!, OWNER))).type).toBe(6);
    await until(() => h.deleted.includes(widget.id), "widget deleted", 15_000);
    await Promise.allSettled(runs);
    await sleep(300);
  }, 30_000);
});

describe("startup", () => {
  test("cards whose request, ask or widget is gone are deleted; other notes stay", async () => {
    await h.configured();
    const store = h.server.discord.store!;
    const row = (messageId: string, ref: string | null) =>
      store.recordMessage({ messageId, channelId: "C1", sessionId: "s1", role: "status", turnId: null, userId: null, ref });
    row("90001", "perm:gone");
    row("90002", "ask:nope");
    row("90003", "bg");
    row("90004", null); // an error note
    h.fake.dispatch("GUILD_CREATE", { id: "G1" });
    const identified = h.fake.waitForIdentify();
    await h.server.discord.configure("bot-token");
    await identified;
    await until(() => ["90001", "90002", "90003"].every((id) => h.deleted.includes(id)), "stale cards deleted");
    expect(h.deleted).not.toContain("90004");
    expect(h.server.discord.store!.message("90001")).toBeNull();
    expect(h.server.discord.store!.message("90004")).not.toBeNull();
  });
});

describe("the reaction's emoji", () => {
  test("tea until the emoji are synced, then the animated one, by name:id", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const remote: { id: string; name: string }[] = [];
    h.fake.route("GET", "/applications/555/emojis", () => ({ items: remote }));
    h.fake.route("POST", "/applications/555/emojis", (c) => {
      const e = { id: String(8000 + remote.length), name: (c.body as { name: string }).name };
      remote.push(e);
      return e;
    });
    await h.configured({
      emojiBuild: async () => {
        await gate;
        return fakeEmoji(["ui:working", "ui:thinking", "ui:warning"]);
      },
    });
    const reacted = (id: string) =>
      h.fake.callsTo("PUT", `/channels/:c/messages/${id}/reactions/:e/@me`).map((c) => decodeURIComponent(c.path.split("/")[6]!));
    h.adapter.gated = true;
    const first = h.message();
    h.fake.dispatch("MESSAGE_CREATE", first);
    await until(() => reacted(first.id).length > 0, "reaction");
    expect(reacted(first.id)).toEqual(["🍵"]);
    h.adapter.release();
    await until(() => h.posted.length > 0, "answer");

    release();
    await until(() => remote.length === 3, "emoji uploaded");
    await sleep(50);
    const working = remote.find((e) => e.name === "tc_working")!;
    h.adapter.gated = true;
    const second = h.message();
    h.fake.dispatch("MESSAGE_CREATE", second);
    await until(() => reacted(second.id).length > 0, "second reaction");
    expect(reacted(second.id)).toEqual([`tc_working:${working.id}`]);
    h.adapter.release();
  });
});

describe("thinking and working", () => {
  function recorder() {
    const calls: string[] = [];
    const rest = {
      react: async (_c: string, _m: string, e: string) => void calls.push(`+${e}`),
      unreact: async (_c: string, _m: string, e: string) => void calls.push(`-${e}`),
      typing: async () => undefined,
    } as unknown as DiscordRest;
    return { calls, rest };
  }
  const trigger = { channelId: "C1", messageId: "M1", userId: "1" };

  test("flips after the dwell; quick flips in between coalesce", async () => {
    const { calls, rest } = recorder();
    const emoji = { working: "tc_working:1", thinking: "tc_thinking:2", warning: "tc_warning:3" };
    const p = new Presence(rest, { dwellMs: 120, typingRenewMs: 60_000, reaction: (k) => emoji[k] });
    p.start("s", trigger);
    expect(calls).toEqual(["+tc_working:1"]);
    p.activity("s", "thinking");
    await sleep(40);
    // Still within the working reaction's dwell.
    expect(calls).toEqual(["+tc_working:1"]);
    await until(() => calls.length === 3, "swapped to thinking");
    expect(calls).toEqual(["+tc_working:1", "-tc_working:1", "+tc_thinking:2"]);
    // working, thinking, working in quick succession: one swap, after the dwell.
    p.activity("s", "working");
    p.activity("s", "thinking");
    p.activity("s", "working");
    await sleep(40);
    expect(calls).toHaveLength(3);
    await until(() => calls.length === 5, "swapped to working");
    expect(calls.slice(3)).toEqual(["-tc_thinking:2", "+tc_working:1"]);
    // Back to thinking, then it flips back to working before the dwell is up: nothing changes.
    p.activity("s", "thinking");
    p.activity("s", "working");
    await sleep(200);
    expect(calls).toHaveLength(5);
    p.activity("s", "thinking");
    await until(() => calls.length === 7, "thinking again");
    expect(p.finish("s", false)).toHaveLength(1);
    await sleep(10);
    expect(calls.slice(7)).toEqual(["-tc_thinking:2"]);
    p.stopAll();
  });

  test("with the 🍵 fallback for both, nothing is swapped", async () => {
    const { calls, rest } = recorder();
    const p = new Presence(rest, { dwellMs: 20, typingRenewMs: 60_000 });
    p.start("s", trigger);
    p.activity("s", "thinking");
    await sleep(80);
    p.activity("s", "working");
    await sleep(80);
    expect(calls).toEqual(["+🍵"]);
    p.finish("s", false);
    await sleep(10);
    expect(calls).toEqual(["+🍵", "-🍵"]);
  });
});
