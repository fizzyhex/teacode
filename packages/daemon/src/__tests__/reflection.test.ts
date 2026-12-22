import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReflectionTimelineSchema, RpcErrorCodes, type CacheStats, type ReflectionTimeline, type ToolRunInfo } from "@teacode/protocol";
import { METHOD_RULES } from "../auth/authorization.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import { commitRunFrom, printedHashes } from "../reflection/commit-runs.ts";
import { claimTo } from "../reflection/commits.ts";
import { scanLog } from "../reflection/log-scan.ts";
import { countTokens } from "../reflection/log-summary.ts";
import { BATCH } from "../reflection/picture-log.ts";
import { pixelSize } from "../reflection/pictures.ts";
import { ReflectionService } from "../reflection/reflection-service.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore, type SessionLogEntry } from "../storage/session-store.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

// Each commit is two or three git processes: slow to start on a busy Windows machine.
setDefaultTimeout(30_000);

let root: string;
let store: SessionStore;
let service: ReflectionService;
let ids = 0;

const T0 = Date.parse("2026-11-02T10:00:00.000Z");
const iso = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-reflection-"));
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  service = new ReflectionService({ store, home: join(root, "home") });
  await mkdir(join(root, "home"), { recursive: true });
});

afterEach(async () => {
  await service.stop();
  await rm(root, { recursive: true, force: true });
});

type Loose = Record<string, unknown> & { type: SessionLogEntry["type"] };
const lines = (entries: Array<[number, Loose]>) => entries.map(([m, e]) => JSON.stringify({ ...e, id: `e${++ids}`, parentId: null, timestamp: iso(m) }) + "\n").join("");
const logFile = (id: string, sub = "") => join(root, "chat", id, sub, "session.jsonl");

async function session(id: string, entries: Array<[number, Loose]>, meta: Record<string, unknown> = {}): Promise<void> {
  await mkdir(join(root, "chat", id), { recursive: true });
  const last = entries.at(-1)?.[0] ?? 0;
  await writeFile(join(root, "chat", id, "meta.json"), JSON.stringify({ id, title: `Session ${id}`, cwd: root, createdAt: iso(-1), updatedAt: iso(last), pinnedSections: [], activeAgents: [], ...meta }));
  await writeFile(logFile(id), lines(entries));
}

const user = (text = "hi", extra = {}): Loose => ({ type: "user", text, mentions: [], ...extra });
const usage = (input: number, output: number, read = 0, write = 0): CacheStats => ({ inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write, cacheHitRate: 0 });
const reply = (u?: CacheStats, text = "ok", model = "claude-code/opus"): Loose => ({ type: "assistant", agent: "ClaudeCode", model, text, ...(u ? { usage: u } : {}) });
const turn = (minutes: number, perf?: CacheStats, model = "claude-code/opus"): Loose => ({
  type: "turn", turnId: `t${++ids}`, startedAt: iso(0), finishedAt: iso(minutes), durationMs: minutes * 60_000, model, ...(perf ? { perf: { steps: 1, toolCalls: 0, ...perf } } : {}),
});
const tool = (info: Partial<ToolRunInfo>): Loose => ({
  type: "tool_state", tool: { id: `tool${++ids}`, sessionId: "s", tool: "bash", title: "x", status: "completed", startedAt: iso(0), finishedAt: iso(1), ...info },
});
const read = (path: string, name = "read"): Loose => tool({ tool: name, imagePath: path, mediaPath: path, mediaKind: "image" });

const posted = (path: string): Loose => user("look", { attachments: [{ id: "m", name: "image #1", kind: "image", mimeType: "image/bmp", path, displayPath: path, sizeBytes: 1 }] });

/** A BMP's header, `size` pixels square, told apart by `fill`. */
async function picture(name: string, size = 200, fill = name): Promise<string> {
  const path = join(root, name);
  const b = Buffer.alloc(300);
  b.write("BM", 0, "latin1");
  b.writeInt32LE(size, 18);
  b.writeInt32LE(size, 22);
  b.write(fill, 60);
  await writeFile(path, b);
  return path;
}

const gitEnv = (at?: number) => ({
  ...process.env, GIT_CONFIG_GLOBAL: join(root, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
  ...(at === undefined ? {} : { GIT_AUTHOR_DATE: iso(at), GIT_COMMITTER_DATE: iso(at) }),
});
function git(cwd: string, args: string[], at?: number): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv(at), stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString();
}
async function repo(name: string): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir);
  await writeFile(join(root, "gitconfig"), "[user]\n\tname = Robin\n\temail = robin@example.com\n");
  git(dir, ["init", "-q", "-b", "main"]);
  await commit(dir, "Start", -600);
  return dir;
}
async function commit(dir: string, subject: string, at: number, text = `${subject}\n`): Promise<string> {
  await writeFile(join(dir, `f${++ids}.txt`), text);
  git(dir, ["add", "-A"]);
  return git(dir, ["commit", "-m", subject], at);
}
const one = async (id: string) => (await service.timeline({ limit: 100 })).sessions.find((s) => s.id === id)!;

describe("a session's figures", () => {
  test("prompts, turn time and agents, leaving out what the user took back and a parent agent's messages", async () => {
    await session("a", [
      [0, user()],
      [1, { type: "section_author", sectionId: "r1", author: { agent: "ClaudeCode", provider: "claude-code", model: "opus", label: "Claude Code" } }],
      [1, reply()],
      [2, turn(2)],
      [3, user("from a parent", { sender: "parent" })],
      [4, { type: "assistant", agent: "Qwen", model: "ollama/qwen", text: "ok" }],
      [5, turn(1.5)],
    ]);
    await appendFile(logFile("a"), JSON.stringify({ id: "gone", timestamp: iso(6), type: "user", text: "oops", mentions: [], delivery: "unread" }) + "\n");
    await appendFile(logFile("a"), JSON.stringify({ id: "x", timestamp: iso(6), type: "message_state", messageId: "gone", change: "retract" }) + "\n{\"type\":\"user\",\"te");
    expect(await one("a")).toMatchObject({
      prompts: 1,
      activeMs: 210_000,
      agents: [{ label: "Claude Code", provider: "claude-code" }, { label: "Qwen", provider: "ollama" }],
    });
  });

  test("tokens count once: the turn's sum, or its replies' where it has none, and a repeated reading not at all", async () => {
    await session("a", [
      [0, user()],
      [1, reply(usage(10, 5, 100, 7))],
      [2, reply(usage(20, 6, 200, 0))],
      [3, turn(3, usage(30, 11, 300, 7))],
      [4, reply(usage(1, 2, 3, 4))],
      [4, reply(usage(1, 2, 3, 4))],
      [5, turn(1)],
      // Cut off: never got its turn's end.
      [6, reply(usage(100, 50))],
    ]);
    expect((await one("a")).tokens).toEqual({ input: 37 + 5 + 100, output: 11 + 2 + 50, cacheRead: 303 });
  });

  test("tokens are fresh input whatever the provider counts, and absent when none were recorded", async () => {
    expect(countTokens(usage(12, 9, 500, 30), "claude-code/opus")).toEqual({ input: 42, output: 9, cacheRead: 500 });
    // Copilot's input already holds both.
    expect(countTokens(usage(530, 9, 400, 100), "copilot/gpt")).toEqual({ input: 130, output: 9, cacheRead: 400 });
    expect(countTokens(usage(530, 9, 400, 100), "remote:dev-1:copilot/gpt")?.input).toBe(130);
    // A context size standing in for an agent that reports no usage.
    expect(countTokens(usage(48_000, 0), "cursor/x")).toBeNull();
    await session("none", [[0, user()], [1, reply(usage(48_000, 0))], [2, turn(2, usage(48_000, 0))]]);
    expect(await one("none")).not.toHaveProperty("tokens");
  });

  test("Codex turns from before whole turns were counted are left out, and what's left says it is partial", async () => {
    const codex = "codex/gpt";
    const old = usage(300, 40, 9000);
    const whole = { ...usage(500, 60, 90_000), wholeTurn: true };
    await session("old", [[0, user()], [1, reply(old, "ok", codex)], [2, turn(2, old, codex)]]);
    expect(await one("old")).not.toHaveProperty("tokens");
    await session("new", [[0, user()], [1, reply(whole, "ok", codex)], [2, turn(2, whole, codex)]]);
    expect((await one("new")).tokens).toEqual({ input: 500, output: 60, cacheRead: 90_000 });
    await session("mixed", [
      [0, user()], [1, reply(old, "ok", codex)], [2, turn(2, old, codex)],
      [3, user()], [4, reply(whole, "ok", codex)], [5, turn(1, whole, codex)],
      [6, user()], [7, reply(usage(5, 5))], [8, turn(1, usage(5, 5))],
    ]);
    expect((await one("mixed")).tokens).toEqual({ input: 505, output: 65, cacheRead: 90_000, partial: true });
    // Nor from a linked device that still counts the old way.
    expect(countTokens(old, "remote:dev-1:codex/gpt")).toEqual({ input: 0, output: 0, cacheRead: 0, partial: true });
    // A reply nobody counted makes the rest a part too; a turn that never got one doesn't.
    await session("some", [[0, user()], [1, reply(usage(5, 5))], [2, turn(1, usage(5, 5))], [3, user()], [4, turn(1)]]);
    expect((await one("some")).tokens).toEqual({ input: 5, output: 5, cacheRead: 0 });
    await appendFile(logFile("some"), lines([[5, user()], [6, reply()], [7, turn(1)]]));
    expect((await one("some")).tokens).toEqual({ input: 5, output: 5, cacheRead: 0, partial: true });
  });

  test("subagents add tokens but no prompts or time; a side question's copied start is not counted", async () => {
    await session("a", [[0, user()], [1, reply(usage(1, 1))], [2, turn(2, usage(1, 1))]]);
    for (const [sub, createdAt] of [["sub-x", iso(0)], ["sub-btw-1", iso(5)]] as const) {
      await mkdir(join(root, "chat", "a", sub));
      await writeFile(join(root, "chat", "a", sub, "meta.json"), JSON.stringify({ id: sub.slice(4), createdAt }));
      await writeFile(logFile("a", sub), lines([[1, reply(usage(1000, 1000))], [6, user()], [6, reply(usage(10, 10))], [7, turn(1, usage(10, 10))]]));
    }
    // sub-x: its reply without a turn's end and its turn; the side question: its own turn only.
    const s = await one("a");
    expect(s).toMatchObject({ prompts: 1, activeMs: 120_000 });
    expect(s.tokens?.output).toBe(1 + 10 + 10);
  });

  test("a fork counts only what came after it; /clear keeps the figures but not the pictures", async () => {
    const pic = await picture("a.bmp");
    await session("fork", [[0, user()], [1, turn(1, usage(5, 5))], [10, user()], [11, turn(1, usage(7, 7))]], { createdAt: iso(9) });
    expect(await one("fork")).toMatchObject({ prompts: 1, activeMs: 60_000, tokens: { output: 7 } });

    await session("c", [[0, user()], [0, read(pic)], [1, turn(1, usage(5, 5))]]);
    expect((await one("c")).pictures).toHaveLength(1);
    await store.archiveConversation("c");
    expect(await one("c")).toMatchObject({ prompts: 1, activeMs: 60_000, tokens: { output: 5 }, pictures: [] });
  });
});

describe("the timeline", () => {
  test("pages newest first without gaps, repeats or a trailing empty page", async () => {
    for (let i = 0; i < 25; i++) await session(`s${String(i).padStart(2, "0")}`, [[i, user()]]);
    // Two active at the same moment, across the first page's end.
    await session("tie", [[16, user()]]);
    await session("untouched", [], { updatedAt: iso(900) });
    await session("older", [], { updatedAt: iso(-1) });
    await session("lab", [[30, user()]], { lab: true });
    const seen: string[] = [];
    let page: ReflectionTimeline = await service.timeline({ limit: 9 });
    expect(page.sessions).toHaveLength(10);
    let pages = 1;
    seen.push(...page.sessions.map((s) => s.id));
    while (page.nextBefore) {
      page = await service.timeline({ limit: 9, before: page.nextBefore });
      expect(page.sessions.length).toBeGreaterThan(0);
      seen.push(...page.sessions.map((s) => s.id));
      pages++;
    }
    expect(pages).toBe(3);
    expect(seen).toHaveLength(26);
    expect(new Set(seen).size).toBe(26);
    expect(seen[0]).toBe("s24");
    expect(seen).not.toContain("lab");
    // An offset means the same moment.
    const offset = await service.timeline({ limit: 1, before: "2026-11-02T12:05:00+02:00" });
    expect(offset.sessions[0]?.id).toBe("s04");
  });

  test("summaries are kept on disk, carried on when a log grows, redone when it is replaced, dropped with the session", async () => {
    await session("a", [[0, user()], [1, turn(1)]]);
    await session("b", [[0, user()]]);
    expect((await one("a")).prompts).toBe(1);
    await service.stop();
    const file = join(root, "home", "reflection.json");
    const kept = JSON.parse(await readFile(file, "utf8"));
    expect(Object.keys(kept.logs).sort()).toEqual(["a/session.jsonl", "b/session.jsonl"]);

    // Taken from the cache while the file is as it was: a marked cache shows through.
    kept.logs["a/session.jsonl"].summary.prompts = 41;
    await writeFile(file, JSON.stringify(kept));
    service = new ReflectionService({ store, home: join(root, "home") });
    expect((await one("a")).prompts).toBe(41);
    // Grown: read on from there.
    await appendFile(logFile("a"), lines([[2, user()]]));
    expect((await one("a")).prompts).toBe(42);
    // Same size, another time: read again.
    const st = await stat(logFile("a"));
    await utimes(logFile("a"), st.atime, new Date(st.mtimeMs + 5000));
    expect((await one("a")).prompts).toBe(2);
    // Replaced by a longer one.
    await writeFile(logFile("a"), lines(Array.from({ length: 9 }, (_, i) => [i, user("another text")])));
    expect((await one("a")).prompts).toBe(9);

    await store.deleteSession("a");
    service.forget("a");
    expect((await service.timeline({ limit: 9 })).sessions.map((s) => s.id)).toEqual(["b"]);
    await service.stop();
    expect(Object.keys(JSON.parse(await readFile(file, "utf8")).logs)).toEqual(["b/session.jsonl"]);
  });

  test("a log longer than what is read at once, with a line longer than that, adds up", async () => {
    const long = user("é".repeat(400_000));
    await session("a", [[0, user()], [1, long], ...Array.from({ length: 3000 }, (_, i): [number, Loose] => [2, user(`message ${i} ${"ü".repeat(200)}`)])]);
    const log = await scanLog(logFile("a"), iso(-1), store.paths.tmpRoot);
    expect(log?.summary.prompts).toBe(3002);
    expect(log?.offset).toBe((await stat(logFile("a"))).size);
    const more = lines([[3, user()]]);
    await appendFile(logFile("a"), more.slice(0, 20));
    const half = await scanLog(logFile("a"), iso(-1), store.paths.tmpRoot, log!);
    expect(half?.summary.prompts).toBe(3002);
    await appendFile(logFile("a"), more.slice(20));
    expect((await scanLog(logFile("a"), iso(-1), store.paths.tmpRoot, half!))?.summary.prompts).toBe(3003);
    // What it carried on from is untouched.
    expect(log?.summary.prompts).toBe(3002);
  });
});

describe("commits", () => {
  const run = (command: string, extra: Partial<ToolRunInfo> = {}) => commitRunFrom((tool({ command, ...extra }) as unknown as { tool: ToolRunInfo }).tool);

  test("tells committing commands, the folders they name and whether they give the message", () => {
    expect(run("git status && git log --grep commit")).toBeNull();
    expect(run("git rebase main")).toBeNull();
    expect(run('git -c user.name=x -C "D:/my repo" commit -qm "A thing"')).toMatchObject({ dirs: ["D:/my repo"], message: expect.stringContaining("athing") });
    expect(run("cd /e/work && git add -A && git commit -q -m \"$(cat <<'EOF'\nA “thing”\nEOF\n)\"")).toMatchObject({ dirs: ["/e/work"], message: expect.stringContaining("athing") });
    for (const c of ["git commit -F msg.txt && python -m pytest", 'git commit -m "$MSG"', "git merge topic", 'git commit -m "a" && git cherry-pick abc1234']) {
      expect(run(c)?.message).toBeUndefined();
    }
    expect(printedHashes("[main 1a2b3c4] One\n[main (root-commit) 2b3c4d5] Two\r\n[detached HEAD 3c4d5e6] Three\nabc1234 not this")).toEqual(["1a2b3c4", "2b3c4d5", "3c4d5e6"]);
  });

  test("a printed hash beats a named subject beats the time alone, then the shorter command", () => {
    const c = { hash: "abcdef1234", subject: "Fix it", authoredAt: T0 + 30_000, committedAt: T0 + 30_000 };
    const base = { id: "r", from: T0, to: T0 + 60_000, dirs: [], hashes: [] };
    expect(claimTo(c, [base, { ...base, message: "gitcommitmfixit" }])?.rank).toBe(2);
    expect(claimTo(c, [{ ...base, from: 0, to: 1, hashes: ["abcdef1"] }])?.rank).toBe(3);
    expect(claimTo(c, [base, { ...base, to: T0 + 40_000 }])).toEqual({ rank: 1, widthMs: 40_000 });
    // It said what it committed, and this isn't it.
    expect(claimTo(c, [{ ...base, message: "gitcommitmsomethingelse" }])).toBeNull();
    expect(claimTo({ ...c, authoredAt: T0 + 90_000 }, [base])).toBeNull();
  });

  test("credits a session with what its commands committed and nothing made meanwhile", async () => {
    const dir = await repo("repo");
    const printed = await commit(dir, "Printed", 10, "1\n2\n3\n");
    await commit(dir, "By hand", 11);
    await commit(dir, "Quiet", 12);
    await commit(dir, "By someone else", 13);
    await mkdir(join(root, "tmp", "a"), { recursive: true });
    await writeFile(join(root, "tmp", "a", "t1.log"), `added\n${printed}`);
    const at = (from: number, to: number) => ({ startedAt: iso(from), finishedAt: iso(to) });
    await session("a", [
      [9, user()],
      [10, tool({ command: "git add -A; git commit -F msg", logPath: "~/.tmp/a/t1.log", ...at(9.9, 10.1) })],
      [13, tool({ command: 'git commit -qm "Quiet" && bun test', ...at(11.9, 13.5) })],
      [20, turn(11)],
    ], { cwd: dir });
    const commits = (await one("a")).commits;
    expect(commits.map((c) => c.subject)).toEqual(["Quiet", "Printed"]);
    expect(commits[1]).toEqual({ hash: git(dir, ["log", "--format=%H", "--grep=Printed"]).trim(), subject: "Printed", at: iso(10), additions: 3, deletions: 0 });
  });

  test("finds a commit again after an amend and a rebase, once, and not one no branch holds", async () => {
    const dir = await repo("repo");
    const printed = await commit(dir, "First try", 10);
    git(dir, ["commit", "-q", "--amend", "-m", "First try, better"], 20);
    git(dir, ["branch", "copy"]);
    git(dir, ["commit", "-q", "--amend", "--no-edit"], 21);
    const lost = await commit(dir, "Dropped", 22);
    git(dir, ["reset", "-q", "--hard", "HEAD~1"]);
    await session("a", [
      [9, user()],
      [10, tool({ command: 'git commit -m "First try"', output: printed, startedAt: iso(9.9), finishedAt: iso(10.1) })],
      [22, tool({ command: 'git commit -m "Dropped"', output: lost, startedAt: iso(21.9), finishedAt: iso(22.1) })],
      [23, tool({ command: 'git commit --amend -m "First try, better"', startedAt: iso(9.9), finishedAt: iso(20.1) })],
    ], { cwd: dir });
    expect((await one("a")).commits.map((c) => [c.subject, c.at])).toEqual([["First try, better", iso(10)]]);
  });

  test("a commit two sessions could have made goes to neither, or to the one with the better claim", async () => {
    const dir = await repo("repo");
    await commit(dir, "Whose", 10);
    const wide = tool({ command: "git commit -F msg", startedAt: iso(9), finishedAt: iso(11) });
    await session("a", [[8, user()], [12, wide]], { cwd: dir });
    await session("b", [[8, user()], [12, wide]], { cwd: dir });
    expect((await one("a")).commits).toEqual([]);
    expect((await one("b")).commits).toEqual([]);
    await session("b", [[8, user()], [12, tool({ command: 'git commit -m "Whose"', startedAt: iso(9), finishedAt: iso(11) })]], { cwd: dir });
    expect((await one("a")).commits).toEqual([]);
    expect((await one("b")).commits.map((c) => c.subject)).toEqual(["Whose"]);
  });

  test("a missing folder, no repository or a network path is just none; a folder the command names counts", async () => {
    const dir = await repo("elsewhere");
    await commit(dir, "Over there", 10);
    const at = { startedAt: iso(9.9), finishedAt: iso(10.1) };
    await session("gone", [[10, tool({ command: 'git commit -m "x"', ...at })], [11, user()]], { cwd: join(root, "nowhere") });
    await session("plain", [[10, tool({ command: 'cd \\\\host\\share && git commit -m "x"', ...at })], [11, user()]]);
    await session("there", [[10, tool({ command: 'cd elsewhere && git commit -qm "Over there"', ...at })], [11, user()]]);
    expect((await one("gone")).commits).toEqual([]);
    expect((await one("plain")).commits).toEqual([]);
    expect((await one("there")).commits.map((c) => c.subject)).toEqual(["Over there"]);
  });
});

describe("pictures", () => {
  test("come from messages, replies and tools; none that is gone, tiny, not a raster or on the network", async () => {
    const [a, b, c, d] = await Promise.all([picture("a.bmp"), picture("b.bmp"), picture("c d.bmp"), picture("made.bmp")]);
    const tiny = await picture("tiny.bmp", 32);
    await writeFile(join(root, "fake.png"), "not a picture at all, whatever its name says");
    await writeFile(join(root, "x.svg"), "<svg/>");
    await session("a", [
      [1, posted(a)],
      [2, read(b)],
      [3, read(d, "browser")],
      [4, reply(undefined, `Here: ![one](<${c.replaceAll("\\", "/")}>) and ![web](https://example.com/x.png), see [b](b.bmp)`)],
      [5, reply(undefined, "![same place](./b.bmp)")],
      [6, read(tiny)],
      [6, read(join(root, "fake.png"))],
      [6, read(join(root, "x.svg"))],
      [6, read(join(root, "deleted.png"))],
      [6, read("\\\\host\\share\\x.png")],
    ]);
    expect((await one("a")).pictures.map((p) => [p.path, p.source])).toEqual([[b, "posted"], [c, "posted"], [d, "made"], [a, "posted"]]);
    await rm(c);
    expect((await one("a")).pictures.map((p) => p.path)).toEqual([b, d, a]);
  });

  test("each once: read after it was posted, copied under another name, or shown in two sessions", async () => {
    const a = await picture("a.bmp");
    const copy = await picture("copy.bmp", 200, "a.bmp");
    const other = await picture("other.bmp");
    await session("a", [[1, posted(a)], [2, read(a)], [3, read(other)]]);
    await session("b", [[4, posted(copy)]]);
    expect((await one("a")).pictures.map((p) => [p.path, p.source, p.at])).toEqual([[other, "read", iso(3)], [a, "posted", iso(1)]]);
    const { pictures } = await service.pictures(8);
    expect(pictures.map((p) => [p.path, p.sessionId])).toEqual([[copy, "b"], [other, "a"]]);
    expect((await service.pictures(1)).pictures.map((p) => p.path)).toEqual([copy]);
  });

  test("a folder of captures read in one turn is one picture; at most six a session", async () => {
    await mkdir(join(root, "frames"));
    const frames = await Promise.all(Array.from({ length: BATCH + 4 }, (_, i) => picture(join("frames", `${i}.bmp`))));
    const few = await Promise.all(Array.from({ length: 7 }, (_, i) => picture(`few${i}.bmp`)));
    await session("a", [[1, user()], ...frames.map((f): [number, Loose] => [2, read(f)]), [3, turn(1)]]);
    expect((await one("a")).pictures.map((p) => p.path)).toEqual([frames.at(-1)!]);
    await session("b", few.map((f, i): [number, Loose] => [i, posted(f)]));
    expect((await one("b")).pictures.map((p) => p.path)).toEqual(few.slice(1).reverse());
  });

  test("sizes are read from each format's own header", () => {
    const at = (size: number, writes: (b: Buffer) => void) => { const b = Buffer.alloc(size); writes(b); return pixelSize(b); };
    expect(at(30, (b) => { b.write("\x89PNG\r\n\x1a\n", 0, "latin1"); b.writeUInt32BE(640, 16); b.writeUInt32BE(480, 20); })).toEqual({ width: 640, height: 480 });
    expect(at(12, (b) => { b.write("GIF89a", 0, "latin1"); b.writeUInt16LE(320, 6); b.writeUInt16LE(200, 8); })).toEqual({ width: 320, height: 200 });
    expect(at(30, (b) => { b.write("RIFF", 0); b.write("WEBPVP8X", 8); b.writeUIntLE(799, 24, 3); b.writeUIntLE(599, 27, 3); })).toEqual({ width: 800, height: 600 });
    expect(at(40, (b) => { b.set([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc2, 0, 17, 8]); b.writeUInt16BE(300, 13); b.writeUInt16BE(400, 15); })).toEqual({ width: 400, height: 300 });
    expect(pixelSize(Buffer.from("hello there, no picture"))).toBeNull();
  });
});

describe("the RPCs", () => {
  test("are the owner's alone, check their input and answer as the protocol says", async () => {
    expect(METHOD_RULES["reflection.timeline"]).toEqual({ kind: "owner" });
    expect(METHOD_RULES["reflection.pictures"]).toEqual({ kind: "owner" });
    await session("a", [[0, posted(await picture("a.bmp"))], [1, turn(1, usage(3, 4))]]);
    const engine = new SessionEngine({ store, registry: new ModelRegistry({ enableAgyProbe: false }) });
    const server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", sweepIntervalMs: 60_000, pwa: null });
    const { url } = server.start();
    const clients: TestClient[] = [];
    try {
      const owner = await TestClient.connect(url, server.access.getOwnerToken());
      clients.push(owner);
      const got = await owner.call<ReflectionTimeline>("reflection.timeline", {});
      expect(ReflectionTimelineSchema.parse(got)).toEqual(got);
      expect(got.sessions[0]).toMatchObject({ id: "a", tokens: { input: 3, output: 4, cacheRead: 0 } });
      expect(await owner.call<{ pictures: unknown[] }>("reflection.pictures", {})).toMatchObject({ pictures: [{ sessionId: "a", source: "posted" }] });
      for (const bad of [{ limit: 0 }, { limit: 101 }, { before: "yesterday" }]) {
        expect(await rpcErrorCode(owner.call("reflection.timeline", bad))).toBe(-32602);
      }
      const { token } = await owner.call<{ token: string }>("invite.create", { sessionId: "a", level: "drive" });
      const guest = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
      clients.push(guest);
      expect(await rpcErrorCode(guest.call("reflection.timeline", {}))).toBe(RpcErrorCodes.forbidden);
      expect(await rpcErrorCode(guest.call("reflection.pictures", {}))).toBe(RpcErrorCodes.forbidden);
      await owner.call("session.delete", { id: "a" });
      expect(await owner.call("reflection.timeline", {})).toEqual({ sessions: [] });
      expect(await owner.call("reflection.pictures", {})).toEqual({ pictures: [] });
    } finally {
      for (const c of clients) c.close();
      await server.stop();
      await engine.shutdown();
    }
  });
});
