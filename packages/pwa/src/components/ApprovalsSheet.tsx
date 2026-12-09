import { Fragment } from "preact";
import { useRef, useState } from "preact/hooks";
import type { ApprovalAgentInfo, ApprovalMode, ApprovalsInfo, ClassifierCutoff, ModelInfo, ReviewerConfig } from "../lib/protocol.ts";
import { APPROVAL_MODES, approvalModeIcon, approvalModeLabel, cutoffModelLabel, isClaudeModel, reviewerChoice, reviewerFromChoice } from "../lib/approvals.ts";
import {
  activeApprovalMode,
  approvalsInfo,
  approvalsLoading,
  approvalsSheetOpen,
  closeApprovalsSheet,
  configureApprovals,
  defaultApprovalMode,
  makeSessionModeDefault,
  setApprovalMode,
} from "../state/approvals.ts";
import { activeSession, models } from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { useEscape } from "./useDismiss.ts";

/** Models a reviewer can run on: real rows teacode calls itself (not vendor agents or placeholders). */
function reviewerModels(list: readonly ModelInfo[]): ModelInfo[] {
  return list.filter(
    (m) =>
      !m.placeholder &&
      !m.role &&
      m.transport !== "claude-code" &&
      m.transport !== "codex-app-server" &&
      m.transport !== "acp" &&
      m.transport !== "agy-acp" &&
      m.transport !== "remote",
  );
}

/**
 * "Ends 15 Jan 2027", muted, where Claude Code's classifier runs on a
 * non-Claude model; a tap (or hover) gives the technical note.
 */
function CutoffTag({ cutoff }: { cutoff: ClassifierCutoff | undefined }) {
  const [open, setOpen] = useState(false);
  if (!cutoff || !cutoff.inUse || cutoff.ended) return null;
  return (
    <>
      <button type="button" class="approvals-cutoff" title={cutoff.note} aria-expanded={open} onClick={() => setOpen(!open)}>
        Ends {cutoff.label}
      </button>
      {open && (
        <div class="approvals-note approvals-model-note" role="note">
          {cutoff.note}
        </div>
      )}
    </>
  );
}

function ReviewerSelect({
  value,
  inherit,
  own,
  modelOff,
  cutoff,
  label,
  onChange,
  onModelOff,
}: {
  value: string;
  /** Offer "Same as default" (agents). */
  inherit?: boolean;
  /** Offer "Agent's own": a string for its name, true for the global row. */
  own?: string | boolean;
  /** Models are greyed out (the agent's own reviewer takes none): picking one calls onModelOff instead. */
  modelOff?: boolean;
  /** Claude Code's classifier: non-Claude models say when they end, and are greyed once they have. */
  cutoff?: ClassifierCutoff;
  label: string;
  onChange: (choice: string) => void;
  onModelOff?: () => void;
}) {
  const list = reviewerModels(models.value);
  return (
    <select
      class="input approvals-select"
      aria-label={label}
      value={value}
      onChange={(e) => {
        const el = e.target as HTMLSelectElement;
        const picked = el.value.startsWith("model:") ? el.value.slice("model:".length).split("/") : null;
        const cutoffOff = Boolean(cutoff?.ended) && picked !== null && !isClaudeModel({ provider: picked[0] ?? "", id: picked.slice(1).join("/") });
        if ((modelOff || cutoffOff) && picked) {
          // A disabled option can't be tapped at all, so it stays pickable and explains itself instead.
          el.value = value;
          onModelOff?.();
          return;
        }
        onChange(el.value);
      }}
    >
      {inherit && <option value="">Same as default</option>}
      {own && <option value="own">{typeof own === "string" ? `Agent's own (${own})` : "Agent's own"}</option>}
      <option value="teacode">teacode reviewer · session model</option>
      {list.map((m) => {
        const off = modelOff || (cutoff?.ended && !isClaudeModel(m));
        const name = m.nickname || m.displayName;
        const choice = `model:${m.provider}/${m.id}`;
        // The closed select shows the chosen model's bare name (the row says when it ends); the list says it per model.
        const chosen = choice === value && !off;
        return (
          <option
            key={`${m.provider}/${m.id}`}
            value={choice}
            class={off ? "approvals-option-off" : undefined}
            aria-disabled={off ? "true" : undefined}
          >
            {modelOff ? `${name} · not available` : chosen ? name : cutoffModelLabel(name, m, cutoff)}
          </option>
        );
      })}
    </select>
  );
}

function ModeSelect({ value, inherit, label, onChange }: { value: ApprovalMode | ""; inherit?: boolean; label: string; onChange: (mode: ApprovalMode | null) => void }) {
  return (
    <select
      class="input approvals-select"
      aria-label={label}
      value={value}
      onChange={(e) => {
        const v = (e.target as HTMLSelectElement).value;
        onChange(v ? (v as ApprovalMode) : null);
      }}
    >
      {inherit && <option value="">Same as default</option>}
      {APPROVAL_MODES.map((m) => (
        <option key={m.mode} value={m.mode}>
          {m.label}
        </option>
      ))}
    </select>
  );
}

function AgentRow({ agent, mode, reviewer, rules }: { agent: ApprovalAgentInfo; mode?: ApprovalMode; reviewer?: ReviewerConfig; rules?: ReviewerConfig["rules"] }) {
  const [showModelNote, setShowModelNote] = useState(false);
  return (
    <div class="approvals-row approvals-row-agent">
      <div class="mesh-row-copy">
        <div class="mesh-row-title">{agent.label}</div>
        <div class="approvals-row-sub">{agent.ownReviewer ?? "No own reviewer: uses teacode's reviewer"}</div>
        <CutoffTag cutoff={agent.classifierCutoff} />
        {agent.note && <div class="approvals-note approvals-agent-note">{agent.note}</div>}
        {showModelNote && (agent.modelNote ?? agent.classifierCutoff?.note) && (
          <div class="approvals-note approvals-model-note" role="note">
            {agent.modelNote ?? agent.classifierCutoff?.note}
          </div>
        )}
      </div>
      <div class="approvals-row-controls">
        <ModeSelect value={mode ?? ""} inherit label={`${agent.label}: mode`} onChange={(m) => void setApprovalMode(m, { agentId: agent.id })} />
        <ReviewerSelect
          value={reviewerChoice(reviewer)}
          inherit
          own={agent.ownReviewer}
          modelOff={Boolean(agent.modelNote)}
          cutoff={agent.classifierCutoff}
          onModelOff={() => setShowModelNote(true)}
          label={`${agent.label}: reviewer`}
          onChange={(c) => void configureApprovals({ agentId: agent.id, reviewer: reviewerFromChoice(c, Boolean(agent.ownReviewer), rules) })}
        />
      </div>
    </div>
  );
}

/**
 * This session's three modes, its reviewer and "Make default": the top of the
 * approvals sheet, and the approvals part of the composer's settings sheet.
 * Before a session exists the modes set the default instead.
 */
export function SessionApprovals({ info, onChangeReviewer }: { info: ApprovalsInfo | null; onChangeReviewer: () => void }) {
  const session = info?.session;
  const sessionId = activeSession.value?.id;
  const current = session?.effectiveMode ?? (sessionId ? activeApprovalMode.value : defaultApprovalMode.value);
  const pick = (mode: ApprovalMode) => void (sessionId ? setApprovalMode(mode, { sessionId }) : setApprovalMode(mode));
  return (
    <section class="mesh-section" aria-label="This session">
      <div class="approvals-modes" role="radiogroup" aria-label={sessionId ? "Approval mode for this session" : "Default approval mode"}>
        {APPROVAL_MODES.map((m) => {
          const on = current === m.mode;
          return (
            <Fragment key={m.mode}>
              <button
                type="button"
                role="radio"
                aria-checked={on}
                class={on ? "approvals-mode approvals-mode-on" : "approvals-mode"}
                onClick={() => pick(m.mode)}
              >
                <Icon name={approvalModeIcon(m.mode)} class={`icon-sm approval-chip-${m.mode}`} />
                <span class="approvals-mode-copy">
                  <span class="approvals-mode-label">{m.label}</span>
                  <span class="approvals-mode-blurb">{m.blurb}</span>
                </span>
                {on && <Icon name="check" class="icon-sm approvals-mode-check" />}
              </button>
              {/* Who reviews belongs to Auto review: under it, while it's the mode. */}
              {m.mode === "auto" && on && session && (
                <div class="approvals-reviewer">
                  <div class="approvals-reviewer-row">
                    <span class="approvals-reviewer-key">Reviewer</span>
                    <span class="approvals-reviewer-value">{session.reviewerLabel}</span>
                    <button type="button" class="approvals-link" onClick={onChangeReviewer}>
                      Change
                    </button>
                  </div>
                  <CutoffTag cutoff={session.classifierCutoff} />
                  {session.reviewerNote && (
                    <div class="approvals-note" title={session.classifierCutoff?.ended ? session.classifierCutoff.note : undefined}>
                      {session.reviewerNote}
                    </div>
                  )}
                </div>
              )}
            </Fragment>
          );
        })}
      </div>
      {session && info && (
        <div class="approvals-foot">
          <span class="approvals-foot-key" title={session.mode ? undefined : `Your default: ${approvalModeLabel(info.config.mode)}`}>
            {session.mode ? "Only this session" : "Same as your default"}
          </span>
          {session.mode && (
            <button type="button" class="approvals-link" onClick={() => void makeSessionModeDefault(session.mode!)}>
              Make default
            </button>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * `/approvals` and the composer's mode chip: this session's mode (a session
 * override), then the owner's approval settings (the PWA's Settings ->
 * Approvals): the default mode, who reviews per agent, the rules and the
 * processes reviewers are told teacode depends on.
 */
export function ApprovalsSheet() {
  const open = approvalsSheetOpen.value;
  useEscape(open, closeApprovalsSheet);
  const [newEntry, setNewEntry] = useState("");
  const settingsRef = useRef<HTMLElement>(null);
  if (!open) return null;

  const info = approvalsInfo.value;
  const session = info?.session;
  const sessionId = activeSession.value?.id;
  const config = info?.config;

  const addEntry = () => {
    const v = newEntry.trim();
    if (!v || !config) return;
    if (!config.protectedProcesses.includes(v)) void configureApprovals({ protectedProcesses: [...config.protectedProcesses, v] });
    setNewEntry("");
  };

  return (
    <div class="modal-backdrop" onClick={closeApprovalsSheet}>
      <div class="modal-sheet mesh-sheet approvals-sheet" role="dialog" aria-label="Approvals" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 class="modal-title">Approvals</h2>
          <button type="button" class="icon-btn" onClick={closeApprovalsSheet} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>

        <div class="mesh-sheet-body">
          {!info ? (
            <p class="mesh-empty">{approvalsLoading.value ? "Loading…" : "Approval settings aren't available."}</p>
          ) : (
            <>
              {session && sessionId && (
                <SessionApprovals
                  info={info}
                  onChangeReviewer={() => settingsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                />
              )}

              {config && (
                <section ref={settingsRef} class="mesh-section" aria-label="Approval settings">
                  <h3 class="mesh-section-label">Settings</h3>
                  <div class="mesh-card approvals-settings">
                    <div class="approvals-row">
                      <div class="mesh-row-copy">
                        <div class="mesh-row-title">Default mode</div>
                        <div class="approvals-row-sub">New sessions start in this mode.</div>
                      </div>
                      <ModeSelect value={config.mode} label="Default mode" onChange={(m) => m && void setApprovalMode(m)} />
                    </div>
                    <div class="approvals-row">
                      <div class="mesh-row-copy">
                        <div class="mesh-row-title">Reviewer</div>
                        <div class="approvals-row-sub">Who decides in Auto review.</div>
                      </div>
                      <ReviewerSelect
                        value={reviewerChoice(config.reviewer)}
                        own
                        label="Reviewer"
                        onChange={(c) => {
                          const r = reviewerFromChoice(c, c === "own" || c.startsWith("model:"), config.reviewer.rules);
                          if (r) void configureApprovals({ reviewer: r });
                        }}
                      />
                    </div>
                    {info.agents.map((a) => (
                      <AgentRow key={a.id} agent={a} mode={config.agentModes[a.id]} reviewer={config.agentReviewers[a.id]} rules={config.reviewer.rules} />
                    ))}
                    <div class="approvals-row">
                      <div class="mesh-row-copy">
                        <div class="mesh-row-title">Rules</div>
                        <div class="approvals-row-sub">teacode's compact rules, or Claude Code's auto-mode rules.</div>
                      </div>
                      <select
                        class="input approvals-select"
                        aria-label="Rules"
                        value={config.reviewer.rules ?? "teacode"}
                        onChange={(e) =>
                          void configureApprovals({ reviewer: { ...config.reviewer, rules: (e.target as HTMLSelectElement).value as "teacode" | "claude-code" } })
                        }
                      >
                        <option value="teacode">teacode</option>
                        <option value="claude-code">Claude Code</option>
                      </select>
                    </div>
                    <div class="approvals-row approvals-row-stack">
                      <div class="mesh-row-copy">
                        <div class="mesh-row-title">Protected processes</div>
                        <div class="approvals-row-sub">
                          Reviewers are told teacode depends on these: its daemon and model servers (Strata, Ollama, llama-server), plus any you add.
                        </div>
                      </div>
                      {config.protectedProcesses.length > 0 && (
                        <div class="approvals-protected">
                          {config.protectedProcesses.map((p) => (
                            <span key={p} class="approvals-protected-item">
                              <span class="mesh-mono">{p}</span>
                              <button
                                type="button"
                                class="folder-chip-clear"
                                aria-label={`Remove ${p}`}
                                onClick={() => void configureApprovals({ protectedProcesses: config.protectedProcesses.filter((x) => x !== p) })}
                              >
                                <Icon name="x" class="icon-2xs" />
                              </button>
                            </span>
                          ))}
                        </div>
                      )}
                      <div class="approvals-add">
                        <input
                          type="text"
                          class="mesh-input"
                          placeholder="A PID or process name"
                          value={newEntry}
                          onInput={(e) => setNewEntry((e.target as HTMLInputElement).value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") addEntry();
                          }}
                        />
                        <button type="button" class="mesh-btn mesh-btn-quiet" onClick={addEntry} disabled={!newEntry.trim()}>
                          Add
                        </button>
                      </div>
                    </div>
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
