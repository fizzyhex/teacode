#!/usr/bin/env bun
/**
 * Desktop benchmark: cold start, warm start and frame times while scrolling, typing and switching.
 *
 *   bun scripts/perf/ui-bench.ts --chat <copy of ~/.chat> --ui <teacode-ui.exe> --daemon <teacode-daemon.exe>
 *       [--sessions <id,id>] [--only cold,warm,frames] [--runs 5] [--json out.json] [--shots <dir>]
 *
 * cold: teacode-ui starts with no daemon running and starts teacode-daemon itself, as after sign-in.
 * warm: the daemon is already up and has found its models. frames: scripted input (automation.rs), sent only to teacode's own window.
 * Everything runs on a scratch home, temp folder and port; pass a COPY of a chat folder.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const need = (name: string) => arg(name) ?? (() => { throw new Error(`${name} is required`); })();
const chat = resolve(need("--chat"));
if (chat.toLowerCase() === resolve(join(homedir(), ".chat")).toLowerCase()) throw new Error("Use a copy, not the real ~/.chat");
const only = (arg("--only") ?? "cold,warm,frames").split(",");
const runs = Number(arg("--runs") ?? 5);
const shots = arg("--shots") ? resolve(arg("--shots")!) : undefined;
if (shots) mkdirSync(shots, { recursive: true });

const logSize = (id: string) => (existsSync(join(chat, id, "session.jsonl")) ? statSync(join(chat, id, "session.jsonl")).size : 0);
const byLog = readdirSync(chat).sort((a, b) => logSize(b) - logSize(a));
const sessions = arg("--sessions")?.split(",") ?? byLog.slice(0, 2);

// The two binaries side by side, as installed, so teacode-ui finds its daemon.
const work = mkdtempSync(join(tmpdir(), "teacode-ui-perf-"));
const app = join(work, "app");
mkdirSync(app);
const ui = join(app, "teacode-ui.exe");
const daemon = join(app, "teacode-daemon.exe");
copyFileSync(resolve(need("--ui")), ui);
copyFileSync(resolve(need("--daemon")), daemon);

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = s.port!;
  await s.stop(true);
  return port;
}

const home = join(work, "home");
mkdirSync(home);
const envFor = (port: number) => ({
  ...process.env,
  TEACODE_HOME: home,
  TEACODE_CHAT_DIR: chat,
  TEACODE_TMP_DIR: join(work, "tmp"),
  TEACODE_PORT: String(port),
  TEACODE_HOST: "127.0.0.1",
  TEACODE_URL: `ws://127.0.0.1:${port}`,
  TEACODE_FRAME_STATS: "1",
});

/** Stops a process started here and its children, by pid. */
function stop(proc: Bun.Subprocess): void {
  if (process.platform === "win32") Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(proc.pid)], { windowsHide: true });
  proc.kill();
}

/** A daemon that has settled: it answers, and is done asking the vendor CLIs for models (seconds of CPU). */
async function startDaemon(port: number): Promise<Bun.Subprocess> {
  const proc = Bun.spawn([daemon], { cwd: app, env: envFor(port), stdout: "pipe", stderr: "ignore", windowsHide: true });
  const timer = setTimeout(() => stop(proc), 60_000);
  let out = "";
  const decoder = new TextDecoder();
  const reader = proc.stdout.getReader();
  while (!/detected \d+ model/.test(out)) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`the daemon stopped or never finished detecting models: ${out}`);
    out += decoder.decode(value, { stream: true });
  }
  clearTimeout(timer);
  // Keep its output drained.
  void (async () => { while (!(await reader.read()).done); })().catch(() => {});
  await Bun.sleep(500);
  return proc;
}

/** Runs teacode-ui with an automation script and returns what it printed. */
async function runUi(port: number, script: string, limitMs: number): Promise<string> {
  const path = join(work, "script.txt");
  writeFileSync(path, script);
  const proc = Bun.spawn([ui], { cwd: app, env: { ...envFor(port), TEACODE_AUTOMATION: path }, stdout: "ignore", stderr: "pipe" });
  const timer = setTimeout(() => stop(proc), limitMs);
  const err = await new Response(proc.stderr).text();
  clearTimeout(timer);
  await proc.exited;
  if (process.argv.includes("--verbose")) console.error(err.split("\n").filter((l) => !l.startsWith("[frames]")).join("\n"));
  return err;
}

const samples: Record<string, number[]> = {};
const perf: Record<string, any>[] = [];

async function startup(kind: "cold" | "warm"): Promise<void> {
  const port = await freePort();
  const d = kind === "warm" ? await startDaemon(port) : null;
  try {
    const out = await runUi(port, "waitfor conversation shown 40000\nwait 300\nquit\n", 60_000);
    for (const m of out.matchAll(/^\[startup\] (.+): ([\d.]+)/gm)) (samples[`${kind}: ${m[1]}`] ??= []).push(Number(m[2]));
  } finally {
    if (d) stop(d);
  }
}

async function frames(): Promise<void> {
  const port = await freePort();
  const d = await startDaemon(port);
  const shot = (name: string) => (shots ? `shot ${join(shots, name)}.png\n` : "");
  try {
    // One window per session: a stall shows as the section's worst frame or gap.
    for (const id of sessions) {
      const script = [
        "waitfor conversation shown 40000",
        "wait 1500",
        `perf ${id} open`,
        `tab ${id}:chat`,
        "wait 4000",
        "perfend",
        shot(`${id}-bottom`),
        `perf ${id} wheel up`,
        "scroll 800 400 90",
        "perfend",
        shot(`${id}-up`),
        `perf ${id} wheel down (seen rows)`,
        "scroll 800 400 -45",
        "perfend",
        `perf ${id} scrollbar drag`,
        "press 1353 600",
        ...Array.from({ length: 16 }, (_, i) => `move 1353 ${600 - i * 30}`),
        "release 1353 150",
        "perfend",
        shot(`${id}-top`),
        "click 800 790",
        `perf ${id} typing`,
        "type the quick brown fox jumps over the lazy dog and keeps on running through the field",
        "perfend",
        "quit",
      ].join("\n");
      const out = await runUi(port, script, 90_000);
      for (const m of out.matchAll(/^\[perf\] (\{.+\})/gm)) perf.push(JSON.parse(m[1]!));
    }
  } finally {
    stop(d);
  }
}

try {
  for (const kind of ["cold", "warm"] as const) if (only.includes(kind)) for (let i = 0; i < runs; i++) await startup(kind);
  if (only.includes("frames")) await frames();
} finally {
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    console.error(`left behind (still in use): ${work}`);
  }
}

const start = Object.fromEntries(
  Object.entries(samples).map(([name, xs]) => {
    const s = [...xs].sort((a, b) => a - b);
    return [name, { min: +s[0]!.toFixed(0), median: +s[s.length >> 1]!.toFixed(0), max: +s.at(-1)!.toFixed(0) }];
  }),
);
if (Object.keys(start).length) console.table(start);
const r = (n: number) => +n.toFixed(2);
if (perf.length)
  console.table(
    Object.fromEntries(
      perf.map((p) => [p.label, { fps: r(p.fps), "cpu p50": r(p.cpu.p50), p95: r(p.cpu.p95), p99: r(p.cpu.p99), max: r(p.cpu.max), "gap p95": r(p.gap.p95), "gap p99": r(p.gap.p99), "gap max": r(p.gap.max), ">4ms": p.over4ms, ">8ms": p.over8ms, frames: p.frames }]),
    ),
  );
if (process.argv.includes("--spans"))
  for (const p of perf) {
    const rows = Object.entries(p.spans as Record<string, { ms: number; n: number; max: number }>).sort((a, b) => b[1].ms - a[1].ms);
    console.log(`${p.label} (${p.frames} frames): ${rows.map(([k, v]) => `${k} ${r(v.ms / p.frames)} ms/frame, n=${v.n}, max ${r(v.max)}`).join(" | ")}`);
  }
if (arg("--json")) writeFileSync(arg("--json")!, JSON.stringify({ start, perf }, null, 2));
