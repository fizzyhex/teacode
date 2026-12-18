import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { RESTPostAPIChannelMessageJSONBody } from "discord-api-types/v10";
import type { StreamChunk } from "../models/types.ts";
import { EARLIER_LABEL, postAnswer } from "../discord/answer.ts";
import type { Outlet } from "../discord/outlet.ts";
import { COLLAPSIBLE, collapsible, componentChars, componentCost, gallery, textDisplay } from "../discord/render/components.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import type { DiscordRest } from "../discord/rest.ts";
import { discordHarness, until, type Harness, type Posted } from "./support/discord-harness.ts";
import { sleep } from "./support/rpc-client.ts";

// A turn's replies before its answer: the first goes out early, on its own and
// @silent, once it's known not to be the answer; the rest go in a collapsed
// Collapsible above the answer.

const tool = (id: string, title: string): StreamChunk => ({ type: "tool_call_done", id, name: "bash", arguments: { command: `echo ${id}`, title } });
/** A step that says `text`, then runs a tool. */
const sayThenTool = (text: string, id: string): StreamChunk[] => [
  { type: "text_delta", delta: text },
  tool(id, `Step ${id}`),
  { type: "done", stopReason: "toolUse" },
];
const say = (text: string): StreamChunk[] => [
  { type: "text_delta", delta: text },
  { type: "done", stopReason: "stop" },
];

const json = (p: Posted) => JSON.stringify(p.body);
const isFolded = (c: { type: number }) => c.type === COLLAPSIBLE;

describe("Collapsible", () => {
  test("type 24, one collapsed item with the label; it and what it holds count toward the limits", () => {
    const c = collapsible(EARLIER_LABEL, [textDisplay("abc"), gallery([{ url: "attachment://a.png" }, { url: "attachment://b.png" }])]) as any;
    expect(c).toEqual({
      type: 24,
      items: [{ label: "Earlier in this turn", components: [{ type: 10, content: "abc" }, { type: 12, items: [{ media: { url: "attachment://a.png" } }, { media: { url: "attachment://b.png" } }] }] }],
    });
    expect(c.items[0].expanded).toBeUndefined();
    // Itself, the text display, the gallery and its two items.
    expect(componentCost(c)).toBe(5);
    expect(componentChars(c)).toBe(3);
  });
});

describe("postAnswer with earlier replies", () => {
  /** An outlet that keeps what's sent. */
  const outlet = (room = Infinity) => {
    const sent: { body: RESTPostAPIChannelMessageJSONBody; files: readonly { name: string }[] }[] = [];
    const out: Outlet = {
      send: async (body, files = []) => (sent.push({ body, files }), String(sent.length)),
      edit: async () => undefined,
      remove: async () => undefined,
      typing: async () => undefined,
      channelOf: () => "C1",
      room: () => room - sent.length,
      asideRoom: () => true,
      oneMessage: false,
      botPresent: true,
    };
    return { out, sent };
  };
  const base = {
    rest: {} as DiscordRest,
    target: { channelId: "C1", replyTo: "T1" },
    turn: { sessionId: "s", turnId: "t", durationMs: 1, toolCalls: 0 },
    denyRoots: [],
    log: () => {},
  };

  test("short enough: the Collapsible tops the answer's one message, which replies and pings", async () => {
    const { out, sent } = outlet();
    await postAnswer({ ...base, out, markdown: "The answer.", earlier: "First.\n\nSecond." });
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body as any;
    expect(body.flags).toBe(IS_COMPONENTS_V2);
    expect(body.components[0]).toEqual({ type: 24, items: [{ label: EARLIER_LABEL, components: [{ type: 10, content: "First.\n\nSecond." }] }] });
    expect(body.components[1]).toEqual({ type: 10, content: "The answer." });
    expect(body.message_reference).toEqual({ message_id: "T1", fail_if_not_exists: false });
    expect(body.allowed_mentions.replied_user).toBe(true);
  });

  test("too much for one message: the Collapsible goes on its own, @silent, just before the answer", async () => {
    const { out, sent } = outlet();
    await postAnswer({ ...base, out, markdown: "a".repeat(3000), earlier: "b".repeat(3000) });
    expect(sent).toHaveLength(2);
    const [folded, answer] = sent.map((s) => s.body as any);
    expect(folded.flags).toBe(IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS);
    expect(folded.components).toHaveLength(1);
    expect(isFolded(folded.components[0])).toBe(true);
    expect(folded.message_reference).toBeUndefined();
    expect(answer.flags).toBe(IS_COMPONENTS_V2);
    expect(answer.components).toEqual([{ type: 10, content: "a".repeat(3000) }]);
    expect(answer.message_reference).toEqual({ message_id: "T1", fail_if_not_exists: false });
    expect(answer.allowed_mentions.replied_user).toBe(true);
  });

  test("earlier replies past one message: the rest is in earlier.md, at the end of the Collapsible", async () => {
    const { out, sent } = outlet();
    const long = Array.from({ length: 12 }, (_, i) => `${i} ${"x".repeat(500)}`).join("\n\n");
    await postAnswer({ ...base, out, markdown: "The answer.", earlier: long });
    const folded = (sent[0]!.body as any).components[0];
    const inside = folded.items[0].components;
    expect(inside.at(-1)).toEqual({ type: 13, file: { url: "attachment://earlier.md" } });
    expect(JSON.stringify(inside)).toContain("-# Continued in earlier.md");
    expect(sent[0]!.files.map((f) => f.name)).toEqual(["earlier.md"]);
  });

  test("where messages are counted, the answer gives one up for the Collapsible's; with one left, it's left out", async () => {
    const big = Array.from({ length: 8 }, (_, i) => `${i} ${"y".repeat(1500)}`).join("\n\n");
    const two = outlet(2);
    await postAnswer({ ...base, out: two.out, markdown: big, earlier: "z".repeat(3000) });
    expect(two.sent).toHaveLength(2);
    expect(isFolded((two.sent[0]!.body as any).components[0])).toBe(true);
    expect(two.sent[1]!.files.map((f) => f.name)).toContain("response.md");
    const one = outlet(1);
    await postAnswer({ ...base, out: one.out, markdown: "y".repeat(3000), earlier: "z".repeat(3000) });
    expect(one.sent).toHaveLength(1);
    expect(JSON.stringify(one.sent[0]!.body)).not.toContain('"type":24');
  });
});

describe("a turn's earlier replies on Discord", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await discordHarness();
  });
  afterEach(async () => {
    h.adapter.release();
    await h.close();
  });
  const configured = (extra: Record<string, unknown> = {}) => h.configured({ liveEditGapMs: 30, ...extra });

  test("the first reply goes out once a tool follows it: @silent, a reply without a ping; the next waits for the Collapsible above the answer", async () => {
    await configured();
    h.adapter.plan = (i) =>
      i === 0
        ? sayThenTool("Let me downscale these first.", "c1")
        : i === 1
          ? sayThenTool("Now the captions.", "c2")
          : say("Here you go:\n\n- one\n- two");
    const m = h.message();
    h.fake.dispatch("MESSAGE_CREATE", m);
    const answer = await until(() => h.posted.find((p) => json(p).includes("Here you go")), "the answer");
    await h.server.discord.idle();
    const live = h.posted.find((p) => p.body.content === "Let me downscale these first.")!;
    expect(live).toBeDefined();
    expect(live.body.flags).toBe(SUPPRESS_NOTIFICATIONS);
    expect(live.body.message_reference).toEqual({ message_id: m.id, fail_if_not_exists: false });
    expect(live.body.allowed_mentions).toEqual({ parse: [], replied_user: false });
    expect(h.posted.indexOf(live)).toBeLessThan(h.posted.indexOf(answer));
    // An answer message of the turn: replies to it and Share find it.
    expect(h.server.discord.store!.message(live.id)).toMatchObject({ role: "answer" });

    // The answer: the Collapsible (just the second reply), then the answer; it pings.
    expect(answer.body.flags).toBe(IS_COMPONENTS_V2);
    const [folded, ...rest] = answer.body.components;
    expect(folded).toEqual({ type: 24, items: [{ label: EARLIER_LABEL, components: [{ type: 10, content: "Now the captions." }] }] });
    expect(JSON.stringify(rest)).toContain("Here you go");
    expect(json(answer)).not.toContain("Let me downscale");
    expect(answer.body.allowed_mentions.replied_user).toBe(true);
    // Never repeated.
    expect(h.posted.filter((p) => json(p).includes("Let me downscale"))).toHaveLength(1);
    // Share copies the answer only.
    const ids = h.server.discord.store!.answerSections((await h.engine.listSessions())[0]!.id, h.server.discord.store!.message(answer.id)!.turnId!);
    expect(ids).toHaveLength(1);
  });

  test("a reply with no tool or reply after it is the answer, posted at the end as before", async () => {
    await configured();
    h.adapter.plan = (i) => (i === 0 ? [tool("c1", "Look"), { type: "done", stopReason: "toolUse" }] : say("Found it.\n\n- a\n- b"));
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const answer = await until(() => h.posted.find((p) => json(p).includes("Found it.")), "the answer");
    await h.server.discord.idle();
    expect(h.posted).toHaveLength(1);
    expect(answer.body.flags).toBeUndefined();
    expect(json(answer)).not.toContain('"type":24');
  });

  test("a short answer still goes line by line, the Collapsible with its first line", async () => {
    await configured();
    h.adapter.plan = (i) =>
      i === 0 ? sayThenTool("Checking.", "c1") : i === 1 ? sayThenTool("Still checking.", "c2") : say("Done.\nAll good.");
    const m = h.message();
    h.fake.dispatch("MESSAGE_CREATE", m);
    const last = await until(() => h.posted.find((p) => json(p).includes("All good.")), "the last line");
    await h.server.discord.idle();
    const firstLine = h.posted.find((p) => json(p).includes("Done."))!;
    expect(firstLine.body.flags).toBe(IS_COMPONENTS_V2);
    expect(firstLine.body.components[0]).toEqual({ type: 24, items: [{ label: EARLIER_LABEL, components: [{ type: 10, content: "Still checking." }] }] });
    expect(firstLine.body.components[1]).toEqual({ type: 10, content: "Done." });
    expect(firstLine.body.message_reference).toEqual({ message_id: m.id, fail_if_not_exists: false });
    expect(last.body.content).toBe("All good.");
    expect(h.posted.map((p) => p.body.content).filter(Boolean)).toEqual(["Checking.", "All good."]);
  });

  test("the early reply follows its section; with nothing left, the answer has no Collapsible", async () => {
    await configured();
    h.adapter.plan = (i) => {
      if (i === 0) {
        h.adapter.gated = true;
        return sayThenTool("Working on it.", "c1");
      }
      return say("Finished:\n\n- x");
    };
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const live = await until(() => h.posted.find((p) => p.body.content === "Working on it."), "the early reply");
    const [session] = await h.engine.listSessions();
    const [section] = await h.engine.store.listSections(session!.id);
    await Bun.write(section!.path, "Working on it, with **more**.");
    const edit = await until(() => h.edits.get(live.id)?.at(-1), "the edit");
    expect(edit.content).toBe("Working on it, with **more**.");
    h.adapter.release();
    const answer = await until(() => h.posted.find((p) => json(p).includes("Finished")), "the answer");
    await h.server.discord.idle();
    expect(json(answer)).not.toContain('"type":24');
    expect(json(answer)).not.toContain("Working on it");
  });

  test("an early reply nothing came after: it was the answer; it takes the Details button and isn't posted again", async () => {
    await configured();
    h.adapter.plan = (i) => (i === 0 ? sayThenTool("All set, nothing more to do.", "c1") : [{ type: "done", stopReason: "stop" }]);
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const live = await until(() => h.posted.find((p) => p.body.content === "All set, nothing more to do."), "the early reply");
    const edit = await until(() => h.edits.get(live.id)?.find((e) => JSON.stringify(e).includes("tc:d:")), "Details on it");
    expect(edit.content).toBe("All set, nothing more to do.");
    await h.server.discord.idle();
    expect(h.posted).toHaveLength(1);
  });

  test("a turn stopped after the early reply: it stays", async () => {
    await configured();
    h.adapter.plan = (i) => {
      if (i === 0) {
        h.adapter.gated = true;
        return sayThenTool("Starting the render.", "c1");
      }
      return say("never");
    };
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const live = await until(() => h.posted.find((p) => p.body.content === "Starting the render."), "the early reply");
    const [session] = await h.engine.listSessions();
    await h.engine.stopAllTurns(session!.id);
    await sleep(200);
    await h.server.discord.idle();
    expect(h.deleted).not.toContain(live.id);
    expect(h.posted.filter((p) => json(p).includes("Starting the render."))).toHaveLength(1);
  });

  test("a progress line already up moves under the early reply, and still comes down at the end", async () => {
    await configured({ progressAfterMs: 100, progressEditGapMs: 50 });
    h.adapter.plan = (i) => {
      if (i === 0) {
        h.adapter.gated = true;
        return [tool("c1", "Fetch the pages"), { type: "done", stopReason: "toolUse" }];
      }
      if (i === 1) {
        h.adapter.gated = true;
        return sayThenTool("Got them; now resizing.", "c2");
      }
      return say("Done:\n\n- six pages");
    };
    const isLine = (p: Posted) => (p.body.flags & SUPPRESS_NOTIFICATIONS) !== 0 && /tc:d:/.test(json(p)) && !p.body.content?.startsWith("Got them");
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    const first = await until(() => h.posted.find(isLine), "the progress line");
    h.adapter.release();
    const live = await until(() => h.posted.find((p) => p.body.content === "Got them; now resizing."), "the early reply");
    const second = await until(() => h.posted.find((p) => isLine(p) && p !== first), "the progress line again");
    expect(h.posted.indexOf(second)).toBeGreaterThan(h.posted.indexOf(live));
    await until(() => h.deleted.includes(first.id), "the old line down");
    h.adapter.release();
    await until(() => h.posted.find((p) => json(p).includes("six pages")), "the answer");
    await h.server.discord.idle();
    expect(h.deleted).toContain(second.id);
    expect(h.deleted).not.toContain(live.id);
  });
});

