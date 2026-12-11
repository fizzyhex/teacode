import { afterEach, beforeEach, expect, test } from "bun:test";
import { REST } from "@discordjs/rest";
import { buildAllEmoji, EMOJI_MAX_BYTES, EMOJI_SIZE, type BuiltEmoji } from "../discord/emoji/build.ts";
import { EMOJI_CATALOG } from "../discord/emoji/catalog.ts";
import { MemoryEmojiStore, syncEmojis } from "../discord/emoji/sync.ts";
import { startFakeDiscord, type FakeDiscord } from "./support/fake-discord.ts";

const APP = "42";
let fake: FakeDiscord;
let rest: REST;
let remote: Array<{ id: string; name: string }>;
let nextId: number;

beforeEach(() => {
  remote = [];
  nextId = 1000;
  fake = startFakeDiscord();
  rest = new REST({ api: fake.api, authPrefix: "Bot", retries: 0 }).setToken("t");
  fake.route("GET", `/applications/${APP}/emojis`, () => ({ items: remote }));
  fake.route("POST", `/applications/${APP}/emojis`, (c) => {
    const body = c.body as { name: string; image: string };
    expect(body.image).toMatch(/^data:image\/(png|gif|webp);base64,/);
    const e = { id: String(nextId++), name: body.name };
    remote.push(e);
    return e;
  });
  fake.route("DELETE", `/applications/${APP}/emojis/:id`, (c) => {
    remote = remote.filter((e) => e.id !== c.params.id);
    return undefined;
  });
});
afterEach(() => fake.stop());

let builtCache: BuiltEmoji[] | undefined;
const built = async () => (builtCache ??= await buildAllEmoji());
const posts = () => fake.callsTo("POST", `/applications/${APP}/emojis`).length;
const deletes = () => fake.callsTo("DELETE", `/applications/${APP}/emojis/:id`).length;

test("catalog: valid names, unique keys", () => {
  const names = new Set<string>();
  for (const e of EMOJI_CATALOG) {
    expect(e.name).toMatch(/^tc_[a-z0-9_]{1,29}$/);
    expect(names.has(e.name)).toBe(false);
    names.add(e.name);
  }
  expect(new Set(EMOJI_CATALOG.map((e) => e.key)).size).toBe(EMOJI_CATALOG.length);
});

test("every built emoji is a 128x128 PNG, GIF or WebP of at most 256 KiB", async () => {
  const all = await built();
  expect(all.length).toBe(EMOJI_CATALOG.length);
  for (const b of all) {
    expect(b.image.byteLength).toBeLessThanOrEqual(EMOJI_MAX_BYTES);
    const v = new DataView(b.image.buffer, b.image.byteOffset);
    if (b.mime === "image/png") {
      expect(Array.from(b.image.slice(1, 4))).toEqual([0x50, 0x4e, 0x47]);
      expect([v.getUint32(16), v.getUint32(20)]).toEqual([EMOJI_SIZE, EMOJI_SIZE]);
    } else if (b.mime === "image/webp") {
      const ascii = new TextDecoder().decode(b.image.slice(0, 16));
      expect(ascii.slice(0, 4) + ascii.slice(8, 16)).toBe("RIFFWEBPVP8X");
      // VP8X canvas size: 24-bit width-1 and height-1 at bytes 24..29.
      const w = 1 + (b.image[24]! | (b.image[25]! << 8) | (b.image[26]! << 16));
      const h = 1 + (b.image[27]! | (b.image[28]! << 8) | (b.image[29]! << 16));
      expect([w, h]).toEqual([EMOJI_SIZE, EMOJI_SIZE]);
    } else {
      expect(new TextDecoder().decode(b.image.slice(0, 6))).toBe("GIF89a");
      expect([v.getUint16(6, true), v.getUint16(8, true)]).toEqual([EMOJI_SIZE, EMOJI_SIZE]);
    }
  }
});

test("thinking (bubbles) and working (throbber) are animated emoji", async () => {
  const all = await built();
  const b = all.filter((x) => x.spec.key === "ui:thinking" || x.spec.key === "ui:working");
  expect(b.map((x) => x.mime).sort()).toEqual(["image/gif", "image/webp"]);
  const set = await syncEmojis(rest, APP, new MemoryEmojiStore(), { built: b });
  expect(set.get("ui:thinking")).toMatch(/^<a:tc_thinking:\d+>$/);
  expect(set.get("ui:working")).toMatch(/^<a:tc_working:\d+>$/);
  expect(set.object("ui:working")?.animated).toBe(true);
});

test("first sync uploads all, second uploads nothing", async () => {
  const store = new MemoryEmojiStore();
  const b = await built();
  const set = await syncEmojis(rest, APP, store, { built: b });
  expect(posts()).toBe(b.length);
  expect(set.size).toBe(b.length);
  expect(set.get("ui:stop")).toMatch(/^<:tc_stop:\d+>$/);
  expect(set.get("nope")).toBeUndefined();
  fake.clearCalls();
  const again = await syncEmojis(rest, APP, store, { built: b });
  expect(posts()).toBe(0);
  expect(deletes()).toBe(0);
  expect(again.get("ui:stop")).toBe(set.get("ui:stop"));
});

test("a changed asset is replaced", async () => {
  const store = new MemoryEmojiStore();
  const b = await built();
  await syncEmojis(rest, APP, store, { built: b });
  const before = remote.find((e) => e.name === "tc_check")!.id;
  fake.clearCalls();
  const changed = b.map((x) => (x.spec.name === "tc_check" ? { ...x, hash: "different" } : x));
  const set = await syncEmojis(rest, APP, store, { built: changed });
  expect(deletes()).toBe(1);
  expect(posts()).toBe(1);
  expect(remote.some((e) => e.id === before)).toBe(false);
  expect(set.get("ui:check")).not.toContain(before);
});

test("stale tc_ emoji are deleted, foreign ones kept", async () => {
  remote.push({ id: "1", name: "tc_old_thing" }, { id: "2", name: "party_parrot" }, { id: "3", name: "tcx" });
  const store = new MemoryEmojiStore();
  store.set("tc_old_thing", { id: "1", hash: "x" });
  await syncEmojis(rest, APP, store, { built: await built() });
  const names = remote.map((e) => e.name);
  expect(names).not.toContain("tc_old_thing");
  expect(names).toContain("party_parrot");
  expect(names).toContain("tcx");
  expect(store.get("tc_old_thing")).toBeUndefined();
});

test("a failing upload doesn't stop the rest", async () => {
  fake.route("POST", `/applications/${APP}/emojis`, (c) => {
    const body = c.body as { name: string };
    if (body.name === "tc_check") return new Response(JSON.stringify({ message: "nope", code: 50035 }), { status: 400, headers: { "content-type": "application/json" } });
    const e = { id: String(nextId++), name: body.name };
    remote.push(e);
    return e;
  });
  const b = await built();
  const set = await syncEmojis(rest, APP, new MemoryEmojiStore(), { built: b });
  expect(set.get("ui:check")).toBeUndefined();
  expect(set.size).toBe(b.length - 1);
});
