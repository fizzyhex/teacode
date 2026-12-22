// The owner's default model answers in every session nobody picked a model in, and goes on doing
// so when it changes: it isn't fixed when a session is made, first answered in, or forked.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionStore } from "../storage/session-store.ts";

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

test("a changed default applies to sessions already under way, except where a model was picked", async () => {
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
  const answered = async (id: string) =>
    (await store.readLog(id)).flatMap((e) => (e.type === "assistant" ? [e.model] : []));

  registry.setDefaultModel("fake/Alpha");
  const plain = await engine.createSession({ cwd: root });
  const picked = await engine.createSession({ cwd: root });
  await engine.sendMessage({ sessionId: plain.id, text: "one" });
  await engine.sendMessage({ sessionId: picked.id, text: "@Gamma one" });
  const fork = await engine.forkSession(plain.id);

  registry.setDefaultModel("fake/Beta");
  for (const id of [plain.id, picked.id, fork.id]) await engine.sendMessage({ sessionId: id, text: "two" });

  expect(await answered(plain.id)).toEqual(["fake/Alpha", "fake/Beta"]);
  expect(await answered(fork.id)).toEqual(["fake/Alpha", "fake/Beta"]);
  expect(await answered(picked.id)).toEqual(["fake/Gamma", "fake/Gamma"]);
  await engine.shutdown();
}, 30_000);
