import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { symlinkSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type FileSearchResult, type ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { fileScore, FileSearchIndex } from "../storage/file-search.ts";
import { SessionStore } from "../storage/session-store.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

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

let root: string;
let project: string;

async function touch(rel: string, body = "x") {
  const abs = join(project, ...rel.split("/"));
  await mkdir(join(abs, ".."), { recursive: true });
  await writeFile(abs, body);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-files-"));
  project = join(root, "project");
  await mkdir(project, { recursive: true });
  await touch("README.md");
  await touch("src/app.ts");
  await touch("src/components/Composer.tsx");
  await touch("docs/plan.md");
  await touch("node_modules/pkg/index.js");
  await touch(".git/config");
  await touch(".env");
  await writeFile(join(root, "secret.txt"), "outside");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("file search", () => {
  test("names beat paths, and matches come best first", () => {
    expect(fileScore("plan", "docs/plan.md")).toBe(100);
    expect(fileScore("comp", "src/components/Composer.tsx")).toBe(80);
    expect(fileScore("docs", "docs/plan.md")).toBe(40);
    expect(fileScore("zzz", "docs/plan.md")).toBe(0);
  });

  test("finds files and folders by name, relative to the folder", async () => {
    const hits = await new FileSearchIndex().search(project, "compo");
    expect(hits[0]).toEqual({
      path: "src/components",
      kind: "dir",
      absolutePath: join(project, "src", "components"),
    });
    expect(hits.map((h) => h.path)).toContain("src/components/Composer.tsx");
  });

  test("an empty query lists the top level, folders first", async () => {
    const hits = await new FileSearchIndex().search(project, "");
    expect(hits.map((h) => h.path)).toEqual(["docs", "src", "README.md"]);
  });

  test("hidden entries and dependency folders are never offered", async () => {
    const index = new FileSearchIndex();
    expect(await index.search(project, "config")).toEqual([]);
    expect(await index.search(project, "env")).toEqual([]);
    expect(await index.search(project, "index")).toEqual([]);
  });

  test("results are capped", async () => {
    for (let i = 0; i < 30; i++) await touch(`many/note-${i}.md`);
    expect(await new FileSearchIndex().search(project, "note", 5)).toHaveLength(5);
  });

  test("links out of the folder are not followed", async () => {
    try {
      symlinkSync(root, join(project, "escape"), "junction");
      symlinkSync(join(root, "secret.txt"), join(project, "secret-link.txt"));
    } catch {
      return; // No symlink rights on this machine.
    }
    const hits = await new FileSearchIndex().search(project, "secret");
    expect(hits).toEqual([]);
  });

  test("a folder that doesn't exist has nothing", async () => {
    expect(await new FileSearchIndex().search(join(root, "missing"), "a")).toEqual([]);
  });
});

describe("files.search", () => {
  let engine: SessionEngine;
  let server: DaemonRpcServer;
  let url: string;
  let clients: TestClient[];

  beforeEach(() => {
    clients = [];
    const registry = new ModelRegistry({ enableAgyProbe: false });
    registry.registerModels([MODEL]);
    engine = new SessionEngine({
      store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }),
      registry,
    });
    server = new DaemonRpcServer(engine, {
      home: join(root, "home"),
      port: 0,
      hostname: "127.0.0.1",
      sweepIntervalMs: 60_000,
      pwa: null,
    });
    url = server.start().url;
  });

  afterEach(async () => {
    for (const c of clients) c.close();
    await server.stop();
    await engine.shutdown();
  });

  async function connect(token: string, kind: "desktop" | "browser" = "desktop") {
    const c = await TestClient.connect(url, token, { name: "Sam", kind });
    clients.push(c);
    return c;
  }

  async function setup(level: "view" | "chat" | "drive") {
    const o = await connect(server.access.getOwnerToken());
    const mine = await o.call<{ id: string }>("session.create", { title: "Shared", cwd: project });
    const other = await o.call<{ id: string }>("session.create", { title: "Private", cwd: root });
    const { token } = await o.call<{ token: string }>("invite.create", { sessionId: mine.id, level });
    const g = await connect(token, "browser");
    return { o, g, mine: mine.id, other: other.id };
  }

  test("searches the session's working folder", async () => {
    const { o, mine } = await setup("chat");
    const res = await o.call<FileSearchResult>("files.search", { sessionId: mine, query: "plan" });
    expect(res.files[0]).toEqual({ path: "docs/plan.md", kind: "file", absolutePath: join(project, "docs", "plan.md") });
  });

  test("chat guests search their own session only", async () => {
    const { g, mine, other } = await setup("chat");
    const res = await g.call<FileSearchResult>("files.search", { sessionId: mine, query: "readme" });
    expect(res.files.map((f) => f.path)).toEqual(["README.md"]);
    expect(await rpcErrorCode(g.call("files.search", { sessionId: other, query: "secret" }))).toBe(
      RpcErrorCodes.forbidden,
    );
  });

  test("view guests can't search", async () => {
    const { g, mine } = await setup("view");
    expect(await rpcErrorCode(g.call("files.search", { sessionId: mine, query: "a" }))).toBe(RpcErrorCodes.forbidden);
  });

  test("a session without a working folder offers nothing", async () => {
    const o = await connect(server.access.getOwnerToken());
    const bare = await o.call<{ id: string }>("session.create", { title: "Bare" });
    expect(await o.call<FileSearchResult>("files.search", { sessionId: bare.id, query: "a" })).toEqual({ files: [] });
  });
});
