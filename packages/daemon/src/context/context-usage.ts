import type { ContextCategoryKey, ContextUsage, ModelInfo } from "@teacode/protocol";
import type { SessionLogEntry } from "../storage/session-store.ts";
import type { ThinkingReplay, ToolDefinition } from "../models/types.ts";
import { activeContext, latestBoundaryIndex } from "./active-context.ts";
import { autoCompactPolicy } from "./auto-compact.ts";
import { estimateEntryTokens, resentOutputTokens, thinkingResent } from "./compaction.ts";
import { estimateTextTokens } from "./tool-output.ts";

/** What one image costs a vision model, roughly (Anthropic: ~1.6k for a 1092px square). */
const IMAGE_TOKENS = 1_600;

const tok = (chars: number) => Math.ceil(chars / 4);

export const CONTEXT_LABELS: Record<ContextCategoryKey, string> = {
  system: "System prompt",
  tools: "Tools",
  skills: "Skills, MCP & notes",
  user: "Your messages",
  assistant: "Replies",
  thinking: "Thinking",
  toolResults: "Tool results",
  attachments: "Images & files",
  summary: "Compaction summary",
  other: "Agent's own prompt & tools",
};

/**
 * Where an assistant reply says how big the context was after it: the prompt
 * the provider measured plus the part of the reply that goes back to the
 * model (its thinking only when the transport resends it).
 */
function measuredTokens(e: SessionLogEntry, vendor: boolean, resendsThinking: ThinkingReplay): { tokens: number; window?: number } | null {
  if (e.type === "compaction") return e.tokensAfter ? { tokens: e.tokensAfter } : null;
  if (e.type !== "assistant") return null;
  if (e.context && e.context.tokens > 0) return e.context;
  // Vendor agents report a whole turn's spend here, not the context's size.
  if (vendor || !e.usage || e.usage.wholeTurn) return null;
  const u = e.usage;
  const prompt = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  const tokens = prompt + resentOutputTokens(e, resendsThinking);
  return tokens > 0 ? { tokens } : null;
}

/**
 * The entries in the agent's context now. For teacode's loop: the latest
 * summary and what followed (see activeContext). For a vendor agent, which
 * keeps its own history: everything since its last compaction of any kind.
 */
function contextEntries(entries: readonly SessionLogEntry[], vendor: boolean): SessionLogEntry[] {
  if (!vendor) {
    const { summary, entries: rest } = activeContext(entries);
    return summary ? [summary, ...rest] : rest;
  }
  let from = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.type === "compaction") {
      from = i;
      break;
    }
  }
  return entries.slice(from);
}

export interface ContextSize {
  tokens: number;
  window?: number;
  source: "provider" | "estimate";
}

/**
 * The context's size now: the provider's last measurement plus an estimate
 * of what was added since, or the estimate alone when nothing was measured.
 */
export function currentContextSize(entries: readonly SessionLogEntry[], vendor = false, resendsThinking: ThinkingReplay = true): ContextSize {
  const active = contextEntries(entries, vendor);
  // Replies kept verbatim through a compaction were measured before it, at the old size.
  const boundary = vendor ? -1 : latestBoundaryIndex(entries);
  const stale = new Set(boundary >= 0 ? entries.slice(0, boundary).map((e) => e.id) : []);
  for (let i = active.length - 1; i >= 0; i--) {
    if (stale.has(active[i]!.id)) break;
    const m = measuredTokens(active[i]!, vendor, resendsThinking);
    if (!m) continue;
    const after = active.slice(i + 1).reduce((n, e) => n + estimateEntryTokens(e, resendsThinking), 0);
    return { tokens: m.tokens + after, window: m.window, source: "provider" };
  }
  return { tokens: active.reduce((n, e) => n + estimateEntryTokens(e, resendsThinking), 0), source: "estimate" };
}

/**
 * How far the provider's last measurement of teacode's own context ran over
 * the estimate of the same prompt (`fixedTokens`: the system prompt and tool
 * definitions, then the entries up to that reply): between 1 and 2, and 1
 * when nothing was measured since the last compaction. Scales the estimate
 * of what a compaction keeps, so the size it reports is not low for output
 * that tokenizes denser than characters / 4.
 */
export function measuredOverEstimate(entries: readonly SessionLogEntry[], fixedTokens: number, resendsThinking: ThinkingReplay = true): number {
  const active = contextEntries(entries, false);
  const boundary = latestBoundaryIndex(entries);
  const stale = new Set(boundary >= 0 ? entries.slice(0, boundary).map((e) => e.id) : []);
  for (let i = active.length - 1; i >= 0; i--) {
    if (stale.has(active[i]!.id)) break;
    // A provider's measurement, not a compaction's own estimate.
    if (active[i]!.type !== "assistant") continue;
    const m = measuredTokens(active[i]!, false, resendsThinking);
    if (!m) continue;
    const estimate = fixedTokens + active.slice(0, i + 1).reduce((n, e) => n + estimateEntryTokens(e, resendsThinking), 0);
    return estimate > 0 ? Math.min(2, Math.max(1, m.tokens / estimate)) : 1;
  }
  return 1;
}

/** `tc read src/a.ts` → "tc read"; `rg foo` → "rg"; other tools by name. */
function toolKey(name: string, command: unknown): string {
  if (name !== "bash" || typeof command !== "string") return name;
  const words = command.trim().split(/\s+/);
  const first = (words[0] ?? "bash").replace(/^.*[\\/]/, "");
  if ((first === "tc" || first === "teacode") && words[1]) return `tc ${words[1]}`;
  return first || "bash";
}

export interface ContextUsageInput {
  sessionId: string;
  entries: readonly SessionLogEntry[];
  model: Pick<ModelInfo, "provider" | "id" | "displayName" | "contextWindow" | "maxOutputTokens"> | null;
  /** The agent keeps its own context (Claude Code, Codex, ACP). */
  vendor: boolean;
  /** teacode's own loop: what it sends ahead of the messages. */
  systemPrompt?: string;
  tools?: ToolDefinition[];
  /** The model is served by a `/v1` endpoint teacode sizes replies for: it compacts by OpenCode's reserve rule. */
  openCodeReserve?: boolean;
  /** Which earlier thinking goes back to the model (default all); the rest fills no context. */
  resendsThinking?: ThinkingReplay;
}

/** What teacode sends as-is each turn: measured, never stretched to fit the provider's total. */
const FIXED_KEYS: readonly ContextCategoryKey[] = ["system", "tools", "skills"];

/**
 * What fills a session's context, by kind. Every figure starts as characters
 * / 4; when the provider measured the context, the conversation kinds are
 * scaled (together) so the total matches, while the system prompt, tools and
 * skills/notes keep their measured size. Vendor agents' own prompt and tools are invisible to teacode: what
 * the measurement leaves over goes to "other", and the split is approximate.
 */
export function computeContextUsage(input: ContextUsageInput): ContextUsage {
  const { entries, vendor } = input;
  const resendsThinking = input.resendsThinking ?? true;
  const active = contextEntries(entries, vendor);
  const cats = new Map<ContextCategoryKey, number>();
  const add = (k: ContextCategoryKey, n: number) => {
    if (n > 0) cats.set(k, (cats.get(k) ?? 0) + n);
  };
  const byTool = new Map<string, number>();
  const addTool = (k: string, n: number) => {
    add("toolResults", n);
    if (n > 0) byTool.set(k, (byTool.get(k) ?? 0) + n);
  };

  if (!vendor) {
    add("system", tok(input.systemPrompt?.length ?? 0));
    add("tools", tok(JSON.stringify(input.tools ?? []).length));
  }

  const callArgs = new Map<string, Record<string, unknown>>();
  for (const e of active) {
    if (e.type === "assistant") for (const c of e.toolCalls ?? []) callArgs.set(c.id, c.arguments);
  }

  for (const e of active) {
    switch (e.type) {
      case "user": {
        if (e.delivery === "unread") break;
        add("user", tok(e.text.length));
        // Skills, the MCP index and other notes ride along in the agent's text.
        if (e.agentText && e.agentText.length > e.text.length) add("skills", tok(e.agentText.length - e.text.length));
        add("attachments", (e.attachments ?? []).filter((a) => a.kind === "image").length * IMAGE_TOKENS);
        break;
      }
      case "message_state":
        if (e.change === "read") add("user", tok(e.agentText.length));
        break;
      case "note":
        add("skills", tok(e.note.length));
        break;
      case "assistant":
        add("assistant", tok(e.text.length + (e.toolCalls ? JSON.stringify(e.toolCalls).length : 0)));
        if (thinkingResent(e, resendsThinking)) add("thinking", tok(e.thinking?.length ?? 0));
        break;
      case "tool_result":
        addTool(toolKey(e.toolName, callArgs.get(e.toolCallId)?.command), estimateTextTokens(e.content));
        add("attachments", (e.media ?? []).filter((m) => m.kind === "image").length * IMAGE_TOKENS);
        break;
      case "tool_state":
        // Vendor agents' tools only show up as cards; teacode's own have tool_results.
        if (vendor && e.tool.status !== "running") {
          addTool(e.tool.tool, tok((e.tool.command?.length ?? 0) + (e.tool.diff?.length ?? 0)) + 12);
        }
        break;
      case "compaction":
        add("summary", tok(e.summary.length));
        break;
    }
  }

  const estimated = [...cats.values()].reduce((a, b) => a + b, 0);
  const measured = currentContextSize(entries, vendor, resendsThinking);
  const window = measured.window ?? input.model?.contextWindow ?? 128_000;
  let used = estimated;
  // How much each kind is stretched to match the measurement. Fixed parts are
  // text teacode sends verbatim, so their size is known; only the conversation
  // (where tokenisation, images and tool output make chars/4 rough) moves.
  const scale = { fixed: 1, conversation: 1 };
  if (measured.source === "provider") {
    used = measured.tokens;
    const fixed = FIXED_KEYS.reduce((n, k) => n + (cats.get(k) ?? 0), 0);
    const conversation = estimated - fixed;
    if (vendor && used > estimated) add("other", used - estimated);
    else if (conversation > 0 && used >= fixed) scale.conversation = (used - fixed) / conversation;
    // Nothing to absorb the difference, or the measurement is below even the fixed parts.
    else if (estimated > 0) scale.fixed = scale.conversation = used / estimated;
  }
  const scaleOf = (k: ContextCategoryKey) => (k === "other" ? 1 : FIXED_KEYS.includes(k) ? scale.fixed : scale.conversation);

  const order: ContextCategoryKey[] = [
    "system",
    "tools",
    "other",
    "skills",
    "summary",
    "user",
    "assistant",
    "thinking",
    "toolResults",
    "attachments",
  ];
  const categories = order
    .filter((k) => (cats.get(k) ?? 0) > 0)
    .map((k) => ({ key: k, label: CONTEXT_LABELS[k], tokens: Math.round((cats.get(k) ?? 0) * scaleOf(k)) }));
  const topTools = [...byTool.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([name, n]) => ({ name, tokens: Math.round(n * scale.conversation) }));

  const policy = input.model ? autoCompactPolicy(input.model, measured.window, { openCodeReserve: input.openCodeReserve }) : null;
  return {
    sessionId: input.sessionId,
    model: input.model ? `${input.model.provider}/${input.model.id}` : undefined,
    agent: input.model?.displayName,
    contextWindow: window,
    usedTokens: Math.round(used),
    autoCompactAt: policy ? Math.min(policy.threshold, window) : null,
    source: measured.source,
    approximate: vendor,
    vendor,
    categories,
    topTools,
    updatedAt: new Date().toISOString(),
  };
}
