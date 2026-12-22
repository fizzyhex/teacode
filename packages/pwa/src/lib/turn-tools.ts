// An ended turn's tool calls fold into its "Worked for …" line, which sits
// above the turn's reply (right after the message that started it), counts
// the tool calls and opens them again in place (desktop:
// crates/teacode-ui/src/app/turn_tools.rs). A running turn shows its tools live. Text, handovers, delegations, media,
// asks, errors and tools still running in the background always stay in view.

import { SWITCH_COMMAND } from "./handover.ts";
import { isImageRead } from "./read-rows.ts";

/** The bits of a tool row this needs (`ToolRunInfo` has them). */
export interface FoldToolInfo {
  id: string;
  tool: string;
  status: string;
  command?: string | null;
  mediaPath?: string;
  imagePath?: string;
  parentToolId?: string;
  startedAt: string;
  memoryUndo?: { id: string; undone?: boolean };
}

/** The bits of a turn this needs (`TurnInfo` has them). */
export interface FoldTurnInfo {
  id: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  durationMs?: number;
  tokensUsed?: number;
  usagePercent?: number;
  usageLabel?: string;
}

export type FoldItem =
  | { kind: "tool"; data: FoldToolInfo }
  | { kind: "turn"; data: FoldTurnInfo }
  | { kind: string; data?: unknown };

export interface TurnFold {
  /** Tool calls the turn folds; none: no toggle. */
  count: number;
  expanded: boolean;
}

export interface TurnToolsPlan {
  /** Tool rows left out (the turn is folded). */
  hidden: Set<string>;
  /** Each ended turn's fold, by turn id. */
  turns: Map<string, TurnFold>;
  /** The turn each foldable tool belongs to (folded now or opened), by tool id. */
  turnOf: Map<string, string>;
}

/**
 * Whether an ended turn's tool row folds away. Handovers, delegations,
 * `tc switch` runs (a failed one shows its error), media and tools still
 * running or in the background stay.
 */
export function foldsAway(t: FoldToolInfo): boolean {
  if (t.status === "running" || t.status === "backgrounded") return false;
  if (t.tool === "handover" || t.tool === "delegate") return false;
  // A memory save or delete stays in view, so the owner can undo it.
  if (t.memoryUndo) return false;
  if ((t.tool === "bash" || t.tool === "shell") && SWITCH_COMMAND.test(t.command ?? "")) return false;
  return !(t.mediaPath?.trim() || t.imagePath?.trim());
}

/** Finds the first of `ended` whose span holds a time, without going through hundreds of turns for each tool. */
function spanFinder(ended: readonly FoldTurnInfo[]): (at: string) => FoldTurnInfo | undefined {
  const byStart = ended.map((turn, index) => ({ turn, index }));
  byStart.sort((a, b) => (a.turn.startedAt < b.turn.startedAt ? -1 : a.turn.startedAt > b.turn.startedAt ? 1 : a.index - b.index));
  // The latest end up to each: where it is before a time, no earlier turn holds that time.
  const latestEnd: string[] = [];
  for (const { turn } of byStart) {
    const before = latestEnd[latestEnd.length - 1];
    latestEnd.push(before !== undefined && before > turn.finishedAt! ? before : turn.finishedAt!);
  }
  return (at) => {
    let lo = 0;
    let hi = byStart.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (byStart[mid]!.turn.startedAt <= at) lo = mid + 1;
      else hi = mid;
    }
    let found: (typeof byStart)[number] | undefined;
    for (let i = lo - 1; i >= 0 && latestEnd[i]! >= at; i--) {
      const s = byStart[i]!;
      if (at <= s.turn.finishedAt! && (!found || s.index < found.index)) found = s;
    }
    return found?.turn;
  };
}

/**
 * Folds the tool rows of every ended turn in `items` whose id `expanded`
 * doesn't accept. A tool belongs to the ended turn whose span holds its
 * start. A tool run inside another (a `tc` command's own rows) folds with it
 * but isn't counted again, so the count matches the desktop's.
 */
export function planTurnTools(
  items: readonly FoldItem[],
  expanded: (turnId: string) => boolean,
): TurnToolsPlan {
  const ended: FoldTurnInfo[] = [];
  const toolIds = new Set<string>();
  // A run with a row inside it that stays (`tc delegate`'s delegation) stays
  // too: the desktop draws that pair as the inner row alone. An image it read
  // is a row of its own below it (read-rows.ts), so it doesn't keep the run.
  const keptParents = new Set<string>();
  for (const it of items) {
    if (it.kind === "turn" && (it.data as FoldTurnInfo).finishedAt) ended.push(it.data as FoldTurnInfo);
    if (it.kind !== "tool") continue;
    const tool = it.data as FoldToolInfo;
    toolIds.add(tool.id);
    // A memory row is a row of its own: the `tc memory` call around it still folds.
    if (tool.parentToolId && !foldsAway(tool) && !isImageRead(tool) && !tool.memoryUndo) keptParents.add(tool.parentToolId);
  }
  const plan: TurnToolsPlan = { hidden: new Set(), turns: new Map(), turnOf: new Map() };
  for (const t of ended) plan.turns.set(t.id, { count: 0, expanded: expanded(t.id) });
  const turnAt = spanFinder(ended);
  for (const it of items) {
    if (it.kind !== "tool") continue;
    const tool = it.data as FoldToolInfo;
    const at = tool.startedAt;
    const turn = turnAt(at);
    if (!turn || !foldsAway(tool) || keptParents.has(tool.id)) continue;
    const fold = plan.turns.get(turn.id)!;
    if (!(tool.parentToolId && toolIds.has(tool.parentToolId))) fold.count += 1;
    plan.turnOf.set(tool.id, turn.id);
    if (!fold.expanded) plan.hidden.add(tool.id);
  }
  return plan;
}

/**
 * What to draw: an item, or a run of one turn's foldable tool rows, open or
 * not (the run keeps its place in the page either way, so a row found in
 * page stays the same element as its turn opens).
 */
export type FoldUnit<T> =
  | { kind: "item"; item: T }
  | { kind: "folded"; turnId: string; open: boolean; items: T[] };

/** Gathers consecutive foldable tool rows of the same turn into one unit. */
export function groupFolded<T extends FoldItem>(items: readonly T[], plan: TurnToolsPlan): FoldUnit<T>[] {
  const units: FoldUnit<T>[] = [];
  for (const it of items) {
    const turnId = it.kind === "tool" ? plan.turnOf.get((it.data as FoldToolInfo).id) : undefined;
    if (turnId === undefined) {
      units.push({ kind: "item", item: it });
      continue;
    }
    const last = units[units.length - 1];
    if (last?.kind === "folded" && last.turnId === turnId) last.items.push(it);
    else units.push({ kind: "folded", turnId, open: plan.turns.get(turnId)?.expanded ?? false, items: [it] });
  }
  return units;
}

/**
 * Where a turn's rows go in the timeline (sorted by `sortKey`, then `order`).
 * The "Worked for …" line opens the turn: at its start, after the message
 * that started it (always earlier) and before any tool call or reply that
 * shares its timestamp. A failed turn says why where it ended, below what
 * the model got to say.
 */
export const TURN_LINE_ORDER = 9_999;
export const TURN_ERROR_ORDER = 35_000;

export interface TurnEntry<T extends FoldTurnInfo> {
  kind: "turn" | "turn-error";
  sortKey: string;
  order: number;
  data: T;
}

/** The timeline entries of `turns`: a line for each ended turn, a note for each failed one. */
export function turnEntries<T extends FoldTurnInfo>(turns: readonly T[]): TurnEntry<T>[] {
  const entries: TurnEntry<T>[] = [];
  turns.forEach((t, idx) => {
    if (t.finishedAt) {
      entries.push({ kind: "turn", sortKey: t.startedAt, order: TURN_LINE_ORDER, data: t });
    }
    if (t.error?.trim()) {
      entries.push({ kind: "turn-error", sortKey: t.finishedAt ?? t.startedAt, order: TURN_ERROR_ORDER + idx, data: t });
    }
  });
  return entries;
}

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** "14 seconds", "2 minutes 5 seconds", "1 hour 3 minutes" (desktop: format_turn_duration). */
export function formatTurnDuration(secs: number): string {
  if (secs < 60) return plural(secs, "second");
  if (secs < 3600) {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return s === 0 ? plural(m, "minute") : `${plural(m, "minute")} ${plural(s, "second")}`;
  }
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return m === 0 ? plural(h, "hour") : `${plural(h, "hour")} ${plural(m, "minute")}`;
}

/** 950, 1.5k, 42k, 1.2m (desktop: format_burnt_tokens). */
export function formatBurntTokens(n: number): string {
  const short = (v: number, unit: string) =>
    Math.round(v * 10) % 10 === 0 ? `${Math.round(v)}${unit}` : `${v.toFixed(1)}${unit}`;
  if (n >= 1_000_000) return short(n / 1_000_000, "m");
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return short(n / 1_000, "k");
  return String(n);
}

function formatUsagePercent(pct: number): string {
  if (pct < 0.1) return "<0.1%";
  return Math.round(pct * 10) % 10 === 0 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

/** "Worked for 2 minutes ∙ 14 tool calls ∙ Burnt 42k tokens ∙ 2% of your 5-hour usage". */
export function formatTurnSummary(turn: FoldTurnInfo, toolCalls: number): string {
  let secs = 0;
  if (typeof turn.durationMs === "number") secs = Math.floor(turn.durationMs / 1000);
  else if (turn.finishedAt) {
    const ms = Date.parse(turn.finishedAt) - Date.parse(turn.startedAt);
    if (Number.isFinite(ms)) secs = Math.max(0, Math.floor(ms / 1000));
  }
  const parts = [`Worked for ${secs === 0 ? "<1 second" : formatTurnDuration(secs)}`];
  if (toolCalls > 0) parts.push(plural(toolCalls, "tool call"));
  if (turn.tokensUsed && turn.tokensUsed > 0) parts.push(`Burnt ${formatBurntTokens(turn.tokensUsed)} tokens`);
  const label = turn.usageLabel?.trim();
  if (label && typeof turn.usagePercent === "number" && Number.isFinite(turn.usagePercent) && turn.usagePercent > 0) {
    parts.push(`${formatUsagePercent(turn.usagePercent)} of your ${label} usage`);
  }
  return parts.join(" ∙ ");
}
