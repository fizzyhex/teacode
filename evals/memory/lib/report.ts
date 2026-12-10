// Markdown summary of a run: per-task table, per-cell aggregates, learning curves, Phase B comparison.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ConsolidationRow, Row } from "./runner.ts";

export function readRows(outDir: string): { tasks: Row[]; consolidations: ConsolidationRow[] } {
  const file = join(outDir, "rows.jsonl");
  const tasks: Row[] = [];
  const consolidations: ConsolidationRow[] = [];
  if (!existsSync(file)) return { tasks, consolidations };
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as Row | ConsolidationRow;
    if (r.kind === "consolidation") consolidations.push(r);
    else tasks.push(r);
  }
  return { tasks, consolidations };
}

const k = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(0)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const min = (ms: number) => (ms / 60_000).toFixed(1);
const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "-");
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => (xs.length ? sum(xs) / xs.length : 0);
const nat = (r: Row) => r.nativeMemBytes ?? 0;
const verdict = (r: Row) => (r.infraError ? "ERR" : r.pass ? "pass" : r.silentFail ? "SILENT" : r.timedOut ? "TIMEOUT" : "fail");

function table(head: string[], rows: string[][]): string {
  return [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

/** A one-line bar per task: height is work tokens relative to the cell's largest. */
function spark(values: number[]): string {
  const chars = "._-=+*#";
  const max = Math.max(1, ...values);
  return values.map((v) => chars[Math.min(chars.length - 1, Math.floor((v / max) * (chars.length - 1)))]).join("");
}

/**
 * Claude Code keeps its own memory per folder, outside teacode's. In `none` the harness clears it
 * before each task; in a memory condition it stays on. Says so when it distorts a cell.
 */
export function nativeMemoryNotes(tasks: Row[]): string[] {
  const notes: string[] = [];
  for (const cell of [...new Set(tasks.map((r) => r.cell))]) {
    const rs = tasks.filter((r) => r.cell === cell).sort((a, b) => (a.phase === b.phase ? a.index - b.index : a.phase < b.phase ? -1 : 1));
    const withNative = rs.filter((r) => nat(r) > 0);
    if (withNative.length === 0) continue;
    const last = rs[rs.length - 1]!;
    const cond = rs[0]!.condition;
    if (cond === "none") {
      notes.push(`${cell}: the model saved ${k(Math.max(...withNative.map(nat)))}B to Claude Code's native memory in ${withNative.length}/${rs.length} tasks; the harness clears it before every task, so no task started with notes, but the saving behaviour itself is not "no memory".`);
    } else if (nat(last) > 0 && last.memBytes === 0) {
      notes.push(`${cell}: CONFOUNDED. It ends with ${last.nativeMemBytes} B of Claude Code native memory and 0 B of teacode memory: the model saved to the native memory instead of \`tc memory\`, and carried it across tasks. Its results are not a teacode-memory measurement, and the no-memory baseline is not clean either unless native memory is off for this model.`);
    } else {
      notes.push(`${cell}: Claude Code native memory was written in ${withNative.length}/${rs.length} tasks (up to ${k(Math.max(...withNative.map(nat)))}B) next to teacode memory (${last.memBytes} B at the end); both carried across tasks.`);
    }
  }
  return notes;
}

export function buildSummary(outDir: string, header?: Record<string, unknown>): string {
  const { tasks, consolidations } = readRows(outDir);
  const out: string[] = [];
  const h = header ?? (existsSync(join(outDir, "header.json")) ? (JSON.parse(readFileSync(join(outDir, "header.json"), "utf8")) as Record<string, unknown>) : {});
  out.push(`# Memory eval: ${String(h.runId ?? outDir)}`, "");
  if (h.startedAt) out.push(`Started ${String(h.startedAt)}; teacode ${String(h.teacodeCommit ?? "?")}; fixture ${String(h.fixtureHash ?? "?")}; memory adapter: ${String(h.adapter ?? "?")}.`, "");

  const cells = [...new Set(tasks.map((r) => r.cell))];
  if (cells.length === 0) return `${out.join("\n")}\nNo rows yet.\n`;

  // Per-cell aggregates.
  out.push("## Cells", "");
  const agg: string[][] = [];
  for (const cell of cells) {
    for (const phase of ["A", "B"] as const) {
      const rs = tasks.filter((r) => r.cell === cell && r.phase === phase);
      if (rs.length === 0) continue;
      const ok = rs.filter((r) => r.pass).length;
      agg.push([
        cell, phase, `${ok}/${rs.length} (${pct(ok, rs.length)})`, String(rs.filter((r) => r.silentFail).length),
        String(rs.filter((r) => r.timedOut).length), k(sum(rs.map((r) => r.tokensIn))), k(sum(rs.map((r) => r.tokensOut))),
        k(Math.round(mean(rs.map((r) => r.tokensIn + r.tokensOut)))), k(sum(rs.map((r) => r.learnIn + r.learnOut))),
        min(sum(rs.map((r) => r.wallMs))), min(mean(rs.map((r) => r.wallMs))), String(sum(rs.map((r) => r.turns))),
        String(sum(rs.map((r) => r.toolErrors))), `${k(Math.max(...rs.map((r) => r.memBytes)))}B`, `${k(Math.max(...rs.map(nat)))}B`,
      ]);
    }
  }
  out.push(table(["cell", "phase", "pass", "silent", "timeouts", "in tok", "out tok", "tok/task", "learn tok", "wall min", "min/task", "turns", "tool errs", "mem max", "native mem max"], agg), "");

  // Confound: Claude Code's own auto-memory, which teacode memory on/off does not control (yet).
  const notes = nativeMemoryNotes(tasks);
  if (notes.length) out.push("## Confound: Claude Code native memory", "", ...notes.map((n) => `- ${n}`), "");

  // Per-task rows.
  out.push("## Tasks", "");
  for (const cell of cells) {
    out.push(`### ${cell}`, "");
    const rs = tasks.filter((r) => r.cell === cell);
    out.push(
      table(
        ["", "task", "family", "verdict", "reasons", "turns", "steps", "tool calls", "tool errs", "in", "out", "cache hit", "wall min", "nudges", "asks", "learn in/out", "mem files", "mem B", "native mem B"],
        rs.map((r) => [
          `${r.phase}${String(r.index).padStart(2, "0")}`, r.task + (r.drift ? ` (${r.drift})` : ""), r.family, verdict(r), r.reasons.join(" "), String(r.turns), String(r.steps),
          String(r.toolCalls), String(r.toolErrors), k(r.tokensIn), k(r.tokensOut), r.cacheHit === null ? "-" : pct(r.cacheHit, 1), min(r.wallMs), String(r.nudges), String(r.asks),
          r.phase === "A" ? `${k(r.learnIn)}/${k(r.learnOut)}` : "-", String(r.memFiles), String(r.memBytes), String(nat(r)),
        ]),
      ),
      "",
    );
  }

  // Learning curves (Phase A).
  out.push("## Learning curves (Phase A)", "", "Work tokens (in+out) per task, pass marks (P pass, F fail, S silent failure, T timeout, E error) and a rolling 3-task pass rate. Bars: `.` small to `#` the cell's largest task.", "");
  const curve: string[][] = [];
  for (const cell of cells) {
    const rs = tasks.filter((r) => r.cell === cell && r.phase === "A").sort((a, b) => a.index - b.index);
    if (rs.length === 0) continue;
    const marks = rs.map((r) => (r.infraError ? "E" : r.pass ? "P" : r.silentFail ? "S" : r.timedOut ? "T" : "F")).join("");
    const rolling = rs.map((_, i) => {
      const w = rs.slice(Math.max(0, i - 2), i + 1);
      return `${Math.round((100 * w.filter((r) => r.pass).length) / w.length)}`;
    });
    curve.push([cell, marks, rs.map((r) => k(r.tokensIn + r.tokensOut)).join(" "), spark(rs.map((r) => r.tokensIn + r.tokensOut)), rolling.join(" "), rs.map((r) => String(r.memBytes)).join(" ")]);
  }
  out.push(table(["cell", "result", "work tokens by task", "bars", "rolling pass %", "memory bytes by task"], curve), "");
  if (consolidations.length) {
    out.push("Consolidation passes: " + consolidations.map((c) => `${c.cell} after ${c.afterTask} (${min(c.wallMs)} min, ${c.memFiles} files, ${c.memBytes} B)`).join("; "), "");
  }

  // Phase B: conditions side by side, per model.
  const models = [...new Set(tasks.map((r) => r.model))];
  out.push("## Phase B (frozen memory): conditions side by side", "");
  const side: string[][] = [];
  for (const model of models) {
    const base = tasks.filter((r) => r.model === model && r.condition === "none" && r.phase === "B");
    const conds = [...new Set(tasks.filter((r) => r.model === model).map((r) => r.condition))];
    for (const cond of conds) {
      const rs = tasks.filter((r) => r.model === model && r.condition === cond && r.phase === "B");
      if (rs.length === 0) continue;
      const tok = mean(rs.map((r) => r.tokensIn + r.tokensOut));
      const baseTok = mean(base.map((r) => r.tokensIn + r.tokensOut));
      side.push([
        model, cond, `${rs.filter((r) => r.pass).length}/${rs.length}`, String(rs.filter((r) => r.silentFail).length), k(Math.round(tok)),
        cond !== "none" && baseTok > 0 ? `${(tok / baseTok).toFixed(2)}x` : "-", min(mean(rs.map((r) => r.wallMs))), rs.map((r) => `${r.task}:${verdict(r)}`).join(" "),
      ]);
    }
  }
  out.push(table(["model", "condition", "pass", "silent", "tok/task", "tokens vs none", "min/task", "tasks"], side), "");
  out.push("With a handful of tasks per cell these are descriptive, not tests: the pilot checks that the checkers, caps and plumbing behave and gives a time and difficulty calibration (the plan wants no-memory success on Phase B of roughly 15 to 45% for the weak model).", "");

  // Per-family.
  out.push("## By family", "");
  const fam: string[][] = [];
  for (const f of ["F1", "F2", "F3", "F4", "F5"]) {
    for (const cond of [...new Set(tasks.map((r) => r.condition))]) {
      const rs = tasks.filter((r) => r.family === f && r.condition === cond);
      if (rs.length === 0) continue;
      fam.push([f, cond, `${rs.filter((r) => r.pass).length}/${rs.length}`, String(rs.filter((r) => r.silentFail).length), k(Math.round(mean(rs.map((r) => r.tokensIn + r.tokensOut))))]);
    }
  }
  out.push(table(["family", "condition", "pass", "silent", "tok/task"], fam), "");

  const notable = tasks.filter((r) => r.infraError || r.timedOut || r.errors.length);
  if (notable.length) {
    out.push("## Infrastructure faults and timeouts", "");
    for (const r of notable) out.push(`- ${r.cell} ${r.task}: ${r.infraError ? `infrastructure error: ${r.infraError}` : r.timedOut ? "hit the wall cap" : `turn errors: ${r.errors.join("; ").slice(0, 200)}`}`);
    out.push("");
  }
  return `${out.join("\n")}\n`;
}

export function writeSummary(outDir: string): string {
  const text = buildSummary(outDir);
  writeFileSync(join(outDir, "summary.md"), text);
  return text;
}
