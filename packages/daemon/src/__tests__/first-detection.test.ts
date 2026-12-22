import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonEvent, ModelInfo } from "@teacode/protocol";
import { SessionEngine } from "../engine/session-engine.ts";
import type { PiAiProviderAdapter } from "../models/pi-provider.ts";
import { ModelRegistry } from "../models/registry.ts";
import type { StreamChunk } from "../models/types.ts";
import { DaemonRpcServer } from "../server/rpc-server.ts";
import { SessionStore } from "../storage/session-store.ts";

const MODEL: ModelInfo = {
  id: "slow-model",
  provider: "mock",
  transport: "pi-ai",
  displayName: "Slow Model",
  agentAlias: "Slow",
  contextWindow: 100_000,
  supportsReasoning: false,
  defaultReasoning: "medium",
  supportsPromptCache: false,
};

/** A registry whose detection finishes when `finish` is called. */
function slowRegistry() {
  let probes = 0;
  let finish!: () => void;
  const ready = new Promise<void>((r) => (finish = r));
  const piAdapter = {
    models: undefined,
    setReplySizing: () => {},
    detectAvailableModels: async () => {
      probes++;
      await ready;
      return [MODEL];
    },
  } as unknown as PiAiProviderAdapter;
  const adapter = {
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: "done", stopReason: "stop" };
    },
  };
  const registry = new ModelRegistry({
    piAdapter,
    enableAgyProbe: false,
    enableNativeProviders: false,
    openAICompat: null,
    customAdapters: new Map([["mock", adapter]]),
  });
  return { registry, finish, probes: () => probes };
}

describe("models are detected while the daemon serves", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "teacode-detect-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("callers during the first detection share it and get its models", async () => {
    const { registry, finish, probes } = slowRegistry();
    const first = registry.detect();
    const second = registry.detect();
    expect(registry.detecting).toBe(true);
    finish();
    expect((await first).map((m) => m.id)).toContain("slow-model");
    expect((await second).map((m) => m.id)).toContain("slow-model");
    expect(probes()).toBe(1);
    expect(registry.detecting).toBe(false);
    await registry.detect();
    expect(probes()).toBe(1);
  });

  test("clients are answered meanwhile, told when models arrive, and can copy a whole command", async () => {
    const { registry, finish } = slowRegistry();
    const store = new SessionStore({ chatRoot: join(root, "chat"), tmpRoot: join(root, "tmp") });
    const session = await store.createSession({ title: "Early" });
    const engine = new SessionEngine({ store, registry });
    const updated = new Promise<DaemonEvent>((resolve) => {
      registry.onEvent((ev: DaemonEvent) => {
        if (ev.type === "models.updated" && ev.models.some((m) => m.id === "slow-model")) resolve(ev);
      });
    });
    const server = new DaemonRpcServer(engine, { home: join(root, "home"), port: 0 });
    const { url } = server.start();
    const ws = new WebSocket(url);
    try {
      await new Promise<void>((r) => ws.addEventListener("open", () => r(), { once: true }));
      const rpc = (method: string, params: Record<string, unknown> = {}) =>
        new Promise<any>((resolve, reject) => {
          const id = Math.floor(Math.random() * 1e9);
          const on = (ev: MessageEvent) => {
            const msg = JSON.parse(String(ev.data));
            if (msg.id !== id) return;
            ws.removeEventListener("message", on);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          };
          ws.addEventListener("message", on);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        });
      await rpc("auth.hello", {
        token: server.access.getOwnerToken(),
        client: { name: "Test desktop", kind: "desktop", capabilities: [] },
      });
      const detection = registry.detect();
      expect(((await rpc("session.list")) as { id: string }[]).map((s) => s.id)).toEqual([session.id]);
      expect(registry.detecting).toBe(true);
      finish();
      await detection;
      expect(((await updated) as { models: ModelInfo[] }).models.map((m) => m.id)).toContain("slow-model");

      const whole = `echo ${"x".repeat(5_000)}`;
      const wholeDiff = Array.from({ length: 40 }, (_, i) => `+line ${i}`).join("\n");
      const real = engine.getSession.bind(engine);
      engine.getSession = async (id: string) => {
        const detail = await real(id);
        return detail && { ...detail, tools: [{ id: "t1", command: whole, diff: wholeDiff } as never] };
      };
      const shown = await rpc("session.get", { id: session.id, previews: true });
      expect(shown.tools[0]).toMatchObject({ commandCut: true, command: whole.slice(0, 1_000) });
      expect((await rpc("session.get", { id: session.id })).tools[0].command).toBe(whole);
      expect(await rpc("tool.command", { sessionId: session.id, toolId: "t1" })).toEqual({ command: whole });
      expect(await rpc("tool.command", { sessionId: session.id, toolId: "nope" })).toEqual({ command: null });
      // With its diff, when asked for (a phone opening the row).
      expect(shown.tools[0]).toMatchObject({ diffCut: true, diffLines: 40 });
      expect(await rpc("tool.command", { sessionId: session.id, toolId: "t1", diff: true })).toEqual({ command: whole, diff: wholeDiff });
      expect(await rpc("tool.command", { sessionId: session.id, toolId: "nope", diff: true })).toEqual({ command: null, diff: null });
    } finally {
      ws.close();
      await server.stop();
    }
  });
});
