import { tipOutcome, tipSource } from "../lib/tips.ts";
import { acceptTip, dismissTip, shownTip } from "../state/tips.ts";
import { Icon } from "./Icon.tsx";

/**
 * A tip: a decision left for the owner (teacode's own, or an agent's
 * `tc tip`), one at a time over the composer. Title, one line of why, the
 * exact command the action runs, the action, "Not now" and "Don't show again".
 * Once accepted it shows the outcome in place: a success for a moment, a
 * failure until closed.
 */
export function TipCard() {
  const tip = shownTip.value;
  if (!tip) return null;
  const outcome = tipOutcome(tip);
  const source = tipSource(tip);
  const waiting = tip.state === "open";
  const failed = tip.state === "failed";
  const running = tip.state === "running";

  return (
    <section key={tip.id} class={`tip-card tip-${tip.state}`} role="region" aria-label="Tip" data-tip-id={tip.id}>
      <div class="tip-head">
        <Icon name="sparkle" class="tip-icon icon-sm" />
        <div class="tip-text">
          <div class="tip-title">{tip.title}</div>
          {tip.why && <div class="tip-why">{tip.why}</div>}
        </div>
        {!running && (
          <button
            type="button"
            class="icon-btn tip-close"
            aria-label={waiting ? "Not now" : "Close"}
            title={waiting ? "Not now" : "Close"}
            onClick={() => void dismissTip(tip.id)}
          >
            <Icon name="x" class="icon-sm" />
          </button>
        )}
      </div>

      {tip.action && (waiting || failed) && (
        <pre class="tip-command" title="What it runs">
          {tip.action.command}
        </pre>
      )}

      {outcome && (
        <div class={`tip-outcome tip-outcome-${outcome.tone}`} role="status">
          {outcome.tone === "ok" && <Icon name="check" class="icon-xs" />}
          {outcome.tone === "fail" && <Icon name="warning" class="icon-xs" />}
          {outcome.tone === "busy" && <span class="pulse-dot" aria-hidden="true" />}
          <span>{outcome.text}</span>
          {outcome.detail && outcome.tone === "ok" && <span class="tip-outcome-detail">{outcome.detail}</span>}
        </div>
      )}
      {outcome?.tone === "fail" && outcome.detail && <pre class="tip-output">{outcome.detail}</pre>}

      {(waiting || failed) && (
        <div class="tip-actions">
          {tip.action && (
            <button type="button" class="btn btn-sm tip-accept" onClick={() => void acceptTip(tip.id)}>
              {failed ? "Try again" : tip.action.label}
            </button>
          )}
          <button type="button" class="text-btn" onClick={() => void dismissTip(tip.id)}>
            Not now
          </button>
          <button type="button" class="text-btn" onClick={() => void dismissTip(tip.id, true)}>
            Don't show again
          </button>
          {source && <span class="tip-source">{source}</span>}
        </div>
      )}
    </section>
  );
}
