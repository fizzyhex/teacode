import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PermissionFlagsBits as P } from "discord-api-types/v10";
import type { StreamChunk } from "../models/types.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { MAX_PASTE_BYTES } from "../discord/commands/share.ts";
import { BOT, discordHarness, EPHEMERAL, GUEST, OWNER, STRANGER, text, until, type Harness } from "./support/discord-harness.ts";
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
const paste = (comment?: string, over: Record<string, any> = {}, style?: "collapsible" | "button") =>
  h.interaction(
    2,
    {
      id: "cmd",
      name: "paste",
      type: 1,
      options: [
        ...(comment ? [{ name: "comment", type: 3, value: comment }] : []),
        ...(style ? [{ name: "style", type: 3, value: style }] : []),
      ],
    },
    over,
  );

const longAnswer = (paragraphs: number) =>
  Array.from({ length: paragraphs }, (_, i) => `Paragraph ${i + 1}. ${"All work and no play makes a long answer. ".repeat(30)}`).join("\n\n");

describe("Share", () => {
  test("copies an answer; anything else is refused", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered("Short and sweet.");
    // Anyone who sees it may Share it, access or not.
    const ack = await h.callback(share(answerId, STRANGER));
    expect(ack.data).toMatchObject({ content: "-# copied! transfer it anywhere with `/paste`.", flags: EPHEMERAL });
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
    // Just text: a standard message.
    expect(cb.data.flags).toBeUndefined();
    expect(cb.data.content).toBe(`-# shared by <@${OWNER.id}>\nlook at this\nShort and **sweet**.`);
    expect(cb.data.components).toEqual([]);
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

  test("style collapsible: who shared it, then the answer in a collapsed section; too long, response.md goes inside", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered("Short and **sweet**.");
    await h.callback(share(answerId));
    const cb = await h.callback(paste("look", {}, "collapsible"));
    expect(cb.data.flags).toBe(IS_COMPONENTS_V2);
    const [shared, comment, section] = cb.data.components;
    expect(shared).toMatchObject({ type: 10, content: `-# shared by <@${OWNER.id}>` });
    expect(comment).toMatchObject({ type: 10, content: "look" });
    expect(section.type).toBe(24);
    expect(section.items[0].label).toBe("Response");
    expect(section.items[0].expanded).toBeUndefined();
    expect(json(section.items[0].components)).toContain("Short and **sweet**.");
    expect(json(section)).not.toContain("response.md");

    const longId = await answered(longAnswer(12));
    await h.callback(share(longId));
    const long = await h.callback(paste(undefined, {}, "collapsible"));
    const box = long.data.components.find((c: any) => c.type === 24);
    expect(json(box)).toContain("Paragraph 1.");
    expect(json(box)).toContain("attachment://response.md");
    expect(json(long.data.components)).not.toContain("View Response");
  });

  test("style button: only who shared it and View Response, even for a short answer", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered("Short and sweet.");
    await h.callback(share(answerId));
    const cb = await h.callback(paste("psst", {}, "button"));
    const shown = json(cb.data.components) + (cb.data.content ?? "");
    expect(shown).toContain(`-# shared by <@${OWNER.id}>`);
    expect(shown).toContain("psst");
    expect(shown).not.toContain("Short and sweet.");
    expect(shown).toContain('"label":"View Response"');
    const [view] = customIds(cb.data.components);
    const opened = await h.callback(h.press(view!, GUEST));
    expect(opened.data.flags).toBe(IS_COMPONENTS_V2 | EPHEMERAL);
    expect(json(opened.data.components)).toContain("Short and sweet.");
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
    expect((await h.callback(paste())).data.content).toBe("-# your clipboard is empty.");
    const answerId = await answered("Short.");
    await h.callback(share(answerId));
    clock += 25 * 60 * 60_000;
    expect((await h.callback(paste())).data.content).toBe("-# your clipboard is empty.");
    expect(h.server.discord.store!.clipboard(OWNER.id)).toBeNull();
  });

  test("works where only the user installed the app; made private there, it says so", async () => {
    await h.configured({ now: () => clock });
    const answerId = await answered("Short.");
    await h.callback(share(answerId));
    const elsewhere = { absent: true, guild: "G9", channel: { id: "C9", type: 0 } };
    const cb = await h.callback(paste(undefined, elsewhere));
    expect(cb.type).toBe(4);
    expect(cb.data.content).toContain("Short.");
    expect(h.fake.callsTo("POST", "/channels/C9/messages")).toHaveLength(0);

    // External apps not allowed: Discord makes the response ephemeral.
    const id = paste(undefined, { ...elsewhere, forceEphemeral: true });
    await h.callback(id);
    const note = await until(() => h.followups.get(`tok-${id}`)?.[0], "note");
    expect(note.content).toBe("-# only you can see this paste. this server doesn't let apps post here.");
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

describe("a turn's own files", () => {
  const VIDEO = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 1, 2, 3, 4]);
  /** Messages the fake Discord holds (with their attachments), and the bytes its CDN serves. */
  let held: Map<string, Record<string, any>>;
  let cdn: Map<string, Uint8Array>;
  /** Sizes the fake reports instead of the real ones (a file past what a paste carries). */
  let reportedSize: Map<string, number>;

  beforeEach(() => {
    held = new Map();
    cdn = new Map();
    reportedSize = new Map();
    let next = 50_000;
    const origin = h.fake.api.replace(/\/api$/, "");
    h.fake.route("GET", "/guilds/G1", () => ({ id: "G1", name: "Bikini Bottom", owner_id: "99" }));
    h.fake.route("GET", "/guilds/G1/roles", () => [
      { id: "G1", name: "@everyone", position: 0, permissions: String(P.ViewChannel | P.SendMessages | P.ReadMessageHistory | P.AttachFiles | P.AddReactions) },
    ]);
    // Posts keep their uploads as attachments on Discord's "CDN".
    h.fake.route("POST", "/channels/:id/messages", async (c) => {
      const id = String(++next);
      const multipart = c.body instanceof FormData;
      const body = multipart ? JSON.parse(String((c.body as FormData).get("payload_json"))) : (c.body as Record<string, any>);
      const attachments: Record<string, any>[] = [];
      if (multipart) {
        for (const [key, raw] of (c.body as FormData).entries()) {
          if (!key.startsWith("files") || typeof raw === "string") continue;
          const value = raw as unknown as File;
          const attId = String(++next);
          const bytes = new Uint8Array(await value.arrayBuffer());
          cdn.set(`${attId}/${value.name}`, bytes);
          attachments.push({ id: attId, filename: value.name, size: bytes.byteLength, url: `${origin}/cdn/${attId}/${value.name}?ex=1`, content_type: value.type || undefined });
        }
      }
      const msg = { id, channel_id: c.params.id, author: BOT, content: body.content ?? "", attachments };
      held.set(id, msg);
      h.posted.push({ id, channel: c.params.id!, body });
      return msg;
    });
    h.fake.route("GET", "/channels/:c/messages/:m", (c) => {
      const msg = held.get(c.params.m!);
      if (!msg) return Response.json({ message: "Unknown Message", code: 10008 }, { status: 404 });
      return { ...msg, attachments: msg.attachments.map((a: any) => ({ ...a, size: reportedSize.get(a.filename) ?? a.size })) };
    });
    h.fake.route("GET", "/cdn/:a/:name", (c) => {
      const bytes = cdn.get(`${c.params.a}/${c.params.name}`);
      return bytes ? new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { "content-type": "application/octet-stream" } }) : new Response("gone", { status: 404 });
    });
  });

  /** The agent's `tc discord upload` (its turn's cap, and its session's agent token). */
  async function upload(name: string, data: Uint8Array, contentType: string, channel = "here") {
    const sessionId = await until(() => h.server.discord.store?.scope("C1")?.sessionId, "a bound session");
    const cap = await until(() => h.server.discordProxy.caps.current(sessionId), "a cap");
    const res = await fetch(`${h.http}/api/discord/upload`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cap.token}`,
        "x-teacode-agent-token": h.engine.agentTokens.issue(sessionId, { sandboxed: true }),
        "content-type": "application/json",
      },
      body: JSON.stringify({ channel, file: { name, base64: Buffer.from(data).toString("base64"), contentType } }),
    });
    expect(res.status).toBe(200);
  }

  /**
   * The user's case: the agent says something, runs a tool, posts the video itself
   * (`tc discord upload`), then answers in three short lines; the answer goes out
   * a line per message. Returns the answer's messages.
   */
  async function videoTurn(): Promise<{ id: string; body: Record<string, any> }[]> {
    h.adapter.gated = true;
    h.adapter.plan = (i): StreamChunk[] =>
      i === 0
        ? [
            { type: "text_delta", delta: "ffmpeg's here; yt-dlp needs installing." },
            { type: "tool_call_done", id: "call-1", name: "bash", arguments: { command: "echo render", title: "Render the clip" } },
            { type: "done", stopReason: "toolUse" },
          ]
        : text("Done — the video's up in the channel.\nMs Puff on screen for the full `10s` clip.\nAnything else?");
    const before = h.posted.length;
    const m = h.message();
    h.fake.dispatch("MESSAGE_CREATE", m);
    await until(() => h.adapter.calls.length > 0, "the turn to start");
    await upload("puff.mp4", VIDEO, "video/mp4");
    h.adapter.release();
    await until(() => h.posted.slice(before).some((p) => JSON.stringify(p.body).includes("Anything else?")), "answer");
    await h.server.discord.idle();
    return h.posted.slice(before).filter((p) => p.body.content && !p.body.attachments && p.channel === "C1");
  }

  test("Share on a middle line of a multi-part answer, then /paste: the answer as posted, with the video the turn posted", async () => {
    await h.configured({ now: () => clock });
    const answer = await videoTurn();
    expect(answer.map((p) => p.body.content)).toEqual([
      "ffmpeg's here; yt-dlp needs installing.",
      "Done — the video's up in the channel.",
      "Ms Puff on screen for the full `10s` clip.",
      "Anything else?",
    ]);
    await h.callback(share(answer[1]!.id));
    // The first reply went out early, on its own: Share copies the answer, not the replies before it.
    expect(answer[0]!.body.flags).toBe(SUPPRESS_NOTIFICATIONS);
    expect(h.server.discord.store!.clipboard(OWNER.id)!.sectionIds).toEqual(["response-00002"]);

    // Anywhere: a server with the bot, one without it, a DM and a group DM.
    const places: Record<string, any>[] = [
      { channel: { id: "C2", type: 0 } },
      { absent: true, guild: "G9", channel: { id: "C9", type: 0 } },
      { dm: true, channel: { id: "D9", type: 1 } },
      { dm: true, channel: { id: "GD9", type: 3 } },
    ];
    for (const where of places) {
      const cb = await h.callback(paste(undefined, where));
      expect(cb.type).toBe(4);
      // Just what the answer posted, with the video as a plain attachment (it plays there).
      expect(cb.data.content).toBe(
        [`-# shared by <@${OWNER.id}>`, ...answer.slice(1).map((p) => p.body.content)].join("\n"),
      );
      expect(cb.data.flags).toBeUndefined();
      expect(cb.data.attachments).toEqual([{ id: 0, filename: "puff.mp4" }]);
      expect(cb.files).toEqual(["files[0]"]);
    }
    // Never through the channel: the paste is the interaction's own response.
    expect(h.fake.callsTo("POST", "/channels/C9/messages")).toHaveLength(0);
    expect(h.fake.callsTo("POST", "/channels/C2/messages")).toHaveLength(0);
  }, 30_000);

  test("Share on the message the agent posted its video in: that turn's answer, with the video", async () => {
    await h.configured({ now: () => clock });
    await videoTurn();
    const posted = [...held].find(([, msg]) => msg.attachments.length)![0];
    expect((await h.callback(share(posted))).data.content).toBe("-# copied! transfer it anywhere with `/paste`.");
    const cb = await h.callback(paste());
    expect(cb.data.content).toContain("Done — the video's up in the channel.");
    expect(cb.data.attachments).toEqual([{ id: 0, filename: "puff.mp4" }]);
    // A message teacode knows nothing of still can't be shared.
    expect((await h.callback(share("424243"))).data.content).toBe("-# Only teacode's answers can be shared");
  }, 30_000);

  test("a file past what a paste carries is a link; a deleted message's files don't come along", async () => {
    await h.configured({ now: () => clock });
    const answer = await videoTurn();
    await h.callback(share(answer[1]!.id));
    reportedSize.set("puff.mp4", MAX_PASTE_BYTES + 1);
    const cb = await h.callback(paste());
    expect(cb.files ?? []).toHaveLength(0);
    expect(cb.data.content).toMatch(/\n-# \[puff\.mp4\]\(http:\/\/127\.0\.0\.1:\d+\/cdn\/\d+\/puff\.mp4\?ex=1\) is too big to paste here$/);

    // The agent's message is gone: so is its file.
    for (const [id, msg] of held) if (msg.attachments.length) held.delete(id);
    const after = await h.callback(paste());
    expect(after.files ?? []).toHaveLength(0);
    expect(after.data.content).not.toContain("puff.mp4");
  }, 30_000);

  test("a long answer's preview carries the turn's files; View Response still pages", async () => {
    await h.configured({ now: () => clock });
    h.adapter.gated = true;
    h.adapter.plan = () => text(longAnswer(4));
    const before = h.posted.length;
    h.fake.dispatch("MESSAGE_CREATE", h.message());
    await until(() => h.adapter.calls.length > 0, "the turn to start");
    await upload("puff.mp4", VIDEO, "video/mp4");
    h.adapter.release();
    const first = await until(() => h.posted.slice(before).find((p) => JSON.stringify(p.body).includes("Paragraph 1.")), "answer");
    await h.server.discord.idle();
    await h.callback(share(first.id));
    const cb = await h.callback(paste());
    expect(json(cb.data.components)).toContain('"label":"View Response"');
    expect(cb.data.attachments).toEqual([{ id: 0, filename: "puff.mp4" }]);
    const [view] = customIds(cb.data.components);
    const page1 = await h.callback(h.press(view!, OWNER));
    expect(json(page1.data.components)).toContain("Paragraph 1.");
  }, 30_000);
});
