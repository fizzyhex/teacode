import { useState } from "preact/hooks";
import type { JSX } from "preact";
import {
  answerParts,
  askSummary,
  draftAnswered,
  draftsToAnswers,
  emptyDraft,
  hasSidePreview,
  pickOption,
  toggleOther,
  type AskDraft,
} from "../lib/asks.ts";
import type { AskInfo } from "../lib/protocol.ts";
import { answerAsk, canChat, currentAsks, dismissAsk } from "../state/store.ts";
import { Icon } from "./Icon.tsx";

/**
 * An agent's questions (`tc ask`), inline in the transcript. Pending: one
 * question at a time behind header tabs, options (radio or checkbox), "Other"
 * with a text field, optional notes, Submit and Dismiss. Single-select
 * questions with previews show the focused option's preview beside the list
 * (under it on narrow screens). Answered or dismissed: a one-line summary that
 * expands to the answers.
 */
export function AskCard({ ask }: { ask: AskInfo }) {
  return ask.status === "pending" ? <PendingAsk ask={ask} /> : <ResolvedAsk ask={ask} />;
}

/**
 * Hovering shows an option's preview only beside the list (wide screens with
 * a mouse); under the option it would move the rows out from under a tap.
 */
function hoverPreview(side: boolean): boolean {
  return side && typeof window !== "undefined" && window.matchMedia("(min-width: 640px) and (hover: hover)").matches;
}

function askTitle(ask: AskInfo): string {
  const who = ask.agent ?? "The agent";
  return ask.questions.length === 1 ? `${who} has a question` : `${who} has ${ask.questions.length} questions`;
}

function PendingAsk({ ask }: { ask: AskInfo }) {
  const [tab, setTab] = useState(0);
  const [drafts, setDrafts] = useState<Record<number, AskDraft>>({});
  const [focused, setFocused] = useState<Record<number, number>>({});
  const [busy, setBusy] = useState(false);
  const interactive = canChat.value && !busy;

  const q = ask.questions[tab]!;
  const draft = drafts[tab] ?? emptyDraft();
  const setDraft = (next: AskDraft) => setDrafts((all) => ({ ...all, [tab]: next }));
  const selectedIx = q.options.findIndex((o) => draft.selected.includes(o.label));
  const focus = focused[tab] ?? (selectedIx >= 0 ? selectedIx : 0);
  const setFocus = (i: number) => setFocused((all) => ({ ...all, [tab]: i }));
  const side = hasSidePreview(q);
  const focusedPreview = q.options[focus]?.preview;
  const last = tab === ask.questions.length - 1;
  const complete = ask.questions.every((_, i) => draftAnswered(drafts[i]));
  const firstOpen = ask.questions.findIndex((_, i) => !draftAnswered(drafts[i]));

  const choose = (i: number) => {
    if (!interactive) return;
    setFocus(i);
    if (i === q.options.length) setDraft(toggleOther(q, draft));
    else setDraft(pickOption(q, draft, q.options[i]!.label));
  };

  const submit = async () => {
    if (!complete || busy) return;
    setBusy(true);
    const { answers, notes } = draftsToAnswers(ask, drafts);
    await answerAsk(ask, answers, notes);
    setBusy(false);
  };

  const advance = () => {
    if (!last) setTab(tab + 1);
    else if (complete) void submit();
    else if (firstOpen >= 0) setTab(firstOpen);
  };

  // Desktop keyboards: arrows move, space/enter pick, number keys pick directly.
  const onKeyDown = (e: JSX.TargetedKeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT") return;
    const count = q.options.length + 1;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setFocus((focus + (e.key === "ArrowDown" ? 1 : count - 1)) % count);
    } else if (e.key === "ArrowRight" && tab < ask.questions.length - 1) {
      setTab(tab + 1);
    } else if (e.key === "ArrowLeft" && tab > 0) {
      setTab(tab - 1);
    } else if (e.key === " ") {
      e.preventDefault();
      choose(focus);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (draftAnswered(draft)) advance();
      else choose(focus);
    } else if (/^[1-9]$/.test(e.key) && Number(e.key) <= count) {
      e.preventDefault();
      choose(Number(e.key) - 1);
    }
  };

  const preview = (text: string | undefined, cls: string) => (
    <div class={`ask-preview-box ${cls}`}>
      <div class="ask-preview-head">PREVIEW</div>
      {text ? (
        <pre class="ask-preview">{text}</pre>
      ) : (
        <div class="ask-preview ask-preview-empty">No preview</div>
      )}
    </div>
  );

  return (
    <section id={`ask-${ask.id}`} class="ask-card" role="group" aria-label={askTitle(ask)} tabIndex={0} onKeyDown={onKeyDown}>
      <header class="ask-head">
        <span class="ask-icon-badge" aria-hidden="true">
          <Icon name="question" class="ask-icon icon-sm" />
        </span>
        <div class="ask-heading">
          <div class="ask-title">{askTitle(ask)}</div>
          {ask.background && <div class="ask-meta">Kept working while you decide</div>}
        </div>
      </header>

      {ask.questions.length > 1 && (
        <div class="ask-tabs" role="tablist">
          {ask.questions.map((x, i) => (
            <button
              key={x.question}
              type="button"
              role="tab"
              aria-selected={i === tab}
              class={i === tab ? "ask-tab ask-tab-active" : "ask-tab"}
              onClick={() => setTab(i)}
            >
              {draftAnswered(drafts[i]) && <Icon name="check" class="icon-xs" />}
              {x.header}
            </button>
          ))}
        </div>
      )}

      <div class="ask-question">
        {ask.questions.length === 1 && <span class="ask-chip">{q.header}</span>}
        <span>{q.question}</span>
        {q.multiSelect && <span class="ask-hint">Pick any</span>}
      </div>

      <div class={side ? "ask-body ask-body-side" : "ask-body"}>
        <div class="ask-options" role={q.multiSelect ? "group" : "radiogroup"}>
          {q.options.map((o, i) => {
            const on = draft.selected.includes(o.label);
            return (
              <div key={o.label} class="ask-option-wrap">
                <button
                  type="button"
                  role={q.multiSelect ? "checkbox" : "radio"}
                  aria-checked={on}
                  disabled={!interactive}
                  class={`ask-option${on ? " ask-option-on" : ""}${i === focus ? " ask-option-focus" : ""}`}
                  onClick={() => choose(i)}
                  onMouseEnter={() => hoverPreview(side) && setFocus(i)}
                >
                  <span class="ask-key">{i + 1}</span>
                  <span class={q.multiSelect ? "ask-mark ask-mark-check" : "ask-mark"} aria-hidden="true">
                    {on && q.multiSelect && <Icon name="check" class="icon-xs" />}
                  </span>
                  <span class="ask-option-text">
                    <span class="ask-option-label">{o.label}</span>
                    {o.description && <span class="ask-option-desc">{o.description}</span>}
                  </span>
                </button>
                {/* Narrow screens: the focused option's preview sits right under it. */}
                {o.preview && i === focus && preview(o.preview, side ? "ask-preview-inline ask-preview-narrow" : "ask-preview-inline")}
              </div>
            );
          })}
          <div class="ask-option-wrap">
            <button
              type="button"
              role={q.multiSelect ? "checkbox" : "radio"}
              aria-checked={draft.otherOn}
              disabled={!interactive}
              class={`ask-option${draft.otherOn ? " ask-option-on" : ""}${focus === q.options.length ? " ask-option-focus" : ""}`}
              onClick={() => choose(q.options.length)}
              onMouseEnter={() => hoverPreview(side) && setFocus(q.options.length)}
            >
              <span class="ask-key">{q.options.length + 1}</span>
              <span class={q.multiSelect ? "ask-mark ask-mark-check" : "ask-mark"} aria-hidden="true">
                {draft.otherOn && q.multiSelect && <Icon name="check" class="icon-xs" />}
              </span>
              <span class="ask-option-text">
                <span class="ask-option-label">Other</span>
              </span>
            </button>
            {draft.otherOn && (
              <input
                class="ask-other-input"
                type="text"
                placeholder="Your answer"
                value={draft.other}
                disabled={!interactive}
                ref={(el) => {
                  if (el && !draft.other) el.focus();
                }}
                onInput={(e) => setDraft({ ...draft, other: (e.target as HTMLInputElement).value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (draftAnswered(draft)) advance();
                  }
                }}
              />
            )}
          </div>
        </div>
        {side && preview(focusedPreview, "ask-preview-side")}
      </div>

      {draft.notesOn ? (
        <textarea
          class="ask-notes"
          rows={2}
          placeholder="Notes for the agent (optional)"
          value={draft.notes}
          disabled={!interactive}
          onInput={(e) => setDraft({ ...draft, notes: (e.target as HTMLTextAreaElement).value })}
        />
      ) : null}

      <div class="ask-actions">
        {canChat.value ? (
          <>
            <button type="button" class="btn btn-secondary btn-sm" disabled={busy} onClick={() => void dismissAsk(ask)}>
              Dismiss
            </button>
            {!draft.notesOn && (
              <button type="button" class="text-btn ask-notes-toggle" disabled={busy} onClick={() => setDraft({ ...draft, notesOn: true })}>
                Add notes
              </button>
            )}
            <span class="ask-actions-gap" />
            {last || complete ? (
              <button type="button" class="btn btn-approve btn-sm" disabled={!complete || busy} onClick={() => void submit()}>
                Submit
              </button>
            ) : (
              <button type="button" class="btn btn-approve btn-sm" disabled={!draftAnswered(draft)} onClick={advance}>
                Next
              </button>
            )}
          </>
        ) : (
          <span class="ask-meta">Waiting for an answer</span>
        )}
      </div>
    </section>
  );
}

function ResolvedAsk({ ask }: { ask: AskInfo }) {
  const [open, setOpen] = useState(false);
  const answered = ask.status === "answered";
  return (
    <section id={`ask-${ask.id}`} class={answered ? "ask-card ask-card-done" : "ask-card ask-card-done ask-card-dismissed"}>
      <button type="button" class="ask-summary" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="ask-summary-badge" aria-hidden="true">
          <Icon name={answered ? "check" : "x"} class="ask-summary-icon icon-xs" />
        </span>
        <span class="ask-summary-line">{askSummary(ask)}</span>
        <Icon name={open ? "caret-up" : "caret-down"} class="ask-summary-caret icon-xs" />
      </button>
      {open && (
        <div class="ask-detail">
          {ask.questions.map((q) => {
            const { labels, other } = answerParts(q, ask.answers?.[q.question]);
            const note = ask.notes?.[q.question];
            return (
              <div key={q.question} class="ask-detail-item">
                <div class="ask-question">
                  <span class="ask-chip">{q.header}</span>
                  <span>{q.question}</span>
                </div>
                {answered && (
                  <ul class="ask-detail-answers">
                    {labels.map((l) => (
                      <li key={l}>{l}</li>
                    ))}
                    {other !== undefined && <li>Other: “{other}”</li>}
                  </ul>
                )}
                {note && <div class="ask-detail-notes">{note}</div>}
              </div>
            );
          })}
          {ask.resolvedBy && (
            <div class="ask-meta">
              {answered ? "Answered" : "Dismissed"} by {ask.resolvedBy}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** On the composer: a compact pill while a question waits, which scrolls to it. */
export function AskPendingPill() {
  const pending = currentAsks.value.filter((a) => a.status === "pending");
  if (pending.length === 0) return null;
  const first = pending[0]!;
  const count = pending.reduce((n, a) => n + a.questions.length, 0);
  return (
    <button
      type="button"
      class="ask-pending-pill"
      onClick={() => {
        const el = document.getElementById(`ask-${first.id}`);
        el?.scrollIntoView({ behavior: "smooth", block: "center" });
        el?.focus({ preventScroll: true });
      }}
    >
      <span class="ask-pending-dot" aria-hidden="true" />
      <span>{count === 1 ? "A question is waiting" : `${count} questions waiting`}</span>
    </button>
  );
}
