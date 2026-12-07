import type {
  ModelInfo,
  PermissionRequest,
  SessionAgentKind,
  SessionAgentSummary,
  SessionSummary,
} from "./protocol.ts";
import { providerBrandKey, providerLabel } from "./providers.ts";

/** Maximum agent/terminal icons shown in the stack before collapsing into `+N`. */
export const MAX_VISIBLE_AGENTS = 3;

export type StatusIndicatorKind = "approval" | "error" | "unread" | "scheduled" | "shared";

export interface SessionAgentSlot {
  key: string;
  kind: SessionAgentKind;
  provider?: string;
  brand: string;
  label: string;
  working: boolean;
}

export interface StatusIndicator {
  kind: StatusIndicatorKind;
  label: string;
  count?: number;
  /** The user has looked at the session since this appeared (an error they've seen). */
  acknowledged?: boolean;
}

/**
 * Indicators that need the user keep their colour on a quiet row; the purely
 * informational ones (scheduled, shared) go greyscale there, and so does an
 * error once the user has opened the session since it happened. An approval
 * keeps its colour until it's answered.
 */
export function indicatorKeepsColour(kind: StatusIndicatorKind, acknowledged = false): boolean {
  if (kind === "error") return !acknowledged;
  return kind === "approval" || kind === "unread";
}

export interface SessionStatusView {
  /** Visible icon slots (up to MAX_VISIBLE_AGENTS), ordered main -> working subagents -> terminals -> idle. */
  visibleAgents: SessionAgentSlot[];
  /** Number of additional agents/terminals hidden behind `+N`. */
  overflowCount: number;
  /** All agents/terminals in the session (for tooltip / detail). */
  allAgents: SessionAgentSlot[];
  /** Contextual indicators in priority order (approval > error > unread > scheduled > shared). */
  indicators: StatusIndicator[];
  /** True when any agent or terminal in the session is actively working. */
  anyWorking: boolean;
  /** Something in the session is working (main agent, subagent or terminal). */
  isActive: boolean;
  /**
   * The row should render "out of focus": nothing is working and it is not the selected
   * session. Quiet rows grey out their tiles and informational indicators.
   */
  quiet: boolean;
  /** Concise human-readable detail for tooltip / long-press. */
  tooltip: string;
}

export interface DeriveSessionStatusOptions {
  models?: readonly ModelInfo[];
  permissions?: readonly PermissionRequest[];
  unread?: boolean;
  isSelected?: boolean;
  /** The session was opened at or after its last update, so its error has been seen. */
  acknowledged?: boolean;
}

/** Infer a provider key from a Mention when the daemon did not supply `summary.agents`. */
function inferProviderFromMention(
  mention: { agent: string; provider?: string; model?: string },
  models?: readonly ModelInfo[],
): { provider?: string; label: string } {
  if (mention.model && models && models.length > 0) {
    const slash = mention.model.indexOf("/");
    const provHint = mention.provider ?? (slash > 0 ? mention.model.slice(0, slash) : undefined);
    const idHint = slash > 0 ? mention.model.slice(slash + 1) : mention.model;
    const found = models.find(
      (m) =>
        (provHint ? m.provider === provHint && (m.id === idHint || m.id === mention.model) : false) ||
        m.id === mention.model ||
        m.id === idHint,
    );
    if (found) return { provider: found.provider, label: found.displayName };
  }
  if (mention.provider) {
    return { provider: mention.provider, label: mention.agent || providerLabel(mention.provider) };
  }
  if (mention.model && mention.model.includes("/")) {
    const [prov, id] = mention.model.split("/", 2);
    return { provider: prov, label: mention.agent || id || providerLabel(prov) };
  }
  const lower = mention.agent.trim().toLowerCase();
  if (models && models.length > 0) {
    const byAlias = models.find((m) => m.agentAlias.toLowerCase() === lower);
    if (byAlias) return { provider: byAlias.provider, label: byAlias.displayName };
  }
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet") || lower.includes("haiku")) {
    return { provider: "anthropic", label: mention.agent };
  }
  if (lower.includes("gemini")) return { provider: "gemini", label: mention.agent };
  if (lower.includes("codex")) return { provider: "codex", label: mention.agent };
  if (lower.includes("gpt") || lower.includes("openai")) return { provider: "openai", label: mention.agent };
  return { label: mention.agent || "Agent" };
}

function normalizeAgents(
  summary: SessionSummary,
  models?: readonly ModelInfo[],
): SessionAgentSlot[] {
  let raw: SessionAgentSummary[];
  if (summary.agents && summary.agents.length > 0) {
    raw = summary.agents;
  } else {
    raw = [];
    if (summary.activeAgents.length > 0) {
      const inferred = inferProviderFromMention(summary.activeAgents[0]!, models);
      raw.push({
        kind: "main",
        provider: inferred.provider,
        label: inferred.label,
        working: Boolean(summary.activeTurn),
      });
    } else if (summary.activeTurn) {
      raw.push({ kind: "main", label: "Agent", working: true });
    }
    for (let i = 0; i < summary.runningSubagents; i++) {
      raw.push({
        id: `sub-${i}`,
        kind: "subagent",
        label: "Subagent",
        working: true,
      });
    }
  }

  // Sort: main first, then working subagents, then working terminals, then idle items.
  const rank = (a: SessionAgentSummary): number => {
    if (a.kind === "main") return a.working ? 0 : 1;
    if (a.kind === "subagent") return a.working ? 2 : 4;
    return a.working ? 3 : 5;
  };

  const sorted = [...raw].sort((a, b) => rank(a) - rank(b));

  return sorted.map((a, idx) => ({
    key: a.id ?? `${a.kind}-${idx}-${a.provider ?? a.label}`,
    kind: a.kind,
    provider: a.provider,
    brand: a.kind === "terminal" ? "terminal" : a.provider ? providerBrandKey(a.provider) : "default",
    label: a.label || (a.kind === "terminal" ? "Terminal" : a.provider ? providerLabel(a.provider) : "Agent"),
    working: a.working,
  }));
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * Plain sentences joined by " • ": who is working, running terminals, then the
 * indicators in priority order; "Idle" when nothing applies.
 */
function buildTooltip(
  agents: readonly SessionAgentSlot[],
  indicators: readonly StatusIndicator[],
): string {
  const parts: string[] = [];

  const mainWorking = agents.some((a) => a.kind === "main" && a.working);
  const mainName = agents.find((a) => a.kind === "main")?.label;
  const subs = agents.filter((a) => a.kind === "subagent" && a.working).length;
  const terms = agents.filter((a) => a.kind === "terminal" && a.working).length;

  if (mainWorking && subs > 0) {
    parts.push(`${mainName} & ${plural(subs, "subagent", "subagents")} are working`);
  } else if (mainWorking) {
    parts.push(`${mainName} is working`);
  } else if (subs > 0) {
    parts.push(`${plural(subs, "subagent", "subagents")} ${subs === 1 ? "is" : "are"} working`);
  }

  if (terms > 0) parts.push(`${plural(terms, "terminal", "terminals")} running`);

  for (const ind of indicators) parts.push(ind.label);

  return parts.length > 0 ? parts.join(" • ") : "Idle";
}

/**
 * Derives the compact session-list status cluster (stacked provider/terminal icons,
 * corner throbber flags, contextual indicators, and tooltip text) from a SessionSummary.
 */
export function deriveSessionStatus(
  summary: SessionSummary,
  opts: DeriveSessionStatusOptions = {},
): SessionStatusView {
  const allAgents = normalizeAgents(summary, opts.models);
  const visibleAgents = allAgents.slice(0, MAX_VISIBLE_AGENTS);
  const overflowCount = Math.max(0, allAgents.length - MAX_VISIBLE_AGENTS);

  const clientApprovals = opts.permissions
    ? opts.permissions.filter((p) => p.sessionId === summary.id).length
    : 0;
  const approvalCount = Math.max(summary.pendingApprovals ?? 0, clientApprovals);

  const indicators: StatusIndicator[] = [];

  if (approvalCount > 0) {
    indicators.push({
      kind: "approval",
      label: "Needs your approval",
      count: approvalCount,
    });
  } else if ((summary.pendingAsks ?? 0) > 0) {
    // An agent's question waits on the user like an approval does.
    indicators.push({ kind: "approval", label: "Has a question for you", count: summary.pendingAsks });
  }

  if (summary.hasError) {
    indicators.push({
      kind: "error",
      label: "Last turn failed",
      acknowledged: Boolean(opts.acknowledged),
    });
  }

  if (opts.unread && !opts.isSelected) {
    indicators.push({
      kind: "unread",
      label: "New replies",
    });
  }

  const scheduled = summary.scheduledCount ?? 0;
  if (scheduled > 0) {
    indicators.push({
      kind: "scheduled",
      label: `${plural(scheduled, "message", "messages")} scheduled`,
      count: scheduled,
    });
  }

  if (summary.shared) {
    indicators.push({
      kind: "shared",
      label: "Shared with guests",
    });
  }

  const anyWorking = allAgents.some((a) => a.working);
  const tooltip = buildTooltip(allAgents, indicators);

  return {
    visibleAgents,
    overflowCount,
    allAgents,
    indicators,
    anyWorking,
    isActive: anyWorking,
    quiet: !anyWorking && !opts.isSelected,
    tooltip,
  };
}
