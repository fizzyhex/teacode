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

// A turn's replies before its answer go in a collapsed Collapsible above it.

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

