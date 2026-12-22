import type { CacheStats } from "@teacode/protocol";
import { fileLinkPath, isNonLocalPath, markdownLinkTargets } from "@teacode/protocol/file-links";
import type { SessionLogEntry } from "../storage/session-store.ts";
import { commitRunFrom, type CommitRun } from "./commit-runs.ts";
import { addPicture, type LoggedPicture } from "./picture-log.ts";

/**
 * What the reflection timeline needs from one conversation log, built up an
 * entry at a time. Plain JSON: it is cached on disk and carried on from when
 * the log has grown (see log-scan.ts).
 */
export interface LogSummary {
  prompts: number;
  turns: number;
  activeMs: number;
  /** Absent until a turn or reply recorded any. */
  tokens?: TokenCount;
  /** Who wrote the replies, in order of appearance. */
  agents: LoggedAgent[];
  /** For replies from before their author was kept: named by alias. */
  olderAgents: LoggedAgent[];
  runs: CommitRun[];
  pictures: LoggedPicture[];
  /** What the replies since the last turn's end recorded. */
  open?: TokenCount;
  /** The last reply's usage as logged, to know a repeat of it. */
  lastUsage?: string;
}

export interface TokenCount {
  input: number;
  output: number;
  cacheRead: number;
  /** Some of what it stands for wasn't recorded: at least this much. */
  partial?: true;
}

export interface LoggedAgent {
  label: string;
  provider: string;
}

export function emptySummary(): LogSummary {
  return { prompts: 0, turns: 0, activeMs: 0, agents: [], olderAgents: [], runs: [], pictures: [] };
}

/** Providers whose input count already holds what was read from and written to the cache. */
const INPUT_HOLDS_CACHE = new Set(["copilot"]);

/** The provider of a logged `provider/id`; a linked device's model (`remote:<device>:<provider>/id`) goes by its own. */
function providerOf(model: string | undefined): string {
  return (model ?? "").split("/")[0]!;
}

/** A reply whose tokens nobody wrote down. */
const UNKNOWN: TokenCount = { input: 0, output: 0, cacheRead: 0, partial: true };

/**
 * A recorded usage in the timeline's terms: `input` is what the model read
 * fresh (cache writes included, cache reads not). Null when nothing usable was
 * recorded: no reply comes to 0 output tokens, and an agent that doesn't report
 * usage is logged with its context size as input and nothing else.
 */
export function countTokens(u: Partial<CacheStats>, model: string | undefined): TokenCount | null {
  const output = u.outputTokens ?? 0;
  if (output <= 0) return null;
  const cacheRead = u.cacheReadTokens ?? 0;
  const provider = providerOf(model).split(":").at(-1)!;
  // Before `wholeTurn`, Codex's were its last call's alone: a fraction of the turn, so no figure at all.
  if (provider === "codex" && !u.wholeTurn) return { ...UNKNOWN };
  const input = INPUT_HOLDS_CACHE.has(provider)
    ? (u.inputTokens ?? 0) - cacheRead
    : (u.inputTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  return { input: Math.max(0, input), output, cacheRead };
}

export function sumTokens(a: TokenCount | undefined, b: TokenCount | null | undefined): TokenCount | undefined {
  if (!b) return a;
  return {
    input: (a?.input ?? 0) + b.input,
    output: (a?.output ?? 0) + b.output,
    cacheRead: (a?.cacheRead ?? 0) + b.cacheRead,
    ...(a?.partial || b.partial ? { partial: true } : {}),
  };
}

/** Everything a log has counted, with the turn still open (or cut off) included. */
export function loggedTokens(s: LogSummary): TokenCount | undefined {
  return sumTokens(s.tokens, s.open);
}

function addAgent(list: LoggedAgent[], agent: LoggedAgent): void {
  if (!agent.label || list.some((a) => a.label === agent.label && a.provider === agent.provider)) return;
  list.push(agent);
}

/** Types the summary has no use for: their lines (often the longest) aren't even parsed. */
const SKIPPED = ['{"type":"tool_result"', '{"type":"note"', '{"type":"compaction"'];

/** Whether a log line can matter, from its text alone: most of a log is running tools' states and results. */
export function worthParsing(line: string): boolean {
  if (SKIPPED.some((s) => line.startsWith(s))) return false;
  if (line.startsWith('{"type":"tool_state"')) {
    return line.includes('"finishedAt"') && (line.includes('"imagePath"') || line.includes("git"));
  }
  return line.trim().length > 0;
}

/**
 * Adds one entry. Entries from before `since` (the conversation's creation) are
 * a fork's copies of another session's: they count there, not here.
 */
export function addEntry(s: LogSummary, e: SessionLogEntry, since: string): void {
  if (e.timestamp < since) return;
  switch (e.type) {
    case "user":
      // A parent agent's message to its subagent is no prompt of the user's.
      if (e.sender === "parent") return;
      s.prompts++;
      for (const a of e.attachments ?? []) {
        if (a.kind === "image" && !isNonLocalPath(a.path)) addPicture(s.pictures, { path: a.path, at: e.timestamp, source: "posted", turn: s.turns, message: e.id });
      }
      return;
    case "message_state":
      if (e.change !== "retract") return;
      s.prompts = Math.max(0, s.prompts - 1);
      s.pictures = s.pictures.filter((p) => p.message !== e.messageId);
      return;
    case "section_author":
      addAgent(s.agents, { label: e.author.label || e.author.agent, provider: e.author.provider });
      return;
    case "assistant":
      addReply(s, e);
      return;
    case "tool_state": {
      const tool = e.tool;
      if (!tool.finishedAt) return;
      const run = commitRunFrom(tool);
      if (run) {
        // A tool can be logged as finished more than once: the last one stands.
        s.runs = s.runs.filter((r) => r.id !== run.id);
        s.runs.push(run);
      }
      if (tool.imagePath && tool.status === "completed" && !isNonLocalPath(tool.imagePath)) {
        // teacode's and the vendors' read tools; anything else that shows a picture (a browser or screen capture) made it.
        const source = /^(read|read_file|view_image)$/i.test(tool.tool) ? "read" : "made";
        addPicture(s.pictures, { path: tool.imagePath, at: e.timestamp, source, turn: s.turns });
      }
      return;
    }
    case "turn":
      s.turns++;
      s.activeMs += Math.max(0, e.durationMs || 0);
      // The turn's own figures are the sum of its steps', which the replies hold too: one or the other.
      s.tokens = sumTokens(s.tokens, e.perf ? (countTokens(e.perf, e.model) ?? s.open) : s.open);
      delete s.open;
      delete s.lastUsage;
      return;
  }
}

function addReply(s: LogSummary, e: Extract<SessionLogEntry, { type: "assistant" }>): void {
  if (e.usage) {
    // A step that reported no usage was logged with the step's before it.
    const usage = JSON.stringify(e.usage);
    if (usage !== s.lastUsage) s.open = sumTokens(s.open, countTokens(e.usage, e.model) ?? UNKNOWN);
    s.lastUsage = usage;
  } else s.open = sumTokens(s.open, UNKNOWN);
  addAgent(s.olderAgents, { label: e.agent, provider: providerOf(e.model) });
  // Pictures the reply shows (`![alt](path)`), not ones it only links to.
  for (let at = e.text.indexOf("!["); at >= 0; at = e.text.indexOf("![", at + 2)) {
    const target = markdownLinkTargets(e.text.slice(at).split("\n", 1)[0]!)[0];
    const path = target ? fileLinkPath(target) : null;
    if (path) addPicture(s.pictures, { path, at: e.timestamp, source: "posted", turn: s.turns });
  }
}
