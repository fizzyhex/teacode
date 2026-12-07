import type { SessionAgentSlot, SessionStatusView, StatusIndicator } from "../lib/session-status.ts";
import { Icon } from "./Icon.tsx";
import { ProviderLogo } from "./ProviderLogo.tsx";

export function TerminalSprite({ running, class: className }: { running: boolean; class?: string }) {
  const stateCls = running ? "terminal-sprite-running" : "terminal-sprite-idle";
  const extra = className ? ` ${className}` : "";
  const frames = running ? 8 : 2;
  const sheet = running ? "/terminal/running-sheet.svg" : "/terminal/idle-sheet.svg";
  // Stacked frame layers that only crossfade (opacity); see "Animated terminal spritesheet" in styles.css.
  return (
    <span class={`terminal-sprite ${stateCls}${extra}`} aria-hidden="true">
      {Array.from({ length: frames }, (_, i) => (
        <span
          key={i}
          class="terminal-sprite-frame"
          style={{
            backgroundImage: `url(${sheet})`,
            backgroundSize: `${frames * 100}% 100%`,
            backgroundPosition: `${(i * 100) / (frames - 1)}% 0`,
            animationDelay: running ? `${(i * 1.2 - 9.6).toFixed(1)}s` : undefined,
          }}
        />
      ))}
    </span>
  );
}

function AgentTile({ slot, index }: { slot: SessionAgentSlot; index: number }) {
  const isTerminal = slot.kind === "terminal";
  const tileCls = isTerminal
    ? slot.working
      ? "agent-tile agent-tile-terminal agent-tile-working"
      : "agent-tile agent-tile-terminal"
    : slot.working
      ? "agent-tile agent-tile-working"
      : "agent-tile";

  return (
    <span
      class={`${tileCls} agent-tile-z${index}`}
      data-provider-brand={slot.brand}
      aria-hidden="true"
    >
      {isTerminal ? (
        <TerminalSprite running={slot.working} class="agent-tile-term-sprite" />
      ) : slot.provider ? (
        <ProviderLogo provider={slot.provider} size="xs" class="agent-tile-logo" />
      ) : (
        <span class="agent-tile-fallback">
          {(slot.label.charAt(0) || "?").toUpperCase()}
        </span>
      )}
      {/* Terminals show "running" through their animated sprite, so only agents get a throbber. */}
      {slot.working && !isTerminal && (
        <span class="agent-throbber" aria-hidden="true">
          <span class="agent-throbber-ring" />
        </span>
      )}
    </span>
  );
}

function IndicatorGlyph({ ind }: { ind: StatusIndicator }) {
  switch (ind.kind) {
    case "approval":
      return (
        <span class="status-ind status-ind-approval" title={ind.label} aria-hidden="true">
          <Icon name="shield-check" class="status-ind-icon" />
        </span>
      );
    case "error":
      return (
        <span
          class={ind.acknowledged ? "status-ind status-ind-error status-ind-ack" : "status-ind status-ind-error"}
          title={ind.label}
          aria-hidden="true"
        >
          <Icon name="warning" class="status-ind-icon" />
        </span>
      );
    case "unread":
      return <span class="status-ind status-ind-unread" title={ind.label} aria-hidden="true" />;
    case "scheduled":
      return (
        <span class="status-ind status-ind-scheduled" title={ind.label} aria-hidden="true">
          <Icon name="clock" class="status-ind-icon" />
        </span>
      );
    case "shared":
      return (
        <span class="status-ind status-ind-shared" title={ind.label} aria-hidden="true">
          <Icon name="broadcast" class="status-ind-icon" />
        </span>
      );
  }
}

interface SessionStatusClusterProps {
  status: SessionStatusView;
}

/**
 * Compact session-list status cluster: contextual indicators (only when relevant)
 * beside a tight overlapping stack of provider/terminal icons with corner throbbers
 * on working agents. Rows with nothing working (and not selected) render "quiet":
 * greyscale, backgroundless tiles; see `.session-status-quiet` in styles.css.
 */
export function SessionStatusCluster({ status }: SessionStatusClusterProps) {
  const hasIcons = status.visibleAgents.length > 0;
  const hasIndicators = status.indicators.length > 0;
  if (!hasIcons && !hasIndicators) return null;

  return (
    <span
      class={status.quiet ? "session-status-cluster session-status-quiet" : "session-status-cluster"}
      title={status.tooltip || undefined}
      role="status"
      aria-label={status.tooltip || undefined}
    >
      {hasIndicators && (
        <span class="status-ind-group">
          {status.indicators.map((ind) => (
            <IndicatorGlyph key={ind.kind} ind={ind} />
          ))}
        </span>
      )}
      {hasIcons && (
        <span class="agent-stack">
          {status.visibleAgents.map((slot, idx) => (
            <AgentTile key={slot.key} slot={slot} index={idx} />
          ))}
          {status.overflowCount > 0 && (
            <span class="agent-stack-more" aria-hidden="true">
              +{status.overflowCount}
            </span>
          )}
        </span>
      )}
    </span>
  );
}
