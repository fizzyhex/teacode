// Regression tests for the security review of the share-link / desktop work:
// guests and agents must not reach network shares, other people's commands or
// arbitrary files through alternate spellings. No test here touches a network
// path on disk: shares appear only as strings the daemon must refuse.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ModelInfo } from "@teacode/protocol";
import { fileLinkPath, fileRefId, isNonLocalPath } from "@teacode/protocol/file-links";
import { SessionStore } from "../storage/session-store.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { handleAgentApi } from "../server/agent-api.ts";
import { TestClient } from "./support/rpc-client.ts";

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

const instantAdapter: ModelProviderAdapter = {
  async *stream(): AsyncIterable<StreamChunk> {
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  },
};

let root: string;
let engine: SessionEngine;
let server: DaemonRpcServer;
let url: string;
let httpBase: string;
let clients: TestClient[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-secreview-"));
  clients = [];
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", instantAdapter]]) });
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
  const started = server.start();
  url = started.url;
  httpBase = `http://127.0.0.1:${started.port}`;
});

afterEach(async () => {
  for (const c of clients) c.close();
  await server.stop();
  await engine.shutdown();
  await rm(root, { recursive: true, force: true });
});

async function owner(): Promise<TestClient> {
  const c = await TestClient.connect(url, server.access.getOwnerToken());
  clients.push(c);
  return c;
}

async function guest(o: TestClient, sessionId: string, level: "view" | "chat" | "drive"): Promise<TestClient & { token: string }> {
  const { token } = await o.call<{ token: string }>("invite.create", { sessionId, level });
  const g = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
  clients.push(g);
  return Object.assign(g, { token });
}

const fetchFile = (sessionId: string, path: string, token: string) =>
  fetch(`${httpBase}/files/${sessionId}/${fileRefId(fileLinkPath(path)!)}`, { headers: { Authorization: `Bearer ${token}` } });

/** Every spelling of a network share or device path the review found. */
const SHARES = [
  "/\\localhost\\s\\x.txt",
  "\\\\localhost\\s\\x.txt",
  "//localhost/s/x.txt",
  "\\/localhost/s/x.txt",
  "\\\\?\\UNC\\localhost\\s\\x.txt",
  "\\\\?\\C:\\x.txt",
  "\\\\.\\pipe\\x",
  "\\??\\C:\\x.txt",
];

describe("network shares are never local files", () => {
  test("isNonLocalPath and fileLinkPath refuse every spelling", () => {
    for (const p of SHARES) expect(isNonLocalPath(p)).toBe(true);
    for (const p of ["C:\\x\\a.txt", "C:/x", "/etc/hosts", "./a", "~/notes", "src/lib.rs"]) {
      expect(isNonLocalPath(p)).toBe(false);
    }
    for (const link of [
      ...SHARES,
      "/%5Clocalhost%5Cs%5Cx.txt",
      "file:////localhost/s/x.txt",
      "file:///%5Clocalhost%5Cs%5Cx.txt",
      "file://localhost//localhost/s/x.txt",
      "file:///%5C%5C.%5Cpipe%5Cx",
    ]) {
      expect(fileLinkPath(link)).toBeNull();
    }
  });

  test("chat.send refuses mentions of network paths, from guests and the owner", async () => {
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", { title: "Shared", cwd: root });
    const g = await guest(o, s.id, "chat");
    for (const c of [g, o]) {
      for (const path of SHARES) {
        await expect(
          c.call("chat.send", { sessionId: s.id, text: "see @x.txt", files: [{ label: "x.txt", path }] }),
        ).rejects.toThrow("Mentioned files must be on this machine.");
      }
    }
    // A local mention still goes through.
    expect(
      await o.call("chat.send", {
        sessionId: s.id,
        text: "see @a.txt",
        files: [{ label: "a.txt", path: join(root, "a.txt") }],
      }),
    ).toMatchObject({ accepted: true });
  });
});

describe("terminals are unnamed for guests", () => {
  const COMMAND = "curl -H 'Authorization: Bearer s3cret' https://api.example";
  type Summary = { id: string; agents?: Array<{ id: string; kind: string; label: string }> };
  const terminalOf = (x: Summary | undefined) => x?.agents?.find((a) => a.kind === "terminal");

  test("session.list, session.get and session.updated show a guest 'Terminal', the owner the command", async () => {
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", { title: "Shared", cwd: root });
    // A terminal the owner has open in the session (no real shell needed).
    engine.shells.getInteractiveTerminals = (sid: string) => (sid === s.id ? [{ id: "term-1", title: COMMAND }] : []);
    const g = await guest(o, s.id, "view");

    const guestList = await g.call<Summary[]>("session.list");
    expect(terminalOf(guestList.find((x) => x.id === s.id))).toMatchObject({ id: "term-1", label: "Terminal" });
    const ownerList = await o.call<Summary[]>("session.list");
    expect(terminalOf(ownerList.find((x) => x.id === s.id))?.label).toBe(COMMAND);

    expect(JSON.stringify(await g.call("session.get", { id: s.id }))).not.toContain("s3cret");

    await engine.emitSessionUpdated(s.id);
    const update = (c: TestClient) =>
      c.waitForEvent((e) => e.type === "session.updated" && !!terminalOf(e.session as Summary)) as Promise<{ session: Summary }>;
    expect(terminalOf((await update(g)).session)?.label).toBe("Terminal");
    expect(terminalOf((await update(o)).session)?.label).toBe(COMMAND);
    expect(JSON.stringify(g.events)).not.toContain("s3cret");
  });
});

describe("a chat guest can't make a path linked", () => {
  test("files a guest mentions aren't served to guests; the owner's are", async () => {
    const o = await owner();
    const work = join(root, "work");
    await mkdir(work, { recursive: true });
    const notes = join(work, "notes.txt");
    const plan = join(work, "plan.txt");
    await writeFile(notes, "guest-named notes");
    await writeFile(plan, "owner-named plan");
    const s = await o.call<{ id: string }>("session.create", { title: "Shared", cwd: work });
    const g = await guest(o, s.id, "chat");
    await g.call("chat.send", { sessionId: s.id, text: "read @notes.txt", files: [{ label: "notes.txt", path: notes }] });
    await o.call("chat.send", { sessionId: s.id, text: "and @plan.txt", files: [{ label: "plan.txt", path: plan }] });
    const ownerToken = server.access.getOwnerToken();

    // A guest's own mention: the same refusal as a path nobody named.
    for (const path of [notes, join(work, "never-there.txt")]) {
      const res = await fetchFile(s.id, path, g.token);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ reason: "missing" });
    }
    const ownerNamed = await fetchFile(s.id, plan, g.token);
    expect(ownerNamed.status).toBe(200);
    expect(await ownerNamed.text()).toBe("owner-named plan");
    // The owner still opens what the guest mentioned.
    expect(await (await fetchFile(s.id, notes, ownerToken)).text()).toBe("guest-named notes");
  });
});

describe("agents can't fake the handover line", () => {
  test("/api/tool-event refuses tool 'handover'; other tools still post", async () => {
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", { title: "Agent", cwd: root });
    for (const tool of ["handover", "Handover", " handover "]) {
      const res = await handleAgentApi(engine, "/api/tool-event", { sessionId: s.id, tool, title: "Claude handed over to Codex" });
      expect(res.status).toBe(400);
    }
    const ok = await handleAgentApi(engine, "/api/tool-event", { sessionId: s.id, tool: "read", title: "Read a.txt" });
    expect(ok.status).toBe(200);
    const detail = await o.call<{ tools: Array<{ tool: string }> }>("session.get", { id: s.id });
    expect(detail.tools.map((t) => t.tool)).toEqual(["read"]);
  });
});
