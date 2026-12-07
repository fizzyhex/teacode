import { useState } from "preact/hooks";
import type { ChatSection, CompactionInfo } from "../lib/protocol.ts";
import { formatTokens } from "../state/context.ts";
import { Icon } from "./Icon.tsx";
import { MarkdownBody } from "./MessageBody.tsx";

/** "Compacted · 142 messages · 38k → 4k tokens" (parts the agent didn't report are left out). */
export function compactionLabel(c: CompactionInfo): string {
  const parts = [c.source === "vendor" && c.agent ? `${c.agent} compacted` : "Compacted"];
  if (c.compactedCount > 0) parts.push(`${c.compactedCount} message${c.compactedCount === 1 ? "" : "s"}`);
  if (c.tokensBefore && c.tokensAfter) parts.push(`${formatTokens(c.tokensBefore)} → ${formatTokens(c.tokensAfter)} tokens`);
  else if (c.tokensBefore) parts.push(`from ${formatTokens(c.tokensBefore)} tokens`);
  return parts.join(" · ");
}

/** The transcript's divider where the context was compacted; the summary opens below it. */
export function CompactionBreak({ sessionId, compaction }: { sessionId: string; compaction: CompactionInfo }) {
  const [open, setOpen] = useState(false);
  const summary = compaction.summary.trim();
  const section = {
    id: `compaction-${compaction.id}`,
    path: "",
    displayPath: "",
    content: summary,
    pinned: false,
    createdAt: compaction.timestamp,
    updatedAt: compaction.timestamp,
  } as ChatSection;
  return (
    <div class={open ? "compaction-break compaction-break-open" : "compaction-break"}>
      <button
        type="button"
        class="compaction-rule"
        disabled={!summary}
        aria-expanded={summary ? open : undefined}
        onClick={() => summary && setOpen((o) => !o)}
        title={compaction.instructions ? `Instructions: ${compaction.instructions}` : undefined}
      >
        <span class="compaction-line" />
        <span class="compaction-label">
          <Icon name="arrows-in-simple" class="icon-xs" />
          <span>{compactionLabel(compaction)}</span>
          {summary && <Icon name="caret-down" class="icon-xs compaction-caret" />}
        </span>
        <span class="compaction-line" />
      </button>
      {open && summary && (
        <div class="compaction-summary">
          <MarkdownBody sessionId={sessionId} section={section} />
        </div>
      )}
    </div>
  );
}

/** Where a running compaction will land. */
export function CompactingBreak() {
  return (
    <div class="compaction-break compaction-break-live" role="status" aria-live="polite">
      <div class="compaction-rule">
        <span class="compaction-line" />
        <span class="compaction-label">
          <Icon name="arrows-in-simple" class="icon-xs" />
          <span class="shimmer-text">Compacting context…</span>
        </span>
        <span class="compaction-line" />
      </div>
    </div>
  );
}
