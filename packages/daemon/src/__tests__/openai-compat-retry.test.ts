import { afterEach, describe, expect, test } from "bun:test";
import { createModels } from "@earendil-works/pi-ai";
import type { Server } from "bun";
import { OpenAICompatDiscovery, retryDelay, RETRY_BACKOFF } from "../models/openai-compat.ts";
import { PiAiProviderAdapter } from "../models/pi-provider.ts";
import { ModelRegistry } from "../models/registry.ts";

/**
 * An OpenAI-compatible endpoint that is down when the daemon starts (Strata
 * started after teacode) must show up on its own, without `models.list
 * {refresh:true}`; a dead one must not be probed on every listing.
 */

/** A /v1 server that answers 503 until `up` is set. Counts /v1/models probes. */
function laterServer(id = "qwen4-35b") {
  const state = { up: false, probes: 0 };
  const server: Server<undefined> = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/v1/models") {
        state.probes++;
        if (!state.up) return new Response("loading", { status: 503 });
        return Response.json({ object: "list", data: [{ id, object: "model", max_model_len: 32_768 }] });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, state, baseUrl: `http://127.0.0.1:${server.port}/v1` };
}

const servers: Array<{ stop(force?: boolean): void }> = [];
const registries: ModelRegistry[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const r of registries.splice(0)) r.shutdown();
});

function setup(opts: { firstMs?: number; maxMs?: number; liveTtlMs?: number; realClock?: boolean } = {}) {
  const fake = laterServer();
  servers.push(fake.server);
  const clock = { t: Date.now() };
  const pi = new PiAiProviderAdapter(createModels());
  const discovery = new OpenAICompatDiscovery(pi.models, {
    probeLocal: false,
    timeoutMs: 1_000,
    ...(opts.realClock ? {} : { now: () => clock.t }),
    retryBackoff: { firstMs: opts.firstMs ?? 10_000, maxMs: opts.maxMs ?? 300_000 },
    ...(opts.liveTtlMs !== undefined ? { liveTtlMs: opts.liveTtlMs } : {}),
  });
  const registry = new ModelRegistry({ enableAgyProbe: false, enableNativeProviders: false, piAdapter: pi, openAICompat: discovery });
  registries.push(registry);
  return { fake, clock, discovery, registry };
}

const hasStrata = (r: ModelRegistry) => r.list().some((m) => m.provider === "strata");

function nextModelsUpdated(registry: ModelRegistry): Promise<void> {
  return new Promise((resolve) => {
    const off = registry.onEvent((e) => {
      if (e.type === "models.updated") {
        off();
        resolve();
      }
    });
  });
}

describe("an endpoint that is down at start", () => {
  test("backoff doubles from the first delay up to the cap", () => {
    expect(retryDelay(1)).toBe(RETRY_BACKOFF.firstMs);
    expect(retryDelay(2)).toBe(RETRY_BACKOFF.firstMs * 2);
    expect(retryDelay(3)).toBe(RETRY_BACKOFF.firstMs * 4);
    expect(retryDelay(50)).toBe(RETRY_BACKOFF.maxMs);
  });

  test("a listing after the backoff re-probes it in the background, and its models appear", async () => {
    const { fake, clock, registry } = setup();
    await registry.detect();
    await registry.setOpenAICompatEndpoints([{ id: "strata", name: "strata", baseUrl: fake.baseUrl }]);
    expect(hasStrata(registry)).toBe(false);
    expect(fake.state.probes).toBe(1);

    fake.state.up = true;
    // Within the backoff: the listing answers from the cache and doesn't probe.
    await registry.detect();
    expect(registry.pendingOpenAICompatRefresh()).toBeNull();
    expect(fake.state.probes).toBe(1);

    clock.t += 10_000;
    const updated = nextModelsUpdated(registry);
    const rows = await registry.detect();
    // Answered at once, without the endpoint; it follows as models.updated.
    expect(rows.some((m) => m.provider === "strata")).toBe(false);
    await registry.pendingOpenAICompatRefresh();
    await updated;
    expect(hasStrata(registry)).toBe(true);
    expect(fake.state.probes).toBe(2);
    expect(registry.list().find((m) => m.provider === "strata")?.contextWindow).toBe(32_768);
  });

  test("a dead endpoint is probed with growing gaps, not on every listing", async () => {
    const { fake, clock, registry } = setup();
    await registry.detect();
    await registry.setOpenAICompatEndpoints([{ id: "strata", name: "strata", baseUrl: fake.baseUrl }]);
    expect(fake.state.probes).toBe(1);
    const list = async () => {
      await registry.detect();
      await registry.pendingOpenAICompatRefresh();
    };
    for (let i = 0; i < 5; i++) await list();
    expect(fake.state.probes).toBe(1);
    clock.t += 10_000;
    await list();
    expect(fake.state.probes).toBe(2);
    // The second failure waits twice as long.
    clock.t += 10_000;
    await list();
    expect(fake.state.probes).toBe(2);
    clock.t += 10_000;
    await list();
    expect(fake.state.probes).toBe(3);
  });

  test("the owner's endpoint is retried by a timer, with no listing at all", async () => {
    const { fake, registry } = setup({ firstMs: 50, maxMs: 200, realClock: true });
    await registry.detect();
    await registry.setOpenAICompatEndpoints([{ id: "strata", name: "strata", baseUrl: fake.baseUrl }]);
    expect(hasStrata(registry)).toBe(false);
    fake.state.up = true;
    const updated = nextModelsUpdated(registry);
    await Promise.race([updated, Bun.sleep(3_000)]);
    expect(hasStrata(registry)).toBe(true);
  });

  test("healthy servers aren't re-probed by a listing until their list is stale", async () => {
    const { fake, clock, registry } = setup({ liveTtlMs: 60_000 });
    fake.state.up = true;
    await registry.detect();
    await registry.setOpenAICompatEndpoints([{ id: "strata", name: "strata", baseUrl: fake.baseUrl }]);
    expect(hasStrata(registry)).toBe(true);
    const probes = fake.state.probes;
    await registry.detect();
    expect(registry.pendingOpenAICompatRefresh()).toBeNull();
    expect(fake.state.probes).toBe(probes);
    clock.t += 60_000;
    await registry.detect();
    await registry.pendingOpenAICompatRefresh();
    expect(fake.state.probes).toBe(probes + 1);
    expect(hasStrata(registry)).toBe(true);
  });

  test("re-probing one endpoint leaves the other servers' rows alone", async () => {
    const { fake, clock, registry, discovery } = setup();
    const other = laterServer("other-model");
    servers.push(other.server);
    other.state.up = true;
    await registry.detect();
    await registry.setOpenAICompatEndpoints([
      { id: "strata", name: "strata", baseUrl: fake.baseUrl },
      { id: "other", name: "other", baseUrl: other.baseUrl },
    ]);
    expect(registry.list().some((m) => m.provider === "other")).toBe(true);
    expect(discovery.failed("strata")).toBe(true);
    const otherProbes = other.state.probes;
    fake.state.up = true;
    clock.t += 10_000;
    await registry.detect();
    await registry.pendingOpenAICompatRefresh();
    expect(hasStrata(registry)).toBe(true);
    expect(registry.list().some((m) => m.provider === "other")).toBe(true);
    expect(other.state.probes).toBe(otherProbes);
    expect(discovery.failed("strata")).toBe(false);
  });
});
