#!/usr/bin/env bun
/**
 * bun evals/web-search/analyze.ts <results/<label>> [--no-links]
 *
 * Reads the session folders run.ts copied back and writes metrics.json and summary.md next to them:
 * per turn the wall-clock time, steps, tool calls by kind (search, fetch, curl, browser, delegate),
 * tokens (main agent plus its sub-agents), decode speed, the final answer, and the links it cites with
 * whether each one resolves (unless --no-links). Accuracy is graded by hand (grades.json, optional):
 * { "<scenario>#<turn>": { "score": 0..2, "note": "..." } } and folded into the summary when present.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("usage: analyze.ts <results dir>");
const checkLinks = !process.argv.includes("--no-links");

type Entry = Record<string, any>;
const readLog = (p: string): Entry[] =>
  existsSync(p)
    ? readFileSync(p, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l))
    : [];

function kindOf(tool: string, command: string): string {
  const c = command ?? "";
  if (/\b(tc|teacode)\s+web_search\b/.test(c)) return "search";
  if (/\b(tc|teacode)\s+web_fetch\b/.test(c)) return "fetch";
  if (/\b(tc|teacode)\s+browser\b/.test(c)) return "browser";
  if (/\b(tc|teacode)\s+delegate\b/.test(c)) return "delegate";
  if (/\b(curl|wget|Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b|requests\.get|urllib|fetch\(/.test(c)) return "http";
  if (/search/i.test(tool)) return "search";
  if (/fetch/i.test(tool)) return "fetch";
  return tool || "other";
}

interface Turn {
  scenario: string;
  kind: string;
  turn: number;
  text: string;
  status: string;
  wallMs: number;
  agentMs: number;
  steps: number;
  toolCalls: number;
  byKind: Record<string, number>;
  subagents: number;
  subToolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  decodeTps?: number;
  answer: string;
  urls: string[];
  deadUrls: string[];
  commands: string[];
}

const runs = readFileSync(join(dir, "runs.jsonl"), "utf8")
  .split(/\r?\n/)
  .filter(Boolean)
  .map((l) => JSON.parse(l));

const turns: Turn[] = [];
for (const r of runs) {
  const sdir = join(dir, r.scenario, r.sessionId);
  const log = readLog(join(sdir, "session.jsonl"));
  // A turn's entries run up to its own "turn" record. A stopped turn can finish after the next user
  // message has been queued, so cut on the turn records, not on the user messages.
  const turnIdx = log.map((e, i) => (e.type === "turn" ? i : -1)).filter((i) => i >= 0);
  const start = r.turn === 0 ? 0 : (turnIdx[r.turn - 1] ?? log.length) + 1;
  const end = (turnIdx[r.turn] ?? log.length - 1) + 1;
  const slice = log.slice(start, end);
  const turnEntry = log[turnIdx[r.turn] ?? -1];
  const tools = new Map<string, Entry>();
  for (const e of slice) if (e.type === "tool_state") tools.set(e.tool.id, e.tool);
  const byKind: Record<string, number> = {};
  const commands: string[] = [];
  for (const t of tools.values()) {
    if (t.parentToolId) continue; // the tc call a bash command made: counted with its bash call
    const k = kindOf(t.tool, t.command ?? t.title ?? "");
    byKind[k] = (byKind[k] ?? 0) + 1;
    commands.push(`[${k}] ${(t.command ?? t.title ?? "").replace(/\s+/g, " ").slice(0, 300)}`);
  }
  // Sub-agents started in this turn: sub-* folders whose first entry falls inside the turn's time window.
  const t0 = Date.parse(slice[0]?.timestamp ?? 0);
  const t1 = Date.parse(slice.at(-1)?.timestamp ?? 0) + 1;
  let subagents = 0;
  let subToolCalls = 0;
  let subIn = 0;
  let subOut = 0;
  for (const d of existsSync(sdir) ? readdirSync(sdir).filter((n) => n.startsWith("sub-")) : []) {
    const sl = readLog(join(sdir, d, "session.jsonl"));
    const ts = Date.parse(sl[0]?.timestamp ?? 0);
    if (ts < t0 || ts > t1) continue;
    subagents++;
    for (const e of sl) {
      if (e.type === "turn") {
        subToolCalls += e.perf?.toolCalls ?? 0;
        subIn += (e.perf?.inputTokens ?? 0) + (e.perf?.cacheReadTokens ?? 0);
        subOut += e.perf?.outputTokens ?? 0;
      }
      if (e.type === "tool_state" && e.tool?.status === "running" && !e.tool.parentToolId) {
        const k = `sub:${kindOf(e.tool.tool, e.tool.command ?? e.tool.title ?? "")}`;
        byKind[k] = (byKind[k] ?? 0) + 1;
        commands.push(`[${k}] ${(e.tool.command ?? e.tool.title ?? "").replace(/\s+/g, " ").slice(0, 300)}`);
      }
    }
  }
  const answer = slice
    .filter((e) => e.type === "assistant" && e.text?.trim())
    .map((e) => e.text.trim())
    .join("\n\n");
  const urls = [...new Set((answer.match(/https?:\/\/[^\s)\]>"'`|]+/g) ?? []).map((u) => u.replace(/[.,;:]+$/, "")))];
  const perf = turnEntry?.perf ?? {};
  turns.push({
    scenario: r.scenario,
    kind: r.kind,
    turn: r.turn,
    text: r.text,
    status: r.status,
    wallMs: r.wallMs,
    agentMs: turnEntry?.durationMs ?? 0,
    steps: perf.steps ?? 0,
    toolCalls: perf.toolCalls ?? tools.size,
    byKind,
    subagents,
    subToolCalls,
    inputTokens: (perf.inputTokens ?? 0) + (perf.cacheReadTokens ?? 0) + subIn,
    outputTokens: (perf.outputTokens ?? 0) + subOut,
    cacheReadTokens: perf.cacheReadTokens ?? 0,
    decodeTps: perf.decodeTps,
    answer,
    urls,
    deadUrls: [],
    commands,
  });
}

async function alive(url: string): Promise<boolean> {
  const opts = { redirect: "follow" as const, signal: AbortSignal.timeout(15_000), headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Safari/537.36" } };
  try {
    let r = await fetch(url, { ...opts, method: "HEAD" });
    if (r.status === 405 || r.status === 403 || r.status === 400) r = await fetch(url, { ...opts, method: "GET" });
    // 403/429 from bot walls count as alive: the page exists.
    return r.ok || r.status === 403 || r.status === 429;
  } catch {
    return false;
  }
}
if (checkLinks) {
  await Promise.all(
    turns.map(async (t) => {
      const res = await Promise.all(t.urls.map(async (u) => [u, await alive(u)] as const));
      t.deadUrls = res.filter(([, ok]) => !ok).map(([u]) => u);
    }),
  );
}

const gradesPath = join(dir, "grades.json");
const grades: Record<string, { score: number; note: string }> = existsSync(gradesPath) ? JSON.parse(readFileSync(gradesPath, "utf8")) : {};

writeFileSync(join(dir, "metrics.json"), JSON.stringify(turns, null, 2));

const s = (ms: number) => `${(ms / 1000).toFixed(0)}s`;
const kinds = (b: Record<string, number>) =>
  Object.entries(b)
    .sort((a, z) => z[1] - a[1])
    .map(([k, n]) => `${k}×${n}`)
    .join(" ") || "none";
const lines = [
  `# Web search eval: ${dir.split(/[\\/]/).at(-1)}`,
  "",
  "| scenario | turn | status | wall | steps | tools (kind×n) | sub-agents | tokens in/out | links (dead) | grade |",
  "|---|---|---|---|---|---|---|---|---|---|",
  ...turns.map((t) => {
    const g = grades[`${t.scenario}#${t.turn}`];
    return `| ${t.scenario} | ${t.turn} | ${t.status} | ${s(t.wallMs)} | ${t.steps} | ${kinds(t.byKind)} | ${t.subagents} | ${(t.inputTokens / 1000).toFixed(1)}k / ${(t.outputTokens / 1000).toFixed(1)}k | ${t.urls.length} (${t.deadUrls.length}) | ${g ? `${g.score}/2` : "-"} |`;
  }),
  "",
];
for (const t of turns) {
  const g = grades[`${t.scenario}#${t.turn}`];
  lines.push(`## ${t.scenario} #${t.turn}: ${t.text}`, "");
  if (g) lines.push(`**Grade ${g.score}/2:** ${g.note}`, "");
  lines.push("Tool calls:", "", ...t.commands.map((c) => `- \`${c.replace(/`/g, "'")}\``), "");
  if (t.deadUrls.length) lines.push(`Dead links: ${t.deadUrls.join(", ")}`, "");
  lines.push("Answer:", "", ...t.answer.split("\n").map((l) => `> ${l}`), "");
}
writeFileSync(join(dir, "summary.md"), lines.join("\n"));
console.log(lines.slice(0, turns.length + 5).join("\n"));
