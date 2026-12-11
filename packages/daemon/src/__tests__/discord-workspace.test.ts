import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { IS_COMPONENTS_V2 } from "../discord/render/markdown-v2.ts";
import { EXPIRED, TOO_LARGE } from "../discord/commands/workspace.ts";
import { discordHarness, EPHEMERAL, GUEST, OWNER, STRANGER, text, until, type Harness } from "./support/discord-harness.ts";

// /workspace (P6b): an ephemeral browser of the session's folder, files opened
// in Discord, downloads within the upload limit, and the guest file rules.

let h: Harness;
let ws: string;
let outside: string;
let sessionId: string;
let nextId = 0;

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);
const json = (x: unknown) => JSON.stringify(x);
const customIds = (x: unknown): string[] => [...json(x).matchAll(/"custom_id":"([^"]+)"/g)].map((m) => m[1]!);
const idFor = (x: unknown, action: string) => customIds(x).find((id) => id.endsWith(`:${action}`))!;

beforeEach(async () => {
  h = await discordHarness();
  mkdirSync(join(h.root, "work", "proj"), { recursive: true });
  ws = realpathSync(join(h.root, "work", "proj"));
  outside = join(realpathSync(h.root), "outside");
  mkdirSync(join(ws, "src"), { recursive: true });
  mkdirSync(join(ws, "docs"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  for (let n = 0; n < 30; n++) writeFileSync(join(ws, "src", `f${String(n).padStart(2, "0")}.ts`), `export const n = ${n};\n`);
  writeFileSync(join(ws, "README.md"), Array.from({ length: 400 }, (_, n) => `line ${n + 1} of the readme, padded a bit`).join("\n"));
  writeFileSync(join(ws, "notes.txt"), "short notes\n");
  writeFileSync(join(ws, "pic.png"), PNG);
  writeFileSync(join(ws, "blob.bin"), new Uint8Array([0, 1, 2, 0, 3, 4, 0, 5]));
  writeFileSync(join(ws, "big.bin"), new Uint8Array(4_000));
  writeFileSync(join(ws, ".env"), "SECRET=1");
  writeFileSync(join(outside, "secret.txt"), "outside secret");
  symlinkSync(outside, join(ws, "linked"), "junction");

  await h.configured();
  h.adapter.plan = () => text("Hi.");
  const m = h.message();
  h.fake.dispatch("MESSAGE_CREATE", m);
  await until(() => h.posted.find((p) => p.body.message_reference?.message_id === m.id), "answer");
  await h.server.discord.idle();
  sessionId = (await h.engine.listSessions())[0]!.id;
  await h.engine.setSessionCwd(sessionId, ws);
});
afterEach(async () => {
  await h.close();
});

/** `/workspace <sub> [options]` as `user` (optionally with Discord's upload limit). */
function workspace(sub: string, options: Record<string, string> = {}, user: { id: string } = OWNER, limit?: number): string {
  const data = {
    id: "cmd",
    name: "workspace",
    type: 1,
    options: [{ type: 1, name: sub, options: Object.entries(options).map(([name, value]) => ({ name, type: 3, value })) }],
  };
  if (limit === undefined) return h.interaction(2, data, { user });
  return dispatch(2, data, user, { attachment_size_limit: limit });
}

/** A press on a panel (ephemeral), optionally a select's value, optionally with the upload limit. */
function press(customId: string, user: { id: string } = OWNER, value?: string, limit?: number): string {
  const data = { custom_id: customId, component_type: value === undefined ? 2 : 3, ...(value === undefined ? {} : { values: [value] }) };
  if (limit === undefined) return h.press(customId, user, { message: { id: "panel", flags: EPHEMERAL | IS_COMPONENTS_V2 }, ...(value === undefined ? {} : { values: [value] }) });
  return dispatch(3, data, user, { attachment_size_limit: limit, message: { id: "panel", flags: EPHEMERAL | IS_COMPONENTS_V2 } });
}

/** An interaction with fields the harness doesn't set. */
function dispatch(type: number, data: Record<string, unknown>, user: { id: string }, extra: Record<string, unknown>): string {
  const id = `wi${++nextId}`;
  h.fake.dispatch("INTERACTION_CREATE", {
    id,
    application_id: "555",
    type,
    token: `tok-${id}`,
    version: 1,
    channel: { id: "C1", type: 0 },
    channel_id: "C1",
    data,
    authorizing_integration_owners: { "0": "G1" },
    guild_id: "G1",
    member: { user, roles: [], permissions: "0", nick: null },
    ...extra,
  });
  return id;
}

const shown = (cb: Record<string, any>) => json(cb.data.components);
const options = (cb: Record<string, any>): string[] =>
  cb.data.components.flatMap((c: any) => (c.type === 1 ? c.components : [])).flatMap((c: any) => (c.type === 3 ? c.options.map((o: any) => o.label) : []));

describe("browse", () => {
  test("an ephemeral panel: folders first, pages of 25, up/down, into a folder and back", async () => {
    const root = await h.callback(workspace("browse"));
    expect(root.type).toBe(4);
    expect(root.data.flags).toBe(EPHEMERAL | IS_COMPONENTS_V2);
    expect(root.data.components[0].content).toContain("**proj**");
    // Folders first. The owner sees the .env too, but not the junction that leads out of the folder.
    expect(options(root)).toEqual(["docs/", "src/", ".env", "big.bin", "blob.bin", "notes.txt", "pic.png", "README.md"]);
    // Nothing was posted publicly.
    expect(h.fake.callsTo("POST", "/channels/C1/messages").filter((c) => json(c.body).includes("proj"))).toHaveLength(0);

    // Into src: 30 files, 25 on the first page.
    const src = await h.callback(press(idFor(root.data.components, "sel"), OWNER, "src"));
    expect(src.type).toBe(7);
    expect(src.data.components[0].content).toContain("**proj** / src");
    expect(src.data.components[0].content).toContain("1–25 of 30");
    expect(options(src)).toHaveLength(25);
    expect(json(src.data.components)).toMatch(/"custom_id":"tc:w:\w+:up","emoji":\{[^}]*\},"disabled":true/);

    const page2 = await h.callback(press(idFor(src.data.components, "down")));
    expect(page2.data.components[0].content).toContain("26–30 of 30");
    expect(options(page2)).toEqual(["f25.ts", "f26.ts", "f27.ts", "f28.ts", "f29.ts"]);
    const page1 = await h.callback(press(idFor(page2.data.components, "up")));
    expect(options(page1)[0]).toBe("f00.ts");

    const back = await h.callback(press(idFor(page1.data.components, "back")));
    expect(back.data.components[0].content).not.toContain("/ src");
    expect(options(back)).toContain("src/");
  });

  test("a lost cursor says the panel expired", async () => {
    const cb = await h.callback(press("tc:w:nosuchpanel:down"));
    expect(cb.type).toBe(7);
    expect(cb.data.components).toEqual([{ type: 10, content: EXPIRED }]);
  });

  test("someone else's press on a panel is refused as expired", async () => {
    h.server.discord.store!.setAccess("G1", "user", GUEST.id, "drive");
    const root = await h.callback(workspace("browse"));
    const cb = await h.callback(press(idFor(root.data.components, "down"), GUEST));
    expect(cb.data.components).toEqual([{ type: 10, content: EXPIRED }]);
  });
});

describe("open", () => {
  test("text: a fenced block with its language, paged with up/down", async () => {
    const short = await h.callback(workspace("open", { path: "notes.txt" }));
    expect(short.data.flags).toBe(EPHEMERAL | IS_COMPONENTS_V2);
    expect(shown(short)).toContain("```txt\\nshort notes\\n```");
    expect(customIds(short.data.components).some((id) => id.endsWith(":up"))).toBe(false);
    expect(customIds(short.data.components).some((id) => id.endsWith(":dl"))).toBe(true);

    const long = await h.callback(workspace("open", { path: "README.md" }));
    expect(shown(long)).toContain("```md\\nline 1 of the readme");
    expect(long.data.components[0].content).toMatch(/page 1 of \d/);
    const next = await h.callback(press(idFor(long.data.components, "down")));
    expect(next.data.components[0].content).toContain("page 2 of");
    expect(shown(next)).not.toContain("line 1 of the readme,");
    // Back goes to the file's folder.
    const folder = await h.callback(press(idFor(next.data.components, "back")));
    expect(options(folder)).toContain("README.md");
  });

  test("an image goes in a gallery, uploaded with it", async () => {
    const cb = await h.callback(workspace("open", { path: "pic.png" }));
    expect(cb.data.components.some((c: any) => c.type === 12 && c.items[0].media.url === "attachment://pic.png")).toBe(true);
    expect(cb.data.attachments).toEqual([{ id: 0, filename: "pic.png" }]);
    expect(cb.files).toHaveLength(1);
  });

  test("anything else is a file component; over the limit it says so", async () => {
    const blob = await h.callback(workspace("open", { path: "blob.bin" }));
    expect(blob.data.components.some((c: any) => c.type === 13 && c.file.url === "attachment://blob.bin")).toBe(true);
    expect(blob.files).toHaveLength(1);
    const big = await h.callback(workspace("open", { path: "big.bin" }, OWNER, 1_000));
    expect(shown(big)).toContain(TOO_LARGE);
    expect(big.files).toBeUndefined();
  });

  test("download: the file, just for whoever pressed, within the limit; beyond it, a note", async () => {
    const notes = await h.callback(workspace("open", { path: "notes.txt" }));
    const dl = await h.callback(press(idFor(notes.data.components, "dl")));
    expect(dl.type).toBe(4);
    expect(dl.data.flags).toBe(EPHEMERAL | IS_COMPONENTS_V2);
    expect(dl.data.components).toEqual([{ type: 13, file: { url: "attachment://notes.txt" } }]);
    expect(dl.files).toHaveLength(1);

    const big = await h.callback(workspace("open", { path: "big.bin" }, OWNER, 1_000));
    const over = await h.callback(press(idFor(big.data.components, "dl"), OWNER, undefined, 1_000));
    expect(over.data.components).toEqual([{ type: 10, content: TOO_LARGE }]);
    expect(over.files).toBeUndefined();
  });

  test("Share here posts what's shown to the channel, saying who shared it", async () => {
    const notes = await h.callback(workspace("open", { path: "notes.txt" }));
    const shared = await h.callback(press(idFor(notes.data.components, "share")));
    expect(shared.type).toBe(4);
    expect(shared.data.flags).toBe(IS_COMPONENTS_V2);
    expect(shared.data.components[0].content).toBe(`-# shared by <@${OWNER.id}> · notes.txt`);
    expect(shown(shared)).toContain("short notes");
    expect(shared.data.allowed_mentions).toEqual({ parse: [] });
  });

  test("the owner may not leave the session's folder", async () => {
    const cb = await h.callback(workspace("open", { path: join(outside, "secret.txt") }));
    expect(cb.data.content).toBe("-# That's outside the session's folder.");
  });

  test("the owner can't leave it through a junction either", async () => {
    const linked = await h.callback(workspace("open", { path: "linked/secret.txt" }));
    expect(json(linked.data)).not.toContain("outside secret");
    expect(json(linked.data)).toContain("isn't available here");
    const dir = await h.callback(workspace("browse", { path: "linked" }));
    expect(dir.data.content).toBe("-# That one isn't available here.");
  });

  test("teacode's transcripts and scratch folders are never listed, entered or read, even by the owner", async () => {
    const chatRoot = join(h.root, "chat");
    mkdirSync(chatRoot, { recursive: true });
    mkdirSync(join(h.root, "tmp"), { recursive: true });
    writeFileSync(join(chatRoot, "transcript.txt"), "someone's transcript");
    await h.engine.setSessionCwd(sessionId, realpathSync(h.root));
    const root = await h.callback(workspace("browse"));
    expect(options(root)).toContain("work/");
    expect(options(root)).not.toContain("chat/");
    expect(options(root)).not.toContain("tmp/");
    expect(options(root)).not.toContain("home/");
    const list = await h.callback(workspace("browse", { path: "chat" }));
    expect(list.data.content).toBe("-# That one isn't available here.");
    const read = await h.callback(workspace("open", { path: "chat/transcript.txt" }));
    expect(json(read.data)).not.toContain("someone's transcript");
    expect(json(read.data)).toContain("isn't available here");
    // Nor through a junction to it from inside the folder.
    symlinkSync(chatRoot, join(h.root, "work", "to-chat"), "junction");
    const via = await h.callback(workspace("browse", { path: "work/to-chat" }));
    expect(via.data.content).toBe("-# That one isn't available here.");
  });
});

describe("guests", () => {
  beforeEach(() => {
    h.server.discord.store!.setAccess("G1", "user", GUEST.id, "chat");
    h.server.discord.store!.setAccess("G1", "user", STRANGER.id, "view");
  });

  test("don't see secrets or links in the listing", async () => {
    const root = await h.callback(workspace("browse", {}, GUEST));
    expect(options(root)).toContain("notes.txt");
    expect(options(root)).not.toContain(".env");
    expect(options(root)).not.toContain("linked/");
  });

  test("are refused sensitive names, links and anything outside the folder", async () => {
    const env = await h.callback(workspace("open", { path: ".env" }, GUEST));
    expect(env.data.content ?? shown(env)).toContain("isn't available here");
    expect(shown(env)).not.toContain("SECRET");

    const linked = await h.callback(workspace("open", { path: "linked/secret.txt" }, GUEST));
    expect(json(linked.data)).not.toContain("outside secret");
    expect(json(linked.data)).toContain("isn't available here");
    const linkedDir = await h.callback(workspace("browse", { path: "linked" }, GUEST));
    expect(linkedDir.data.content).toBe("-# That one isn't available here.");

    const out = await h.callback(workspace("open", { path: "../../outside/secret.txt" }, GUEST));
    expect(out.data.content).toBe("-# That's outside the session's folder.");
    const abs = await h.callback(workspace("open", { path: join(outside, "secret.txt") }, GUEST));
    expect(abs.data.content).toBe("-# That's outside the session's folder.");

    // What's inside is fine.
    const notes = await h.callback(workspace("open", { path: "notes.txt" }, GUEST));
    expect(shown(notes)).toContain("short notes");
  });

  test("view-level users can't use /workspace at all", async () => {
    const cb = await h.callback(workspace("browse", {}, STRANGER));
    expect(cb.data.content).toBe("-# That needs chat access.");
  });

  test("autocomplete offers what the guest may open, and no secrets", async () => {
    const id = h.interaction(
      4,
      { id: "cmd", name: "workspace", type: 1, options: [{ type: 1, name: "open", options: [{ name: "path", type: 3, value: "", focused: true }] }] },
      { user: GUEST },
    );
    const cb = await h.callback(id);
    const names = cb.data.choices.map((c: any) => c.value);
    expect(names).toContain("notes.txt");
    expect(names).toContain("src/");
    expect(names.some((n: string) => n.includes(".env") || n.includes("linked"))).toBe(false);
  });
});

describe("cd and branch", () => {
  test("need drive; a drive guest moves within the folder only; the owner anywhere", async () => {
    h.server.discord.store!.setAccess("G1", "user", GUEST.id, "chat");
    const chat = await h.callback(workspace("cd", { folder: "src" }, GUEST));
    expect(chat.data.content).toBe("-# That needs drive access.");

    h.server.discord.store!.setAccess("G1", "user", GUEST.id, "drive");
    const away = await h.callback(workspace("cd", { folder: outside }, GUEST));
    expect(away.data.content).toBe("-# That's outside the session's folder.");
    const link = await h.callback(workspace("cd", { folder: "linked" }, GUEST));
    expect(link.data.content).toBe("-# That one isn't available here.");
    const inside = await h.callback(workspace("cd", { folder: "src" }, GUEST));
    expect(inside.data.content).toBe("-# Moved to src");
    expect((await h.engine.store.loadMeta(sessionId))!.cwd).toBe(join(ws, "src"));

    const owner = await h.callback(workspace("cd", { folder: outside }));
    expect(owner.data.content).toContain("-# Moved to");
    expect((await h.engine.store.loadMeta(sessionId))!.cwd).toBe(outside);
  });

  test("branch switches (or makes) a branch, for drive and up", async () => {
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: ws });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    git("init", "-q", "-b", "main");
    git("add", "notes.txt");
    git("commit", "-q", "-m", "first");
    git("branch", "other");

    h.server.discord.store!.setAccess("G1", "user", GUEST.id, "chat");
    expect((await h.callback(workspace("branch", { name: "other" }, GUEST))).data.content).toBe("-# That needs drive access.");

    const made = await h.callback(workspace("branch", { name: "feature/x" }));
    expect(made.data.content).toBe("-# Made and switched to feature/x");
    h.server.discord.store!.setAccess("G1", "user", GUEST.id, "drive");
    const switched = await h.callback(workspace("branch", { name: "other" }, GUEST));
    expect(switched.data.content).toBe("-# Switched to other");
    const head = Bun.spawnSync(["git", "branch", "--show-current"], { cwd: ws }).stdout.toString().trim();
    expect(head).toBe("other");

    const id = h.interaction(
      4,
      { id: "cmd", name: "workspace", type: 1, options: [{ type: 1, name: "branch", options: [{ name: "name", type: 3, value: "fea", focused: true }] }] },
      { user: OWNER },
    );
    expect((await h.callback(id)).data.choices.map((c: any) => c.value)).toEqual(["feature/x"]);
  });
});
