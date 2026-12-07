import { useState } from "preact/hooks";
import type { ScheduleTrigger } from "../lib/protocol.ts";
import { activeSession, models } from "../state/store.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { useEscape } from "./useDismiss.ts";

type TriggerKind = ScheduleTrigger["kind"];

interface ScheduleModalProps {
  title: string;
  confirmLabel: string;
  initialTrigger?: ScheduleTrigger;
  initialText?: string;
  requireText?: boolean;
  onConfirm: (trigger: ScheduleTrigger, text?: string) => void | Promise<void>;
  onClose: () => void;
}

const TRIGGERS: Array<{ kind: TriggerKind; icon: IconName; title: string; hint: string }> = [
  { kind: "turnEnd", icon: "arrow-bend-down-right", title: "After this turn", hint: "Waits in order until the agent finishes" },
  { kind: "delay", icon: "timer", title: "After a delay", hint: "Sends after the minutes or hours you set" },
  { kind: "at", icon: "calendar-blank", title: "At a time", hint: "Sends at a date and time you pick" },
  { kind: "usageReset", icon: "battery-charging", title: "When usage resets", hint: "Sends once the agent's usage limit resets" },
];

function defaultDateTimeLocal(): string {
  const d = new Date(Date.now() + 60 * 60 * 1000);
  d.setSeconds(0, 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ScheduleModal({
  title,
  confirmLabel,
  initialTrigger,
  initialText,
  requireText = false,
  onConfirm,
  onClose,
}: ScheduleModalProps) {
  const [kind, setKind] = useState<TriggerKind>(initialTrigger?.kind ?? "turnEnd");
  const [delayMinutes, setDelayMinutes] = useState<number>(
    initialTrigger?.kind === "delay" ? initialTrigger.minutes : 15,
  );
  const [atLocal, setAtLocal] = useState<string>(() => {
    if (initialTrigger?.kind === "at") {
      const parsed = new Date(initialTrigger.at);
      if (!Number.isNaN(parsed.getTime())) {
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())}T${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
      }
    }
    return defaultDateTimeLocal();
  });
  const [agent, setAgent] = useState<string>(
    initialTrigger?.kind === "usageReset" ? initialTrigger.agent ?? "" : "",
  );
  const [text, setText] = useState<string>(initialText ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEscape(true, onClose);

  const agentAliases = Array.from(
    new Set([
      ...(activeSession.value?.activeAgents.map((m) => m.agent) ?? []),
      ...models.value.map((m) => m.agentAlias),
    ]),
  ).filter(Boolean);

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    setError(null);

    if (requireText && !text.trim()) {
      setError("Write a message to schedule.");
      return;
    }

    let trigger: ScheduleTrigger;
    if (kind === "turnEnd") {
      trigger = { kind: "turnEnd" };
    } else if (kind === "delay") {
      const mins = Math.round(delayMinutes);
      if (!Number.isFinite(mins) || mins < 1 || mins > 60 * 24 * 30) {
        setError("Enter a delay between 1 minute and 30 days.");
        return;
      }
      trigger = { kind: "delay", minutes: mins };
    } else if (kind === "at") {
      const date = new Date(atLocal);
      if (Number.isNaN(date.getTime()) || date.getTime() <= Date.now()) {
        setError("Choose a date and time in the future.");
        return;
      }
      trigger = { kind: "at", at: date.toISOString() };
    } else {
      trigger = agent ? { kind: "usageReset", agent } : { kind: "usageReset" };
    }

    setBusy(true);
    try {
      await onConfirm(trigger, requireText ? text.trim() : undefined);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not schedule message.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-sheet" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 class="modal-title">{title}</h2>
          <button type="button" class="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>

        <form class="modal-body" onSubmit={handleSubmit}>
          {requireText && (
            <label class="field">
              <span class="field-label">Message</span>
              <textarea
                class="textarea"
                rows={3}
                value={text}
                onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
                placeholder="What should be sent?"
                required
              />
            </label>
          )}

          <div class="trigger-block">
            <div class="trigger-options" role="radiogroup" aria-label="When to send">
              {TRIGGERS.map((t) => (
                <button
                  key={t.kind}
                  type="button"
                  role="radio"
                  aria-checked={kind === t.kind}
                  class={kind === t.kind ? "trigger-opt trigger-opt-active" : "trigger-opt"}
                  onClick={() => setKind(t.kind)}
                >
                  <Icon name={t.icon} class="trigger-opt-icon icon-sm" />
                  <span class="trigger-opt-title">{t.title}</span>
                </button>
              ))}
            </div>
            <p class="trigger-hint">{TRIGGERS.find((t) => t.kind === kind)?.hint}</p>
          </div>

          {kind === "delay" && (
            <div class="trigger-detail">
              <div class="preset-row">
                {[5, 15, 30, 60, 120].map((m) => (
                  <button
                    key={m}
                    type="button"
                    class={delayMinutes === m ? "preset-chip preset-chip-active" : "preset-chip"}
                    onClick={() => setDelayMinutes(m)}
                  >
                    {m < 60 ? `${m}m` : `${m / 60}h`}
                  </button>
                ))}
              </div>
              <label class="field">
                <span class="field-label">Minutes</span>
                <input
                  type="number"
                  class="input"
                  min={1}
                  max={43200}
                  value={delayMinutes}
                  onInput={(e) => setDelayMinutes(Number((e.target as HTMLInputElement).value))}
                />
              </label>
            </div>
          )}

          {kind === "at" && (
            <div class="trigger-detail">
              <label class="field">
                <span class="field-label">Date and time</span>
                <input
                  type="datetime-local"
                  class="input"
                  value={atLocal}
                  onInput={(e) => setAtLocal((e.target as HTMLInputElement).value)}
                  required
                />
              </label>
            </div>
          )}

          {kind === "usageReset" && (
            <div class="trigger-detail">
              <label class="field">
                <span class="field-label">Agent</span>
                <select
                  class="input"
                  value={agent}
                  onChange={(e) => setAgent((e.target as HTMLSelectElement).value)}
                >
                  <option value="">Active agent</option>
                  {agentAliases.map((alias) => (
                    <option key={alias} value={alias}>
                      {alias}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {error && (
            <div class="alert alert-red" role="alert">
              <Icon name="warning" />
              <span>{error}</span>
            </div>
          )}

          <div class="modal-actions">
            <button type="submit" class="btn btn-primary" disabled={busy}>
              {busy ? "Saving…" : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
