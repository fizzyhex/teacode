// Search-approved domains (owner, 2026-12-18): in a sandboxed session the hosts
// a `tc web_search` returned open without an ask until the turn ends, unless
// "Open sites from web results without asking" is off. Only the search's own
// results grant; private and loopback names stay refused; the default list and
// people's grants are unchanged. Every session's web cards carry favicon chips.

import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEvent, ModelInfo, ToolRunInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import type { AskCallback, SandboxBackend } from "../sandbox/backend.ts";
import type { WorkerTransport } from "../sandbox/host.ts";
import type { HostResolver } from "../sandbox/limits.ts";
import type { DaemonToWorker, WorkerPolicy, WorkerToDaemon } from "../sandbox/protocol.ts";
import { searchResultHosts } from "../sandbox/service.ts";
import type { NetworkAnswer, NetworkAsk } from "../sandbox/types.ts";
import { SandboxWorkerCore } from "../sandbox/worker-core.ts";
import { SessionStore } from "../storage/session-store.ts";
import { readSettings, writeSettings } from "../storage/settings.ts";
import { donsetchResultUrls, formatSearxngResults, pickSearxngResults, type SearxngResponse } from "../tools/web-tools.ts";

setDefaultTimeout(30_000);

class FakeBackend implements SandboxBackend {
  /** srt's proxy asking about a destination no rule decided, as a sandboxed command's connection would. */
  ask: AskCallback | null = null;
  async initialize(_policy: WorkerPolicy, ask: AskCallback): Promise<void> {
    this.ask = ask;
  }
  async wrap(command: string) {
    return { argv: ["bash", "-c", command], env: { PATH: process.env.PATH ?? "" } };
  }
  async reset(): Promise<void> {}
}

function inProcessTransport(backend: SandboxBackend): WorkerTransport {
  const msgCbs: ((m: WorkerToDaemon) => void)[] = [];
  const exitCbs: ((r: string) => void)[] = [];
  const core = new SandboxWorkerCore(backend, (m) => queueMicrotask(() => msgCbs.forEach((cb) => cb(m))));
  let closed = false;
  return {
    send: (m: DaemonToWorker) => queueMicrotask(() => !closed && core.handle(m)),
    onMessage: (cb) => void msgCbs.push(cb),
    onExit: (cb) => void exitCbs.push(cb),
    close: () => {
      if (closed) return;
      closed = true;
      void core.shutdown();
      exitCbs.forEach((cb) => cb("closed"));
    },
  };
}

class QuietAdapter implements ModelProviderAdapter {
  async *stream(_req: StreamRequest): AsyncIterable<StreamChunk> {
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
}

const LOOP: ModelInfo = {
  contextWindow: 200_000,
  supportsPromptCache: false,
  supportsReasoning: false,
  defaultReasoning: "none",
  transport: "pi-ai",
  id: "loop",
  provider: "fakeloop",
  displayName: "Loop",
  agentAlias: "Loop",
};

/** What the stub SearXNG returns: eight results, an infobox, a snippet naming another site. */
const RESULTS: SearxngResponse = {
  infoboxes: [{ infobox: "Tamar Bridge", content: "A bridge.", urls: [{ url: "https://official.example/" }] }],
  results: [
    { url: "https://www.bbc.co.uk/news/articles/abc", title: "BBC", content: "See also https://snippet.example/page for more." },
    { url: "https://tamarcrossings.org.uk/tolls", title: "Tolls" },
    { url: "https://intranet.example/wiki", title: "Inside" },
    { url: "https://en.wikipedia.org/wiki/Tamar_Bridge", title: "Wikipedia" },
    { url: "https://news.example:8443/live", title: "Live" },
    { url: "https://a.example/1", title: "A" },
    { url: "https://b.example/1", title: "B" },
    { url: "https://c.example/1", title: "C" },
  ],
};

const PUBLIC = "93.184.216.34";
const resolver: HostResolver = async (host) => {
  if (host === "intranet.example") return [{ address: "10.0.0.5", family: 4 }];
  if (host === "loopy.example") return [{ address: "127.0.0.1", family: 4 }];
  return [{ address: PUBLIC, family: 4 }];
};

let root: string;
let home: string;
let engine: SessionEngine;
let searx: ReturnType<typeof Bun.serve>;
let boxed: string;
let plain: string;
const asks: NetworkAsk[] = [];
let answer: NetworkAnswer = "deny";
/** Who answers the asks (undefined: an asker that doesn't say). */
let approver: string | undefined;
const tools: ToolRunInfo[] = [];
let prevSearx: string | undefined;
let backend: FakeBackend;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "teacode-search-grants-"));
  home = join(root, "home");
  mkdirSync(home, { recursive: true });
  searx = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(RESULTS) });
  prevSearx = process.env.TEACODE_SEARXNG_URL;
  process.env.TEACODE_SEARXNG_URL = `http://127.0.0.1:${searx.port}`;
  backend = new FakeBackend();
  const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }, { sessionsRoot: () => join(root, "sessions") });
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([[LOOP.provider, new QuietAdapter()]]) });
  registry.registerModels([LOOP]);
  engine = new SessionEngine({
    store,
    registry,
    sandbox: {
      availability: async () => ({ ok: true }),
      transport: () => inProcessTransport(backend),
      stage: async () => ({ srtWin: process.platform === "win32" ? "C:\\fake\\srt-win.exe" : null, runtime: { binDir: join(root, "bin"), uv: null } }),
      forgetRoots: async () => {},
      python: null,
      tools: null,
      root: join(root, "sbx-root"),
      dbPath: join(root, "home", "sandbox.db"),
      home,
      log: () => {},
    },
  });
  engine.sandboxResolver = resolver;
  engine.sandbox.setNetworkAsker(async (ask) => {
    asks.push(ask);
    return approver ? { answer, by: approver } : answer;
  });
  engine.onEvent((e: DaemonEvent) => {
    if (e.type === "tool.finished") tools.push(e.tool);
  });
  const proj = join(root, "proj");
  mkdirSync(proj, { recursive: true });
  boxed = (await engine.createSession({ cwd: proj })).id;
  await engine.sandbox.setSandboxed(boxed, true);
  plain = (await engine.createSession({ cwd: proj })).id;
});

afterAll(async () => {
  if (prevSearx === undefined) delete process.env.TEACODE_SEARXNG_URL;
  else process.env.TEACODE_SEARXNG_URL = prevSearx;
  searx?.stop(true);
  await engine?.shutdown();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  asks.length = 0;
  answer = "deny";
  approver = undefined;
  tools.length = 0;
  engine.sandbox.onTurnEnded(boxed);
  writeSettings(home, { openSearchResults: true });
});

const opens = async (sessionId: string, url: string) => (await engine.sandboxUrlRefusal(sessionId, url, { allowBlank: false, force: true })) === null;
const lastSearchCard = () => tools.filter((t) => t.tool === "web_search").at(-1)!;

describe("where grants come from", () => {
  test("the search's own result hosts open for the turn: any page on them, www. or not, no ask", async () => {
    expect(await opens(boxed, "https://www.bbc.co.uk/sport")).toBe(false);
    expect(asks.map((a) => a.host)).toEqual(["www.bbc.co.uk"]);
    asks.length = 0;
    const res = await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    expect(res.isError).toBeUndefined();
    expect(await opens(boxed, "https://www.bbc.co.uk/sport")).toBe(true);
    expect(await opens(boxed, "https://bbc.co.uk/")).toBe(true);
    expect(await opens(boxed, "http://tamarcrossings.org.uk/other")).toBe(true);
    expect(await opens(boxed, "https://www.tamarcrossings.org.uk/")).toBe(true);
    expect(await opens(boxed, "https://official.example/about")).toBe(true);
    expect(await opens(boxed, "https://news.example:8443/live/2")).toBe(true);
    expect(asks).toEqual([]);
  });

  test("URLs in a result's snippet, or written by the agent, grant nothing", async () => {
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    expect(await opens(boxed, "https://snippet.example/page")).toBe(false);
    expect(await opens(boxed, "https://agent-wrote.example/")).toBe(false);
    // A sub-domain of a result host isn't that host.
    expect(await opens(boxed, "https://evil.bbc.co.uk.example/")).toBe(false);
    expect(await opens(boxed, "https://static.bbc.co.uk/")).toBe(false);
    // Another port of a result host isn't granted either.
    expect(await opens(boxed, "https://tamarcrossings.org.uk:8080/")).toBe(false);
    expect(asks.map((a) => a.host)).toEqual(["snippet.example", "agent-wrote.example", "evil.bbc.co.uk.example", "static.bbc.co.uk", "tamarcrossings.org.uk"]);
  });

  test("only search results grant: donsetch's URL lines, not its snippets; SearXNG's shown results and infobox", () => {
    const text = "[w1] Tamar Bridge\n   URL: https://tamarcrossings.org.uk/\n   Tolls are listed at https://snippet.example/x today.\n2. Other\nhttps://b.example/";
    expect(donsetchResultUrls(text)).toEqual(["https://tamarcrossings.org.uk/", "https://b.example/"]);
    const picked = pickSearxngResults(RESULTS, 3);
    expect([picked.officialUrl, ...picked.items.map((i) => i.cleanUrl)]).toEqual([
      "https://official.example/",
      "https://www.bbc.co.uk/news/articles/abc",
      "https://tamarcrossings.org.uk/tolls",
      "https://intranet.example/wiki",
    ]);
    // The text the agent sees lists the same URLs.
    expect(formatSearxngResults(RESULTS, 3)).toContain("URL: https://tamarcrossings.org.uk/tolls");
    expect(searchResultHosts(["ftp://x.example/", "https://user:pw@y.example/", "not a url", "https://Z.Example./a"])).toEqual([{ host: "z.example", port: 443 }]);
  });
});

describe("what still applies first", () => {
  test("a private or loopback name a search returned is still refused, before anyone is asked", async () => {
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    expect(await engine.sandboxUrlRefusal(boxed, "https://intranet.example/wiki", { allowBlank: false, force: true })).toMatch(/private network/);
    engine.sandbox.grantSearchResults(boxed, ["https://loopy.example/", "http://127.0.0.1:4789/"]);
    expect(await engine.sandboxUrlRefusal(boxed, "https://loopy.example/", { allowBlank: false, force: true })).toMatch(/private network/);
    expect(await engine.sandboxUrlRefusal(boxed, "http://127.0.0.1:4789/", { allowBlank: false, force: true })).not.toBeNull();
    expect(asks).toEqual([]);
  });

  test("the default list and people's answers are unchanged, and the card says which approved each site", async () => {
    answer = "turn";
    expect(await engine.sandboxUrlCheck(boxed, "https://pypi.org/simple/", { allowBlank: false, force: true })).toEqual({ refusal: null, via: "default" });
    expect(await engine.sandboxUrlCheck(boxed, "https://asked.example/", { allowBlank: false, force: true })).toEqual({ refusal: null, via: "person" });
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    expect(await engine.sandboxUrlCheck(boxed, "https://a.example/2", { allowBlank: false, force: true })).toEqual({ refusal: null, via: "search" });
    expect(asks.map((a) => a.host)).toEqual(["asked.example"]);
  });
});

describe("the setting and the turn", () => {
  test("turning the setting off restores asking (it is on by default)", async () => {
    expect(readSettings(join(root, "nowhere")).openSearchResults).toBe(true);
    writeSettings(home, { openSearchResults: false });
    expect(readSettings(home).openSearchResults).toBe(false);
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    expect(await opens(boxed, "https://a.example/1")).toBe(false);
    expect(asks.map((a) => a.host)).toEqual(["a.example"]);
    // No "from search" marks either.
    expect(lastSearchCard().sites?.some((s) => s.via)).toBe(false);
    // Off mid-turn: grants already made stop counting at once.
    writeSettings(home, { openSearchResults: true });
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    expect(await opens(boxed, "https://b.example/1")).toBe(true);
    writeSettings(home, { openSearchResults: false });
    expect(await opens(boxed, "https://b.example/1")).toBe(false);
  });

  test("grants end with the turn", async () => {
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    expect(await opens(boxed, "https://c.example/1")).toBe(true);
    engine.sandbox.onTurnEnded(boxed);
    expect(await opens(boxed, "https://c.example/1")).toBe(false);
    expect(asks.map((a) => a.host)).toEqual(["c.example"]);
  });
});

describe("who approved", () => {
  const check = (url: string) => engine.sandboxUrlCheck(boxed, url, { allowBlank: false, force: true });

  test("a person's answer keeps their name with the turn grant and the folder grant", async () => {
    approver = "fizzy";
    answer = "turn";
    expect(await check("https://turn.example/")).toEqual({ refusal: null, via: "person", by: "fizzy" });
    approver = undefined;
    expect(await check("https://turn.example/again")).toEqual({ refusal: null, via: "person", by: "fizzy" });
    approver = "fizzy";
    answer = "folder";
    expect(await check("https://folder.example/")).toEqual({ refusal: null, via: "person", by: "fizzy" });
    // The folder grant outlives the turn, and so does the name.
    engine.sandbox.onTurnEnded(boxed);
    expect(await check("https://folder.example/later")).toEqual({ refusal: null, via: "person", by: "fizzy" });
    expect(asks.map((a) => a.host)).toEqual(["turn.example", "folder.example"]);
  });

  test("an answer that doesn't say who keeps 'approved by a person' (no name)", async () => {
    answer = "turn";
    expect(await check("https://nameless.example/")).toEqual({ refusal: null, via: "person" });
  });
});

describe("sandboxed commands (srt's network asks)", () => {
  /** A command in the sandboxed session connects to host:port (curl, pip, git). */
  async function connect(host: string, port = 443) {
    if (!backend.ask) await engine.sandbox.prepare(boxed);
    for (let i = 0; i < 100 && !backend.ask; i++) await Bun.sleep(10);
    return backend.ask!({ host, port });
  }

  test("curl to a result host during the turn doesn't ask; other hosts still do", async () => {
    expect(await connect("tamarcrossings.org.uk")).toEqual({ allow: false, reason: expect.stringContaining("denied") });
    expect(asks.map((a) => a.host)).toEqual(["tamarcrossings.org.uk"]);
    asks.length = 0;
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    expect(await connect("tamarcrossings.org.uk")).toBe(true);
    expect(await connect("www.bbc.co.uk")).toBe(true);
    expect(await connect("bbc.co.uk", 80)).toBe(true);
    expect(await connect("news.example", 8443)).toBe(true);
    expect(asks).toEqual([]);
    // Not a result: asked as before.
    expect(await connect("snippet.example")).not.toBe(true);
    expect(await connect("tamarcrossings.org.uk", 22)).not.toBe(true);
    expect(asks.map((a) => a.host)).toEqual(["snippet.example", "tamarcrossings.org.uk"]);
  });

  test("a private or loopback name a search returned is still refused, without an ask", async () => {
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    engine.sandbox.grantSearchResults(boxed, ["https://loopy.example/", "http://127.0.0.1:4789/", "http://10.0.0.9/"]);
    for (const [host, port] of [["intranet.example", 443], ["loopy.example", 443], ["127.0.0.1", 4789], ["10.0.0.9", 80]] as const) {
      const got = await connect(host, port);
      expect(got).not.toBe(true);
      expect((got as { reason: string }).reason).toMatch(/private network/);
    }
    expect(asks).toEqual([]);
  });

  test("the setting off restores asking, and the grants end with the turn", async () => {
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    writeSettings(home, { openSearchResults: false });
    expect(await connect("a.example")).not.toBe(true);
    expect(asks.map((a) => a.host)).toEqual(["a.example"]);
    writeSettings(home, { openSearchResults: true });
    expect(await connect("a.example")).toBe(true);
    engine.sandbox.onTurnEnded(boxed);
    expect(await connect("a.example")).not.toBe(true);
    expect(asks.map((a) => a.host)).toEqual(["a.example", "a.example"]);
  });
});

describe("favicon chips", () => {
  test("a sandboxed session's search card lists its result hosts marked 'search'; an owner session's has no marks and grants nothing", async () => {
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    const boxedCard = lastSearchCard();
    expect(boxedCard.sites?.slice(0, 3)).toEqual([
      { host: "official.example", via: "search" },
      { host: "www.bbc.co.uk", via: "search" },
      { host: "tamarcrossings.org.uk", via: "search" },
    ]);
    await engine.runWebSearch({ sessionId: plain, query: "tamar bridge tolls" });
    const plainCard = lastSearchCard();
    expect(plainCard.sessionId).toBe(plain);
    expect(plainCard.sites?.map((s) => s.host)).toContain("www.bbc.co.uk");
    expect(plainCard.sites?.every((s) => s.via === undefined)).toBe(true);
  });
});

describe("asks for a search-led question (before: setting off, after: on)", () => {
  /** The agent searches, opens four results, then a second page on two of those sites. */
  async function scenario(): Promise<number> {
    asks.length = 0;
    answer = "turn";
    engine.sandbox.onTurnEnded(boxed);
    await engine.runWebSearch({ sessionId: boxed, query: "tamar bridge tolls" });
    for (const u of ["https://www.bbc.co.uk/news/articles/abc", "https://tamarcrossings.org.uk/tolls", "https://a.example/1", "https://b.example/1"]) {
      await opens(boxed, u);
    }
    await opens(boxed, "https://www.bbc.co.uk/news/live");
    await opens(boxed, "https://tamarcrossings.org.uk/faq");
    const n = asks.length;
    engine.sandbox.onTurnEnded(boxed);
    return n;
  }

  test("asks drop from one per new site to none", async () => {
    writeSettings(home, { openSearchResults: false });
    const before = await scenario();
    writeSettings(home, { openSearchResults: true });
    const after = await scenario();
    console.log(`network asks for a search-led question: before ${before}, after ${after}`);
    expect(before).toBe(4);
    expect(after).toBe(0);
  });
});
