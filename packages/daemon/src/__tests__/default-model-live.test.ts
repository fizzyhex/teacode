// The owner's default model answers in every session nobody picked a model in. A changed default
// ends the picks too (SessionStore.picksSince), without a write to the sessions it ends them in.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionStore } from "../storage/session-store.ts";
import { changedDefaultModel } from "../storage/settings.ts";
import { until } from "./support/discord-harness.ts";

const model = (id: string): ModelInfo => ({
  id,
  provider: "fake",
  transport: "pi-ai",
  displayName: id,
  agentAlias: id,
  contextWindow: 100_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-default-live-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const setUp = () => {
  const adapter: ModelProviderAdapter = {
    async *stream(_req: StreamRequest): AsyncIterable<StreamChunk> {
      yield { type: "text_delta", delta: "ok" };
      yield { type: "done", stopReason: "stop" };
    },
  };
  const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["fake", adapter]]) });
  registry.registerModels([model("Alpha"), model("Beta"), model("Gamma")]);
  const engine = new SessionEngine({ store, registry });
  const send = (sessionId: string, text: string) => engine.sendMessage({ sessionId, text });
  const answered = async (id: string) =>
    (await store.readLog(id)).flatMap((e) => (e.type === "assistant" ? [e.model] : []));

  return { store, registry, engine, send, answered };
};

test("a changed default takes every session back to it; a model picked afterwards stays, also across a restart", async () => {
  const { store, engine, send, answered } = setUp();
  engine.setDefaultModel("fake/Alpha", undefined);
  const plain = await engine.createSession({ cwd: root });
  const picked = await engine.createSession({ cwd: root });
  await send(plain.id, "one");
  await send(picked.id, "@Gamma one");
  await send(picked.id, "still Gamma");
  const fork = await engine.forkSession(picked.id);
  const metaFile = join(root, "chat", picked.id, "meta.json");
  const before = await readFile(metaFile, "utf8");
  const told: Record<string, number> = {};
  engine.onEvent((e) => {
    if (e.type === "session.updated") told[e.session.id] = e.session.activeAgents.length;
  });

  engine.setDefaultModel("fake/Beta", "change 1");
  await until(() => Object.keys(told).length === 3, "the sessions told");
  expect(told).toEqual({ [plain.id]: 0, [picked.id]: 0, [fork.id]: 0 });
  expect(await readFile(metaFile, "utf8")).toBe(before);

  for (const id of [plain.id, picked.id, fork.id]) await send(id, "two");
  expect(await answered(plain.id)).toEqual(["fake/Alpha", "fake/Beta"]);
  expect(await answered(picked.id)).toEqual(["fake/Gamma", "fake/Gamma", "fake/Beta"]);
  expect(await answered(fork.id)).toEqual(["fake/Gamma", "fake/Gamma", "fake/Beta"]);

  // Picked again, it stays, here and in a fork, until the default changes once more.
  await send(picked.id, "@Gamma three");
  await send(picked.id, "four");
  const again = await engine.forkSession(picked.id);
  await send(again.id, "five");
  expect((await answered(again.id)).slice(-2)).toEqual(["fake/Gamma", "fake/Gamma"]);
  await engine.shutdown();

  const restarted = setUp();
  restarted.store.picksSince = store.picksSince;
  restarted.registry.setDefaultModel("fake/Beta");
  await restarted.send(picked.id, "six");
  await restarted.send(plain.id, "three");
  expect((await answered(picked.id)).at(-1)).toBe("fake/Gamma");
  expect((await answered(plain.id)).at(-1)).toBe("fake/Beta");
  restarted.engine.setDefaultModel("fake/Alpha", "change 2");
  await restarted.send(picked.id, "seven");
  expect((await answered(picked.id)).at(-1)).toBe("fake/Alpha");
  await restarted.engine.shutdown();
}, 30_000);

test("clearing the default, or setting the same one again, leaves the picks alone", () => {
  const set = changedDefaultModel({}, "fake/Alpha");
  expect(set.defaultModelSince).toBeString();
  expect(changedDefaultModel(set, "fake/Alpha")).toEqual({ defaultModel: "fake/Alpha" });
  expect(changedDefaultModel(set, null)).toEqual({ defaultModel: undefined });
  expect(changedDefaultModel(set, "fake/Beta").defaultModelSince).not.toBe(set.defaultModelSince);
});
