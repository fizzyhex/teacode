import type { AdapterScales, ModelInfo } from "@teacode/protocol";
import type { SessionLogEntry } from "../storage/session-store.ts";
import type { ModelRegistry } from "../models/registry.ts";
import type { ThinkingReplay } from "../models/types.ts";
import { summaryPromptChars } from "../models/reply-sizing.ts";
import { activeContext } from "./active-context.ts";
import { stripHarnessNotes } from "./system-prompt.ts";
import { estimateTextTokens, limitsForTokens, type OutputLimits } from "./tool-output.ts";

export interface CompactionOptions {
  /** Tokens reserved for the upcoming completion + safety buffer (default 16,384); ignored when `threshold` is set. */
  reserveTokens?: number;
  /** Compact once the context reaches this many tokens (see auto-compact.ts). */
  threshold?: number;
  /** The context's size as the provider last measured it, preferred over the estimate. */
  currentTokens?: number;
  /** Recent tokens kept verbatim after the cut point (default 20,000) */
  keepRecentTokens?: number;
  /** Optional custom instructions for the summary */
  instructions?: string;
  /** Which earlier thinking the model's transport sends back (see `ModelRegistry.resendsThinking`); default all. */
  resendsThinking?: ThinkingReplay;
  /**
   * A tool result kept verbatim that would cost more than this many tokens is
   * shortened to about this many (its head and tail, see `CompactionPlan.trimmed`).
   * Default: half of `keepRecentTokens`.
   */
  maxKeptResultTokens?: number;
}

export interface CompactionPlan {
  shouldCompact: boolean;
  /** The context's size: the provider's figure when given, else the estimate. */
  estimatedTokens: number;
  threshold: number;
  cutIndex: number;
  entriesToCompact: SessionLogEntry[];
  entriesToKeep: SessionLogEntry[];
  /**
   * Kept tool results to shorten, by entry id: one huge result (c17193b2: 10k
   * lines of `0\r\n`, ~20k tokens on a 32k window) can't be folded when it
   * is the newest exchange, and kept whole it leaves the context as full as
   * before. The call and its result both stay, so pairing holds.
   */
  trimmed: Record<string, OutputLimits>;
}

type AssistantEntry = Extract<SessionLogEntry, { type: "assistant" }>;

/** Characters of a reply that go back to the model as written: its text and tool calls. */
function visibleChars(entry: AssistantEntry): number {
  return entry.text.length + (entry.toolCalls ? JSON.stringify(entry.toolCalls).length : 0);
}

/**
 * Of a reply's measured output, the reasoning tokens: what the provider
 * reported, else the output split by characters between the thinking and
 * what the reply wrote (text and tool calls). 0 when nothing was measured.
 */
export function reasoningTokensOf(entry: AssistantEntry): number {
  const output = entry.usage?.outputTokens ?? 0;
  if (output <= 0) return 0;
  const reported = entry.usage?.reasoningTokens;
  if (reported && reported > 0) return Math.min(reported, output);
  const thinking = entry.thinking?.length ?? 0;
  if (thinking === 0) return 0;
  return Math.round((output * thinking) / (thinking + visibleChars(entry)));
}

/** The reply's thinking came with a provider signature (or as redacted_thinking). */
export function hasSignedThinking(entry: AssistantEntry): boolean {
  return Boolean(entry.thinkingBlocks?.some((b) => b.signature.length > 0));
}

/**
 * Whether a reply's thinking is in the next prompt: all thinking where the
 * transport resends it, only signed thinking where it must be signed
 * (Anthropic, Claude on Bedrock: unsigned thinking is dropped), else none.
 */
export function thinkingResent(entry: AssistantEntry, replay: ThinkingReplay = true): boolean {
  return replay === true || (replay === "signed" && hasSignedThinking(entry));
}

/** Characters of a reply's thinking as it goes back: the text, and redacted blocks' encrypted data. */
function thinkingChars(entry: AssistantEntry): number {
  const redacted = entry.thinkingBlocks?.reduce((n, b) => n + (b.redacted ? b.signature.length : 0), 0) ?? 0;
  return (entry.thinking?.length ?? 0) + redacted;
}

/**
 * How many of a reply's output tokens are in the next prompt: all of them when
 * its thinking is resent (`thinkingResent`), else all but the reasoning.
 * Anthropic's signed thinking goes back; OpenAI Responses and `/v1` chat
 * completions drop thinking (see `replaysThinking`).
 */
export function resentOutputTokens(entry: AssistantEntry, replay: ThinkingReplay = true): number {
  const output = entry.usage?.outputTokens ?? 0;
  return thinkingResent(entry, replay) ? output : output - reasoningTokensOf(entry);
}

/**
 * The tokens `entry` adds to the prompt, by characters / 4; tool output by
 * `estimateTextTokens`, which counts short dense lines (digits, CRLF) higher.
 * A reply's thinking counts only when it goes back (`thinkingResent`).
 */
export function estimateEntryTokens(entry: SessionLogEntry, replay: ThinkingReplay = true): number {
  let chars = 0;
  if (entry.type === "user") chars = entry.delivery === "unread" ? 0 : (entry.agentText ?? entry.text).length;
  else if (entry.type === "message_state" && entry.change === "read") chars = entry.agentText.length;
  else if (entry.type === "note") chars = entry.note.length;
  else if (entry.type === "assistant") {
    chars = visibleChars(entry) + (thinkingResent(entry, replay) ? thinkingChars(entry) : 0);
  } else if (entry.type === "tool_result") return estimateTextTokens(entry.content) + 12;
  else if (entry.type === "compaction") {
    // A clear (or a vendor compaction teacode has no summary for) adds nothing.
    if (!entry.summary.trim()) return 0;
    chars = entry.summary.length;
  } else return 0;
  return Math.ceil(chars / 4) + 12;
}

/** The entries in the model's context now: the latest summary, then what it didn't fold in. */
export function activeEntries(entries: readonly SessionLogEntry[]): SessionLogEntry[] {
  const { summary, entries: rest } = activeContext(entries);
  const active = rest.filter((e) => estimateEntryTokens(e) > 0);
  return summary ? [summary, ...active] : active;
}

/**
 * pi-core style compaction planner:
 * - Only inspects what is in context (since the last compaction).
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

  const thinking = opts.resendsThinking ?? true;
  const maxKept = Math.max(500, opts.maxKeptResultTokens ?? Math.floor(keepRecentTokens / 2));
  const active = activeEntries(entries);
  const estimate = active.reduce((sum, e) => sum + estimateEntryTokens(e, thinking), 0);
  const estimatedTokens = opts.currentTokens ?? estimate;
  const threshold = opts.threshold ?? Math.max(4_000, contextWindow - reserveTokens);
  const noPlan = (): CompactionPlan => ({
    shouldCompact: false,
    estimatedTokens,
    threshold,
    cutIndex: 0,
    entriesToCompact: [],
    entriesToKeep: active,
    trimmed: {},
  });

  if (estimatedTokens < threshold || active.length < 4) return noPlan();

  // Walk backward accumulating tokens until keepRecentTokens is reached
  // (in the provider's units when it gave a figure). A tool result over
  // `maxKept` counts as shortened to it.
  const scale = estimate > 0 && estimatedTokens > 0 ? estimatedTokens / estimate : 1;
  const oversized = new Set<string>();
  let keptTokens = 0;
  let cutIndex = active.length;
  for (let i = active.length - 1; i >= 0; i--) {
    const e = active[i]!;
    let t = estimateEntryTokens(e, thinking) * scale;
    if (e.type === "tool_result" && t > maxKept) {
      oversized.add(e.id);
      t = maxKept;
    }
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
  const kept = active.slice(cutIndex);
  // About `maxKept` tokens of each (`limitsForTokens`).
  const trimmed: Record<string, OutputLimits> = {};
  for (const e of kept) if (oversized.has(e.id)) trimmed[e.id] = limitsForTokens(maxKept / scale);
  const hasTrims = Object.keys(trimmed).length > 0;
  // Nothing worth folding in front of the cut: only shorten what is kept, if anything (the summary stays).
  if (cutIndex <= 1) {
    if (!hasTrims) return noPlan();
    const lead = active[0]!.type === "compaction" ? 1 : 0;
    return {
      shouldCompact: true,
      estimatedTokens,
      threshold,
      cutIndex: lead,
      entriesToCompact: active.slice(0, lead),
      entriesToKeep: active.slice(lead),
      trimmed,
    };
  }

  return {
    shouldCompact: true,
    estimatedTokens,
    threshold,
    cutIndex,
    entriesToCompact: active.slice(0, cutIndex),
    entriesToKeep: kept,
    trimmed,
  };
}

/**
 * The conversation as the summarizer reads it. teacode's own notes about how
 * it works (response-file tips, CLI help, nudges: `stripHarnessNotes`) are
 * left out wherever they ride: a summary would carry them into the next
 * window as if they were part of the task.
 */
export function serializeForSummary(entries: SessionLogEntry[]): string {
  return entries
    .map((e) => {
      if (e.type === "compaction") return `[PREVIOUS SUMMARY]\n${e.summary}`;
      if (e.type === "user") return `[USER]\n${e.text}`;
      if (e.type === "message_state" && e.change === "read") return `[USER]\n${stripHarnessNotes(e.agentText)}`;
      if (e.type === "note") {
        const note = stripHarnessNotes(e.note);
        return note ? `[NOTE]\n${note}` : "";
      }
      if (e.type === "assistant") {
        const calls = e.toolCalls?.map((c) => `${c.name}(${JSON.stringify(c.arguments)})`).join("; ") ?? "";
        return `[ASSISTANT]\n${e.text}${calls ? `\nTools: ${calls}` : ""}`;
      }
      if (e.type === "tool_result") {
        return `[TOOL:${e.toolName}]\n${stripHarnessNotes(e.content).slice(0, 600)}`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

const LEFT_OUT = "\n\n[… part of the conversation left out to fit the context window …]\n\n";

/** `transcript` cut to `maxChars`: its first third and last two thirds, the middle left out. */
export function fitTranscript(transcript: string, maxChars: number): string {
  if (transcript.length <= maxChars) return transcript;
  const keep = Math.max(0, maxChars - LEFT_OUT.length);
  const start = Math.floor(keep / 3);
  return `${transcript.slice(0, start)}${LEFT_OUT}${transcript.slice(transcript.length - (keep - start))}`;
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
  adapters?: AdapterScales,
): Promise<string> {
  if (model && registry) {
    const systemPrompt = "You produce concise, lossless technical session summaries for context compaction.";
    const head = [
      "Summarize the conversation history below into a concise, high-signal technical checkpoint.",
      "Preserve: goals, key decisions, file paths edited/created (including ~/.chat/ sections and TODOs), open tasks, and important tool outputs.",
      "Write it as Markdown with short headings and bullet lists.",
      instructions ? `Additional instructions: ${instructions}` : "",
      "---",
    ]
      .filter(Boolean)
      .join("\n\n");
    // On a small window the folded conversation alone can outgrow it: keep its start
    // (the previous summary, the goals) and its end, so the summary request still fits.
    const room = summaryPromptChars(model.contextWindow, model.maxOutputTokens) - systemPrompt.length - head.length - 2;
    const prompt = `${head}\n\n${fitTranscript(serializeForSummary(entries), room)}`;

    let summary = "";
    try {
      for await (const chunk of registry.stream({
        model,
        systemPrompt,
        messages: [{ role: "user", content: prompt }],
        tools: [],
        reasoning: "none",
        // The session's own model, as the session runs it.
        ...(adapters ? { adapters } : {}),
        wake: true,
      })) {
        if (chunk.type === "text_delta") summary += chunk.delta;
        // A vendor agent's next message: kept apart, not glued on.
        else if (chunk.type === "text_break" && summary.trim()) summary += "\n\n";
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
  return `Compacted ${entries.length} earlier log entries.\n\nKey user requests:\n${userMsgs.join("\n")}`;
}
