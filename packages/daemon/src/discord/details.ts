// The Details button under an answer: the turn's tool runs, one line each, shown
// only to whoever pressed it (an ephemeral reply).

import type { ToolRunInfo } from "@teacode/protocol";
import type { APIMessageTopLevelComponent } from "discord-api-types/v10";
import { LIMITS, textDisplay } from "./render/components.ts";
import { escapeText } from "./render/inline.ts";
import { formatDuration, turnSummaryLine } from "./render/markdown-v2.ts";
import { fence } from "./render/split.ts";
import type { SessionStore } from "../storage/session-store.ts";

const GLYPH: Record<ToolRunInfo["status"], string> = {
  completed: "✓",
  failed: "✗",
  interrupted: "⏹",
  running: "…",
  backgrounded: "↗",
};
/** A command shows at most this much. */
const MAX_COMMAND_CHARS = 300;
const MAX_COMMAND_LINES = 6;

export interface TurnDetails {
  /** From start to finish (to now while it runs). */
  durationMs: number;
  tools: ToolRunInfo[];
}

/**
 * The turn's time and tool runs, from the session log (so it still works after a restart).
 * `running`: the turn is still under way (its progress line's Details), known from when it started.
 */
export async function turnTools(
  store: SessionStore,
  sessionId: string,
  turnId: string,
  running?: { startedAt: string },
): Promise<TurnDetails | null> {
  const entries = await store.readLog(sessionId);
  const turn = store.reconstructTurns(entries).find((t) => t.id === turnId) ?? (running ? { startedAt: running.startedAt, finishedAt: undefined } : null);
  if (!turn) return null;
  const end = turn.finishedAt ?? new Date().toISOString();
  const tools = store
    .reconstructTools(entries)
    .filter((t) => t.startedAt >= turn.startedAt && t.startedAt <= end)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  return { durationMs: Math.max(0, Date.parse(end) - Date.parse(turn.startedAt)), tools };
}

function toolLine(t: ToolRunInfo): string {
  const ms = t.finishedAt ? Date.parse(t.finishedAt) - Date.parse(t.startedAt) : NaN;
  const head = `${GLYPH[t.status] ?? "•"} ${escapeText(t.title || t.tool)}${Number.isFinite(ms) ? ` (${formatDuration(ms)})` : ""}`;
  if (!t.command) return head;
  let cmd = t.command.trim().split("\n").slice(0, MAX_COMMAND_LINES).join("\n");
  if (cmd.length > MAX_COMMAND_CHARS) cmd = `${cmd.slice(0, MAX_COMMAND_CHARS - 1)}…`;
  else if (t.command.trim().split("\n").length > MAX_COMMAND_LINES) cmd += "\n…";
  return `${head}\n${fence("sh", cmd)}`;
}

/** The turn's summary (`-# 13 tool calls in 17s`), then its tool runs in one text display within the budget; what doesn't fit is counted. */
export function renderToolDetails({ durationMs, tools }: TurnDetails): APIMessageTopLevelComponent[] {
  const summary = `-# ${turnSummaryLine(durationMs, tools.length)}`;
  if (tools.length === 0) return [textDisplay(summary)];
  const room = LIMITS.text - 40 - summary.length;
  const lines: string[] = [summary];
  let used = 0;
  let shown = 0;
  for (const t of tools) {
    const line = toolLine(t);
    if (used + line.length + 1 > room) break;
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  if (shown < tools.length) lines.push(`-# …and ${tools.length - shown} more`);
  return [textDisplay(lines.join("\n"))];
}
