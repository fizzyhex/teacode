// Standard messages vs Components V2 (render/plain.ts), what answers attach
// (local media, local SVGs), and the reactions follow-ups wear.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ComponentType, type APIMessageTopLevelComponent } from "discord-api-types/v10";
import { postAnswer, type TurnSummary } from "../discord/answer.ts";
import { Presence } from "../discord/presence.ts";
import { actionButton, actionRow, textDisplay } from "../discord/render/components.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../discord/render/markdown-v2.ts";
import { asPlain, messageBody } from "../discord/render/plain.ts";
import type { DiscordRest, UploadFile } from "../discord/rest.ts";

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "tc-discord-plain-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

interface Sent {
  channelId: string;
  body: Record<string, any>;
  files: UploadFile[];
}

function fakeRest(): { rest: DiscordRest; sent: Sent[]; calls: string[] } {
  const sent: Sent[] = [];
  const calls: string[] = [];
  let id = 0;
  const rest = {
    send: async (channelId: string, body: Record<string, any>, files: UploadFile[] = []) => {
      sent.push({ channelId, body, files });
      return { id: `m${++id}` };
    },
    react: async (channelId: string, messageId: string, emoji: string) => void calls.push(`+${messageId}:${emoji}`),
    unreact: async (channelId: string, messageId: string, emoji: string) => void calls.push(`-${messageId}:${emoji}`),
    typing: async () => undefined,
  } as unknown as DiscordRest;
  return { rest, sent, calls };
}

const turn = (toolCalls = 0): TurnSummary => ({ sessionId: "s1", turnId: "t1", durationMs: 1200, toolCalls });

async function answer(markdown: string, toolCalls = 0): Promise<Sent[]> {
  const { rest, sent } = fakeRest();
  await postAnswer({
    rest,
    target: { channelId: "C1", replyTo: "Q1" },
    markdown,
    turn: turn(toolCalls),
    cwd: root,
    denyRoots: [],
    log: () => {},
  });
  return sent;
}

describe("standard or Components V2", () => {
  test("text, then files, then rows of buttons: standard; anything else: V2", () => {
    const row = actionRow([actionButton("Details", "x")]);
    const file: APIMessageTopLevelComponent = { type: ComponentType.File, file: { url: "attachment://a.mp3" } };
    expect(asPlain([textDisplay("a"), textDisplay("-# b"), file, row])).toEqual({ content: "a\n-# b", components: [row] });
    expect(asPlain([textDisplay("a"), row, textDisplay("b")])).toBeNull();
    expect(asPlain([textDisplay("a"), { type: ComponentType.Separator }])).toBeNull();
    expect(asPlain([textDisplay("x".repeat(2001))])).toBeNull();
    expect(messageBody([textDisplay("hi")], SUPPRESS_NOTIFICATIONS)).toEqual({ flags: SUPPRESS_NOTIFICATIONS, content: "hi", components: [] });
    expect(messageBody([textDisplay("x".repeat(2001))])).toMatchObject({ flags: IS_COMPONENTS_V2 });
  });

  test("an answer of markdown alone, with tools: content and the Details button in an action row", async () => {
    const [m, ...rest] = await answer("## Plan\n\n- one\n- `two`\n\n> quoted\n\n```ts\nconst x = 1;\n```", 2);
    expect(rest).toHaveLength(0);
    expect(m!.body.flags).toBeUndefined();
    expect(m!.body.content).toContain("## Plan");
    expect(m!.body.content).toContain("```ts\nconst x = 1;\n```");
    expect(m!.body.components).toHaveLength(1);
    expect(m!.body.components[0].type).toBe(ComponentType.ActionRow);
    expect(m!.body.components[0].components[0]).toMatchObject({ label: "Details", custom_id: "tc:d:s1:t1" });
    // Exactly as before: it replies to the trigger and pings its author.
    expect(m!.body.message_reference).toEqual({ message_id: "Q1", fail_if_not_exists: false });
    expect(m!.body.allowed_mentions).toEqual({ parse: [], replied_user: true });
  });

  test("a separator, or more than 2000 characters, keeps V2", async () => {
    const [sep] = await answer("above\n\n---\n\nbelow");
    expect(sep!.body.flags).toBe(IS_COMPONENTS_V2);
    const [long] = await answer(`${"word ".repeat(500)}`);
    expect(long!.body.flags).toBe(IS_COMPONENTS_V2);
  });
});

describe("local files an answer embeds", () => {
  test("an mp3 goes up as a file of a standard message; its image syntax leaves no text", async () => {
    writeFileSync(join(root, "vocaloid.mp3"), new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]));
    const [m] = await answer("Here's the track:\n\n![vocaloid.mp3](./vocaloid.mp3)");
    expect(m!.files.map((f) => f.name)).toEqual(["vocaloid.mp3"]);
    expect(m!.files[0]!.data.byteLength).toBe(10);
    expect(m!.body.flags).toBeUndefined();
    expect(m!.body.content).toBe("Here's the track:");
  });

  test("next to a gallery, the file is a File component of the V2 message", async () => {
    writeFileSync(join(root, "a.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]));
    writeFileSync(join(root, "clip.mp3"), new Uint8Array([1, 2, 3]));
    const [m] = await answer("![a](./a.png)\n\n![clip](./clip.mp3)\n\nafter");
    expect(m!.body.flags).toBe(IS_COMPONENTS_V2);
    expect(m!.body.components.find((c: any) => c.type === ComponentType.File)).toEqual({ type: ComponentType.File, file: { url: "attachment://clip.mp3" } });
    expect(m!.files.map((f) => f.name).sort()).toEqual(["a.png", "clip.mp3"]);
  });

  test("pictures right under a label line (no blank line) go up with the answer", async () => {
    writeFileSync(join(root, "p1.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]));
    writeFileSync(join(root, "p2.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]));
    const [m] = await answer("Brunch:\n![Brunch menu page 1](./p1.png)\n![Brunch menu page 2](./p2.png)");
    expect(m!.files.map((f) => f.name).sort()).toEqual(["p1.png", "p2.png"]);
    expect(m!.body.components.map((c: any) => c.type)).toEqual([ComponentType.TextDisplay, ComponentType.MediaGallery]);
    const [inline] = await answer("Look ![x](./p1.png) here");
    expect(inline!.files.map((f) => f.name)).toEqual(["p1.png"]);
  });

  test("a local .svg is rasterized to WebP in a gallery, its alt text the description", async () => {
    writeFileSync(join(root, "fish.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="teal"/></svg>');
    const [m] = await answer("![fish in the foggy maze](./fish.svg)");
    expect(m!.files.map((f) => [f.name, f.contentType])).toEqual([["fish.webp", "image/webp"]]);
    const gallery = m!.body.components.find((c: any) => c.type === ComponentType.MediaGallery);
    expect(gallery.items).toEqual([{ media: { url: "attachment://fish.webp" }, description: "fish in the foggy maze" }]);
  });

  test("an .svg that won't rasterize goes up as itself", async () => {
    writeFileSync(join(root, "broken.svg"), "<svg this is not xml");
    const [m] = await answer("![broken](./broken.svg)");
    expect(m!.files.map((f) => f.name)).toEqual(["broken.svg"]);
    // Just the file: a standard message carrying it.
    expect(m!.body.flags).toBeUndefined();
  });

  test("outside a sandboxed session's folders, nothing goes up", async () => {
    const outside = mkdtempSync(join(tmpdir(), "tc-discord-outside-"));
    try {
      writeFileSync(join(outside, "secret.mp3"), new Uint8Array([1]));
      const { rest, sent } = fakeRest();
      await postAnswer({
        rest,
        target: { channelId: "C1" },
        markdown: `![s](${join(outside, "secret.mp3").replaceAll("\\", "/")})`,
        turn: turn(),
        cwd: root,
        denyRoots: [],
        allowRoots: [root],
        log: () => {},
      });
      expect(sent.flatMap((s) => s.files)).toHaveLength(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("local files an answer links to", () => {
  test("the files go up; the links keep their words", async () => {
    writeFileSync(join(root, "song.mp3"), new Uint8Array([0x49, 0x44, 0x33, 3]));
    writeFileSync(join(root, "clip.mp4"), new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]));
    writeFileSync(join(root, "notes.txt"), "hi");
    const [m] = await answer("Listen to [the song](./song.mp3) and watch [this clip](./clip.mp4); see [notes](./notes.txt).");
    expect(m!.files.map((f) => f.name)).toEqual(["song.mp3", "clip.mp4", "notes.txt"]);
    expect(m!.body.flags).toBeUndefined();
    expect(m!.body.content).toBe("Listen to the song and watch this clip; see notes.");
  });

  test("a short reply handing over a file in the session's folder attaches it (the link is the hand-over)", async () => {
    mkdirSync(join(root, "sticker"), { recursive: true });
    writeFileSync(join(root, "workspace.zip"), new Uint8Array([0x50, 0x4b, 3, 4]));
    writeFileSync(join(root, "sticker", "dab2.gif.txt"), "frames");
    const [m, ...more] = await answer("There you go:\n\n[workspace.zip](./workspace.zip)");
    expect(more).toHaveLength(0);
    expect(m!.files.map((f) => f.name)).toEqual(["workspace.zip"]);
    const [n] = await answer("The frames: [frames](sticker/dab2.gif.txt)");
    expect(n!.files.map((f) => f.name)).toEqual(["dab2.gif.txt"]);
  });

  test("not attached: a file outside the session's folder (audio and video aside), a link to lines, a file that isn't there", async () => {
    const outside = mkdtempSync(join(tmpdir(), "tc-discord-outside-"));
    try {
      const notes = join(outside, "notes.txt").replaceAll("\\", "/");
      writeFileSync(notes, "secret");
      writeFileSync(join(root, "code.ts"), "const x = 1;\n");
      const [m] = await answer(`See [notes](${notes}), [the line](./code.ts#L1) and [gone](./gone.zip).`);
      expect(m!.files).toHaveLength(0);
      expect(m!.body.content).toContain("`notes`");
      expect(m!.body.content).toContain("`gone`");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("in a list, the file goes up after it; one linked twice goes up once", async () => {
    writeFileSync(join(root, "take.wav"), new Uint8Array([0x52, 0x49, 0x46, 0x46]));
    const [m] = await answer("Takes:\n\n- [first](./take.wav)\n- [again](./take.wav)\n\nThat's all.");
    expect(m!.files.map((f) => f.name)).toEqual(["take.wav"]);
    // A file between text: V2, the File component right after the list.
    expect(m!.body.flags).toBe(IS_COMPONENTS_V2);
    const kinds = m!.body.components.map((c: any) => (c.type === ComponentType.TextDisplay ? c.content : c.type));
    expect(kinds).toEqual(["Takes:\n\n- first\n- again", ComponentType.File, "That's all."]);
  });

  test("a linked file outside a sandboxed session's folders stays a link, and nothing goes up", async () => {
    const outside = mkdtempSync(join(tmpdir(), "tc-discord-outside-"));
    try {
      const song = join(outside, "song.mp3").replaceAll("\\", "/");
      writeFileSync(song, new Uint8Array([1]));
      const { rest, sent } = fakeRest();
      await postAnswer({
        rest,
        target: { channelId: "C1" },
        markdown: `Here: [song](${song})`,
        turn: turn(),
        cwd: root,
        denyRoots: [],
        allowRoots: [root],
        log: () => {},
      });
      expect(sent.flatMap((x) => x.files)).toHaveLength(0);
      expect(sent[0]!.body.content).toBe("Here: `song`");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("follow-up reactions", () => {
  const t = (id: string) => ({ channelId: "C1", messageId: id, userId: "u" });
  const emoji = { working: "spin", thinking: "dots", warning: "warn" };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  test("the trigger that starts a turn wears nothing; each follow-up its own spinner, bubbles once read, off at the turn's end", async () => {
    const { rest, calls } = fakeRest();
    const p = new Presence(rest, { typingRenewMs: 60_000, reaction: (k) => emoji[k] });
    const first = t("a");
    p.start("s1", first);
    p.sent("s1", first, "e1"); // started the turn: never recorded unread
    for (const [id, eid] of [["b", "e2"], ["c", "e3"]] as const) {
      p.start("s1", t(id));
      p.recorded("s1", eid);
      p.sent("s1", p.triggers("s1").at(-1)!, eid);
    }
    await tick();
    expect(calls).toEqual(["+b:spin", "+c:spin"]);
    calls.length = 0;
    p.delivery("s1", "e2", "read");
    p.delivery("s1", "e2", "read");
    await tick();
    expect(calls).toEqual(["-b:spin", "+b:dots"]);
    calls.length = 0;
    // The turn ends: what it read comes off; c, still unread, waits for the next turn.
    p.turnEnded("s1");
    expect(p.finish("s1").map((x) => x.messageId)).toEqual(["a", "b", "c"]);
    await tick();
    expect(calls).toEqual(["-b:dots"]);
    calls.length = 0;
    // The next turn reads it at its start, and its end takes it off.
    p.delivery("s1", "e3", "read");
    p.turnEnded("s1");
    await tick();
    expect(calls).toEqual(["-c:spin", "+c:dots", "-c:dots"]);
    p.stopAll();
  });

  test("retracted, it comes off; queued for the agent's next step it keeps the spinner", async () => {
    const { rest, calls } = fakeRest();
    const p = new Presence(rest, { typingRenewMs: 60_000, reaction: (k) => emoji[k] });
    p.start("s1", t("a"));
    p.start("s1", t("b"));
    p.recorded("s1", "e2");
    p.sent("s1", t("b"), "e2");
    p.delivery("s1", "e2", "unread");
    p.delivery("s1", "e2", null);
    await tick();
    expect(calls).toEqual(["+b:spin", "-b:spin"]);
    p.stopAll();
  });

  test("read (or even its turn ended) before the send returned: no delivery is lost", async () => {
    const { rest, calls } = fakeRest();
    const p = new Presence(rest, { typingRenewMs: 60_000, reaction: (k) => emoji[k] });
    p.start("s1", t("a"));
    p.start("s1", t("b"));
    p.recorded("s1", "e2");
    p.delivery("s1", "e2", "read");
    p.sent("s1", t("b"), "e2");
    await tick();
    expect(calls).toEqual(["+b:dots"]);
    calls.length = 0;
    p.turnEnded("s1");
    await tick();
    expect(calls).toEqual(["-b:dots"]);
    calls.length = 0;
    // Read and its turn over before the send returned: nothing to show.
    p.start("s1", t("c"));
    p.recorded("s1", "e3");
    p.delivery("s1", "e3", "read");
    p.turnEnded("s1");
    p.sent("s1", t("c"), "e3");
    await tick();
    expect(calls).toEqual([]);
    p.stopAll();
  });

  test("with the 🍵 fallback for both, read swaps nothing", async () => {
    const { rest, calls } = fakeRest();
    const p = new Presence(rest, { typingRenewMs: 60_000 });
    p.start("s1", t("a"));
    p.start("s1", t("b"));
    p.recorded("s1", "e2");
    p.sent("s1", t("b"), "e2");
    p.delivery("s1", "e2", "read");
    p.turnEnded("s1");
    await tick();
    expect(calls).toEqual(["+b:🍵", "-b:🍵"]);
    p.stopAll();
  });

  test("a send that fails gets ⚠️; one refused (sent elsewhere) gets nothing", async () => {
    const { rest, calls } = fakeRest();
    const p = new Presence(rest, { typingRenewMs: 60_000 });
    p.start("s1", t("a"));
    p.start("s1", t("b"));
    p.drop("s1", p.triggers("s1").at(-1)!, true);
    p.drop("s1", p.triggers("s1").at(-1)!, false);
    await tick();
    expect(calls).toEqual(["+b:⚠️"]);
    expect(p.triggers("s1")).toEqual([]);
    p.stopAll();
  });
});

describe("typing", () => {
  function typingRest(refuse = false) {
    const typed: string[] = [];
    const rest = {
      react: async () => undefined,
      unreact: async () => undefined,
      typing: async (channelId: string) => {
        typed.push(channelId);
        if (refuse) throw Object.assign(new Error("Missing Access"), { status: 403 });
      },
    } as unknown as DiscordRest;
    return { rest, typed };
  }

  test("once when the message arrives; renewed only while active, at most once a gap; never after the end", () => {
    const { rest, typed } = typingRest();
    let now = 0;
    const p = new Presence(rest, { typingRenewMs: 8_000, now: () => now });
    p.start("s1", { channelId: "C1", messageId: "a", userId: "u" });
    expect(typed).toEqual(["C1"]);
    // Deltas within the gap: no call each.
    now = 3_000;
    p.active("s1");
    p.active("s1");
    expect(typed).toHaveLength(1);
    // Tool work: nothing renews it, however long.
    now = 30_000;
    expect(typed).toHaveLength(1);
    // Reasoning or writing again: renewed once, then not until the gap is up.
    p.active("s1");
    now = 37_000;
    p.active("s1");
    expect(typed).toEqual(["C1", "C1"]);
    now = 38_000;
    p.active("s1");
    expect(typed).toHaveLength(3);
    // A follow-up in the same channel within the gap doesn't type again.
    p.start("s1", { channelId: "C1", messageId: "b", userId: "u" });
    expect(typed).toHaveLength(3);
    p.finish("s1");
    now = 60_000;
    p.active("s1");
    expect(typed).toHaveLength(3);
  });

  test("answer-only triggers never type; a refused channel isn't asked again", async () => {
    const { rest, typed } = typingRest(true);
    let now = 0;
    const p = new Presence(rest, { typingRenewMs: 10, now: () => now });
    p.start("s1", { channelId: "C1", messageId: "a", userId: "u", answerOnly: {} as never });
    expect(typed).toEqual([]);
    p.start("s1", { channelId: "C2", messageId: "b", userId: "u" });
    await new Promise((r) => setTimeout(r, 0));
    now = 100;
    p.active("s1");
    p.start("s1", { channelId: "C2", messageId: "c", userId: "u" });
    expect(typed).toEqual(["C2"]);
  });
});
