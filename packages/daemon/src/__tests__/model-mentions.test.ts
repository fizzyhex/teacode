import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatModelHandle, RpcErrorCodes, type ModelInfo } from "@teacode/protocol";
import { mentionPath, withFilePaths } from "../context/system-prompt.ts";
import { expandModelHandles, sessionTitleFrom, withExplicitReasoning } from "../engine/model-handles.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { toRemoteRows } from "../mesh/remote-models.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { cleanNickname, readSettings, writeSettings } from "../storage/settings.ts";
import { SessionStore } from "../storage/session-store.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

function model(id: string, over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    provider: "mock",
    transport: "pi-ai",
    displayName: id,
    agentAlias: "Mock",
    contextWindow: 100_000,
    supportsReasoning: false,
    defaultReasoning: "none",
    supportsPromptCache: false,
    ...over,
  };
}

const OPUS = model("opus", { provider: "claude-code", transport: "claude-code", displayName: "Opus 5.5", agentAlias: "ClaudeCode" });
const SONNET = model("sonnet", { provider: "claude-code", transport: "claude-code", displayName: "Sonnet 5.5", agentAlias: "ClaudeCode" });
const QWEN = model("qwen3:9b", { provider: "ollama", displayName: "Qwen 9B", agentAlias: "Ollama" });
const DEVICE = { id: "dev-coi-sim", name: "coi-sim" };

function registryWithModels(): ModelRegistry {
  const r = new ModelRegistry({ enableAgyProbe: false, openAICompat: null });
  r.registerModels([OPUS, SONNET, QWEN]);
  const noop: ModelProviderAdapter = { async *stream() {} };
  // The peer named its model "Peer name": that stays on the peer.
  r.setRemoteModels(toRemoteRows([{ ...QWEN, nickname: "Peer name" }], DEVICE), noop);
  return r;
}

describe("model handles in messages", () => {
  test("handles route as the agent's alias, read as labels, and name the exact model", () => {
    const r = registryWithModels();
    const remote = `remote:${DEVICE.id}:ollama`;
    const text = `${formatModelHandle({ provider: "claude-code", model: "sonnet", reasoning: "high" })} ask ${formatModelHandle({ provider: remote, model: "qwen3:9b" })} too`;
    const out = expandModelHandles(text, (p, id) => r.findModel(p, id));
    expect(out.routing).toBe("@ClaudeCode ask @Ollama too");
    expect(out.labelText).toBe("@Sonnet 5.5 ask @Qwen 9B too");
    expect(out.agentText).toBe("ask @Qwen 9B too");
    expect(out.mentions).toEqual([
      { agent: "ClaudeCode", provider: "claude-code", model: "sonnet", reasoning: "high" },
      { agent: "Ollama", provider: remote, model: "qwen3:9b" },
    ]);
    // Each mention resolves to exactly its model, the remote one included.
    expect(r.resolveMention(out.mentions[0])?.model.id).toBe("sonnet");
    expect(r.resolveMention(out.mentions[1])?.model.provider).toBe(remote);
  });

  test("a handle without an effort takes the one an explicit mention of the same model carries", () => {
    const handle = { agent: "Ollama", provider: "ollama", model: "qwen3:9b" };
    const explicit = { agent: "Ollama", provider: "ollama", model: "qwen3:9b", reasoning: "medium" as const };
    expect(withExplicitReasoning([handle], [explicit])).toEqual([{ ...handle, reasoning: "medium" }]);
    // The handle's own `#level` wins.
    expect(withExplicitReasoning([{ ...handle, reasoning: "high" }], [explicit])).toEqual([{ ...handle, reasoning: "high" }]);
    // A different model (or provider), or an explicit mention without an effort, changes nothing.
    expect(withExplicitReasoning([handle], [{ ...explicit, model: "other" }])).toEqual([handle]);
    expect(withExplicitReasoning([handle], [{ ...explicit, provider: "remote:x:ollama" }])).toEqual([handle]);
    expect(withExplicitReasoning([handle], [{ agent: "Ollama", provider: "ollama", model: "qwen3:9b" }])).toEqual([handle]);
  });

  test("a model that is gone keeps a readable label", () => {
    const r = registryWithModels();
    const out = expandModelHandles(`${formatModelHandle({ provider: "x", model: "org/Tiny-1" })} hi`, (p, id) => r.findModel(p, id));
    expect(out.labelText).toBe("@Tiny-1 hi");
    expect(out.mentions[0]).toMatchObject({ provider: "x", model: "org/Tiny-1" });
  });

  test("legacy @Name text is untouched", () => {
    const r = registryWithModels();
    const out = expandModelHandles("@ClaudeCode #2 fix it", (p, id) => r.findModel(p, id));
    expect(out).toEqual({ routing: "@ClaudeCode #2 fix it", labelText: "@ClaudeCode #2 fix it", agentText: "@ClaudeCode #2 fix it", mentions: [], instances: [], devices: [], any: false });
    expect(r.resolveMention({ agent: "ClaudeCode" })?.model.id).toBe("opus");
  });

  test("session titles drop the mentions a message starts with, pills and legacy @Name alike", () => {
    const r = registryWithModels();
    const title = (text: string) => sessionTitleFrom(text, (p, id) => r.findModel(p, id));
    const sonnet = formatModelHandle({ provider: "claude-code", model: "sonnet" });
    const qwen = formatModelHandle({ provider: "ollama", model: "qwen3:9b" });
    expect(title(`${sonnet} hello there`)).toBe("hello there");
    expect(title(`${sonnet} ${qwen}, compare notes`)).toBe("compare notes");
    expect(title("@Claude hello there")).toBe("hello there");
    expect(title("@ClaudeCode #2: fix it")).toBe("fix it");
    expect(title("@Gemini Researcher find papers")).toBe("find papers");
    expect(title("  @Codex @Claude  review this")).toBe("review this");
    // Only leading ones: a model named later stays in the title.
    expect(title(`ask ${qwen} too`)).toBe("ask @Qwen 9B too");
    expect(title("email me@example.com")).toBe("email me@example.com");
    // A message that is only a mention keeps its label rather than going blank.
    expect(title(sonnet)).toBe("@Sonnet 5.5");
    expect(title("x".repeat(100))).toHaveLength(60);
  });
});

describe("nicknames", () => {
  test("resolveMention finds a model by nickname, before agent aliases, here and on a linked device", () => {
    const r = registryWithModels();
    const remote = `remote:${DEVICE.id}:ollama`;
    expect(r.findModel(remote, "qwen3:9b")?.nickname).toBeUndefined();
    r.setNicknames({ "claude-code/sonnet": "Poet", [`${remote}/qwen3:9b`]: "Big Brain" });
    expect(r.list().find((m) => m.id === "sonnet")?.nickname).toBe("Poet");
    expect(r.resolveMention({ agent: "poet" })?.model.id).toBe("sonnet");
    expect(r.resolveMention({ agent: "Big Brain" })?.model.provider).toBe(remote);
    expect(r.resolveMention({ agent: "big-brain" })?.model.provider).toBe(remote);
    // The local Ollama model keeps no nickname, and its alias still works.
    expect(r.findModel("ollama", "qwen3:9b")?.nickname).toBeUndefined();
    expect(r.resolveMention({ agent: "Ollama" })?.model.provider).toBe("ollama");
    // Labels follow the nickname.
    const out = expandModelHandles(formatModelHandle({ provider: "claude-code", model: "sonnet" }), (p, id) => r.findModel(p, id));
    expect(out.labelText).toBe("@Poet");
    r.setNicknames({});
    expect(r.resolveMention({ agent: "Poet" })).toBeNull();
    expect(r.list().some((m) => m.nickname)).toBe(false);
  });

  test("settings keep clean nicknames", async () => {
    const home = await mkdtemp(join(tmpdir(), "teacode-nick-"));
    try {
      expect(cleanNickname("  Big\n  Brain ")).toBe("Big Brain");
      expect(cleanNickname("   ")).toBeNull();
      expect(cleanNickname("x".repeat(100))).toHaveLength(40);
      writeSettings(home, { nicknames: { "claude-code/opus": "Boss" } });
      expect(readSettings(home).nicknames).toEqual({ "claude-code/opus": "Boss" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("file mentions", () => {
  test("paths inside the session folder are relative to it", () => {
    const cwd = join(tmpdir(), "proj");
    expect(mentionPath(join(cwd, "src", "app.ts"), cwd)).toBe("src/app.ts");
    expect(mentionPath(`${join(cwd, "docs")}/`, cwd)).toBe("docs/");
    const outside = join(tmpdir(), "elsewhere", "x.md");
    expect(mentionPath(outside, cwd)).toBe(outside);
    expect(mentionPath(outside)).toBe(outside);
    expect(withFilePaths("Read @app.ts:3", [{ label: "app.ts", path: join(cwd, "src", "app.ts") }], cwd)).toBe(
      "Read `src/app.ts` (line 3)",
    );
  });
});

describe("chat.send with model handles", () => {
  let root: string;
  let engine: SessionEngine;
  const seen: StreamRequest[] = [];
  const adapter: ModelProviderAdapter = {
    async *stream(req): AsyncIterable<StreamChunk> {
      seen.push(req);
      yield { type: "text_delta", delta: "ok" };
      yield { type: "done", stopReason: "stop" };
    },
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-handles-"));
    seen.length = 0;
    const registry = new ModelRegistry({ enableAgyProbe: false, openAICompat: null, customAdapters: new Map([["*", adapter]]) });
    registry.registerModels([
      model("alpha", { displayName: "Alpha 1", agentAlias: "Mock" }),
      model("beta", { displayName: "Beta 2", agentAlias: "Mock" }),
      model("thinker", { displayName: "Thinker", agentAlias: "Mock", supportsReasoning: true, defaultReasoning: "low" }),
    ]);
    engine = new SessionEngine({ store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }), registry });
  });

  afterEach(async () => {
    await engine.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  test("a leading handle picks its exact model; the agent reads labels, the title drops the pill", async () => {
    const session = await engine.createSession({ title: "New Session" });
    const text = `${formatModelHandle({ provider: "mock", model: "beta" })} hello there`;
    const { done } = await engine.submitChat({ sessionId: session.id, text, mentions: [], author: { kind: "owner", name: "me" } } as never);
    await done;
    expect(seen.at(-1)?.model.id).toBe("beta");
    const user = seen.at(-1)!.messages.findLast((m) => m.role === "user")!;
    expect(user.content).toContain("hello there");
    expect(user.content).not.toContain("@model:");
    const meta = await engine.store.loadMeta(session.id);
    expect(meta?.title).toBe("hello there");
    expect(meta?.activeAgents[0]).toMatchObject({ provider: "mock", model: "beta" });
  });

  test("an explicit mention's effort applies to the handle naming the same model; a #level in the handle wins", async () => {
    const send = async (handle: string, reasoning: "medium" | "high") => {
      const session = await engine.createSession({ title: "New Session" });
      const mentions = [{ agent: "Mock", provider: "mock", model: "thinker", reasoning }];
      const { done } = await engine.submitChat({ sessionId: session.id, text: `${handle} do X`, mentions, author: { kind: "owner", name: "me" } } as never);
      await done;
      return seen.at(-1)!;
    };
    const plain = await send(formatModelHandle({ provider: "mock", model: "thinker" }), "medium");
    expect(plain.model.id).toBe("thinker");
    expect(plain.reasoning).toBe("medium");
    const own = await send(formatModelHandle({ provider: "mock", model: "thinker", reasoning: "high" }), "medium");
    expect(own.reasoning).toBe("high");
  });

  test("`effort` sets the level of the turn it starts, that turn only (a voice call's level)", async () => {
    const session = await engine.createSession({ title: "New Session" });
    const author = { kind: "owner", name: "me" };
    const mentions = [{ agent: "Mock", provider: "mock", model: "thinker", reasoning: "high" }];
    await (await engine.submitChat({ sessionId: session.id, text: "think hard", mentions, author } as never)).done;
    expect(seen.at(-1)!.reasoning).toBe("high");
    await (await engine.submitChat({ sessionId: session.id, text: "quick one", mentions: [], author, effort: "low" } as never)).done;
    expect(seen.at(-1)!.reasoning).toBe("low");
    // The session's agent keeps its level: the next typed message thinks as before.
    const meta = await engine.store.loadMeta(session.id);
    expect(meta?.activeAgents[0]).toMatchObject({ model: "thinker", reasoning: "high" });
    await (await engine.submitChat({ sessionId: session.id, text: "and again", mentions: [], author } as never)).done;
    expect(seen.at(-1)!.reasoning).toBe("high");
  });
});

describe("models.setNickname over RPC", () => {
  let root: string;
  let engine: SessionEngine;
  let server: DaemonRpcServer;
  let url: string;
  const clients: TestClient[] = [];

  function start() {
    server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0, hostname: "127.0.0.1", sweepIntervalMs: 60_000, pwa: null });
    url = server.start().url;
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-nickrpc-"));
    const registry = new ModelRegistry({ enableAgyProbe: false, openAICompat: null });
    registry.registerModels([OPUS, QWEN]);
    engine = new SessionEngine({ store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }), registry });
    start();
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await server.stop();
    await engine.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  test("the owner names a model; every client hears it; it survives a restart; guests can't", async () => {
    const owner = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
    const other = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Phone" });
    clients.push(owner, other);
    await owner.call("models.list", {});
    expect(await owner.call("models.setNickname", { provider: "claude-code", model: "opus", nickname: "  The Boss " })).toEqual({
      nickname: "The Boss",
    });
    await other.waitForEvent((e) => e.type === "models.updated" && e.models.some((m) => m.id === "opus" && m.nickname === "The Boss"));
    const saved = JSON.parse(await readFile(join(root, "home", "settings.json"), "utf8"));
    expect(saved.nicknames).toEqual({ "claude-code/opus": "The Boss" });

    await server.stop();
    engine.registry.setNicknames({});
    start();
    const again = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
    clients.push(again);
    const models = await again.call<ModelInfo[]>("models.list", {});
    expect(models.find((m) => m.id === "opus")?.nickname).toBe("The Boss");

    // An empty name clears it.
    expect(await again.call("models.setNickname", { provider: "claude-code", model: "opus", nickname: "" })).toEqual({ nickname: null });
    expect((await again.call<ModelInfo[]>("models.list", {})).find((m) => m.id === "opus")?.nickname).toBeUndefined();

    const session = await again.call<{ id: string }>("session.create", { title: "Shared", cwd: root });
    const { token } = await again.call<{ token: string }>("invite.create", { sessionId: session.id, level: "drive" });
    const guest = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
    clients.push(guest);
    expect(await rpcErrorCode(guest.call("models.setNickname", { provider: "claude-code", model: "opus", nickname: "x" }))).toBe(
      RpcErrorCodes.forbidden,
    );
  });
});
