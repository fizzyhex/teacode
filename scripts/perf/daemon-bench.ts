#!/usr/bin/env bun
/**
 * Daemon benchmark: cold start and the calls a desktop client makes on connect.
 *
 *   bun scripts/perf/daemon-bench.ts --chat <copy of ~/.chat> [--bin <teacode-daemon.exe>] [--runs 8] [--json out.json]
 *
 * Every run is a new process on a scratch TEACODE_HOME, TEACODE_TMP_DIR and port, so it
 * never touches the real daemon. Pass a COPY of a chat folder: the daemon may write to it.
 * Without --bin the daemon runs from source.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const chat = resolve(arg("--chat") ?? "");
if (!arg("--chat")) throw new Error("--chat <copy of a chat folder> is required");
if (chat.toLowerCase() === resolve(join(homedir(), ".chat")).toLowerCase()) throw new Error("Use a copy, not the real ~/.chat");
const bin = arg("--bin");
const runs = Number(arg("--runs") ?? 8);
const root = resolve(import.meta.dir, "..", "..");
const cmd = bin ? [resolve(bin)] : [process.execPath, "run", join(root, "packages/daemon/src/index.ts")];

/** The sessions with the biggest logs: what opening a long chat costs. */
const biggest = readdirSync(chat)
  .map((id) => {
    try {
      return { id, size: statSync(join(chat, id, "session.jsonl")).size };
    } catch {
      return { id, size: 0 };
    }
  })
  .sort((a, b) => b.size - a.size)
  .slice(0, 3);

const samples: Record<string, number[]> = {};
const add = (name: string, ms: number) => {
  (samples[name] ??= []).push(ms);
  if (process.argv.includes("--verbose")) console.error(`${name}: ${ms.toFixed(1)}`);
};

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port!;
  await s.stop(true);
  return port;
}

async function run(): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "teacode-perf-"));
  const port = await freePort();
  const t0 = performance.now();
  const proc = Bun.spawn(cmd, {
    cwd: tmpdir(),
    env: {
      ...process.env,
      TEACODE_HOME: home,
      TEACODE_CHAT_DIR: chat,
      TEACODE_TMP_DIR: join(home, "tmp"),
      TEACODE_PORT: String(port),
      TEACODE_HOST: "127.0.0.1",
    },
    stdout: "ignore",
    stderr: "ignore",
    windowsHide: true,
  });
  try {
    for (;;) {
      if (performance.now() - t0 > 60_000) throw new Error("daemon never answered");
      const ok = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
      if (ok) break;
      await Bun.sleep(5);
    }
    add("start -> /health", performance.now() - t0);

    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = rej;
    });
    let next = 1;
    const pending = new Map<number, (m: any) => void>();
    let bytes = 0;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id !== undefined && pending.has(m.id)) {
        bytes = String(ev.data).length;
        pending.get(m.id)!(m);
        pending.delete(m.id);
      }
    };
    const call = (method: string, params: unknown) =>
      new Promise<any>((res, rej) => {
        const id = next++;
        pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    const timed = async (name: string, method: string, params: unknown) => {
      const t = performance.now();
      await call(method, params);
      add(name, performance.now() - t);
      add(`${name} KB`, bytes / 1024);
    };
    await call("auth.hello", {
      token: readFileSync(join(home, "daemon-token"), "utf8").trim(),
      client: { name: "perf", kind: "desktop", capabilities: [], protocolVersion: 1 },
    });
    const list = "session.list";
    await timed(`${list} (first)`, list, { includePeers: true });
    add("start -> sessions listed", performance.now() - t0);
    for (let i = 0; i < 3; i++) await timed(`${list} (again)`, list, { includePeers: true });
    for (const [i, s] of biggest.entries()) {
      await timed(`open big session ${i + 1} (first)`, "session.get", { id: s.id, previews: true });
      await timed(`open big session ${i + 1} (again)`, "session.get", { id: s.id, previews: true });
    }
    const models = (await call("models.list", {})) as { placeholder?: boolean; provider: string }[];
    add("models found", models.filter((m) => !m.placeholder).length);
    add("start -> models listed", performance.now() - t0);
    ws.close();
  } finally {
    // Only the process started here, and what it started (vendor CLIs it was probing).
    if (process.platform === "win32") Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(proc.pid)], { windowsHide: true });
    proc.kill();
    await proc.exited;
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      console.error(`left behind (still in use): ${home}`);
    }
  }
}

for (let i = 0; i < runs; i++) await run();

const out = Object.fromEntries(
  Object.entries(samples).map(([name, xs]) => {
    const s = [...xs].sort((a, b) => a - b);
    return [name, { min: +s[0]!.toFixed(1), median: +s[Math.floor(s.length / 2)]!.toFixed(1), max: +s.at(-1)!.toFixed(1) }];
  }),
);
console.table(out);
if (arg("--json")) writeFileSync(arg("--json")!, JSON.stringify(out, null, 2));
