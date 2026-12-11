// Forking a session (SessionEngine.forkSession): a new session that starts as a
// copy of another and carries on on its own. What is copied, what is cut (a
// running turn), paths rewritten to the new session, and the vendor fork hook.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEvent, ModelInfo } from "@teacode/protocol";
import { SessionStore, type SessionMeta } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { getSessionChatDir, getSessionTmpDir, toDisplayPath } from "../storage/paths.ts";

setDefaultTimeout(30_000);

const MODEL: ModelInfo = {
  id: "fork-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Fork Test",
  agentAlias: "Forky",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

/** Answers "reply N"; waits on `gate` first while one is set. Records forks. */
class ScriptedAdapter implements ModelProviderAdapter {
  readonly calls: StreamRequest[] = [];
  readonly forks: Array<[string, string]> = [];
  gate: Promise<void> | null = null;
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls.push(req);
    const n = this.calls.length;
    if (this.gate) await this.gate;
    yield { type: "text_delta", delta: `reply ${n}` };
    yield { type: "done", stopReason: "stop" };
  }
  fork(src: string, dst: string): void {
    this.forks.push([src, dst]);
  }
}

let scratch: string;
let store: SessionStore;
let engine: SessionEngine;
let adapter: ScriptedAdapter;
let events: DaemonEvent[];
const saved: Record<string, string | undefined> = {};

async function send(sessionId: string, text: string): Promise<void> {
  const { done } = await engine.submitChat({ sessionId, text });
  await done;
}

const logText = (id: string) => readFileSync(join(getSessionChatDir(store.paths, id), "session.jsonl"), "utf8");
const metaOf = (id: string) => JSON.parse(readFileSync(join(getSessionChatDir(store.paths, id), "meta.json"), "utf8")) as SessionMeta;
const userTexts = async (id: string) => (await store.readLog(id)).flatMap((e) => (e.type === "user" ? [e.text] : []));

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; !check(); i++) {
    if (i > 500) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

beforeEach(async () => {
  scratch = realpathSync(await mkdtemp(join(tmpdir(), "teacode-fork-")));
  const home = join(scratch, "home");
  mkdirSync(home);
  // A scratch home and storage: never the real ~/.chat, ~/.tmp or ~/teacode.
  for (const key of ["HOME", "USERPROFILE", "TEACODE_HOME", "TEACODE_CHAT_DIR", "TEACODE_TMP_DIR", "TEACODE_SESSIONS_ROOT"]) saved[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.TEACODE_HOME = join(scratch, "teacode-home");
  process.env.TEACODE_CHAT_DIR = join(scratch, "chat");
  process.env.TEACODE_TMP_DIR = join(scratch, "tmp");
  delete process.env.TEACODE_SESSIONS_ROOT;
  store = new SessionStore({ chatRoot: join(scratch, "chat"), tmpRoot: join(scratch, "tmp") });
  adapter = new ScriptedAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[MODEL.provider, adapter]]) });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({ store, registry });
  events = [];
  engine.onEvent((e) => events.push(e));
});

afterEach(async () => {
  await engine.shutdown();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
});

describe("forking a finished session", () => {
  test("copies the conversation, rewrites paths, leaves the source's runs and folder behind", async () => {
    const src = (await engine.createSession()).id;
    await send(src, "hello there");
    const srcChat = getSessionChatDir(store.paths, src);
    const srcTmp = getSessionTmpDir(store.paths, src);

    // A media file and a tool log the log points at, absolute and in display form.
    mkdirSync(join(srcChat, "media"), { recursive: true });
    writeFileSync(join(srcChat, "media", "pic.png"), "png");
    mkdirSync(srcTmp, { recursive: true });
    writeFileSync(join(srcTmp, "sh-1.log"), "output");
    await store.appendLog(src, {
      type: "tool_result",
      toolCallId: "c1",
      toolName: "bash",
      content: `see ${join(srcTmp, "sh-1.log")}`,
      logPath: join(srcTmp, "sh-1.log"),
      media: [{ kind: "image", path: join(srcChat, "media", "pic.png"), mimeType: "image/png" }],
    });
    await store.appendLog(src, { type: "note", note: `pic at ~/.chat/${src}/media/pic.png, not ~/.chat/${src}x/a.md` });
    // Things that belong to the source's runs.
    writeFileSync(join(srcChat, "ask-aaaa1111.md"), '---\nid: "aaaa1111"\nstatus: "answered"\n---\n\nQ');
    writeFileSync(join(srcChat, "ask-bbbb2222.md"), '---\nid: "bbbb2222"\nstatus: "pending"\n---\n\nQ');
    writeFileSync(join(srcChat, "schedule.json"), "[]");
    mkdirSync(join(srcChat, "archive", "x"), { recursive: true });
    mkdirSync(join(srcChat, "sub-helper"), { recursive: true });
    mkdirSync(join(srcTmp, "sub-helper"), { recursive: true });
    const meta = (await store.loadMeta(src))!;
    expect(meta.autoCwd).toBeTruthy();
    meta.browsers = [{ id: "b1", tabId: "t1", url: "https://example.com", title: "Ex" } as NonNullable<SessionMeta["browsers"]>[number]];
    meta.pinnedSections = [toDisplayPath(store.paths, join(srcChat, "response-00001.md"))];
    await store.saveMeta(meta);

    const srcLogBefore = logText(src);
    const srcMetaBefore = readFileSync(join(srcChat, "meta.json"), "utf8");
    const srcFilesBefore = readdirSync(srcChat).sort();
    events = [];

    const fork = await engine.forkSession(src);
    expect(fork.id).not.toBe(src);
    expect(fork.id).toMatch(/^[0-9a-f]{8}$/);
    expect(fork.title).toBe(`${meta.title} (fork)`);
    // Announced the way a new session is.
    expect(events.some((e) => e.type === "session.updated" && e.session.id === fork.id)).toBe(true);
    expect(adapter.forks).toEqual([[src, fork.id]]);

    const forkMeta = metaOf(fork.id);
    expect(forkMeta.id).toBe(fork.id);
    expect(forkMeta.cwd).toBe(meta.cwd);
    expect(forkMeta.autoCwd).toBeUndefined();
    expect(forkMeta.browsers).toBeUndefined();
    expect(forkMeta.inFlightTurnId).toBeNull();
    expect(forkMeta.activeAgents).toEqual(meta.activeAgents);
    expect(forkMeta.nextResponseSeq).toBe(meta.nextResponseSeq);
    expect(forkMeta.pinnedSections).toEqual([`~/.chat/${fork.id}/response-00001.md`]);

    const forkChat = getSessionChatDir(store.paths, fork.id);
    const forkTmp = getSessionTmpDir(store.paths, fork.id);
    const forkLog = await store.readLog(fork.id);
    const srcLog = await store.readLog(src);
    expect(forkLog.map((e) => e.id)).toEqual(srcLog.map((e) => e.id));
    const result = forkLog.find((e) => e.type === "tool_result");
    expect(result?.type === "tool_result" && result.logPath).toBe(join(forkTmp, "sh-1.log"));
    expect(result?.type === "tool_result" && result.content).toBe(`see ${join(forkTmp, "sh-1.log")}`);
    expect(result?.type === "tool_result" && result.media?.[0]?.path).toBe(join(forkChat, "media", "pic.png"));
    const note = forkLog.findLast((e) => e.type === "note");
    // Only the source's own id is rewritten, not a longer one that starts with it.
    expect(note?.type === "note" && note.note).toBe(`pic at ~/.chat/${fork.id}/media/pic.png, not ~/.chat/${src}x/a.md`);
    expect(readFileSync(join(forkChat, "media", "pic.png"), "utf8")).toBe("png");
    expect(readFileSync(join(forkTmp, "sh-1.log"), "utf8")).toBe("output");

    const forkFiles = readdirSync(forkChat);
    for (const f of srcFilesBefore.filter((n) => /^response-\d+\.md$/.test(n))) expect(forkFiles).toContain(f);
    expect(forkFiles).toContain("ask-aaaa1111.md");
    expect(forkFiles).not.toContain("ask-bbbb2222.md");
    expect(forkFiles).not.toContain("schedule.json");
    expect(forkFiles).not.toContain("archive");
    expect(forkFiles).not.toContain("sub-helper");
    expect(existsSync(join(forkTmp, "sub-helper"))).toBe(false);

    // The source is untouched.
    expect(logText(src)).toBe(srcLogBefore);
    expect(readFileSync(join(srcChat, "meta.json"), "utf8")).toBe(srcMetaBefore);
    expect(readdirSync(srcChat).sort()).toEqual(srcFilesBefore);

    // Deleting the fork leaves the source's folder alone.
    await engine.deleteSession(fork.id);
    expect(existsSync(meta.cwd!)).toBe(true);
  });

  test("a given title is the user's", async () => {
    const src = (await engine.createSession({ title: "Original" })).id;
    const fork = await engine.forkSession(src, { title: "  Try the other way " });
    expect(fork.title).toBe("Try the other way");
    expect(metaOf(fork.id).userTitle).toBe(true);
    expect((await engine.forkSession(src)).title).toBe("Original (fork)");
  });

  test("the fork carries on on its own", async () => {
    const src = (await engine.createSession()).id;
    await send(src, "first question");
    const fork = await engine.forkSession(src);
    const srcLogBefore = logText(src);

    await send(fork.id, "only in the fork");
    const req = adapter.calls.at(-1)!;
    expect(req.sessionId).toBe(fork.id);
    const prompt = req.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
    expect(prompt).toContain("first question");
    expect(prompt).toContain("reply 1");
    expect(prompt).toContain("only in the fork");

    expect(logText(src)).toBe(srcLogBefore);
    expect(await userTexts(fork.id)).toEqual(["first question", "only in the fork"]);

    await send(src, "only in the source");
    expect(await userTexts(src)).toEqual(["first question", "only in the source"]);
    expect(await userTexts(fork.id)).toEqual(["first question", "only in the fork"]);
  });
});

describe("forking mid-turn", () => {
  test("the log ends at the last finished turn; what the running turn wrote stays out", async () => {
    const src = (await engine.createSession()).id;
    await send(src, "finished one");
    const finishedEntries = (await store.readLog(src)).length;

    let release!: () => void;
    adapter.gate = new Promise<void>((r) => (release = r));
    const { done } = await engine.submitChat({ sessionId: src, text: "still running" });
    await until(() => adapter.calls.length === 2, "the second turn to start");
    // A section the running turn has written so far.
    await store.appendLog(src, { type: "section_author", sectionId: "response-00099", author: { agent: "Forky" } as never });
    writeFileSync(join(getSessionChatDir(store.paths, src), "response-00099.md"), "half done");
    expect(metaOf(src).inFlightTurnId).toBeTruthy();

    const fork = await engine.forkSession(src);
    const forkLog = await store.readLog(fork.id);
    expect(forkLog).toHaveLength(finishedEntries);
    expect(forkLog.at(-1)?.type).toBe("turn");
    expect(await userTexts(fork.id)).toEqual(["finished one"]);
    expect(existsSync(join(getSessionChatDir(store.paths, fork.id), "response-00099.md"))).toBe(false);
    expect(metaOf(fork.id).inFlightTurnId).toBeNull();
    // The vendor's conversation already holds part of the running turn: not forked.
    expect(adapter.forks).toEqual([]);

    adapter.gate = null;
    release();
    await done;
    expect(await userTexts(src)).toEqual(["finished one", "still running"]);
    expect(await userTexts(fork.id)).toEqual(["finished one"]);
  });
});

describe("what can't be forked", () => {
  test("a session that doesn't exist", async () => {
    await expect(engine.forkSession("nope1234")).rejects.toThrow("Session nope1234 not found");
    await expect(engine.forkSession("../etc")).rejects.toThrow("not found");
  });

  test("a session on another device", async () => {
    await expect(engine.forkSession("@laptop/abcd1234")).rejects.toThrow("another device");
  });
});
