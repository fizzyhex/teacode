import {
  clampReasoning,
  reasoningLabel,
  reasoningLevels,
  usableModels,
  type ReasoningLevel,
} from "../lib/composer.ts";
import type { ModelInfo } from "../lib/protocol.ts";
import { models } from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { useLayoutEffect, useRef } from "preact/hooks";
import { useEscape } from "./useDismiss.ts";

interface ModelSheetProps {
  /** What the message goes to now. */
  current: ModelInfo | null;
  currentReasoning?: ReasoningLevel;
  onPick: (model: ModelInfo, reasoning: ReasoningLevel | undefined, close: boolean) => void;
  onClose: () => void;
}

/** Pick the agent and model for the next message, grouped by agent. */
export function ModelSheet({ current, currentReasoning, onPick, onClose }: ModelSheetProps) {
  useEscape(true, onClose);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Open on the current pick, not at the top of a long list.
  useLayoutEffect(() => {
    listRef.current?.querySelector(".model-row-active")?.scrollIntoView({ block: "center" });
  }, []);
  const list = usableModels(models.value);
  const groups: Array<{ alias: string; items: ModelInfo[] }> = [];
  for (const m of list) {
    const g = groups.find((x) => x.alias.toLowerCase() === m.agentAlias.toLowerCase());
    if (g) g.items.push(m);
    else groups.push({ alias: m.agentAlias, items: [m] });
  }
  const levels = current ? reasoningLevels(current) : [];
  const effort = current ? clampReasoning(current, currentReasoning) : undefined;

  return (
    <div class="modal-backdrop" onClick={onClose}>
      <div class="modal-sheet model-sheet" role="dialog" aria-label="Model" onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 class="modal-title">Model</h2>
          <button type="button" class="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>

        {current && levels.length > 1 && (
          <div class="effort-row" role="radiogroup" aria-label="Effort">
            <span class="effort-label">Effort</span>
            <div class="effort-options">
              {levels.map((lvl) => (
                <button
                  key={lvl}
                  type="button"
                  role="radio"
                  aria-checked={lvl === effort}
                  class={lvl === effort ? "preset-chip preset-chip-active" : "preset-chip"}
                  onClick={() => onPick(current, lvl, false)}
                >
                  {reasoningLabel(lvl)}
                </button>
              ))}
            </div>
          </div>
        )}

        <div class="model-list" ref={listRef}>
          {list.length === 0 && <p class="model-empty">No models are available on this computer yet.</p>}
          {groups.map((g) => (
            <div key={g.alias} class="model-group">
              <div class="model-group-title">{g.alias}</div>
              {g.items.map((m) => {
                const selected = current?.id === m.id && current.provider === m.provider;
                return (
                  <button
                    key={`${m.provider}:${m.id}`}
                    type="button"
                    class={selected ? "model-row model-row-active" : "model-row"}
                    aria-pressed={selected}
                    onClick={() => onPick(m, selected ? effort : undefined, true)}
                  >
                    <span class="model-row-copy">
                      <span class="model-row-name">{m.displayName}</span>
                      {m.description && <span class="model-row-desc">{m.description}</span>}
                    </span>
                    {selected && <Icon name="check" class="icon-sm model-row-check" />}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
