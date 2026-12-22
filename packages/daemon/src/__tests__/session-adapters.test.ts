import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelInfo } from "@teacode/protocol";
import { adapterText, sessionAdapters, withAdapters } from "../engine/adapters.ts";
import { SessionEngine } from "../engine/session-engine.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { ModelProviderAdapter, StreamChunk, StreamRequest } from "../models/types.ts";
import { SessionStore } from "../storage/session-store.ts";

const NANO: ModelInfo = {
  id: "nano",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Nano",
  agentAlias: "Nano",
  contextWindow: 100_000,
  supportsReasoning: false,
  defaultReasoning: "none",
  supportsPromptCache: false,
  adapters: [{ name: "Nano-Open", label: "Open" }],
};
const { adapters: _none, ...PLAIN } = { ...NANO, id: "plain", displayName: "Plain", agentAlias: "Plain" };

let root: string;
let store: SessionStore;
let engine: SessionEngine;
let calls: StreamRequest[];
let onCall: (n: number) => Promise<StreamChunk[]>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "teacode-adapters-"));
  calls = [];
  onCall = async () => [{ type: "text_delta", delta: "ok" }, { type: "done", stopReason: "stop" }];
  const adapter: ModelProviderAdapter = {
    async *stream(req) {
      calls.push(req);
      yield* await onCall(calls.length);
    },
  };
  const registry = new ModelRegistry({ enableAgyProbe: false, customAdapters: new Map([["mock", adapter]]) });
  registry.registerModels([NANO, PLAIN]);
  store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
  engine = new SessionEngine({ store, registry });
});

afterEach(async () => {
  await engine.shutdown();
  await rm(root, { recursive: true, force: true });
});

const say = async (sessionId: string, text: string) => (await engine.submitChat({ sessionId, text })).done;

describe("a session's adapters", () => {
  test("off to begin with, sent once set, for that model only, and off again", async () => {
    const { id } = await engine.createSession({ cwd: root });
    await say(id, "@Nano one");
    expect(calls.at(-1)!.adapters).toBeUndefined();

    const summary = await engine.setSessionAdapters(id, { provider: "mock", id: "nano" }, { "Nano-Open": 0.4, unknown: 1 });
    expect(summary.adapters).toEqual({ "mock/nano": { "Nano-Open": 0.4 } });
    await say(id, "two");
    expect(calls.at(-1)!.adapters).toEqual({ "Nano-Open": 0.4 });
    await say(id, "@Plain three");
    expect(calls.at(-1)!.adapters).toBeUndefined();

    expect((await engine.setSessionAdapters(id, { provider: "mock", id: "nano" }, {})).adapters).toBeUndefined();
    await say(id, "@Nano four");
    expect(calls.at(-1)!.adapters).toBeUndefined();
  });

  test("a change made while a turn runs applies from its next call and outlives the turn's own saves", async () => {
    const { id } = await engine.createSession({ cwd: root });
    onCall = async (n) => {
      if (n > 1) return [{ type: "text_delta", delta: "ok" }, { type: "done", stopReason: "stop" }];
      await engine.setSessionAdapters(id, { provider: "mock", id: "nano" }, { "Nano-Open": 1 });
      return [
        { type: "tool_call_done", id: "c1", name: "bash", arguments: { command: "echo hi", yield: 30 } },
        { type: "done", stopReason: "toolUse" },
      ];
    };
    await say(id, "@Nano go");
    expect(calls.map((c) => c.adapters)).toEqual([undefined, { "Nano-Open": 1 }]);
    expect((await store.loadMeta(id))?.adapters).toEqual({ "mock/nano": { "Nano-Open": 1 } });
  }, 30_000);

  test("a fork keeps them", async () => {
    const { id } = await engine.createSession({ cwd: root });
    await engine.setSessionAdapters(id, { provider: "mock", id: "nano" }, { "Nano-Open": 0.5 });
    await say(id, "@Nano one");
    const fork = await engine.forkSession(id);
    const meta = (await store.loadMeta(fork.id))!;
    expect(meta.adapters).toEqual({ "mock/nano": { "Nano-Open": 0.5 } });
  });

  test("a model without adapters, or an unknown one, is refused", async () => {
    const { id } = await engine.createSession({ cwd: root });
    await expect(engine.setSessionAdapters(id, { provider: "mock", id: "plain" }, { x: 1 })).rejects.toThrow("Plain has no adapters");
    await expect(engine.setSessionAdapters(id, { provider: "mock", id: "gone" }, {})).rejects.toThrow("isn't available");
  });
});

test("reading and writing them", () => {
  const two = { ...NANO, adapters: [{ name: "a", label: "A" }, { name: "b", label: "B" }] };
  const set = withAdapters({ "x/y": { z: 1 } }, two, { a: 0.5, b: 0 });
  expect(set).toEqual({ "x/y": { z: 1 }, "mock/nano": { a: 0.5 } });
  expect(sessionAdapters(set, two)).toEqual({ a: 0.5 });
  expect(sessionAdapters(set, { provider: "mock", id: "nano" })).toBeUndefined();
  expect(withAdapters({ "mock/nano": { a: 1 } }, two, {})).toBeUndefined();
  expect(adapterText(two, { a: 0.333, b: 1 })).toBe("A 0.33, B 1");
  expect(adapterText(two, undefined)).toBe("");
});
