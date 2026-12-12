import { useEffect, useState } from "preact/hooks";
import { tailLine, wordDiff } from "../lib/finetune.ts";
import type { FineTunePairInfo } from "../lib/protocol.ts";
import {
  exportForDpo,
  ftBusy,
  ftError,
  ftExport,
  ftFilter,
  ftList,
  loadFineTune,
  reviewPair,
  setFineTuneFilter,
  type FineTuneFilter,
} from "../state/finetune.ts";

const FILTERS: { key: FineTuneFilter; label: string }[] = [
  { key: "pending", label: "Pending" },
  { key: "accepted", label: "Accepted" },
  { key: "dropped", label: "Dropped" },
  { key: "all", label: "All" },
];

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function Diff({ from, to }: { from: string; to: string }) {
  return (
    <div class="ft-diff">
      {wordDiff(from, to).map((p, i) =>
        p.kind === "same" ? <span key={i}>{p.text}</span> : p.kind === "add" ? <ins key={i}>{p.text}</ins> : <del key={i}>{p.text}</del>,
      )}
    </div>
  );
}

function Pair({ pair }: { pair: FineTunePairInfo }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [showDiff, setShowDiff] = useState(true);
  const busy = ftBusy.value === pair.id;
  const reviewable = pair.status !== "replaced";
  return (
    <article class={`ft-pair ft-pair-${pair.status}`}>
      <header class="ft-pair-head">
        <span class={`ft-status ft-status-${pair.status}`}>{pair.status}</span>
        <span class="ft-who" title={`Discord ${pair.editor.discordId}`}>
          {pair.editor.name} <span class="ft-dim">({pair.editor.level})</span>
        </span>
        <span class="ft-dim">{pair.model}</span>
        {pair.effort && pair.effort !== "none" && <span class="ft-dim">· {pair.effort}</span>}
        {pair.context === "approximate" && (
          <span class="ft-approx" title={pair.contextNotes.join("\n")}>
            approximate context
          </span>
        )}
        <span class="ft-dim ft-when">{when(pair.createdAt)}</span>
      </header>

      <details class="ft-context">
        <summary>
          Context: the last {pair.tail.length} of {pair.promptMessages} messages
        </summary>
        {pair.contextNotes.length > 0 && (
          <ul class="ft-notes">
            {pair.contextNotes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        {pair.tail.map((m, i) => {
          const line = tailLine(m);
          return (
            <div key={i} class={`ft-msg ft-msg-${m.role}`}>
              <span class="ft-msg-who">{line.who}</span>
              <pre class="ft-msg-text">{line.text}</pre>
            </div>
          );
        })}
      </details>

      <div class="ft-columns">
        <section>
          <h3 class="ft-col-title">teapilot wrote</h3>
          <pre class="ft-text">{pair.rejected}</pre>
        </section>
        <section>
          <h3 class="ft-col-title">
            Rewrite
            <button type="button" class="lab-link" onClick={() => setShowDiff(!showDiff)}>
              {showDiff ? "plain" : "diff"}
            </button>
          </h3>
          {editing !== null ? (
            <textarea class="lab-textarea ft-edit" rows={8} value={editing} onInput={(e) => setEditing((e.target as HTMLTextAreaElement).value)} />
          ) : showDiff ? (
            <Diff from={pair.rejected} to={pair.chosen} />
          ) : (
            <pre class="ft-text">{pair.chosen}</pre>
          )}
          {pair.submitted !== undefined && editing === null && <p class="ft-dim ft-edited">Edited in review (sent: “{pair.submitted.slice(0, 120)}{pair.submitted.length > 120 ? "…" : ""}”)</p>}
        </section>
      </div>

      {reviewable && (
        <footer class="ft-actions">
          {editing !== null ? (
            <>
              <button type="button" class="mesh-btn mesh-btn-quiet" disabled={busy} onClick={() => setEditing(null)}>
                Cancel
              </button>
              <button
                type="button"
                class="mesh-btn mesh-btn-primary"
                disabled={busy || !editing.trim()}
                onClick={() => void reviewPair(pair, "keep", editing.trim()).then((ok) => ok && setEditing(null))}
              >
                Keep edited
              </button>
            </>
          ) : (
            <>
              {pair.status !== "dropped" && (
                <button type="button" class="mesh-btn mesh-btn-quiet" disabled={busy} onClick={() => void reviewPair(pair, "drop")}>
                  Drop
                </button>
              )}
              <button type="button" class="mesh-btn" disabled={busy} onClick={() => setEditing(pair.chosen)}>
                Edit…
              </button>
              {pair.status !== "accepted" && (
                <button type="button" class="mesh-btn mesh-btn-primary" disabled={busy} onClick={() => void reviewPair(pair, "keep")}>
                  Keep
                </button>
              )}
            </>
          )}
        </footer>
      )}
    </article>
  );
}

function ExportBar() {
  const list = ftList.value;
  const opts = ftExport.value;
  const set = (patch: Partial<typeof opts>) => (ftExport.value = { ...opts, ...patch });
  const accepted = opts.model ? (list?.models.find((m) => m.model === opts.model)?.accepted ?? 0) : (list?.counts.accepted ?? 0);
  return (
    <div class="lab-toolbar ft-export">
      <select class="mesh-input ft-select" value={opts.model} onChange={(e) => set({ model: (e.target as HTMLSelectElement).value })} aria-label="Model">
        <option value="">Every model</option>
        {(list?.models ?? []).map((m) => (
          <option key={m.model} value={m.model}>
            {m.model} ({m.accepted})
          </option>
        ))}
      </select>
      <label class="ft-check">
        <input type="checkbox" checked={opts.includeThinking} onChange={(e) => set({ includeThinking: (e.target as HTMLInputElement).checked })} />
        Include thinking
      </label>
      <label class="ft-check">
        <input type="checkbox" checked={opts.dropToolSteps} onChange={(e) => set({ dropToolSteps: (e.target as HTMLInputElement).checked })} />
        Drop tool steps
      </label>
      <span class="lab-toolbar-end">
        <button
          type="button"
          class="mesh-btn mesh-btn-primary"
          disabled={ftBusy.value === "export" || accepted === 0}
          onClick={() => void exportForDpo()}
          title="Accepted pairs, as TRL conversational preference rows (JSONL)"
        >
          Export for DPO ({accepted})
        </button>
      </span>
    </div>
  );
}

/** The Prose lab's Fine Tune tab: rewrites sent from Discord, reviewed and exported. */
export function FineTuneReview() {
  useEffect(() => {
    void loadFineTune();
  }, []);
  const list = ftList.value;
  const filter = ftFilter.value;
  return (
    <section class="lab-pane ft-review" aria-label="Fine Tune">
      <div class="lab-toolbar">
        {FILTERS.map((f) => (
          <button
            key={f.key}
            type="button"
            class={filter === f.key ? "lab-link lab-link-on" : "lab-link"}
            onClick={() => setFineTuneFilter(f.key)}
          >
            {f.label}
            {f.key !== "all" && list ? ` (${list.counts[f.key]})` : ""}
          </button>
        ))}
      </div>
      <ExportBar />
      {ftError.value && <p class="mesh-error-text lab-banner">{ftError.value}</p>}
      <div class="ft-list">
        {list && list.pairs.length === 0 && (
          <p class="lab-empty">
            {filter === "pending" ? "Nothing to review. On Discord, Apps → Fine Tune on one of teapilot's answers sends a better version here." : "None here."}
          </p>
        )}
        {list?.pairs.map((p) => <Pair key={p.id} pair={p} />)}
      </div>
    </section>
  );
}
