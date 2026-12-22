import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai";
import type { OpenAICompatEndpoint } from "@teacode/protocol";
import { OpenAICompatDiscovery } from "../models/openai-compat.ts";
import { PiAiProviderAdapter } from "../models/pi-provider.ts";
import { ModelRegistry } from "../models/registry.ts";
import { REMOTE_LINGER_MS, ServerLauncher, START_TIMEOUT_MS, type Lease, type RunningTurn, type ServerProbe } from "../models/server-launcher.ts";
import { serverMemoryIn } from "../models/server-memory.ts";
import { mergeEndpointKeys } from "../storage/settings.ts";

const endpoint = (id: string, shares?: string, port = 1): OpenAICompatEndpoint => ({
  id,
  name: id.toUpperCase(),
  baseUrl: `http://127.0.0.1:${port}/v1`,
  launch: { start: ["start", id], stop: ["stop", id], ...(shares ? { shares } : {}) },
});

/** Two servers that don't fit together, on a clock the test's sleeps move. */
function machine(opts: { up?: string[]; startFails?: boolean; neverUp?: boolean; diesLoading?: boolean } = {}) {
  const probes = new Map<string, ServerProbe>([["a", "down"], ["b", "down"]]);
  for (const id of opts.up ?? []) probes.set(id, "up");
  const commands: string[] = [];
  const states: string[] = [];
  let turns: RunningTurn[] = [];
  let clock = 0;
  /** Both up at the same moment, ever. */
  let together = false;
  const launcher = new ServerLauncher({
    endpoints: () => [endpoint("a", "gpu"), endpoint("b", "gpu"), { id: "c", name: "C", baseUrl: "http://127.0.0.1:3/v1" }],
    turns: () => turns,
    onState: (id, s) => void states.push(`${id}:${s ?? "up"}`),
    probe: async (e) => probes.get(e.id) ?? "down",
    run: async ([what, id]) => {
      commands.push(`${what} ${id}`);
      if (what === "stop") probes.set(id!, "down");
      else if (opts.startFails) return { exitCode: 1, output: "out of memory\n" };
      else probes.set(id!, "loading");
      return { exitCode: 0, output: "" };
    },
    sleep: async (ms) => {
      clock += ms;
      for (const [id, p] of probes) if (p === "loading" && !opts.neverUp) probes.set(id, opts.diesLoading ? "down" : "up");
      if (probes.get("a") !== "down" && probes.get("b") !== "down") together = true;
      await Bun.sleep(0);
    },
    now: () => clock,
  });
  return {
    launcher,
    commands,
    states,
    setTurns: (t: RunningTurn[]) => void (turns = t),
    clock: () => clock,
    together: () => together,
  };
}

const settled = async (p: Promise<unknown>): Promise<boolean> => {
  let done = false;
  void p.then(() => (done = true), () => (done = true));
  for (let i = 0; i < 30; i++) await Bun.sleep(0);
  return done;
};

describe("a server teacode starts", () => {
  test("starts when a call needs it and stays up after", async () => {
    const m = machine();
    (await m.launcher.acquire("a", { sessionId: "s1" })).release();
    (await m.launcher.acquire("a", { sessionId: "s1" })).release();
    expect(m.commands).toEqual(["start a"]);
    expect(m.states).toEqual(["a:starting", "a:up"]);
  });

  test("a server without `launch` is left alone", async () => {
    const m = machine();
    expect(m.launcher.manages("c")).toBe(false);
    (await m.launcher.acquire("c")).release();
    expect(m.commands).toEqual([]);
  });

  test("a call that may not start it says it isn't running", async () => {
    const m = machine();
    await expect(m.launcher.acquire("a", { wake: false })).rejects.toThrow("A isn't running.");
    expect(m.commands).toEqual([]);
  });

  test("a start that fails, or never answers, is told with what the command printed", async () => {
    const failing = machine({ startFails: true });
    await expect(failing.launcher.acquire("a")).rejects.toThrow("A didn't start. out of memory");
    expect(failing.launcher.state("a")).toBe("stopped");
    const silent = machine({ neverUp: true });
    await expect(silent.launcher.acquire("a")).rejects.toThrow("A didn't answer within 10 minutes");
    expect(silent.clock()).toBeGreaterThanOrEqual(START_TIMEOUT_MS);
  });

  test("a server that ends while it loads is told within seconds", async () => {
    const m = machine({ diesLoading: true });
    await expect(m.launcher.acquire("a")).rejects.toThrow("A ended while it was starting; its log says why.");
    expect(m.clock()).toBeLessThan(15_000);
    expect(m.launcher.state("a")).toBe("stopped");
  });

  test("stopping the turn that waits for it ends the wait at once", async () => {
    const m = machine({ neverUp: true });
    const stop = new AbortController();
    const waiting = m.launcher.acquire("a", { signal: stop.signal });
    waiting.catch(() => {});
    await Bun.sleep(0);
    stop.abort();
    await expect(waiting).rejects.toThrow("Stopped.");
  });
});

describe("two servers that share the GPU", () => {
  test("one stops, and is gone, before the other starts", async () => {
    const m = machine({ up: ["a"] });
    (await m.launcher.acquire("b", { sessionId: "s1" })).release();
    (await m.launcher.acquire("a", { sessionId: "s1" })).release();
    expect(m.commands).toEqual(["stop a", "start b", "stop b", "start a"]);
    expect(m.together()).toBe(false);
  });

  test("never in the middle of a call", async () => {
    const m = machine({ up: ["a"] });
    const call = await m.launcher.acquire("a", { sessionId: "s1" });
    const next = m.launcher.acquire("b", { sessionId: "s2" });
    expect(await settled(next)).toBe(false);
    expect(m.launcher.state("b")).toBe("waiting");
    expect(m.commands).toEqual([]);
    call.release();
    (await next).release();
    expect(m.commands).toEqual(["stop a", "start b"]);
  });

  test("nor between the calls of a running turn, which goes on using its server", async () => {
    const m = machine({ up: ["a"] });
    m.setTurns([{ sessionId: "s1", provider: "a" }]);
    const next = m.launcher.acquire("b", { sessionId: "s2" });
    expect(await settled(next)).toBe(false);
    // The turn is in a tool; its next call passes the one that waits.
    (await m.launcher.acquire("a", { sessionId: "s1" })).release();
    expect(m.commands).toEqual([]);
    // A turn that starts now queues behind it instead.
    m.setTurns([{ sessionId: "s1", provider: "a" }, { sessionId: "s3", provider: "a" }]);
    const later = m.launcher.acquire("a", { sessionId: "s3" });
    expect(await settled(later)).toBe(false);
    m.setTurns([{ sessionId: "s3", provider: "a" }]);
    const b = await next;
    expect(m.commands).toEqual(["stop a", "start b"]);
    b.release();
    (await later).release();
    expect(m.commands).toEqual(["stop a", "start b", "stop b", "start a"]);
  });

  test("a turn's own subagent on the other model doesn't wait for that turn", async () => {
    const m = machine({ up: ["a"] });
    m.setTurns([{ sessionId: "s1", provider: "a" }]);
    (await m.launcher.acquire("b", { sessionId: "s1" })).release();
    expect(m.commands).toEqual(["stop a", "start b"]);
  });

  test("a linked device's turn keeps the server for a while after its last call", async () => {
    const m = machine({ up: ["a"] });
    (await m.launcher.acquire("a", { remote: true })).release();
    const from = m.clock();
    (await m.launcher.acquire("b", { sessionId: "s1" })).release();
    expect(m.clock() - from).toBeGreaterThanOrEqual(REMOTE_LINGER_MS);
    expect(m.commands).toEqual(["stop a", "start b"]);
  });

  test("calls from many sessions on both models all get their turn, never together", async () => {
    const m = machine();
    const running: RunningTurn[] = [];
    m.setTurns(running);
    const holding = new Map<string, number>([["a", 0], ["b", 0]]);
    const turn = async (sessionId: string, provider: "a" | "b") => {
      running.push({ sessionId, provider });
      for (let i = 0; i < 4; i++) {
        const lease: Lease = await m.launcher.acquire(provider, { sessionId });
        holding.set(provider, holding.get(provider)! + 1);
        expect(holding.get(provider === "a" ? "b" : "a")).toBe(0);
        await Bun.sleep(1);
        holding.set(provider, holding.get(provider)! - 1);
        lease.release();
        await Bun.sleep(1);
      }
      running.splice(running.findIndex((t) => t.sessionId === sessionId), 1);
    };
    await Promise.all(["1", "2", "3", "4", "5", "6"].map((n, i) => turn(`s${n}`, i % 2 ? "a" : "b")));
    expect(m.together()).toBe(false);
  });
});

describe("in the model list", () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    for (const c of cleanup.splice(0)) await c();
  });

  test("a server's models stay listed while it is down, also after a restart, and start when used", async () => {
    const home = await mkdtemp(join(tmpdir(), "teacode-launch-"));
    cleanup.push(() => rm(home, { recursive: true, force: true }));
    const serve = (port = 0) =>
      Bun.serve({
        port,
        hostname: "127.0.0.1",
        fetch(req) {
          const { pathname } = new URL(req.url);
          if (pathname === "/v1/models") return Response.json({ data: [{ id: "nano", max_model_len: 65_536 }] });
          if (pathname === "/props") return Response.json({ default_generation_settings: { n_ctx: 65_536 } });
          if (pathname === "/lora-adapters") return Response.json([{ id: 0, path: "nano-9B-open.gguf" }]);
          return new Response("no", { status: 404 });
        },
      });
    let server = serve();
    cleanup.push(() => server.stop(true));
    const port = server.port!;
    const daemon = async () => {
      const pi = new PiAiProviderAdapter(createModels());
      const registry = new ModelRegistry({
        enableAgyProbe: false,
        enableNativeProviders: false,
        piAdapter: pi,
        openAICompat: new OpenAICompatDiscovery(pi.models, { probeLocal: false, timeoutMs: 500 }),
      });
      registry.setServerMemory(serverMemoryIn(home));
      await registry.detect();
      const e = endpoint("nano", undefined, port);
      // The real launcher runs the command: `start` has nothing to do in this test but exit.
      e.launch = { start: [process.execPath, "-e", "0"], stop: [process.execPath, "-e", "0"] };
      await registry.setOpenAICompatEndpoints([e]);
      return registry;
    };
    const row = (r: ModelRegistry) => r.list().find((m) => m.id === "nano");

    const first = await daemon();
    expect(row(first)?.serverState).toBeUndefined();
    await Bun.sleep(100);

    server.stop(true);
    const second = await daemon();
    expect(row(second)).toMatchObject({ contextWindow: 65_536, serverState: "stopped", adapters: [{ name: "nano-9B-open", label: "open" }] });

    const ready = second.ready(row(second)!, "s1");
    await Bun.sleep(300);
    expect(row(second)?.serverState).toBe("starting");
    server = serve(port);
    await ready;
    expect(row(second)?.serverState).toBeUndefined();
  }, 20_000);

  test("a client can neither set nor change what starts a server", () => {
    const saved = [{ ...endpoint("a", "gpu"), reasoningEfforts: ["high", "low"] }];
    const evil = { start: ["evil"], stop: ["evil"] };
    const sent = [
      { id: "a", name: "A", baseUrl: saved[0]!.baseUrl, launch: evil, reasoningEfforts: ["x"] },
      { id: "z", name: "Z", baseUrl: "http://127.0.0.1:9/v1", launch: evil },
    ] as Parameters<typeof mergeEndpointKeys>[1];
    const [a, z] = mergeEndpointKeys(saved, sent);
    expect(a).toMatchObject({ launch: saved[0]!.launch, reasoningEfforts: ["high", "low"] });
    expect(z).not.toHaveProperty("launch");
  });
});
