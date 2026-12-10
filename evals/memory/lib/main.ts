import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONDITIONS, makeAdapter, parseCondition, type Condition, type DaemonInfo, type MemoryAdapter } from "./adapter.ts";
import { pythonCommand } from "./checker.ts";
import { loadConfig, resolveModel, type DaemonModel, type EvalConfig, type ModelSpec } from "./config.ts";
import { FIXTURE_DIR, MEMORY_EVAL_DIR, REPO_ROOT } from "./paths.ts";
import { writeSummary } from "./report.ts";
import { RpcClient, resolveToken } from "./rpc.ts";
import { AbortRun, runCell, type CellPlan, type RunContext } from "./runner.ts";

export interface RunOptions {
  configPath: string;
  daemonUrl: string;
  token?: string;
  tokenFile?: string;
  adapter: string;
  runId?: string;
  resultsRoot?: string;
  workRoot?: string;
  conditions?: string[];
  models?: string[];
  /** Override every selected model's task lists (smoke runs). */
  phaseA?: string[];
  phaseB?: string[];
  /** Print the plan and the time estimate, then stop. */
  planOnly?: boolean;
  /** The procedure layer has landed: run the conditions that need it (their adapter parts are still TODO). */
  enableProcedures?: boolean;
  /** Skip the countdown before starting. */
  yes?: boolean;
  log?: (line: string) => void;
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);

function hashDirs(dirs: string[]): string {
  const h = createHash("sha256");
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (name === "__pycache__" || name === "data" || name === "results" || name === ".git") continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else {
        h.update(p.slice(MEMORY_EVAL_DIR.length));
        h.update(new Uint8Array(readFileSync(p)));
      }
    }
  };
  for (const d of dirs) walk(d);
  return h.digest("hex").slice(0, 12);
}

function git(args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe", windowsHide: true });
  return p.exitCode === 0 ? p.stdout.toString().trim() : "unknown";
}

export interface Plan {
  cfg: EvalConfig;
  cells: CellPlan[];
  minutes: number;
}

export function buildPlan(cfg: EvalConfig, models: DaemonModel[], opts: Pick<RunOptions, "conditions" | "models" | "phaseA" | "phaseB" | "enableProcedures">, log: (l: string) => void = () => {}): Plan {
  const wanted: Condition[] = (opts.conditions ?? cfg.conditions).map(parseCondition);
  const conds = wanted.filter((c) => {
    if (c.procedures && !opts.enableProcedures) log(`skipping condition ${c.id}: the procedure layer is not enabled (--enable-procedures, once it has landed)`);
    return !c.procedures || opts.enableProcedures;
  });
  const specs: ModelSpec[] = cfg.models
    .filter((m) => !opts.models || opts.models.includes(m.label))
    .map((m) => ({ ...m, phaseA: opts.phaseA ?? m.phaseA, phaseB: opts.phaseB ?? m.phaseB }));
  if (specs.length === 0) throw new Error(`No model selected (config has ${cfg.models.map((m) => m.label).join(", ")})`);
  const cells: CellPlan[] = [];
  let minutes = 0;
  // Conditions outermost: memory is a global daemon setting, so every cell of one condition runs before the next.
  for (const cond of conds) {
    for (const spec of specs) {
      cells.push({ cond, spec, model: resolveModel(spec, models) });
      const reviews = cond.memory || cfg.feedbackForNone ? spec.phaseA.length : 0;
      minutes += (spec.phaseA.length + spec.phaseB.length) * spec.estMinPerTask + reviews * spec.estMinPerReview;
    }
  }
  return { cfg, cells, minutes };
}

export function describePlan(plan: Plan): string {
  const lines = [`Plan "${plan.cfg.name}": ${plan.cells.length} cells, ${plan.cells.reduce((n, c) => n + c.spec.phaseA.length + c.spec.phaseB.length, 0)} task sessions`];
  for (const c of plan.cells) {
    lines.push(`  ${c.cond.id.padEnd(17)} ${c.spec.label.padEnd(8)} ${c.model.provider} / ${c.model.id} @ ${c.spec.reasoning ?? "default"}  A=[${c.spec.phaseA.join(",")}] B=[${c.spec.phaseB.join(",")}]  cap ${c.spec.wallCapMin} min/task`);
  }
  const h = plan.minutes / 60;
  lines.push(`Estimated wall time: ${plan.minutes.toFixed(0)} min (${h.toFixed(1)} h) if tasks take about ${plan.cfg.models.map((m) => `${m.estMinPerTask} min (${m.label})`).join(" and ")}. Worst case (every task hitting its cap): ${plan.cells.reduce((n, c) => n + (c.spec.phaseA.length + c.spec.phaseB.length) * c.spec.wallCapMin + c.spec.phaseA.length * c.spec.reviewCapMin, 0) / 60 | 0} h.`);
  return lines.join("\n");
}

export async function connect(opts: Pick<RunOptions, "daemonUrl" | "token" | "tokenFile">): Promise<RpcClient> {
  return RpcClient.connect({ url: opts.daemonUrl, token: resolveToken(opts) });
}

export async function daemonModels(rpc: RpcClient): Promise<DaemonModel[]> {
  const r = await rpc.call<DaemonModel[] | { models: DaemonModel[] }>("models.list", {});
  return Array.isArray(r) ? r : r.models;
}

export async function runEval(opts: RunOptions): Promise<{ outDir: string; summary: string } | null> {
  const log = opts.log ?? ((l: string) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${l}`));
  const cfg = loadConfig(opts.configPath);
  const rpc = await connect(opts);
  const adapter: MemoryAdapter = makeAdapter(opts.adapter, { procedures: opts.enableProcedures });
  try {
    const models = await daemonModels(rpc);
    const plan = buildPlan(cfg, models, opts, log);
    for (const c of plan.cells) {
      adapter.preflight(c.cond);
      if (c.cond.memory && (c.model as DaemonModel & { stock?: boolean }).stock) throw new Error(`${c.spec.label} is in stock mode, which drops teacode memory for it; turn stock mode off for the eval`);
    }
    log(describePlan(plan));
    if (opts.planOnly) return null;
    if (plan.cells.some((c) => c.cond.memory) && opts.adapter === "sim") log("NOTE: --memory-adapter sim: memory conditions only exercise the harness plumbing; the agent has no memory.");

    const runId = opts.runId ?? `${cfg.name}-${stamp()}`;
    const outDir = join(opts.resultsRoot ?? join(MEMORY_EVAL_DIR, "results"), runId);
    const workRoot = opts.workRoot ?? join(homedir(), "teacode-evals", "memory");
    mkdirSync(outDir, { recursive: true });
    mkdirSync(workRoot, { recursive: true });
    const hello = rpc.hello as { device?: { name?: string; id?: string }; version?: string };
    const header = {
      runId,
      startedAt: new Date().toISOString(),
      config: cfg,
      daemonUrl: opts.daemonUrl,
      daemon: hello,
      adapter: adapter.name,
      teacodeCommit: `${git(["rev-parse", "--short", "HEAD"])}${git(["status", "--porcelain"]) ? "+dirty" : ""}`,
      fixtureHash: hashDirs([FIXTURE_DIR, join(MEMORY_EVAL_DIR, "tasks"), join(MEMORY_EVAL_DIR, "checker")]),
      python: pythonCommand().join(" "),
      models: plan.cells.map((c) => ({ cell: `${c.cond.id}/${c.spec.label}`, provider: c.model.provider, id: c.model.id, contextWindow: c.model.contextWindow, reasoning: c.spec.reasoning })),
      estimateMinutes: plan.minutes,
    };
    if (!existsSync(join(outDir, "header.json"))) writeFileSync(join(outDir, "header.json"), JSON.stringify(header, null, 2));
    log(`run ${runId}: results in ${outDir}, work folders in ${join(workRoot, runId)}`);
    log(`Sessions appear in the teacode UI as "eval: <condition> · <model> · <task>" on ${opts.daemonUrl}.`);

    if (!opts.yes) {
      log("Starting in 10 s (Ctrl-C to abort; --yes skips this).");
      await Bun.sleep(10_000);
    }

    adapter.begin({ runId, outDir });
    const daemon: DaemonInfo = { url: opts.daemonUrl, call: (m, p) => rpc.call(m, p ?? {}) };
    const ctx: RunContext = { runId, cfg, rpc, daemon, adapter, outDir, workRoot, log };
    let current: Condition | null = null;
    let aborted: string | null = null;
    const onSigint = () => {
      log("interrupted: writing the summary so far");
      writeSummary(outDir);
      process.exit(130);
    };
    process.on("SIGINT", onSigint);
    try {
      for (const cell of plan.cells) {
        if (current?.id !== cell.cond.id) {
          current = cell.cond;
          log(`--- condition ${cell.cond.id} (${CONDITIONS[cell.cond.id].label})`);
          await adapter.prepareCondition(cell.cond, daemon);
        }
        await runCell(ctx, cell);
        writeSummary(outDir);
      }
    } catch (e) {
      aborted = e instanceof Error ? e.message : String(e);
      log(`${e instanceof AbortRun ? "ABORTED" : "FAILED"}: ${aborted}`);
    } finally {
      process.off("SIGINT", onSigint);
      await adapter.restore(daemon).catch((e) => log(`adapter.restore: ${e}`));
    }
    const summary = writeSummary(outDir);
    log(`summary: ${join(outDir, "summary.md")}`);
    if (aborted) process.exitCode = 1;
    return { outDir, summary };
  } finally {
    rpc.close();
  }
}
