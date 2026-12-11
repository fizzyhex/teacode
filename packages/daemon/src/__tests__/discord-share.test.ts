import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { IS_COMPONENTS_V2 } from "../discord/render/markdown-v2.ts";
import { discordHarness, EPHEMERAL, GUEST, OWNER, STRANGER, text, until, type Harness } from "./support/discord-harness.ts";
import { sleep } from "./support/rpc-client.ts";

// Share → /paste (P3b): copy a teacode answer, paste it elsewhere, in full or
// as a preview with View Response.

let h: Harness;
let clock: number;
beforeEach(async () => {
  h = await discordHarness();
  clock = Date.now();
});
afterEach(async () => {
  await h.close();
});

const json = (x: unknown) => JSON.stringify(x);
const customIds = (x: unknown): string[] => [...json(x).matchAll(/"custom_id":"([^"]+)"/g)].map((m) => m[1]!);

/** A mention and its answer; returns the answer's first message id. */
async function answered(markdown: string): Promise<string> {
  h.adapter.plan = () => text(markdown);
  const before = h.posted.length;
  const m = h.message();
  h.fake.dispatch("MESSAGE_CREATE", m);
  const first = await until(() => h.posted.slice(before).find((p) => p.body.message_reference?.message_id === m.id), "answer");
  await h.server.discord.idle();
  return first.id;
}

const share = (messageId: string, user: { id: string } = OWNER, over: Record<string, any> = {}) =>
  h.interaction(2, { id: "cmd", name: "Share", type: 3, target_id: messageId, resolved: { messages: {} } }, { user, ...over });
const paste = (comment?: string, over: Record<string, any> = {}) =>
  h.interaction(2, { id: "cmd", name: "paste", type: 1, options: comment ? [{ name: "comment", type: 3, value: comment }] : [] }, over);

const longAnswer = (paragraphs: number) =>
  Array.from({ length: paragraphs }, (_, i) => `Paragraph ${i + 1}. ${"All work and no play makes a long answer. ".repeat(30)}`).join("\n\n");

describe("Share", () => {
  test("copies an answer; anything else is refused", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered("Short and sweet.");
    // Anyone who sees it may Share it, access or not.
    const ack = await h.callback(share(answerId, STRANGER));
    expect(ack.data).toMatchObject({ content: "-# Copied · use /paste", flags: EPHEMERAL });
    expect(h.server.discord.store!.clipboard(STRANGER.id)).toMatchObject({ messageId: answerId });

    const trigger = h.posted.find((p) => p.id === answerId)!.body.message_reference.message_id as string;
    expect((await h.callback(share(trigger))).data.content).toBe("-# Only teacode's answers can be shared");
    expect((await h.callback(share("424242"))).data.content).toBe("-# Only teacode's answers can be shared");
  });
});

describe("/paste", () => {
  test("a short answer is pasted whole, re-rendered from its sections, with who shared it; replies to it start nothing", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered("Short and **sweet**.");
    await h.callback(share(answerId));
    const id = paste("look at this", { channel: { id: "C2", type: 0 } });
    const cb = await h.callback(id);
    expect(cb.type).toBe(4);
    expect(cb.data.flags).toBe(IS_COMPONENTS_V2);
    expect(cb.data.components).toEqual([
      { type: 10, content: `-# shared by <@${OWNER.id}>` },
      { type: 10, content: "look at this" },
      { type: 10, content: "Short and **sweet**." },
    ]);
    expect(cb.data.allowed_mentions).toEqual({ parse: [] });
    const pasted = h.posted.find((p) => p.body === cb.data)!;
    expect(h.server.discord.store!.message(pasted.id)).toMatchObject({ role: "paste", channelId: "C2" });

    // A reply to the copy (bot pinged, even) starts nothing.
    const [session] = await h.engine.listSessions();
    const before = (await h.engine.getSession(session!.id))!.messages.length;
    h.fake.dispatch("MESSAGE_CREATE", h.message({ channel_id: "C2", content: "and?", message_reference: { message_id: pasted.id, channel_id: "C2" } }));
    await sleep(200);
    expect((await h.engine.getSession(session!.id))!.messages).toHaveLength(before);
    expect(await h.engine.listSessions()).toHaveLength(1);
  });

  test("a long answer: a preview and View Response, which pages just for whoever pressed", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered(longAnswer(4));
    await h.callback(share(answerId));
    const cb = await h.callback(paste());
    const shown = json(cb.data.components);
    expect(shown).toContain("Paragraph 1.");
    expect(shown).not.toContain("Paragraph 4.");
    expect(shown).toContain('"label":"View Response"');
    const [view] = customIds(cb.data.components);

    // Anyone who sees the paste may open it: ephemeral, page 1 of 2, with ◀ ▶.
    const page1 = await h.callback(h.press(view!, GUEST));
    expect(page1.type).toBe(4);
    expect(page1.data.flags).toBe(IS_COMPONENTS_V2 | EPHEMERAL);
    expect(json(page1.data.components)).toContain("Paragraph 1.");
    expect(json(page1.data.components)).toContain('"emoji":{"name":"▶️"}');
    const [prev, next] = customIds(page1.data.components);
    expect(json(page1.data.components)).toMatch(/"disabled":true/);
    expect(prev).not.toBe(next);

    // Inside the pager the buttons turn its page.
    const page2 = await h.callback(h.press(next!, GUEST, { message: { id: "eph", flags: EPHEMERAL } }));
    expect(page2.type).toBe(7);
    expect(json(page2.data.components)).toContain("Paragraph 4.");
    expect(json(page2.data.components)).not.toContain("Paragraph 1.");
  });

  test("past 3 pages View Response sends response.md", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered(longAnswer(16));
    await h.callback(share(answerId));
    const cb = await h.callback(paste());
    const [view] = customIds(cb.data.components);
    const full = await h.callback(h.press(view!, OWNER));
    expect(full.type).toBe(4);
    expect(full.data.flags & EPHEMERAL).toBe(EPHEMERAL);
    expect(full.data.attachments).toEqual([{ id: 0, filename: "response.md" }]);
    expect(full.files).toHaveLength(1);
  });

  test("the clipboard expires after a day; nothing copied, nothing pasted", async () => {
    await h.configured({ now: () => clock });
    expect((await h.callback(paste())).data.content).toBe("-# Nothing to paste · Share one of teacode's answers first");
    const answerId = await answered("Short.");
    await h.callback(share(answerId));
    clock += 25 * 60 * 60_000;
    expect((await h.callback(paste())).data.content).toBe("-# Nothing to paste · Share one of teacode's answers first");
    expect(h.server.discord.store!.clipboard(OWNER.id)).toBeNull();
  });

  test("works where only the user installed the app; made private there, it says so", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered("Short.");
    await h.callback(share(answerId));
    const elsewhere = { absent: true, guild: "G9", channel: { id: "C9", type: 0 } };
    const cb = await h.callback(paste(undefined, elsewhere));
    expect(cb.type).toBe(4);
    expect(json(cb.data.components)).toContain("Short.");
    expect(h.fake.callsTo("POST", "/channels/C9/messages")).toHaveLength(0);

    // External apps not allowed: Discord makes the response ephemeral.
    const id = paste(undefined, { ...elsewhere, forceEphemeral: true });
    await h.callback(id);
    const note = await until(() => h.followups.get(`tok-${id}`)?.[0], "note");
    expect(note.content).toBe("-# Only you can see this paste · this server doesn't let apps post here");
  });
});

describe("pictures", () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const MERMAID = ["```mermaid", "flowchart LR", "  A --> B", "```"].join("\n");
  /** Picture urls: gallery items and thumbnails. */
  const gallery = (components: any[]): string[] =>
    components.flatMap((c) => (c.type === 12 ? c.items.map((i: any) => i.media.url) : c.type === 9 && c.accessory.type === 11 ? [c.accessory.media.url] : []));

  test("/paste uploads the answer's local pictures and its mermaid, rasterized, as answers do", async () => {
    await h.configured({ now: () => clock });
    const pic = join(h.root, "chart.png");
    writeFileSync(pic, PNG);
    const answerId = await answered(["Here it is.", `![chart](${pic.replaceAll("\\", "/")})`, MERMAID].join("\n\n"));
    // The answer itself: both went up (mermaid as WebP, no longer as code).
    const answer = h.posted.find((p) => p.id === answerId)!;
    expect(gallery(answer.body.components)).toEqual(expect.arrayContaining(["attachment://chart.png", expect.stringMatching(/^attachment:\/\/.+\.webp$/)]));
    expect(answer.body.attachments).toHaveLength(2);

    await h.callback(share(answerId));
    const cb = await h.callback(paste());
    const urls = gallery(cb.data.components);
    expect(urls).toContain("attachment://chart.png");
    expect(urls.some((u) => u.endsWith(".webp"))).toBe(true);
    expect(json(cb.data.components)).not.toContain("flowchart LR");
    expect(cb.data.attachments.map((a: any) => a.filename).sort()).toEqual(urls.map((u) => u.slice("attachment://".length)).sort());
    expect(cb.files).toHaveLength(2);
  });

  test("View Response pages carry their own pictures", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered([longAnswer(4), MERMAID].join("\n\n"));
    await h.callback(share(answerId));
    const cb = await h.callback(paste());
    const [view] = customIds(cb.data.components);
    const page1 = await h.callback(h.press(view!, OWNER));
    const [, next] = customIds(page1.data.components);
    const page2 = await h.callback(h.press(next!, OWNER, { message: { id: "eph", flags: EPHEMERAL } }));
    const urls = [...gallery(page1.data.components), ...gallery(page2.data.components)];
    expect(urls.some((u) => u.endsWith(".webp"))).toBe(true);
    const withPicture = gallery(page1.data.components).length ? page1 : page2;
    expect(withPicture.files).toHaveLength(1);
    expect(withPicture.data.attachments).toHaveLength(1);
  });
});
