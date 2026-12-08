import { useEffect, useRef, useState } from "preact/hooks";
import type { ContextCategoryKey, ContextUsage } from "../lib/protocol.ts";
import { canDrive } from "../state/store.ts";
import { compactionInProgress, contextUsage, formatTokens, ringTone, runCompaction } from "../state/context.ts";
import { useDismiss } from "./useDismiss.ts";

/** One colour per kind of context, the same order as the bar. Mirrors the desktop card. */
const CATEGORY_COLOR: Record<ContextCategoryKey, string> = {
  system: "var(--text-secondary)",
  tools: "var(--accent-blue)",
  other: "var(--text-secondary)",
  skills: "var(--accent-purple)",
  summary: "var(--accent-leaf)",
  user: "var(--accent-green)",
  assistant: "#93c5fd",
  thinking: "#f0abfc",
  toolResults: "var(--accent-amber)",
  attachments: "#fda4af",
};

const R = 9.5;
const CIRC = 2 * Math.PI * R;

/**
 * How full the context is, next to the send button. Quiet while there's room;
 * amber, then red near the auto-compact mark. Hover (or tap) for what fills
 * it, and to compact now.
 */
export function ContextRing() {
  const usage = contextUsage.value;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | null>(null);
  useDismiss(ref, open, () => setOpen(false));
  useEffect(() => () => {
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
  }, []);
  if (!usage || usage.contextWindow <= 0) return null;

  const fill = Math.min(1, usage.usedTokens / usage.contextWindow);
  const tone = ringTone(usage);
  const pct = Math.round(fill * 100);
  const hoverable = typeof window !== "undefined" && window.matchMedia?.("(hover: hover)").matches;
  const enter = () => {
    if (!hoverable) return;
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    setOpen(true);
  };
  const leave = () => {
    if (!hoverable) return;
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setOpen(false), 180);
  };

  return (
    <div class="context-ring-wrap" ref={ref} onMouseEnter={enter} onMouseLeave={leave}>
      <button
        type="button"
        class={`context-ring context-ring-${tone}`}
        aria-label={`Context ${pct}% full`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <circle class="context-ring-disc" cx="12" cy="12" r={R - 1.5} />
          <circle class="context-ring-track" cx="12" cy="12" r={R} />
          <circle
            class="context-ring-arc"
            cx="12"
            cy="12"
            r={R}
            stroke-dasharray={`${CIRC * Math.max(fill, 0.02)} ${CIRC}`}
            transform="rotate(-90 12 12)"
          />
          <text
            x="12"
            y="12.5"
            text-anchor="middle"
            dominant-baseline="central"
            class={pct >= 100 ? "context-ring-num context-ring-num-wide" : "context-ring-num"}
          >
            {pct}
          </text>
        </svg>
      </button>
      {open && <ContextCard usage={usage} />}
    </div>
  );
}

function ContextCard({ usage }: { usage: ContextUsage }) {
  const total = usage.contextWindow;
  const free = Math.max(0, total - usage.usedTokens);
  const pct = Math.round((usage.usedTokens / total) * 100);
  const tone = ringTone(usage);
  const pctOf = (n: number) => `${Math.max(0, Math.min(100, (n / total) * 100))}%`;
  const compacting = compactionInProgress.value !== null;
  const share = (n: number) => {
    const p = (n / total) * 100;
    return p >= 10 ? `${Math.round(p)}%` : p >= 0.1 ? `${p.toFixed(1)}%` : "<0.1%";
  };
  const tools = usage.topTools.filter((t) => t.tokens > 0).slice(0, 3);

  return (
    <div class="popover context-card" role="dialog" aria-label="Context usage">
      <div class="context-card-head">
        <span class="context-card-title">Context</span>
        <span class="context-card-right">
          <span class="context-card-total">
            {formatTokens(usage.usedTokens)} / {formatTokens(total)}
          </span>
          <span class={`context-card-pct context-card-pct-${tone}`}>{pct}%</span>
        </span>
      </div>

      <div class="context-bar" aria-hidden="true">
        {usage.categories.map((c) => (
          <span key={c.key} class="context-bar-seg" style={{ width: pctOf(c.tokens), background: CATEGORY_COLOR[c.key] }} />
        ))}
        {usage.autoCompactAt !== null && (
          <span class="context-bar-mark" style={{ left: pctOf(usage.autoCompactAt) }} title="Auto-compact" />
        )}
      </div>

      <ul class="context-rows">
        {usage.categories.map((c) => (
          <li key={c.key}>
            <div class="context-row">
              <span class="context-dot" style={{ background: CATEGORY_COLOR[c.key] }} />
              <span class="context-row-label">{c.label}</span>
              <span class="context-row-num">{formatTokens(c.tokens)}</span>
              <span class="context-row-pct">{share(c.tokens)}</span>
            </div>
            {c.key === "toolResults" && tools.length > 0 && (
              <div class="context-tools">
                {tools.map((t) => (
                  <span key={t.name} class="context-tool">
                    <code>{t.name}</code> {formatTokens(t.tokens)}
                  </span>
                ))}
              </div>
            )}
          </li>
        ))}
        <li>
          <div class="context-row context-row-free">
            <span class="context-dot context-dot-free" />
            <span class="context-row-label">Free</span>
            <span class="context-row-num">{formatTokens(free)}</span>
            <span class="context-row-pct">{share(free)}</span>
          </div>
        </li>
      </ul>

      <div class="context-card-foot">
        <span class="context-card-note">
          {usage.autoCompactAt !== null
            ? `${usage.vendor ? `${usage.agent ?? "The agent"} compacts` : "Compacts"} at ${formatTokens(usage.autoCompactAt)}`
            : "No auto-compact"}
          {usage.approximate ? " · approximate" : usage.source === "estimate" ? " · estimated" : ""}
        </span>
        {canDrive.value && (
          <button type="button" class="context-compact-btn" disabled={compacting} onClick={() => void runCompaction()}>
            {compacting ? "Compacting…" : "Compact now"}
          </button>
        )}
      </div>
    </div>
  );
}
