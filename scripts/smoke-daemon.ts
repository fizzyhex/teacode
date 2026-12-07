#!/usr/bin/env bun
/**
 * `bun run smoke:daemon [--binary <path>] [--no-build]`
 *
 * Smoke-tests the compiled daemon, which bundles differently from `bun run`
 * (a module that only breaks in the binary passes every unit test). Builds
 * this machine's binary (unless --binary/--no-build), then runs it on a free
 * port with scratch TEACODE_HOME / TEACODE_CHAT_DIR / TEACODE_TMP_DIR and checks:
 *
 *   - model.stream through an OpenAI-compatible endpoint (a fake Ollama) streams text
 *   - `teacode-daemon tc read` and `teacode-daemon mcp-bash` (tools/list) work
 *
 * Exits non-zero on the first failure.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { binaryName, buildDaemonBinary, hostDaemonTarget } from "../packages/daemon/src/mesh/daemon-build.ts";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const root = resolve(import.meta.dir, "..");
const target = hostDaemonTarget();
let binary = flag("--binary");
if (!binary) {
  binary = join(root, "dist", "daemon", target, binaryName(target));
  if (!args.includes("--no-build")) {
    console.log(`[smoke] building ${target}`);
    binary = (await buildDaemonBinary({ target, pwa: false, log: (l) => console.log(l) })).binary;
  }
}

const failures: string[] = [];
const check = (ok: boolean, what: string, detail = "") => {
  console.log(`[smoke] ${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures.push(what);
};

// A fake Ollama: /v1/models, /api/show and a streamed /v1/chat/completions.
const MODEL = "fake-qwen:9b";
const fake = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") return Response.json({ object: "list", data: [{ id: MODEL, object: "model" }] });
    if (url.pathname === "/api/show") return Response.json({ capabilities: ["completion", "tools"], model_info: {} });
    if (url.pathname === "/v1/chat/completions") {
      const chunk = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const sse = [chunk({ role: "assistant", content: "Hello" }), chunk({ content: " smoke" }), chunk({}, "stop"), "data: [DONE]\n\n"];
      return new Response(sse.join(""), { headers: { "content-type": "text/event-stream" } });
    }
    return new Response("not found", { status: 404 });
  },
});

const scratch = mkdtempSync(join(tmpdir(), "teacode-smoke-"));
const env: Record<string, string> = {
  ...(process.env as Record<string, string>),
  TEACODE_HOME: join(scratch, "home"),
  TEACODE_CHAT_DIR: join(scratch, "chat"),
  TEACODE_TMP_DIR: join(scratch, "tmp"),
  TEACODE_HOST: "127.0.0.1",
};
delete env.TEACODE_FORCE_COMPILED;
for (const d of ["home", "chat", "tmp"]) Bun.spawnSync(["mkdir", "-p", join(scratch, d)]);
writeFileSync(
  join(scratch, "home", "settings.json"),
  JSON.stringify({ endpoints: [{ name: "smoke", baseUrl: `http://127.0.0.1:${fake.port}/v1` }] }),
);

const probe = Bun.serve({ port: 0, fetch: () => new Response() });
const port = probe.port;
probe.stop(true);
env.TEACODE_PORT = String(port);

console.log(`[smoke] ${binary} on :${port} (scratch ${scratch})`);
const daemon = Bun.spawn([binary], { env, stdout: "pipe", stderr: "pipe", windowsHide: true });
const log: string[] = [];
for (const s of [daemon.stdout, daemon.stderr]) {
  void (async () => {
    for await (const c of s as ReadableStream<Uint8Array>) log.push(new TextDecoder().decode(c));
  })();
}

async function cleanup() {
  daemon.kill();
  await daemon.exited.catch(() => {});
  fake.stop(true);
  try {
    rmSync(scratch, { recursive: true, force: true });
  } catch {
    // Windows may still hold a file for a moment.
  }
}

try {
  let healthy = false;
  for (let i = 0; i < 60 && !healthy; i++) {
    await Bun.sleep(500);
    healthy = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
  }
  if (!healthy) throw new Error(`daemon never became healthy:\n${log.join("").slice(-3000)}`);
  check(true, "daemon healthy");

  const token = readFileSync(join(scratch, "home", "daemon-token"), "utf8").trim();
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: `http://127.0.0.1:${port}` } } as never);
  let nextId = 0;
  const pending = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
  const chunkWaiters = new Map<string, (c: { type: string; [k: string]: unknown }) => void>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    } else if (msg.method === "event" && msg.params?.type === "model.chunk") {
      chunkWaiters.get(msg.params.requestId)?.(msg.params.chunk);
    }
  };
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  const call = (method: string, params: unknown = {}) =>
    new Promise<{ result?: unknown; error?: { message: string } }>((res) => {
      const id = ++nextId;
      pending.set(id, res);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  const hello = await call("auth.hello", { token, client: { name: "smoke", kind: "cli" } });
  if (hello.error) throw new Error(`auth.hello: ${hello.error.message}`);

  /** Streams one prompt; resolves with the text and the error, if any. */
  async function stream(provider: string, id: string): Promise<{ text: string; error?: string }> {
    const requestId = `smoke-${provider}`;
    let text = "";
    const ended = new Promise<string | undefined>((res) => {
      chunkWaiters.set(requestId, (c) => {
        if (c.type === "text_delta") text += String(c.delta ?? c.text ?? "");
        if (c.type === "done") res(undefined);
        if (c.type === "error") res(String(c.message));
      });
    });
    const r = await call("model.stream", {
      requestId,
      request: { model: { provider, id }, systemPrompt: "Be terse.", messages: [{ role: "user", content: "Say hi." }], reasoning: "none" },
    });
    if (r.error) return { text, error: `rpc: ${r.error.message}` };
    const error = await Promise.race([ended, Bun.sleep(60_000).then(() => "timed out")]);
    return { text, error };
  }

  const models = (await call("models.list", { refresh: true })).result as { models?: { provider: string; id: string }[] } | undefined;
  const list = models?.models ?? (Array.isArray(models) ? (models as { provider: string; id: string }[]) : []);
  check(list.some((m) => m.provider === "smoke" && m.id === MODEL), "fake endpoint model listed", `${list.length} models`);

  const local = await stream("smoke", MODEL);
  check(!local.error && local.text.includes("Hello smoke"), "OpenAI-compatible stream", local.error ?? local.text);

  ws.close();

  const sample = join(scratch, "tmp", "sample.txt");
  writeFileSync(sample, "smoke-line-one\n");
  const tc = Bun.spawnSync([binary, "tc", "read", sample], { env, windowsHide: true });
  const tcOut = `${tc.stdout.toString()}${tc.stderr.toString()}`;
  check(tc.exitCode === 0 && tcOut.includes("smoke-line-one"), "tc read", tcOut.trim().slice(0, 160));

  const mcp = Bun.spawn([binary, "mcp-bash"], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const send = (m: object) => mcp.stdin.write(`${JSON.stringify(m)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "0" } } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  mcp.stdin.flush();
  let out = "";
  const reader = (mcp.stdout as ReadableStream<Uint8Array>).getReader();
  const deadline = Date.now() + 20_000;
  while (!out.includes('"id":2') && Date.now() < deadline) {
    const r = await Promise.race([reader.read(), Bun.sleep(1000).then(() => null)]);
    if (r && !r.done) out += new TextDecoder().decode(r.value);
    if (r?.done) break;
  }
  mcp.kill();
  check(/"id":2/.test(out) && /"tools"/.test(out), "mcp-bash tools/list", out.includes('"id":2') ? "" : out.slice(0, 200));
} catch (e) {
  check(false, "smoke run", e instanceof Error ? e.message : String(e));
} finally {
  await cleanup();
}

if (failures.length) {
  console.error(`[smoke] ${failures.length} failed: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("[smoke] all passed");
process.exit(0);
