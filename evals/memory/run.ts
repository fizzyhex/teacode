#!/usr/bin/env bun
/**
 * Memory eval harness: ledgerlite tasks driven through real teacode sessions on a real daemon.
 *
 *   bun evals/memory/run.ts [run] [options]    run the configured plan (default command)
 *   bun evals/memory/run.ts plan [options]     show the plan and the time estimate, touch nothing
 *   bun evals/memory/run.ts models [options]   list the daemon's models (to find ids for the config)
 *   bun evals/memory/run.ts report <results/<runId>>   rebuild summary.md from rows.jsonl
 *   bun evals/memory/run.ts memory-restore     put back the owner's global memory if a run died with it moved aside
 *
 * Options
 *   --config <file>        default evals/memory/pilot.config.json
 *   --daemon-url <url>     default http://127.0.0.1:4789 (the local daemon; use coi-sim's URL to target it)
 *   --token <t> | --token-file <f>   else $TEACODE_TOKEN, else <TEACODE_HOME or ~/.teacode>/daemon-token
 *   --memory-adapter <teacode|sim>   default teacode (sim: plumbing only, the agent gets no memory)
 *   --enable-procedures    run conditions that need the procedure layer (not landed: adapter stubs throw NotWired)
 *   --conditions none,notes   --models qwen4,sonnet   (filters of the config)
 *   --phase-a A01,A02  --phase-b B01   override every selected model's task lists
 *   --run-id <id>          reuse an id to resume (finished cells are skipped)
 *   --results-root <dir>   default evals/memory/results      --work-root <dir>  default ~/teacode-evals/memory
 *   --yes                  skip the 10 s countdown
 *
 * Sessions are real ones on the daemon you point it at, titled `eval: <condition> . <model> . <task>`,
 * so you can watch them in the desktop app or the PWA. The harness and the daemon must share a file
 * system: the work folders it creates are the sessions' working directories.
 */
import { join } from "node:path";
import { MEMORY_EVAL_DIR } from "./lib/paths.ts";
import { buildSummary } from "./lib/report.ts";
import { buildPlan, connect, daemonModels, describePlan, runEval } from "./lib/main.ts";
import { loadConfig } from "./lib/config.ts";
import { restoreCrashedBackups } from "./lib/adapter.ts";

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith("--") ? argv[0] : "run";
const rest = command === argv[0] ? argv.slice(1) : argv;
const flag = (name: string): string | undefined => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};
const has = (name: string) => rest.includes(`--${name}`);
const list = (name: string) => flag(name)?.split(",").map((s) => s.trim()).filter(Boolean);

const options = () => ({
  configPath: flag("config") ?? join(MEMORY_EVAL_DIR, "pilot.config.json"),
  daemonUrl: flag("daemon-url") ?? "http://127.0.0.1:4789",
  token: flag("token"),
  tokenFile: flag("token-file"),
  adapter: flag("memory-adapter") ?? "teacode",
  runId: flag("run-id"),
  resultsRoot: flag("results-root"),
  workRoot: flag("work-root"),
  conditions: list("conditions"),
  models: list("models"),
  phaseA: list("phase-a"),
  phaseB: list("phase-b"),
  yes: has("yes"),
  enableProcedures: has("enable-procedures"),
});

if (command === "run") {
  await runEval(options());
} else if (command === "plan") {
  const o = options();
  const rpc = await connect(o);
  try {
    console.log(describePlan(buildPlan(loadConfig(o.configPath), await daemonModels(rpc), o, console.log)));
  } finally {
    rpc.close();
  }
} else if (command === "models") {
  const rpc = await connect(options());
  try {
    for (const m of await daemonModels(rpc)) console.log(`${m.provider} | ${m.id} | ctx ${m.contextWindow ?? "?"} | reasoning ${m.defaultReasoning ?? "-"}`);
  } finally {
    rpc.close();
  }
} else if (command === "memory-restore") {
  const rpc = await connect(options());
  try {
    const s = await rpc.call<{ memoryDir?: string }>("settings.get");
    if (!s.memoryDir) throw new Error("the daemon reports no memoryDir");
    const done = restoreCrashedBackups(s.memoryDir);
    console.log(done.length ? `restored global memory from ${done.join(", ")}` : "nothing to restore");
  } finally {
    rpc.close();
  }
} else if (command === "report") {
  const dir = rest[0];
  if (!dir) throw new Error("usage: run.ts report <results dir>");
  console.log(buildSummary(dir));
} else {
  console.error(`Unknown command "${command}". See the header of evals/memory/run.ts.`);
  process.exit(2);
}
process.exit(process.exitCode ?? 0);
