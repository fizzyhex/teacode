#!/usr/bin/env bun
/**
 * Web search eval: user-style questions driven through real teacode sessions on a deployed daemon.
 *
 *   bun evals/web-search/run.ts --label baseline-2026-12-18 [--host coi-sim] [--only q-otto,s-laptop]
 *        [--model strata/qwen4-35b-a3b-gsq-rco-iq3xxs-uncensored] [--effort medium] [--turn-timeout-min 10]
 *
 * The questions never mention tools: they are asked the way a user would. Each scenario is one session,
 * titled "web search eval: <label> <scenario>", left in place so it can be read in teacode. After each
 * scenario the whole session folder (main log, sub-agent logs, response files) is copied back to
 * evals/web-search/results/<label>/<scenario>/ and the wall-clock time of each turn goes in runs.jsonl.
 * Scoring is a separate step (analyze.ts plus a graded answer key).
 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name: string, def?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : def;
};
const HOST = flag("host", "coi-sim")!;
const LABEL = flag("label") ?? new Date().toISOString().slice(0, 10);
const ONLY = flag("only")?.split(",");
const MODEL_REF = flag("model", "strata/qwen4-35b-a3b-gsq-rco-iq3xxs-uncensored")!;
const [PROVIDER, ...MODEL_REST] = MODEL_REF.split("/");
const MODEL = MODEL_REST.join("/");
const EFFORT = flag("effort", "medium")!;
const LOCAL_PORT = Number(flag("port", "47941"));
const TURN_TIMEOUT_MS = Number(flag("turn-timeout-min", "10")) * 60_000;

const DIR = import.meta.dir;
const OUT = join(DIR, "results", LABEL);
mkdirSync(OUT, { recursive: true });

interface Scenario {
  id: string;
  kind: "quick" | "structured";
  turns: string[];
}
const SCENARIOS_PATH = flag("scenarios", join(DIR, "scenarios.json"))!;
const scenarios = (JSON.parse(readFileSync(SCENARIOS_PATH, "utf8")) as Scenario[]).filter(
  (s) => !ONLY || ONLY.includes(s.id),
);

function ssh(command: string): string {
  const r = spawnSync("ssh", [HOST, command], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ssh ${command.slice(0, 80)}: ${r.stderr}`);
  return r.stdout;
}
function ps(script: string): string {
  return ssh(`powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`);
}

/** Copies ~/.chat/<id> on the remote into dest (tar over ssh). */
function fetchSession(sessionId: string, dest: string): void {
  mkdirSync(dest, { recursive: true });
  const r = spawnSync("ssh", [HOST, `tar -cf - -C "%USERPROFILE%\\.chat" ${sessionId}`], { maxBuffer: 512 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`fetch ${sessionId}: ${r.stderr}`);
  const x = spawnSync("tar", ["-xf", "-"], { input: r.stdout, cwd: dest });
  if (x.status !== 0) throw new Error(`untar ${sessionId}: ${x.stderr}`);
}

const tunnel = spawn("ssh", ["-N", "-L", `${LOCAL_PORT}:127.0.0.1:4789`, HOST], { stdio: "ignore" });
process.on("exit", () => tunnel.kill());
const token = ps(`Get-Content -Raw (Join-Path $env:USERPROFILE '.teacode\\daemon-token')`).trim();
const url = `http://127.0.0.1:${LOCAL_PORT}`;
for (let i = 0; i < 40; i++) {
  if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) break;
  await Bun.sleep(500);
}
type DaemonEvent = { type: string; sessionId?: string; subagentId?: string } & Record<string, unknown>;
const rpc = await (async () => {
  let nextId = 0;
  const pending = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
  const listeners = new Set<(e: DaemonEvent) => void>();
  // The daemon only accepts its own origin.
  const ws = new WebSocket(`ws://127.0.0.1:${LOCAL_PORT}/ws`, { headers: { Origin: "http://127.0.0.1:4789" } } as never);
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    } else if (msg.method === "event" && msg.params) for (const l of listeners) l(msg.params);
  };
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  const call = <T = unknown>(method: string, params: unknown = {}) =>
    new Promise<T>((res, rej) => {
      const id = ++nextId;
      pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result as T)));
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  await call("auth.hello", { token, client: { name: "web-search-eval", kind: "cli" } });
  return {
    call,
    subscribe: (id: string) => call("session.subscribe", { id }),
    onEvent: (l: (e: DaemonEvent) => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    close: () => ws.close(),
  };
})();
const cwd = ps(`$d = Join-Path $env:USERPROFILE 'websearch-eval'; New-Item -ItemType Directory -Force -Path $d | Out-Null; Write-Output $d`).trim();

console.log(`web search eval ${LABEL}: ${scenarios.length} scenarios on ${HOST}, ${MODEL_REF} @ ${EFFORT}`);

for (const s of scenarios) {
  const title = `web search eval: ${LABEL} ${s.id}`;
  const { id: sessionId } = await rpc.call<{ id: string }>("session.create", { cwd, title });
  await rpc.subscribe(sessionId);
  console.log(`\n[${s.id}] session ${sessionId}`);
  for (const [turn, text] of s.turns.entries()) {
    const startedAt = Date.now();
    let status = "done" as "done" | "timeout";
    const finished = new Promise<void>((resolve) => {
      const off = rpc.onEvent((e: DaemonEvent) => {
        if (e.type === "turn.finished" && e.sessionId === sessionId && !e.subagentId) {
          off();
          clearTimeout(timer);
          resolve();
        }
      });
      const timer = setTimeout(async () => {
        status = "timeout";
        // Keep listening: the stopped turn still ends with its own turn.finished, which must not be
        // taken for the next turn's. Resolve on it, or after a minute if it never comes.
        await rpc.call("chat.stop", { sessionId }).catch(() => {});
        setTimeout(() => {
          off();
          resolve();
        }, 60_000);
      }, TURN_TIMEOUT_MS);
    });
    await rpc.call("chat.send", {
      sessionId,
      text,
      mentions: [{ agent: "Qwen4", provider: PROVIDER, model: MODEL, reasoning: EFFORT }],
    });
    await finished;
    const wallMs = Date.now() - startedAt;
    const row = { label: LABEL, scenario: s.id, kind: s.kind, sessionId, turn, text, status, wallMs, model: MODEL_REF, effort: EFFORT, at: new Date(startedAt).toISOString() };
    appendFileSync(join(OUT, "runs.jsonl"), `${JSON.stringify(row)}\n`);
    console.log(`  turn ${turn} ${status} ${(wallMs / 1000).toFixed(1)}s: ${text}`);
    if (status === "timeout") await Bun.sleep(5_000);
  }
  await Bun.sleep(1_000);
  fetchSession(sessionId, join(OUT, s.id));
}

rpc.close();
console.log(`\nresults in ${OUT}`);
process.exit(0);
