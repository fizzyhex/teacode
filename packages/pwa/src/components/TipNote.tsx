import { tipOutcome, tipSource } from "../lib/tips.ts";
import type { TipInfo } from "../lib/protocol.ts";
import { acceptTip, dismissTip } from "../state/tips.ts";
import { Brewing } from "./Brewing.tsx";
import { Icon } from "./Icon.tsx";

/**
 * A tip, inline in the transcript (desktop: crates/teacode-ui/src/app/tips.rs):
 * a decision left for the owner, lighter than a message. No frame or fill: a
 * small sparkle, the title, one line of why, the exact command it runs in
 * quiet mono, then the action, "Not now" and "Don't show again". Running, the
 * actions give way to "Running…"; a failure says why and offers Try again.
 * Done, it settles to one line: an agent's stays there as a trace of what was
 * decided, teacode's own fades (the daemon drops it a moment later).
 * Dismissed, it leaves nothing.
 */
export function TipNote({ tip }: { tip: TipInfo }) {
  const outcome = tipOutcome(tip);
  const source = tipSource(tip);
  const waiting = tip.state === "open";
  const failed = tip.state === "failed";

  if (tip.state === "done") {
    return (
      <div
        class={`tip-note tip-resolved${tip.source === "agent" ? "" : " tip-fleeting"}`}
        role="note"
        data-tip-id={tip.id}
      >
        <Icon name="check" class="tip-glyph tip-glyph-ok icon-xs" />
        <span class="tip-resolved-title">{tip.title}</span>
        {outcome?.detail && <span class="tip-resolved-detail">{outcome.detail}</span>}
      </div>
    );
  }

  return (
    <section class={`tip-note tip-${tip.state}`} role="note" aria-label="Tip" data-tip-id={tip.id}>
      <Icon name="sparkle" class="tip-glyph icon-xs" />
      <div class="tip-body">
        <div class="tip-title">{tip.title}</div>
        {tip.why && <div class="tip-why">{tip.why}</div>}
        {tip.action && (
          <code class="tip-command" title="What it runs">
            {tip.action.command}
          </code>
        )}

        {outcome && outcome.tone !== "ok" && (
          <div class={`tip-outcome tip-outcome-${outcome.tone}`} role="status">
            {outcome.tone === "busy" && <Brewing class="tip-brewing" />}
            <span>{outcome.text}</span>
          </div>
        )}
        {failed && outcome?.detail && <pre class="tip-output">{outcome.detail}</pre>}

        {(waiting || failed) && (
          <div class="tip-actions">
            {tip.action && (
              <button type="button" class="text-btn text-btn-xs tip-accept" onClick={() => void acceptTip(tip.id)}>
                {failed ? "Try again" : tip.action.label}
              </button>
            )}
            <button type="button" class="text-btn text-btn-xs tip-quiet" onClick={() => void dismissTip(tip.id)}>
              Not now
            </button>
            <button type="button" class="text-btn text-btn-xs tip-quiet" onClick={() => void dismissTip(tip.id, true)}>
              Don't show again
            </button>
            {source && <span class="tip-source">{source}</span>}
          </div>
        )}
      </div>
    </section>
  );
}
