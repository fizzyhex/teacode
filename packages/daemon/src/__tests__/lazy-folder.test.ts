import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import {
  absoluteSessionsRoot,
  defaultSessionsRoot,
  displayFolder,
  lazyFolderName,
  lazyFolderSlug,
  removeEmptyFolder,
} from "../storage/session-folder.ts";
import { readSettings, writeSettings } from "../storage/settings.ts";

// A new session without a folder gets a lazy default one: named when it is created,
// made on disk (and set as the cwd) by the first message.

const MODEL: ModelInfo = {
  id: "claude-test",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Claude Test",
  agentAlias: "Claude",
  contextWindow: 200_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
};

/** Runs `command` in the shell on its first call, then answers. */
class ShellThenDone implements ModelProviderAdapter {
  calls = 0;
  constructor(private readonly command: string) {}
  async *stream(_req: StreamRequest): AsyncIterable<StreamChunk> {
    if (this.calls++ === 0) {
      yield { type: "tool_call_done", id: "call-1", name: "bash", arguments: { command: this.command, yield: 30 } };
      yield { type: "done", stopReason: "toolUse" };
      return;
    }
    yield { type: "text_delta", delta: "done" };
    yield { type: "done", stopReason: "stop" };
  }
}

let scratch: string;
let home: string;
let sessionsRoot: string;
let store: SessionStore;
let engine: SessionEngine;
const saved: Record<string, string | undefined> = {};

function useEngine(command = "echo hi > marker.txt"): void {
  const registry = new ModelRegistry({
    enableAgyProbe: false,
    customAdapters: new Map([[MODEL.provider, new ShellThenDone(command)]]),
  });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({ store, registry });
}

async function send(sessionId: string, text: string, extra: { cwd?: string | null } = {}): Promise<void> {
  const { done } = await engine.submitChat({ sessionId, text, ...extra });
  await done;
}

const sessionDirs = () => (existsSync(sessionsRoot) ? readdirSync(sessionsRoot) : []);

beforeEach(async () => {
  scratch = realpathSync(await mkdtemp(join(tmpdir(), "teacode-lazy-")));
  home = join(scratch, "home");
  mkdirSync(home);
  // A scratch home, so `~` and `~/teacode` never reach the real one.
  for (const key of ["HOME", "USERPROFILE", "TEACODE_HOME", "TEACODE_SESSIONS_ROOT"]) saved[key] = process.env[key];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.TEACODE_HOME = join(scratch, "teacode-home");
  delete process.env.TEACODE_SESSIONS_ROOT;
  sessionsRoot = join(home, "teacode");
  store = new SessionStore({ chatRoot: join(scratch, "chat"), tmpRoot: join(scratch, "tmp") });
  useEngine();
});

afterEach(async () => {
  await engine.shutdown();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(scratch, { recursive: true, force: true }).catch(() => {});
});

describe("the home folder here is the scratch one", () => {
  test("so these tests can't touch the real ~/teacode", () => {
    expect(homedir()).toBe(home);
    expect(absoluteSessionsRoot("~/teacode")).toBe(sessionsRoot);
    expect(defaultSessionsRoot()).toBe("~/teacode");
  });
});

describe("folder names", () => {
  test("slug: the first few meaningful words", () => {
    expect(lazyFolderSlug("Can you help me find a tennis ball?")).toBe("find-tennis-ball");
    expect(lazyFolderSlug("Refactor the payment service into smaller modules, please")).toBe("refactor-payment-service-into");
    expect(lazyFolderSlug("@Claude  fix `rm -rf /` https://example.com/x now")).toBe("fix-now");
    expect(lazyFolderSlug("/review Crème brûlée recipe")).toBe("creme-brulee-recipe");
  });

  test("slug: nothing to name it by", () => {
    expect(lazyFolderSlug("")).toBe("");
    expect(lazyFolderSlug("@Claude @Codex")).toBe("");
    expect(lazyFolderSlug("你好，世界")).toBe("");
    expect(lazyFolderSlug("???")).toBe("");
  });

  test("slug stays short and folder-safe", () => {
    const slug = lazyFolderSlug("Supercalifragilisticexpialidocious antidisestablishmentarianism pneumonoultramicroscopic");
    expect(slug.length).toBeLessThanOrEqual(32);
    expect(slug).toMatch(/^[a-z0-9-]+$/);
  });

  test("name: date, words, session id; just the id without words", () => {
    const now = new Date(2026, 11, 8, 9, 30);
    expect(lazyFolderName("ab12cd34", "Find a tennis ball", now)).toBe("2026-12-08-find-tennis-ball-ab12cd34");
    expect(lazyFolderName("ab12cd34", "", now)).toBe("ab12cd34");
  });

  test("display form: ~/ under home, absolute elsewhere", () => {
    expect(displayFolder(join(home, "teacode", "x"))).toBe("~/teacode/x");
    expect(displayFolder(home)).toBe("~");
    expect(displayFolder(join(scratch, "elsewhere"))).toBe(join(scratch, "elsewhere").replaceAll("\\", "/"));
  });
});

describe("sessionsRoot setting", () => {
  test("defaults to ~/teacode; settings.json overrides; blank falls back", () => {
    const dir = process.env.TEACODE_HOME!;
    mkdirSync(dir, { recursive: true });
    expect(readSettings(dir).sessionsRoot).toBe("~/teacode");
    writeSettings(dir, { sessionsRoot: "~/work/sessions" });
    expect(readSettings(dir).sessionsRoot).toBe("~/work/sessions");
    expect(defaultSessionsRoot()).toBe("~/work/sessions");
    expect(absoluteSessionsRoot("~/work/sessions")).toBe(join(home, "work", "sessions"));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ sessionsRoot: "  " }));
    expect(readSettings(dir).sessionsRoot).toBe("~/teacode");
  });

  test("a new session's folder is made under the configured root", async () => {
    mkdirSync(process.env.TEACODE_HOME!, { recursive: true });
    writeSettings(process.env.TEACODE_HOME!, { sessionsRoot: "~/elsewhere" });
    const created = await engine.createSession();
    expect(created.pendingCwd).toBe(`~/elsewhere/${created.id}`);
    await send(created.id, "Plan a trip to Lisbon");
    const meta = (await store.loadMeta(created.id))!;
    expect(meta.cwd!.startsWith(join(home, "elsewhere"))).toBe(true);
    expect(existsSync(meta.cwd!)).toBe(true);
  });
});

describe("a new session without a folder", () => {
  test("is named but not made until the first message", async () => {
    const created = await engine.createSession();
    expect(created.cwd).toBeUndefined();
    expect(created.pendingCwd).toBe(`~/teacode/${created.id}`);
    const listed = (await engine.listSessions()).find((s) => s.id === created.id)!;
    expect(listed.pendingCwd).toBe(`~/teacode/${created.id}`);
    expect(existsSync(sessionsRoot)).toBe(false);
  });

  test("first message makes it, sets the cwd, and the shell runs in it", async () => {
    const created = await engine.createSession();
    await send(created.id, "Can you help me find a tennis ball?");

    const meta = (await store.loadMeta(created.id))!;
    const name = sessionDirs()[0]!;
    expect(sessionDirs()).toHaveLength(1);
    expect(name).toMatch(new RegExp(`^\\d{4}-\\d{2}-\\d{2}-find-tennis-ball-${created.id}$`));
    expect(meta.cwd).toBe(join(sessionsRoot, name));
    expect(meta.autoCwd).toBe(meta.cwd);
    expect(meta.cwdPending).toBe(false);
    expect(existsSync(meta.cwd!)).toBe(true);
    // The model's shell started in the new folder.
    expect(existsSync(join(meta.cwd!, "marker.txt"))).toBe(true);
    // Clients are told: a folder now, nothing pending.
    const summary = (await engine.listSessions()).find((s) => s.id === created.id)!;
    expect(summary.cwd).toBe(meta.cwd);
    expect(summary.pendingCwd).toBeUndefined();
  });

  test("the name stays once made, through later messages", async () => {
    const created = await engine.createSession();
    await send(created.id, "Find a tennis ball");
    const first = (await store.loadMeta(created.id))!.cwd;
    await send(created.id, "Now find a golf ball instead");
    expect((await store.loadMeta(created.id))!.cwd).toBe(first);
    expect(sessionDirs()).toHaveLength(1);
  });

  test("a message with no words gives a folder named by the session id", async () => {
    const created = await engine.createSession();
    await send(created.id, "@Claude");
    expect(sessionDirs()).toEqual([created.id]);
  });

  test("a client that sends cwd null (as older ones do) still gets the default", async () => {
    const created = await engine.createSession();
    await send(created.id, "Sort my receipts", { cwd: null });
    const meta = (await store.loadMeta(created.id))!;
    expect(meta.cwd).toBe(join(sessionsRoot, sessionDirs()[0]!));
  });

  test("a folder sent with the first message is used, and nothing is made", async () => {
    const mine = join(scratch, "mine");
    mkdirSync(mine);
    const created = await engine.createSession();
    await send(created.id, "Look around", { cwd: mine });
    const meta = (await store.loadMeta(created.id))!;
    expect(meta.cwd).toBe(mine);
    expect(meta.cwdPending).toBe(false);
    expect(meta.autoCwd).toBeUndefined();
    expect(existsSync(sessionsRoot)).toBe(false);
    expect(existsSync(join(mine, "marker.txt"))).toBe(true);
  });

  test("a folder picked before the first message is used, and nothing is made", async () => {
    const mine = join(scratch, "picked");
    mkdirSync(mine);
    const created = await engine.createSession();
    const summary = await engine.setSessionCwd(created.id, mine);
    expect(summary.cwd).toBe(mine);
    expect(summary.pendingCwd).toBeUndefined();
    await send(created.id, "Look around");
    expect(existsSync(sessionsRoot)).toBe(false);
    expect(existsSync(join(mine, "marker.txt"))).toBe(true);
  });

  test("a session created with a folder never has a pending one", async () => {
    const mine = join(scratch, "given");
    mkdirSync(mine);
    const created = await engine.createSession({ cwd: mine });
    expect(created.cwd).toBe(mine);
    expect(created.pendingCwd).toBeUndefined();
    await send(created.id, "Go");
    expect(existsSync(sessionsRoot)).toBe(false);
  });

  test("a terminal opened before the first message gets the folder too", async () => {
    const created = await engine.createSession();
    const meta = await engine.ensureSessionFolder(created.id);
    expect(existsSync(meta.cwd!)).toBe(true);
    expect(meta.cwd).toBe(join(sessionsRoot, created.id));
    // Asking again changes nothing.
    expect((await engine.ensureSessionFolder(created.id, "Something else entirely")).cwd).toBe(meta.cwd);
  });
});

describe("unsetting the folder", () => {
  test("sets ~ explicitly: no folder is made, and the shell runs in home", async () => {
    const created = await engine.createSession();
    const unset = await engine.setSessionCwd(created.id, null);
    expect(unset.cwd).toBe("~");
    expect(unset.pendingCwd).toBeUndefined();
    await send(created.id, "Tidy my downloads");
    expect(existsSync(sessionsRoot)).toBe(false);
    expect((await store.loadMeta(created.id))!.cwd).toBe("~");
    expect(existsSync(join(home, "marker.txt"))).toBe(true);
  });

  test("a client that keeps sending cwd null doesn't undo it", async () => {
    const created = await engine.createSession();
    await send(created.id, "Find a tennis ball");
    const folder = (await store.loadMeta(created.id))!.cwd;
    await send(created.id, "again", { cwd: null });
    expect((await store.loadMeta(created.id))!.cwd).toBe(folder);
  });

  test("a made folder can be unset too, and is still cleaned up with the session", async () => {
    const created = await engine.createSession();
    await send(created.id, "Find a tennis ball");
    const folder = (await store.loadMeta(created.id))!.cwd!;
    // Not empty: the shell left a marker. Clear it so only the cleanup rule decides.
    await rm(join(folder, "marker.txt"));
    expect((await engine.setSessionCwd(created.id, null)).cwd).toBe("~");
    await engine.deleteSession(created.id);
    expect(existsSync(folder)).toBe(false);
  });
});

describe("deleting a session", () => {
  test("before anything was sent leaves nothing behind", async () => {
    const created = await engine.createSession();
    await engine.deleteSession(created.id);
    expect(existsSync(sessionsRoot)).toBe(false);
    expect(await store.loadMeta(created.id)).toBeNull();
  });

  test("removes its folder when it is still empty", async () => {
    const created = await engine.createSession();
    const meta = await engine.ensureSessionFolder(created.id, "Find a tennis ball");
    expect(existsSync(meta.cwd!)).toBe(true);
    await engine.deleteSession(created.id);
    expect(existsSync(meta.cwd!)).toBe(false);
    // Only that folder: the root stays.
    expect(existsSync(sessionsRoot)).toBe(true);
  });

  test("never removes a folder with anything in it", async () => {
    const created = await engine.createSession();
    await send(created.id, "Find a tennis ball");
    const folder = (await store.loadMeta(created.id))!.cwd!;
    expect(readdirSync(folder)).toEqual(["marker.txt"]);
    await engine.deleteSession(created.id);
    expect(existsSync(join(folder, "marker.txt"))).toBe(true);
  });

  test("never removes a folder the user picked, empty or not", async () => {
    const mine = join(scratch, "mine");
    mkdirSync(mine);
    const created = await engine.createSession({ cwd: mine });
    await engine.deleteSession(created.id);
    expect(existsSync(mine)).toBe(true);
  });

  test("never removes a folder that was already there", async () => {
    mkdirSync(join(sessionsRoot, "x"), { recursive: true });
    const created = await engine.createSession({ title: "t" });
    // The id-named folder exists beforehand (nothing in it yet).
    mkdirSync(join(sessionsRoot, created.id));
    const meta = await engine.ensureSessionFolder(created.id, "");
    expect(meta.cwd).toBe(join(sessionsRoot, created.id));
    expect(meta.autoCwd).toBeUndefined();
    await engine.deleteSession(created.id);
    expect(existsSync(join(sessionsRoot, created.id))).toBe(true);
  });

  test("removeEmptyFolder only takes empty folders", async () => {
    const empty = join(scratch, "empty");
    const full = join(scratch, "full");
    mkdirSync(empty);
    mkdirSync(full);
    writeFileSync(join(full, "keep.txt"), "x");
    expect(await removeEmptyFolder(empty)).toBe(true);
    expect(await removeEmptyFolder(full)).toBe(false);
    expect(await removeEmptyFolder(join(scratch, "missing"))).toBe(false);
    expect(existsSync(join(full, "keep.txt"))).toBe(true);
  });
});

describe("sessions from before lazy folders", () => {
  test("a session with no cwd and no pending folder keeps working in home", async () => {
    // As an older daemon left it: no cwd, none of the new fields, already has messages.
    const meta = await store.createSession({ cwd: join(scratch, "tmp-cwd"), title: "Old" });
    delete meta.cwd;
    delete meta.cwdPending;
    await store.saveMeta(meta);
    const reloaded = (await store.loadMeta(meta.id))!;
    expect(reloaded.cwd).toBeUndefined();
    expect(reloaded.cwdPending).toBeUndefined();

    await send(meta.id, "Hello again");
    const after = (await store.loadMeta(meta.id))!;
    expect(after.cwd).toBeUndefined();
    expect(after.cwdPending).toBeUndefined();
    expect(existsSync(sessionsRoot)).toBe(false);
    expect(existsSync(join(home, "marker.txt"))).toBe(true);
    const summary = (await engine.listSessions()).find((s) => s.id === meta.id)!;
    expect(summary.cwd).toBeUndefined();
    expect(summary.pendingCwd).toBeUndefined();
  });
});
