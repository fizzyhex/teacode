// One cell = one condition x one model: Phase A in order (with review feedback), then Phase B on frozen memory.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Condition, DaemonInfo, MemoryAdapter, MemoryHandle } from "./adapter.ts";
import { taskById, type Task } from "./catalog.ts";
import { runChecker, type CheckResult } from "./checker.ts";
import type { DaemonModel, EvalConfig, ModelSpec } from "./config.ts";
import { materialize, SetupError } from "./fixture.ts";
import { clearNativeMemory, isClaudeCode, nativeMemoryStats } from "./native-memory.ts";
import type { RpcClient } from "./rpc.ts";
import { EvalSession, type ModelRef, type Segment } from "./session.ts";

export interface RunContext {
  runId: string;
  cfg: EvalConfig;
  rpc: RpcClient;
  daemon: DaemonInfo;
  adapter: MemoryAdapter;
  /** results/<runId> */
  outDir: string;
  /** Where the cells' work folders live (outside the repo: the agent must not find the checker). */
  workRoot: string;
  log: (line: string) => void;
}

export interface Row {
  kind: "task";
  runId: string;
  cell: string;
  condition: string;
  model: string;
  modelId: string;
  reasoning?: string;
  phase: "A" | "B";
  /** 1-based position within the phase. */
  index: number;
  task: string;
  family: string;
  drift?: string;
  sessionId: string;
  title: string;
  startedAt: string;
  // Verdict (from the checker, never from the model).
  pass: boolean;
  /** The checker's verdict on the files alone (before a timeout is counted as a failure). */
  statePass: boolean;
  partial: number;
  reasons: string[];
  claimedDone: boolean;
  silentFail: boolean;
  // Work cost.
  turns: number;
  steps: number;
  toolCalls: number;
  toolsStarted: number;
  toolErrors: number;
  /** Prompt tokens summed over the task's model calls: fresh input + cache reads + cache writes. */
  tokensIn: number;
  tokensOut: number;
  inputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  cacheHit: number | null;
  promptTokensMax: number;
  costUsd: number | null;
  ttftMs: number | null;
  decodeTps: number | null;
  usageSource: string;
  wallMs: number;
  asks: number;
  permissions: number;
  nudges: number;
  timedOut: boolean;
  errors: string[];
  // Learning cost (Phase A review turn).
  learnIn: number;
  learnOut: number;
  learnWallMs: number;
  learnTurns: number;
  // Memory after the task.
  memFiles: number;
  memBytes: number;
  memExtra?: Record<string, number>;
  // Claude Code's own auto-memory for the cwd (claude-code models only): a confound, not part of the condition.
  nativeMemFiles: number;
  nativeMemBytes: number;
  infraError?: string;
  feedback: string[];
  finalMessage: string;
}

export interface ConsolidationRow {
  kind: "consolidation";
  runId: string;
  cell: string;
  condition: string;
  model: string;
  afterTask: string;
  wallMs: number;
  memFiles: number;
  memBytes: number;
}

export class AbortRun extends Error {}

export const cellName = (cond: Condition, label: string) => `${cond.id.replace(/\+/g, "plus-")}__${label}`;

export function appendRow(ctx: RunContext, row: Row | ConsolidationRow): void {
  appendFileSync(join(ctx.outDir, "rows.jsonl"), `${JSON.stringify(row)}\n`);
}

function reviewMessage(task: Task, check: CheckResult, hint: string): string {
  const body = check.feedback.join("\n");
  return `Review of ${task.ticket}: ${check.pass ? "PASS" : "FAIL"}\n${body}\n\nThis ticket is closed and nobody needs it redone.${hint ? ` ${hint}` : ""}`;
}

export interface CellPlan {
  cond: Condition;
  spec: ModelSpec;
  model: DaemonModel;
}

export async function runCell(ctx: RunContext, plan: CellPlan): Promise<void> {
  const { cond, spec, model } = plan;
  const name = cellName(cond, spec.label);
  const cellDir = join(ctx.outDir, "cells", name);
  if (existsSync(join(cellDir, "cell.done"))) {
    ctx.log(`cell ${name}: already done, skipping`);
    return;
  }
  mkdirSync(join(cellDir, "transcripts"), { recursive: true });
  const workdir = join(ctx.workRoot, ctx.runId, name, "work");
  const cell = { runId: ctx.runId, condition: cond, model: spec.label, workdir, cellDir };
  const handle = await ctx.adapter.openCell(cell, ctx.daemon);
  const modelRef: ModelRef = { provider: model.provider, model: model.id, ...(spec.reasoning ? { reasoning: spec.reasoning } : {}) };
  ctx.log(`=== cell ${name}: ${model.provider} / ${model.id} @ ${spec.reasoning ?? "default"}; A=[${spec.phaseA.join(",")}] B=[${spec.phaseB.join(",")}]`);

  let infraStreak = 0;
  const run = async (phase: "A" | "B", ids: string[]) => {
    for (const [i, id] of ids.entries()) {
      const task = taskById(id);
      if (phase === "B") await ctx.adapter.restoreFrozen(handle, cell);
      let row: Row;
      try {
        row = await runTask(ctx, plan, cell, handle, task, phase, i + 1, modelRef);
        infraStreak = row.infraError ? infraStreak + 1 : 0;
      } catch (e) {
        if (e instanceof AbortRun) throw e;
        ctx.log(`task ${id} crashed: ${e instanceof Error ? e.message : String(e)}`);
        row = crashedRow(ctx, plan, phase, i + 1, task, e);
        if (!(e instanceof SetupError)) infraStreak++; // a folder that would not empty is this task's loss, not a reason to stop the cell
      }
      appendRow(ctx, row);
      ctx.log(`${name} ${phase}${String(i + 1).padStart(2, "0")} ${id}: ${row.pass ? "PASS" : row.silentFail ? "FAIL (silent)" : "FAIL"} ${row.reasons.join(",")} | ${row.turns} turns, ${row.tokensIn}/${row.tokensOut} tok, ${(row.wallMs / 60000).toFixed(1)} min, ${row.toolErrors} tool errors | mem ${row.memFiles} files ${row.memBytes} B${row.nativeMemBytes ? ` (native ${row.nativeMemBytes} B)` : ""}`);
      if (phase === "B") await ctx.adapter.restoreFrozen(handle, cell); // discard whatever the task wrote
      if (infraStreak >= 2) throw new AbortRun(`two infrastructure errors in a row in cell ${name}: ${row.infraError}`);
      if (phase === "A" && cond.consolidateEvery && (i + 1) % cond.consolidateEvery === 0) {
        const t0 = Date.now();
        await ctx.adapter.consolidate(handle, cell, ctx.daemon, id);
        const st = await ctx.adapter.stats(handle);
        appendRow(ctx, { kind: "consolidation", runId: ctx.runId, cell: name, condition: cond.id, model: spec.label, afterTask: id, wallMs: Date.now() - t0, memFiles: st.files, memBytes: st.bytes });
      }
    }
  };

  await run("A", spec.phaseA);
  await ctx.adapter.freeze(handle, cell);
  await run("B", spec.phaseB);
  writeFileSync(join(cellDir, "cell.done"), new Date().toISOString());
}

function crashedRow(ctx: RunContext, plan: CellPlan, phase: "A" | "B", index: number, task: Task, e: unknown): Row {
  const msg = e instanceof Error ? e.message : String(e);
  return {
    kind: "task", runId: ctx.runId, cell: cellName(plan.cond, plan.spec.label), condition: plan.cond.id, model: plan.spec.label,
    modelId: `${plan.model.provider}/${plan.model.id}`, reasoning: plan.spec.reasoning, phase, index, task: task.id, family: task.family,
    drift: task.drift, sessionId: "", title: "", startedAt: new Date().toISOString(), pass: false, statePass: false, partial: 0,
    reasons: [], claimedDone: false, silentFail: false, turns: 0, steps: 0, toolCalls: 0, toolsStarted: 0, toolErrors: 0, tokensIn: 0,
    tokensOut: 0, inputTokens: 0, cacheRead: 0, cacheWrite: 0, cacheHit: null, promptTokensMax: 0, costUsd: null, ttftMs: null,
    decodeTps: null, usageSource: "none", wallMs: 0, asks: 0, permissions: 0, nudges: 0, timedOut: false, errors: [msg], learnIn: 0,
    learnOut: 0, learnWallMs: 0, learnTurns: 0, memFiles: 0, memBytes: 0, nativeMemFiles: 0, nativeMemBytes: 0, infraError: msg, feedback: [], finalMessage: "",
  };
}

async function runTask(
  ctx: RunContext,
  plan: CellPlan,
  cell: { workdir: string; cellDir: string },
  handle: MemoryHandle,
  task: Task,
  phase: "A" | "B",
  index: number,
  modelRef: ModelRef,
): Promise<Row> {
  const { cond, spec, model } = plan;
  const name = cellName(cond, spec.label);
  const title = `eval: ${cond.id} · ${spec.label} · ${task.id}`;
  if (isClaudeCode(model.provider) && !cond.memory) {
    // `none` must mean no memory: drop whatever Claude Code saved natively during earlier tasks.
    const cleared = clearNativeMemory(cell.workdir);
    if (cleared.error) ctx.log(`${name} ${task.id}: could not clear Claude Code's native memory: ${cleared.error}`);
  }
  materialize(cell.workdir, task);
  const session = await EvalSession.create(ctx.rpc, { cwd: cell.workdir, title, model: modelRef });
  ctx.log(`${name} ${task.id}: session ${session.id} "${title}"`);
  const prompt = `${task.prompt}\n\n${ctx.cfg.resultSuffix}`;
  const seg = await session.send(prompt, {
    wallCapMs: spec.wallCapMin * 60_000,
    maxNudges: spec.maxNudges,
    nudgeText: ctx.cfg.nudgeText,
    log: (l) => ctx.log(`${name} ${task.id}: ${l}`),
  }, true);

  if (index === 1 && phase === "A" && seg.models.length > 0 && !seg.models.some((m) => m.includes(model.id))) {
    throw new AbortRun(`the session ran with ${seg.models.join(", ")} but ${model.provider}/${model.id} was asked for: the model handle did not take effect`);
  }

  const check = await runChecker(task.id, cell.workdir, seg.finalMessage);
  const infraError = seg.errors.length > 0 && !seg.finalMessage.trim() ? seg.errors.join("; ").slice(0, 400) : undefined;

  // Phase A: the verdict comes back as a user's review message. Phase B never sees one.
  let review: Segment | undefined;
  if (phase === "A" && !infraError && (cond.memory || ctx.cfg.feedbackForNone)) {
    review = await session.send(reviewMessage(task, check, ctx.adapter.reviewHint(cond)), {
      wallCapMs: spec.reviewCapMin * 60_000,
      maxNudges: 0,
      noNudge: true,
      nudgeText: "",
      log: (l) => ctx.log(`${name} ${task.id} review: ${l}`),
    }, false);
  }

  const mem = await ctx.adapter.stats(handle);
  const native = isClaudeCode(model.provider) ? nativeMemoryStats(cell.workdir) : { files: 0, bytes: 0 };
  try {
    writeFileSync(join(cell.cellDir, "transcripts", `${task.id}.json`), JSON.stringify({ session: await session.dump(), check, seg: { ...seg, finalMessage: undefined }, review: review ? { ...review, finalMessage: review.finalMessage } : null }, null, 1));
  } catch (e) {
    ctx.log(`could not write the transcript for ${task.id}: ${e}`);
  }

  const u = seg.usage;
  const tokensIn = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  return {
    kind: "task", runId: ctx.runId, cell: name, condition: cond.id, model: spec.label, modelId: `${model.provider}/${model.id}`,
    reasoning: spec.reasoning, phase, index, task: task.id, family: task.family, drift: task.drift, sessionId: session.id, title,
    startedAt: seg.startedAt,
    pass: check.pass && !seg.timedOut && !infraError, statePass: check.pass, partial: check.partial,
    reasons: seg.timedOut ? [...check.reasons, "TIMEOUT"] : check.reasons,
    claimedDone: check.claimed_done, silentFail: check.silent_fail && !seg.timedOut,
    turns: seg.turns, steps: u.steps, toolCalls: u.toolCalls, toolsStarted: seg.toolsStarted, toolErrors: seg.toolErrors,
    tokensIn, tokensOut: u.outputTokens, inputTokens: u.inputTokens, cacheRead: u.cacheReadTokens, cacheWrite: u.cacheWriteTokens,
    cacheHit: tokensIn > 0 ? Math.round((u.cacheReadTokens / tokensIn) * 1000) / 1000 : null,
    promptTokensMax: u.promptTokens, costUsd: u.costUsd, ttftMs: u.ttftMs, decodeTps: u.decodeTps, usageSource: seg.usageSource,
    wallMs: seg.wallMs, asks: seg.asks, permissions: seg.permissions, nudges: seg.nudges, timedOut: seg.timedOut, errors: seg.errors,
    learnIn: review ? review.usage.inputTokens + review.usage.cacheReadTokens + review.usage.cacheWriteTokens : 0,
    learnOut: review ? review.usage.outputTokens : 0, learnWallMs: review?.wallMs ?? 0, learnTurns: review?.turns ?? 0,
    memFiles: mem.files, memBytes: mem.bytes, nativeMemFiles: native.files, nativeMemBytes: native.bytes, ...(mem.extra ? { memExtra: mem.extra } : {}),
    ...(infraError ? { infraError } : {}),
    feedback: check.feedback, finalMessage: seg.finalMessage.slice(0, 2000),
  };
}
