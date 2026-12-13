#!/usr/bin/env bun
/**
 * `bun evals/memory/dry-run.ts [--keep]`
 *
 * End-to-end plumbing check against a SCRATCH daemon (own TEACODE_HOME / TEACODE_CHAT_DIR /
 * TEACODE_TMP_DIR, a free port, never 4789) with a scripted OpenAI-compatible fake as the model: the "model"
 * just runs the hand-made good solution for whichever ticket it is shown, then says RESULT: done.
 * Runs conditions none and notes (memory adapter `sim`) on one Phase A and one Phase B task, and
 * checks the rows. Live runs never use a scratch daemon; this exists only to prove the harness.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCatalog } from "./lib/catalog.ts";
import { runEval } from "./lib/main.ts";
import { REPO_ROOT, SOLUTIONS_DIR, MEMORY_EVAL_DIR } from "./lib/paths.ts";
import { readRows } from "./lib/report.ts";

const keep = process.argv.includes("--keep");
const MODEL = "mock-solver:1b";
const tickets = new Map(loadCatalog().map((t) => [t.ticket, t.id]));

type Msg = { role: string; content?: string | Array<{ type: string; text?: string }> | null };
const textOf = (m: Msg | undefined): string =>
  typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m!.content.map((p) => p.text ?? "").join("") : "";

/** What the scripted model says next: a tool call that applies the good solution, then RESULT: done. */
function respond(messages: Msg[]): { text?: string; bash?: string; title?: string } {
  const last = messages[messages.length - 1];
  if (last?.role === "tool") return { text: "The change is in place and verified.\n\nRESULT: done" };
  const user = textOf([...messages].reverse().find((m) => m.role === "user"));
  if (/^Review of /m.test(user)) {
    // With memory on, the review carries the hint to save; the scripted model saves one note, as a real one would.
    if (last?.role !== "tool" && user.includes("`tc memory`")) {
      const body = "Code lines to the parent system (5400 HVAC, 5300 Plumbing), not the closest name.";
      return { bash: `tc memory save ledger-codes -t project -d "Invoice lines are coded to the parent system GL code" <<'EOF'\n${body}\nEOF`, title: "Save a note" };
    }
    return { text: "Noted, thanks." };
  }
  const ticket = /LL-\d+/.exec(user)?.[0];
  const id = ticket ? tickets.get(ticket) : undefined;
  if (!id) return { text: "ok" };
  return { bash: `bash "${join(SOLUTIONS_DIR, id, "good.sh").replaceAll("\\", "/")}"` };
}

/** A minimal OpenAI-compatible server (how the daemon talks to a custom endpoint). */
const calls: Array<{ model: string; sawIndex: boolean }> = [];
const fake = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") return Response.json({ object: "list", data: [{ id: MODEL, object: "model" }] });
    if (url.pathname === "/api/show") return Response.json({ capabilities: ["completion", "tools"], model_info: {} });
    if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
    const body = (await req.json()) as { model: string; messages: Msg[] };
    calls.push({ model: body.model, sawIndex: body.messages.some((m) => textOf(m).includes("Memory index")) });
    const say = respond(body.messages);
    const chunk = (delta: object, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}

`;
    const promptTokens = Math.ceil(JSON.stringify(body.messages).length / 4);
    const usage = (n: number) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: MODEL, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: n, total_tokens: promptTokens + n } })}

`;
    const parts = say.bash
      ? [
          chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${calls.length}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: say.bash, title: say.title ?? "Apply the change" }) } }] }),
          chunk({}, "tool_calls"),
          usage(40),
        ]
      : [chunk({ role: "assistant", content: say.text ?? "" }), chunk({}, "stop"), usage(12)];
    return new Response([...parts, "data: [DONE]\n\n"].join(""), { headers: { "content-type": "text/event-stream" } });
  },
});

const scratch = mkdtempSync(join(tmpdir(), "teacode-memeval-dry-"));
for (const d of ["home", "chat", "tmp"]) mkdirSync(join(scratch, d), { recursive: true });
writeFileSync(join(scratch, "home", "settings.json"), JSON.stringify({ endpoints: [{ name: "mock", baseUrl: `http://127.0.0.1:${fake.port}/v1` }] }));
const probe = Bun.serve({ port: 0, fetch: () => new Response() });
const port = probe.port;
probe.stop(true);
if (port === 4789) throw new Error("refusing to use port 4789");

const env = {
  ...(process.env as Record<string, string>),
  TEACODE_HOME: join(scratch, "home"),
  TEACODE_CHAT_DIR: join(scratch, "chat"),
  TEACODE_TMP_DIR: join(scratch, "tmp"),
  TEACODE_HOST: "127.0.0.1",
  TEACODE_PORT: String(port),
};
console.log(`[dry-run] scratch daemon on :${port}, scratch dir ${scratch}`);
const daemon = Bun.spawn(["bun", "run", "packages/daemon/src/index.ts"], { cwd: REPO_ROOT, env, stdout: "pipe", stderr: "pipe", windowsHide: true });
const log: string[] = [];
for (const s of [daemon.stdout, daemon.stderr]) {
  void (async () => {
    for await (const c of s as unknown as AsyncIterable<Uint8Array>) log.push(new TextDecoder().decode(c));
  })();
}

let failed = 0;
const check = (ok: boolean, what: string, detail = "") => {
  console.log(`[dry-run] ${ok ? "ok  " : "FAIL"} ${what}${detail ? `: ${detail}` : ""}`);
  if (!ok) failed++;
};

try {
  let healthy = false;
  for (let i = 0; i < 80 && !healthy; i++) {
    await Bun.sleep(500);
    healthy = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
  }
  if (!healthy) throw new Error(`daemon never became healthy:\n${log.join("").slice(-3000)}`);
  check(true, "scratch daemon healthy");

  // A one-model config pointing at the fake.
  const cfgPath = join(scratch, "dry.config.json");
  const base = JSON.parse(readFileSync(join(MEMORY_EVAL_DIR, "pilot.config.json"), "utf8"));
  writeFileSync(
    cfgPath,
    JSON.stringify({
      ...base,
      name: "dry",
      models: [{ label: "mock", find: { id: MODEL }, reasoning: "medium", phaseA: ["A01"], phaseB: ["B02"], wallCapMin: 4, reviewCapMin: 2, maxNudges: 1, estMinPerTask: 0.2, estMinPerReview: 0.1 }],
    }),
  );

  const res = await runEval({
    configPath: cfgPath,
    daemonUrl: `http://127.0.0.1:${port}`,
    tokenFile: join(scratch, "home", "daemon-token"),
    adapter: "teacode",
    runId: "dry",
    resultsRoot: join(scratch, "results"),
    workRoot: join(scratch, "work"),
    conditions: ["none", "notes"],
    yes: true,
  });
  check(res !== null, "runEval completed");
  if (res) {
    const { tasks } = readRows(res.outDir);
    check(tasks.length === 4, "four task rows (2 conditions x 2 tasks)", String(tasks.length));
    for (const r of tasks) {
      check(r.pass && !r.silentFail && r.reasons.length === 0, `${r.cell} ${r.phase}:${r.task} passed the checker`, r.reasons.join(","));
      check(r.tokensIn > 0 && r.tokensOut > 0 && r.turns >= 1, `${r.cell} ${r.task} has usage from the session data`, `in ${r.tokensIn} out ${r.tokensOut} turns ${r.turns} source ${r.usageSource}`);
      check(r.title === `eval: ${r.condition} · mock · ${r.task}`, `${r.cell} ${r.task} session title`, r.title);
      check(r.toolsStarted >= 1 && r.toolErrors === 0, `${r.cell} ${r.task} tools counted`, `${r.toolsStarted} started, ${r.toolErrors} failed`);
    }
    const notesA = tasks.find((r) => r.condition === "notes" && r.phase === "A");
    check((notesA?.memFiles ?? 0) >= 2 && (notesA?.memExtra?.notes ?? 0) >= 1, "notes cell: the review turn saved a real memory note (tc memory)", JSON.stringify({ files: notesA?.memFiles, extra: notesA?.memExtra, errs: notesA?.toolErrors }));
    const notesB = tasks.find((r) => r.condition === "notes" && r.phase === "B");
    check(notesB?.memExtra?.notes === notesA?.memExtra?.notes, "notes cell: Phase B memory is the frozen Phase A memory", `${notesA?.memExtra?.notes} vs ${notesB?.memExtra?.notes}`);
    check(calls.some((c) => c.sawIndex), "a later session was shown the memory index note");
    check(!tasks.filter((r) => r.condition === "none").some((r) => r.memFiles > 0), "none cell: no memory");
    const a = tasks.filter((r) => r.phase === "A");
    check(a.every((r) => r.learnTurns >= 1), "Phase A got a review turn", a.map((r) => r.learnTurns).join(","));
    check(tasks.filter((r) => r.phase === "B").every((r) => r.learnTurns === 0), "Phase B got no feedback");
    check(calls.length > 0 && calls.every((c) => c.model === MODEL), "every model call went to the asked-for model");
    const summary = readFileSync(join(res.outDir, "summary.md"), "utf8");
    check(/Learning curves/.test(summary) && /Phase B/.test(summary), "summary.md written");
    console.log(`\n${summary}`);
  }
} catch (e) {
  check(false, "dry run", e instanceof Error ? `${e.message}\n${e.stack}` : String(e));
  console.log(log.join("").slice(-2500));
} finally {
  daemon.kill();
  await daemon.exited.catch(() => {});
  fake.stop(true);
  if (!keep) {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // Windows may still hold a file for a moment.
    }
  } else console.log(`[dry-run] kept ${scratch}`);
}
console.log(failed ? `[dry-run] ${failed} check(s) failed` : "[dry-run] all checks passed");
process.exit(failed ? 1 : 0);
