// The Details button under an answer: the turn's tool runs, one line each, shown
// only to whoever pressed it (an ephemeral reply).

import type { ToolRunInfo } from "@teacode/protocol";
import type { APIMessageTopLevelComponent } from "discord-api-types/v10";
import { LIMITS, textDisplay } from "./render/components.ts";
import { escapeText } from "./render/inline.ts";
import { formatDuration } from "./render/markdown-v2.ts";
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

/** The turn's tool runs, from the session log (so it still works after a restart). */
export async function turnTools(store: SessionStore, sessionId: string, turnId: string): Promise<ToolRunInfo[] | null> {
  const entries = await store.readLog(sessionId);
  const turn = store.reconstructTurns(entries).find((t) => t.id === turnId);
  if (!turn) return null;
  const end = turn.finishedAt ?? new Date().toISOString();
  return store
    .reconstructTools(entries)
    .filter((t) => t.startedAt >= turn.startedAt && t.startedAt <= end)
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

function toolLine(t: ToolRunInfo): string {
  const ms = t.finishedAt ? Date.parse(t.finishedAt) - Date.parse(t.startedAt) : NaN;
  const head = `${GLYPH[t.status] ?? "•"} ${escapeText(t.title || t.tool)}${Number.isFinite(ms) ? ` · ${formatDuration(ms)}` : ""}`;
  if (!t.command) return head;
  let cmd = t.command.trim().split("\n").slice(0, MAX_COMMAND_LINES).join("\n");
  if (cmd.length > MAX_COMMAND_CHARS) cmd = `${cmd.slice(0, MAX_COMMAND_CHARS - 1)}…`;
  else if (t.command.trim().split("\n").length > MAX_COMMAND_LINES) cmd += "\n…";
  return `${head}\n${fence("sh", cmd)}`;
}

/** One text display within the message budget; what doesn't fit is counted. */
export function renderToolDetails(tools: ToolRunInfo[]): APIMessageTopLevelComponent[] {
  if (tools.length === 0) return [textDisplay("-# No tool calls in this turn.")];
  const room = LIMITS.text - 40;
  const lines: string[] = [];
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
