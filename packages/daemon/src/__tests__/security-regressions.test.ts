import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RpcErrorCodes, type DaemonEvent, type ModelInfo } from "@teacode/protocol";
import { SessionStore } from "../storage/session-store.ts";
import { getSessionChatDir, getSessionTmpDir, resolveSessionSectionFile } from "../storage/paths.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { CloseCodes, DaemonRpcServer } from "../server/rpc-server.ts";
import {
  PAIRING_GLOBAL_MAX_FAILURES,
  PAIRING_MAX_FAILURES,
  PairingManager,
} from "../auth/pairing.ts";
import { ClaudeCodeAdapter } from "../models/native/claude-code.ts";
import { NativeSessionBindings } from "../models/native/common.ts";
import { PermissionBroker } from "../models/native/permissions.ts";
import { getProviderSpec } from "../providers/catalog.ts";
import { rpcErrorCode, sleep, TestClient } from "./support/rpc-client.ts";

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

/** Every turn waits for `release()` (or abort), so tests can hold a turn open. */
class HoldAdapter implements ModelProviderAdapter {
  calls = 0;
  private gates: Array<() => void> = [];
  async *stream(req: StreamRequest): AsyncIterable<StreamChunk> {
    this.calls++;
    await new Promise<void>((resolve) => {
      this.gates.push(resolve);
      req.signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    if (req.signal?.aborted) return;
    yield { type: "text_delta", delta: "ok" };
    yield { type: "done", stopReason: "stop" };
  }
  releaseAll(): void {
    for (const g of this.gates.splice(0)) g();
  }
}

let root: string;
let store: SessionStore;
let adapter: HoldAdapter;
let engine: SessionEngine;
let server: DaemonRpcServer;
let url: string;
let httpBase: string;
let clock: number;
let clients: TestClient[];

function startServer(extra: { maxUnauthenticated?: number } = {}) {
  server = new DaemonRpcServer(engine, {
    home: join(root, "home"),
    port: 0,
    hostname: "127.0.0.1",
    now: () => clock,
    sweepIntervalMs: 60_000,
    pwa: null,
    ...extra,
  });
  const started = server.start();
  url = started.url;
  httpBase = `http://127.0.0.1:${started.port}`;
}

async function owner(): Promise<TestClient> {
  const c = await TestClient.connect(url, server.access.getOwnerToken());
  clients.push(c);
  return c;
}

async function invite(o: TestClient, sessionId: string, level: "view" | "chat" | "drive", expiresInMinutes?: number) {
  const res = await o.call<{ invite: { id: string }; token: string }>("invite.create", {
    sessionId,
    level,
    expiresInMinutes,
  });
  const g = await TestClient.connect(url, res.token, { name: "Sam", kind: "browser" });
  clients.push(g);
  return { g, inviteId: res.invite.id };
}

async function makeSubagent(sessionId: string, id: string) {
  await store.createSubagentDir(sessionId, id);
  await store.saveSubagentMeta({
    id,
    sessionId,
    title: "Sub",
    model: "mock/claude-test",
    displayName: "Claude Test",
    effort: "none",
    role: "default",
    prompt: "p",
    status: "completed",
    createdAt: new Date().toISOString(),
  } as Parameters<SessionStore["saveSubagentMeta"]>[0]);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-sec-"));
  clock = Date.parse("2026-01-01T00:00:00Z");
  clients = [];
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  adapter = new HoldAdapter();
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
  registry.registerModels([MODEL]);
  engine = new SessionEngine({ store, registry });
  startServer();
});

afterEach(async () => {
  adapter.releaseAll();
  for (const c of clients) c.close();
  await server.stop();
  await engine.shutdown();
  await rm(root, { recursive: true, force: true });
});

describe("1. ids can't escape the session folder", () => {
  test("path helpers refuse unsafe ids", () => {
    const paths = store.paths;
    expect(() => getSessionChatDir(paths, "../x")).toThrow("Invalid session or subagent id.");
    expect(() => getSessionChatDir(paths, "abc", "x/../../y")).toThrow();
    expect(() => getSessionTmpDir(paths, "abc", "..")).toThrow();
    expect(() => getSessionChatDir(paths, "C:\\Windows")).toThrow();
    expect(getSessionChatDir(paths, "abc", "s1")).toBe(join(paths.chatRoot, "abc", "sub-s1"));
    // An empty subagent id still means the session itself.
    expect(getSessionChatDir(paths, "abc", "")).toBe(join(paths.chatRoot, "abc"));
  });

  test("traversal in subagentId or session ids is rejected over RPC, for guests and the owner", async () => {
    const o = await owner();
    const secret = await o.call<{ id: string }>("session.create", { title: "secret" });
    const shared = await o.call<{ id: string }>("session.create", { title: "shared" });
    const { g } = await invite(o, shared.id, "chat");
    for (const c of [g, o]) {
      for (const sub of [`x/../../${secret.id}`, "x/../../../outside", "..", "a b"]) {
        expect(await rpcErrorCode(c.call("chat.send", { sessionId: shared.id, subagentId: sub, text: "hi" }))).toBe(
          -32602,
        );
      }
    }
    expect(await rpcErrorCode(o.call("session.get", { id: "../x" }))).toBe(-32602);
    expect(await rpcErrorCode(o.call("chat.stop", { sessionId: "..\\x" }))).toBe(-32602);
    await sleep(50);
    expect(existsSync(join(root, "outside"))).toBe(false);
    expect(existsSync(join(root, "chat", secret.id, "session.jsonl"))).toBe(false);
  });

  test("guests may only address subagents that exist in their own session", async () => {
    const o = await owner();
    const other = await o.call<{ id: string }>("session.create", {});
    const shared = await o.call<{ id: string }>("session.create", {});
    await makeSubagent(other.id, "s1");
    await makeSubagent(shared.id, "s2");
    const { g } = await invite(o, shared.id, "chat");
    expect(await rpcErrorCode(g.call("chat.send", { sessionId: shared.id, subagentId: "nosuch", text: "x" }))).toBe(
      RpcErrorCodes.forbidden,
    );
    expect(await rpcErrorCode(g.call("chat.send", { sessionId: shared.id, subagentId: "s1", text: "x" }))).toBe(
      RpcErrorCodes.forbidden,
    );
    expect(await g.call("chat.send", { sessionId: shared.id, subagentId: "s2", text: "x" })).toMatchObject({ accepted: true });
  });

  test("/api bodies with unsafe ids get 400", async () => {
    const post = (body: Record<string, unknown>) =>
      fetch(`${httpBase}/api/notify`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${server.agentToken}` },
        body: JSON.stringify(body),
      });
    expect((await post({ sessionId: "../x", message: "m" })).status).toBe(400);
    expect((await post({ sessionId: "abc", subagentId: "x/../../y", message: "m" })).status).toBe(400);
    expect((await post({ sessionId: 5, message: "m" })).status).toBe(400);
  });

  test("attachments are saved under a known media extension and a safe name", async () => {
    const s = await engine.createSession({});
    const saved = await store.saveMediaAttachment(s.id, {
      id: "../../evil",
      name: "a",
      kind: "image",
      mimeType: "image/png",
      base64: Buffer.from("echo pwned").toString("base64"),
      originalFilename: "z.bat",
    });
    expect(saved.path.endsWith(".png")).toBe(true);
    expect(dirname(saved.path)).toBe(join(getSessionChatDir(store.paths, s.id), "media"));
    const kept = await store.saveMediaAttachment(s.id, {
      name: "clip",
      kind: "video",
      mimeType: "application/octet-stream",
      base64: "AAAA",
      originalFilename: "clip.MOV",
    });
    expect(kept.path.endsWith(".mov")).toBe(true);
  });
});

describe("2. checkboxes and pins only touch this session's sections", () => {
  test("section paths resolve only inside the session", async () => {
    const s = await engine.createSession({});
    const t = await engine.createSession({});
    const dir = getSessionChatDir(store.paths, s.id);
    expect(resolveSessionSectionFile(store.paths, s.id, join(dir, "response-00001.md"))).toBe(join(dir, "response-00001.md"));
    expect(resolveSessionSectionFile(store.paths, s.id, `~/.chat/${s.id}/sub-ab/response-1.md`)).toBe(
      join(dir, "sub-ab", "response-1.md"),
    );
    expect(resolveSessionSectionFile(store.paths, s.id, `~/.chat/${t.id}/response-1.md`)).toBeNull();
    expect(resolveSessionSectionFile(store.paths, s.id, `~/.chat/${s.id}/../${t.id}/response-1.md`)).toBeNull();
    expect(resolveSessionSectionFile(store.paths, s.id, join(dir, "meta.json"))).toBeNull();
    expect(resolveSessionSectionFile(store.paths, s.id, join(dir, "a", "b", "c.md"))).toBeNull();
    expect(resolveSessionSectionFile(store.paths, s.id, "response-1.md")).toBeNull();
  });

  test("toggleCheckbox refuses files outside the session, for guests and the owner", async () => {
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", {});
    const other = await o.call<{ id: string }>("session.create", {});
    const victim = join(root, "victim.md");
    const original = "line0\r\n- [ ] TOP-SECRET-ITEM\r\nend\r\n";
    await writeFile(victim, original);
    const otherSection = join(getSessionChatDir(store.paths, other.id), "response-00001.md");
    await mkdir(dirname(otherSection), { recursive: true });
    await writeFile(otherSection, "- [ ] other\n");
    const { g } = await invite(o, s.id, "drive");

    for (const c of [g, o]) {
      for (const sectionPath of [victim, otherSection, "C:/Windows/nonexist.txt"]) {
        await expect(c.call("section.toggleCheckbox", { sessionId: s.id, sectionPath, line: 1, checked: true })).rejects.toThrow(
          "That isn't a section of this session.",
        );
      }
      await expect(c.call("section.pin", { sessionId: s.id, sectionPath: victim })).rejects.toThrow(
        "That isn't a section of this session.",
      );
    }
    expect(await readFile(victim, "utf8")).toBe(original);
    expect(await readFile(otherSection, "utf8")).toBe("- [ ] other\n");
    await sleep(30);
    expect(g.events.some((e) => JSON.stringify(e).includes("TOP-SECRET-ITEM"))).toBe(false);
  });

  test("toggling keeps the file's line endings", async () => {
    const s = await engine.createSession({});
    const file = join(getSessionChatDir(store.paths, s.id), "response-00001.md");
    await writeFile(file, "intro\r\n- [ ] first\r\n- [ ] second\nlast");
    expect(await engine.toggleCheckbox(s.id, file, 1, true)).toBe(true);
    expect(await engine.toggleCheckbox(s.id, `~/.chat/${s.id}/response-00001.md`, 2, true)).toBe(true);
    expect(await readFile(file, "utf8")).toBe("intro\r\n- [x] first\r\n- [x] second\nlast");
    // A missing section file is a plain "no", not an error that reveals paths.
    expect(await engine.toggleCheckbox(s.id, `~/.chat/${s.id}/response-00009.md`, 0, true)).toBe(false);
  });
});

describe("3. pairing can't be locked out", () => {
  test("failures are counted per address while a code is showing, and begin resets them", () => {
    let now = 0;
    const p = new PairingManager(() => now);
    for (let i = 0; i < 10; i++) expect(p.redeem("0000-0000", "attacker")).toBe("invalid");
    expect(p.isRateLimited("attacker")).toBe(false);

    const { code } = p.begin();
    for (let i = 0; i < PAIRING_MAX_FAILURES; i++) expect(p.redeem("0000-0000", "attacker")).toBe("invalid");
    expect(p.redeem(code, "attacker")).toBe("rateLimited");
    // Someone else, on another address, can still pair with the code.
    expect(p.redeem(code, "phone")).toBe("ok");
  });

  test("many addresses together cancel the code, but a new code works", () => {
    const p = new PairingManager(() => 0);
    const { code } = p.begin();
    for (let i = 0; i < PAIRING_GLOBAL_MAX_FAILURES; i++) p.redeem("0000-0000", `bot-${i}`);
    expect(p.redeem(code, "phone")).toBe("invalid");
    const fresh = p.begin().code;
    expect(p.redeem(fresh, "phone")).toBe("ok");
  });
});

describe("4, 6. messages: only authors edit text; ex-guests leave nothing behind", () => {
  async function busySession(o: TestClient) {
    const s = await o.call<{ id: string }>("session.create", { cwd: root });
    await o.call("chat.send", { sessionId: s.id, text: "A" });
    while (adapter.calls < 1) await sleep(5);
    return s.id;
  }
  const turnEnd = { kind: "turnEnd" } as const;

  test("a drive guest can reschedule, move and remove the owner's scheduled message but not rewrite it, and vice versa", async () => {
    const o = await owner();
    const sid = await busySession(o);
    const { g } = await invite(o, sid, "drive");
    type Scheduled = { scheduled: { id: string } };
    const ownerItem = (await o.call<Scheduled>("chat.send", { sessionId: sid, text: "owner words", schedule: turnEnd })).scheduled;
    const guestItem = (await g.call<Scheduled>("chat.send", { sessionId: sid, text: "guest words", schedule: turnEnd })).scheduled;

    expect(await rpcErrorCode(g.call("schedule.update", { sessionId: sid, itemId: ownerItem.id, text: "pwned" }))).toBe(
      RpcErrorCodes.forbidden,
    );
    expect(await rpcErrorCode(o.call("schedule.update", { sessionId: sid, itemId: guestItem.id, text: "x" }))).toBe(
      RpcErrorCodes.forbidden,
    );
    expect(
      await g.call("schedule.update", { sessionId: sid, itemId: ownerItem.id, trigger: { kind: "delay", minutes: 30 } }),
    ).toMatchObject({ trigger: { kind: "delay", minutes: 30 }, text: "owner words", fireAt: expect.any(String) });
    expect(await g.call("schedule.update", { sessionId: sid, itemId: guestItem.id, text: "guest, edited" })).toMatchObject({
      text: "guest, edited",
    });
    await g.call("schedule.move", { sessionId: sid, itemId: guestItem.id, index: 0 });
    expect(await g.call("schedule.remove", { sessionId: sid, itemId: ownerItem.id })).toEqual({ ok: true });
  });

  test("only the author edits or retracts an unread message; chat guests send now only their own", async () => {
    const o = await owner();
    const sid = await busySession(o);
    const { g: driver } = await invite(o, sid, "drive");
    const { g: chatter } = await invite(o, sid, "chat");
    type Sent = { messageId: string };
    const ownerMsg = (await o.call<Sent>("chat.send", { sessionId: sid, text: "owner steer" })).messageId;
    const guestMsg = (await chatter.call<Sent>("chat.send", { sessionId: sid, text: "guest steer" })).messageId;

    for (const method of ["message.edit", "message.retract"]) {
      const params = { sessionId: sid, messageId: ownerMsg, text: "pwned" };
      expect(await rpcErrorCode(driver.call(method, params))).toBe(RpcErrorCodes.forbidden);
      expect(await rpcErrorCode(o.call(method, { ...params, messageId: guestMsg }))).toBe(RpcErrorCodes.forbidden);
    }
    expect(await rpcErrorCode(chatter.call("message.sendNow", { sessionId: sid, messageId: ownerMsg }))).toBe(
      RpcErrorCodes.forbidden,
    );
    expect(
      await chatter.call("message.edit", { sessionId: sid, messageId: guestMsg, text: "guest steer, edited" }),
    ).toMatchObject({ text: "guest steer, edited", delivery: "unread", author: { kind: "guest" } });
    expect(await driver.call("message.sendNow", { sessionId: sid, messageId: ownerMsg })).toEqual({ ok: true });
    expect(await chatter.call("message.retract", { sessionId: sid, messageId: guestMsg })).toEqual({ ok: true });
    const detail = await o.call<{ messages: Array<{ text: string }> }>("session.get", { id: sid });
    expect(detail.messages.map((m) => m.text)).toEqual(["A", "owner steer"]);
  });

  test("revoking an invite removes that guest's scheduled messages", async () => {
    const o = await owner();
    const sid = await busySession(o);
    const { g, inviteId } = await invite(o, sid, "chat");
    await g.call("chat.send", { sessionId: sid, text: "guest scheduled", schedule: turnEnd });
    await g.call("chat.send", { sessionId: sid, text: "guest later", schedule: { kind: "delay", minutes: 5 } });
    await o.call("chat.send", { sessionId: sid, text: "owner scheduled", schedule: turnEnd });
    await o.call("session.subscribe", { id: sid });

    await o.call("invite.revoke", { id: inviteId });
    await o.waitForEvent(
      (e) =>
        e.type === "schedule.updated" &&
        e.schedule.items.length === 1 &&
        e.schedule.items[0]!.text === "owner scheduled",
    );
    const detail = await o.call<{ schedules: Array<{ items: Array<{ text: string }> }> }>("session.get", { id: sid });
    expect(detail.schedules[0]!.items.map((i) => i.text)).toEqual(["owner scheduled"]);
  });

  test("an expired invite's scheduled messages are removed too", async () => {
    const o = await owner();
    const sid = await busySession(o);
    const { g } = await invite(o, sid, "chat", 1);
    await g.call("chat.send", { sessionId: sid, text: "guest scheduled", schedule: turnEnd });
    clock += 2 * 60_000;
    server.sweepExpired();
    await sleep(30);
    const detail = await o.call<{ schedules: unknown[] }>("session.get", { id: sid });
    expect(detail.schedules).toEqual([]);
  });
});

describe("5. the agent token stays off command lines", () => {
  test("Claude Code gets its MCP config from a private file, removed when it exits", async () => {
    const spec = getProviderSpec("claude-code")!;
    const claude = new ClaudeCodeAdapter(
      spec,
      // Stand-in binary that exits at once: only the command line matters here.
      { binaryFor: () => process.execPath },
      new PermissionBroker(),
      new NativeSessionBindings(join(root, "bindings.json")),
    );
    claude.setDaemonHttpUrl("http://127.0.0.1:1", "AGENT-TOKEN-SECRET");
    const it = claude
      .stream({
        sessionKey: "sess1",
        sessionId: "sess1",
        model: { ...MODEL, id: "default", transport: "claude-code", provider: "claude-code" },
        systemPrompt: "",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        reasoning: "none",
        cwd: root,
      })
      [Symbol.asyncIterator]();
    const first = it.next();
    // The process starts once the session's approval mode is read.
    const sessions = (claude as unknown as { sessions: Map<string, { argv: string[] }> }).sessions;
    for (let i = 0; i < 100 && sessions.size === 0; i++) await sleep(5);
    const session = [...sessions.values()][0]!;
    const argv = session.argv;
    expect(argv.join(" ")).not.toContain("AGENT-TOKEN-SECRET");
    const configPath = argv[argv.indexOf("--mcp-config") + 1]!;
    expect(configPath.endsWith(".json")).toBe(true);
    // Only teacode's server: the /mcp toggles are the one control over MCP servers.
    expect(argv).toContain("--strict-mcp-config");
    expect(await first).toBeDefined();
    const until = Date.now() + 5_000;
    while (existsSync(configPath) && Date.now() < until) await sleep(20);
    expect(existsSync(configPath)).toBe(false);
    claude.shutdown();
  });
});

describe("7-10. smaller tightenings", () => {
  test("7. an expired guest stops getting events at once and is closed", async () => {
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", { cwd: root });
    const { g } = await invite(o, s.id, "view", 1);
    clock += 2 * 60_000;
    await o.call("session.setCwd", { sessionId: s.id, cwd: root });
    const ev = await g.waitForEvent<Extract<DaemonEvent, { type: "access.revoked" }>>((e) => e.type === "access.revoked");
    expect(ev.reason).toBe("invite_expired");
    expect((await g.closed).code).toBe(CloseCodes.accessRevoked);
    expect(g.events.some((e) => e.type === "session.updated")).toBe(false);
  });

  test("8. guests can't make the daemon re-probe providers", async () => {
    const o = await owner();
    const s = await o.call<{ id: string }>("session.create", {});
    const { g } = await invite(o, s.id, "view");
    const seen: Array<boolean | undefined> = [];
    const original = engine.registry.detect.bind(engine.registry);
    engine.registry.detect = ((refresh?: boolean) => {
      seen.push(refresh);
      return original(false);
    }) as typeof engine.registry.detect;
    await g.call("models.list", { refresh: true });
    await o.call("models.list", { refresh: true });
    expect(seen).toEqual([false, true]);
  });

  test("9. connections waiting to sign in are capped", async () => {
    await server.stop();
    startServer({ maxUnauthenticated: 2 });
    const a = await TestClient.open(url);
    const b = await TestClient.open(url);
    clients.push(a, b);
    // A bare upgrade request: refused while the cap is reached, then only fails the handshake.
    const upgrade = () => fetch(httpBase, { headers: { upgrade: "websocket", connection: "upgrade" } });
    expect((await upgrade()).status).toBe(503);
    await a.call("auth.hello", {
      token: server.access.getOwnerToken(),
      client: { name: "Desk", kind: "desktop", capabilities: [] },
    });
    expect((await upgrade()).status).toBe(400);
  });
});
