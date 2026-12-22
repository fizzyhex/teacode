// `session.get` sends the start of a long diff or command (`previews`), enough
// for a closed row. Opening the row, or copying its command, asks the daemon
// for all of it (`tool.command`), once.

import type { ToolRunInfo } from "./protocol.ts";

export interface ToolText {
  command?: string;
  diff?: string;
}

/** Whether `tool` came with only the start of its command or diff. */
export function isToolCut(tool: Pick<ToolRunInfo, "commandCut" | "diffCut" | "diffLines">): boolean {
  return Boolean(tool.commandCut || tool.diffCut || tool.diffLines !== undefined);
}

type Ask = (method: "tool.command", params: Record<string, unknown>) => Promise<{ command?: string | null; diff?: string | null }>;

/** Whole texts kept, latest last: a few, since each may be megabytes. */
const MAX_TEXTS = 12;
const texts = new Map<string, Promise<ToolText>>();

/** All of `tool`'s command and diff. A failure is not kept: opening it again asks again. */
export function wholeToolText(ask: Ask, sessionId: string, tool: ToolRunInfo): Promise<ToolText> {
  const key = `${sessionId}/${tool.id}`;
  const known = texts.get(key);
  if (known) return known;
  const asked = ask("tool.command", { sessionId, toolId: tool.id, diff: true }).then((r) => ({
    command: r?.command ?? tool.command,
    diff: r?.diff ?? tool.diff,
  }));
  texts.set(key, asked);
  asked.catch(() => texts.delete(key));
  if (texts.size > MAX_TEXTS) texts.delete(texts.keys().next().value!);
  return asked;
}

export function clearToolTexts(): void {
  texts.clear();
}
