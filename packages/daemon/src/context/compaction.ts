import type { ModelInfo } from "@teacode/protocol";
import type { SessionLogEntry } from "../storage/session-store.ts";
import type { ModelRegistry } from "../models/registry.ts";

export interface CompactionOptions {
  /** Tokens reserved for the upcoming completion + safety buffer (default 16,384) */
  reserveTokens?: number;
  /** Recent tokens kept verbatim after the cut point (default 20,000) */
  keepRecentTokens?: number;
  /** Optional custom instructions for the summary */
  instructions?: string;
}

export interface CompactionPlan {
  shouldCompact: boolean;
  estimatedTokens: number;
  cutIndex: number;
  entriesToCompact: SessionLogEntry[];
  entriesToKeep: SessionLogEntry[];
}

export function estimateEntryTokens(entry: SessionLogEntry): number {
  let chars = 0;
  if (entry.type === "user") chars = entry.delivery === "unread" ? 0 : entry.text.length;
  else if (entry.type === "message_state" && entry.change === "read") chars = entry.agentText.length;
  else if (entry.type === "note") chars = entry.note.length;
  else if (entry.type === "assistant") {
    chars =
      entry.text.length +
      (entry.thinking?.length ?? 0) +
      (entry.toolCalls ? JSON.stringify(entry.toolCalls).length : 0);
  } else if (entry.type === "tool_result") chars = entry.content.length;
  else if (entry.type === "compaction") chars = entry.summary.length;
  return Math.ceil(chars / 4) + 12;
}

/**
 * pi-core style compaction planner:
 * - Only inspects entries since the last compaction.
 * - Walks backward to keep `keepRecentTokens` verbatim.
 * - Never splits an `assistant` tool-call turn from its subsequent `tool_result`s.
 */
export function planCompaction(
  entries: SessionLogEntry[],
  contextWindow: number,
  opts: CompactionOptions = {},
): CompactionPlan {
  const reserveTokens = opts.reserveTokens ?? 16_384;
  const keepRecentTokens = opts.keepRecentTokens ?? 20_000;

  // Slice from latest compaction onward
  let activeStart = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.type === "compaction") {
      activeStart = i;
      break;
    }
  }

  const active = entries.slice(activeStart).filter((e) => e.type !== "tool_state" && e.type !== "turn");
  const estimatedTokens = active.reduce((sum, e) => sum + estimateEntryTokens(e), 0);
  const threshold = Math.max(4_000, contextWindow - reserveTokens);

  if (estimatedTokens < threshold || active.length < 4) {
    return {
      shouldCompact: false,
      estimatedTokens,
      cutIndex: 0,
      entriesToCompact: [],
      entriesToKeep: active,
    };
  }

  // Walk backward accumulating tokens until keepRecentTokens is reached
  let keptTokens = 0;
  let cutIndex = active.length;
  for (let i = active.length - 1; i >= 0; i--) {
    const t = estimateEntryTokens(active[i]!);
    if (keptTokens + t > keepRecentTokens && cutIndex < active.length) {
      break;
    }
    keptTokens += t;
    cutIndex = i;
  }

  // Adjust cutIndex backward so we never land on a tool_result (which would orphan it from its assistant call)
  while (cutIndex > 0 && active[cutIndex]?.type === "tool_result") {
    cutIndex--;
  }
  // If we landed right on an assistant message that has toolCalls, keep it with its tool_results
  // (or if cutIndex === 0, we can't compact cleanly without dropping everything)
  if (cutIndex <= 1) {
    return {
      shouldCompact: false,
      estimatedTokens,
      cutIndex: 0,
      entriesToCompact: [],
      entriesToKeep: active,
    };
  }

  return {
    shouldCompact: true,
    estimatedTokens,
    cutIndex,
    entriesToCompact: active.slice(0, cutIndex),
    entriesToKeep: active.slice(cutIndex),
  };
}

function serializeForSummary(entries: SessionLogEntry[]): string {
  return entries
    .map((e) => {
      if (e.type === "compaction") return `[PREVIOUS SUMMARY]\n${e.summary}`;
      if (e.type === "user") return `[USER]\n${e.text}`;
      if (e.type === "note") return `[NOTE]\n${e.note}`;
      if (e.type === "assistant") {
        const calls = e.toolCalls?.map((c) => `${c.name}(${JSON.stringify(c.arguments)})`).join("; ") ?? "";
        return `[ASSISTANT]\n${e.text}${calls ? `\nTools: ${calls}` : ""}`;
      }
      if (e.type === "tool_result") {
        return `[TOOL:${e.toolName}]\n${e.content.slice(0, 600)}`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Generates a structured iterative compaction summary using the active model,
 * falling back to a concise deterministic digest if no model is available.
 */
export async function summarizeEntries(
  entries: SessionLogEntry[],
  model: ModelInfo | null,
  registry: ModelRegistry | null,
  instructions?: string,
): Promise<string> {
  const transcript = serializeForSummary(entries);

  if (model && registry) {
    const prompt = [
      "Summarize the conversation history below into a concise, high-signal technical checkpoint.",
      "Preserve: goals, key decisions, file paths edited/created (including ~/.chat/ sections and TODOs), open tasks, and important tool outputs.",
      instructions ? `Additional instructions: ${instructions}` : "",
      "---",
      transcript,
    ]
      .filter(Boolean)
      .join("\n\n");

    let summary = "";
    try {
      for await (const chunk of registry.stream({
        model,
        systemPrompt: "You produce concise, lossless technical session summaries for context compaction.",
        messages: [{ role: "user", content: prompt }],
        tools: [],
        reasoning: "none",
      })) {
        if (chunk.type === "text_delta") summary += chunk.delta;
      }
      if (summary.trim().length > 0) {
        return summary.trim();
      }
    } catch {
      // Fall through to deterministic digest
    }
  }

  // Deterministic fallback digest (also useful in offline unit tests)
  const userMsgs = entries
    .filter((e): e is Extract<SessionLogEntry, { type: "user" }> => e.type === "user")
    .map((e) => `- ${e.text.slice(0, 140)}`)
    .slice(-8);
  return `Compacted ${entries.length} earlier log entries.\nKey user requests:\n${userMsgs.join("\n")}`;
}
