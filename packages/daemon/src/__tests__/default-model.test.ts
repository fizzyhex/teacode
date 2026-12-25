import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcErrorCodes, type DaemonEvent, type ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { toRemoteRows } from "../mesh/remote-models.ts";
import { ModelRegistry } from "../models/registry.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore } from "../storage/session-store.ts";
import { readSettings, writeSettings } from "../storage/settings.ts";
import { rpcErrorCode, TestClient } from "./support/rpc-client.ts";

function model(provider: string, id: string, over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    provider,
    transport: "pi-ai",
    displayName: id,
    agentAlias: provider,
    contextWindow: 100_000,
    supportsReasoning: false,
    defaultReasoning: "none",
    supportsPromptCache: true,
    ...over,
  };
}

// The first model found is an Ollama one nobody wants answering by default.
const LLAMA = model("ollama", "llama");
const OPUS = model("anthropic", "opus", {
  supportsReasoning: true,
  defaultReasoning: "high",
  supportedReasoningLevels: ["low", "medium"],
});

function registry(): ModelRegistry {
  const r = new ModelRegistry({ enableAgyProbe: false, openAICompat: null });
  r.registerModels([LLAMA, OPUS]);
  return r;
}

describe("the owner's default model in the registry", () => {
  test("a message that names no model goes to the default, at its clamped default reasoning", () => {
    const r = registry();
    expect(r.resolveMention(undefined)?.model.id).toBe("llama");
    r.setDefaultModel("anthropic/opus");
    const picked = r.resolveMention(undefined)!;
    expect(picked.model).toMatchObject({ provider: "anthropic", id: "opus", isDefault: true });
    // "high" isn't one of its levels: clamped like any other mention.
    expect(picked.reasoning).toBe("low");
    expect(r.findModel("ollama", "llama")?.isDefault).toBeUndefined();
    r.setDefaultModel(null);
    expect(r.resolveMention(undefined)?.model.id).toBe("llama");
    expect(r.findModel("anthropic", "opus")?.isDefault).toBeUndefined();
  });

  test("a default that isn't found falls back to the first model found", () => {
    const r = registry();
    r.setDefaultModel("openai/gone");
    expect(r.resolveMention(undefined)?.model.id).toBe("llama");
    expect(r.list().some((m) => m.isDefault)).toBe(false);
  });

  test("a mention still picks its own model", () => {
    const r = registry();
    r.setDefaultModel("anthropic/opus");
    expect(r.resolveMention({ agent: "ollama", provider: "ollama", model: "llama" })?.model.id).toBe("llama");
  });

  test("set before the list is built, it applies once models are found", () => {
    const r = new ModelRegistry({ enableAgyProbe: false, openAICompat: null });
    r.setDefaultModel("anthropic/opus");
    r.registerModels([LLAMA, OPUS]);
    expect(r.resolveMention(undefined)?.model.id).toBe("opus");
  });

  test("changes emit models.updated; the other rows don't change", () => {
    const r = registry();
    const events: DaemonEvent[] = [];
    r.onEvent((e) => events.push(e));
    const before = r.findModel("ollama", "llama");
    r.setDefaultModel("anthropic/opus");
    const updated = events.find((e) => e.type === "models.updated");
    expect(updated?.type === "models.updated" && updated.models.find((m) => m.id === "opus")?.isDefault).toBe(true);
    expect(r.findModel("ollama", "llama")).toEqual(before!);
    expect(Object.keys(r.findModel("ollama", "llama")!)).not.toContain("isDefault");
  });

  test("a linked device's own default is dropped; this daemon's default can be one of its models", () => {
    const r = registry();
    const device = { id: "dev-x", name: "x" };
    r.setRemoteModels(toRemoteRows([{ ...OPUS, isDefault: true }], device), { async *stream() {} });
    const remote = `remote:${device.id}:anthropic`;
    expect(r.findModel(remote, "opus")?.isDefault).toBeUndefined();
    expect(r.resolveMention(undefined)?.model.id).toBe("llama");
    r.setDefaultModel(`${remote}/opus`);
    expect(r.resolveMention(undefined)?.model.provider).toBe(remote);
  });
});

describe("defaultModel in settings.json", () => {
  test("kept as a key; junk reads as none; saving none clears it", async () => {
    const home = await mkdtemp(join(tmpdir(), "teacode-defaultmodel-"));
    try {
      expect(readSettings(home).defaultModel).toBeUndefined();
      writeSettings(home, { defaultModel: "anthropic/opus" });
      expect(readSettings(home).defaultModel).toBe("anthropic/opus");
      writeSettings(home, { defaultModel: undefined });
      expect(readSettings(home).defaultModel).toBeUndefined();
      writeSettings(home, { defaultModel: 7 as never });
      expect(readSettings(home).defaultModel).toBeUndefined();
      writeSettings(home, { defaultModel: "nokey" });
      expect(readSettings(home).defaultModel).toBeUndefined();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("models.setDefault over RPC", () => {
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
    root = await mkdtemp(join(tmpdir(), "teacode-defaultrpc-"));
    engine = new SessionEngine({ store: new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") }), registry: registry() });
    start();
  });

  afterEach(async () => {
    for (const c of clients.splice(0)) c.close();
    await server.stop();
    await engine.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  const savedDefault = async () => JSON.parse(await readFile(join(root, "home", "settings.json"), "utf8")).defaultModel;

  test("the owner sets and clears it; every client hears it; it survives a restart; guests can't", async () => {
    const owner = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
    const other = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Phone" });
    clients.push(owner, other);
    expect((await owner.call<ModelInfo[]>("models.list", {})).some((m) => m.isDefault)).toBe(false);

    expect(await owner.call("models.setDefault", { provider: "anthropic", model: "opus", isDefault: true })).toEqual({ defaultModel: "anthropic/opus" });
    await other.waitForEvent((e) => e.type === "models.updated" && e.models.some((m) => m.id === "opus" && m.isDefault === true));
    expect(await savedDefault()).toBe("anthropic/opus");
    // The change is stamped, and the stamp is back after a restart.
    const since = readSettings(join(root, "home")).defaultModelSince;
    expect(since).toBeString();
    expect(engine.store.picksSince).toBe(since);
    // Turning off a model that isn't the default leaves the default alone.
    expect(await owner.call("models.setDefault", { provider: "ollama", model: "llama", isDefault: false })).toEqual({ defaultModel: "anthropic/opus" });

    await server.stop();
    engine.registry.setDefaultModel(null);
    Object.assign(engine.store, { picksSince: undefined });
    start();
    expect(engine.store.picksSince).toBe(since);
    const again = await TestClient.connect(url, server.access.getOwnerToken(), { name: "Desk" });
    clients.push(again);
    expect((await again.call<ModelInfo[]>("models.list", {})).find((m) => m.isDefault)?.id).toBe("opus");
    expect(engine.registry.resolveMention(undefined)?.model.id).toBe("opus");

    expect(await again.call("models.setDefault", { provider: "anthropic", model: "opus", isDefault: false })).toEqual({ defaultModel: null });
    expect(await savedDefault()).toBeUndefined();
    expect(engine.registry.resolveMention(undefined)?.model.id).toBe("llama");

    const session = await again.call<{ id: string }>("session.create", { title: "Shared", cwd: root });
    const { token } = await again.call<{ token: string }>("invite.create", { sessionId: session.id, level: "drive" });
    const guest = await TestClient.connect(url, token, { name: "Sam", kind: "browser" });
    clients.push(guest);
    expect(await rpcErrorCode(guest.call("models.setDefault", { provider: "anthropic", model: "opus", isDefault: true }))).toBe(RpcErrorCodes.forbidden);
  });
});
