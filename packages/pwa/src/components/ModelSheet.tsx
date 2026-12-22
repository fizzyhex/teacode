import { useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  agentGroupKey,
  clampReasoning,
  formatContextWindow,
  groupModelsByDevice,
  groupAgentRows,
  groupModelsByProvider,
  reasoningLabel,
  reasoningLevels,
  type ReasoningLevel,
} from "../lib/composer.ts";
import { serverNote } from "../lib/adapters.ts";
import type { ModelInfo } from "../lib/protocol.ts";
import { providerBrandKey, providerLabel } from "../lib/providers.ts";
import { daemonIdentity, hostName, models, peers } from "../state/store.ts";
import { AdapterControl } from "./AdapterControl.tsx";
import { Icon } from "./Icon.tsx";
import { ProviderLogo } from "./ProviderLogo.tsx";
import { useEscape } from "./useDismiss.ts";
import { keepMenuOpen } from "../lib/pills.ts";
import { modelLabel, parseModelHandle } from "@teacode/protocol/mentions";
import { pointerTypeOf } from "./composer-extras.ts";

interface ModelSheetProps {
  /** What the message goes to now. */
  current: ModelInfo | null;
  currentReasoning?: ReasoningLevel;
  /** Handles already pilled in the draft (shift-click toggles them); their rows show a check. */
  pilled?: readonly string[];
  /** `multi`: Shift+click adds the model as another pill (or takes it off); the sheet stays. */
  onPick: (model: ModelInfo, reasoning: ReasoningLevel | undefined, close: boolean, multi?: boolean) => void;
  onClose: () => void;
  /** Opened from the composer's settings sheet: a back arrow returns there (and the sheet doesn't pop in again). */
  onBack?: () => void;
}

function modelSubtitle(m: ModelInfo, inAgent = false): string {
  if (m.role === "licensing" || m.contextWindow <= 0) {
    return m.description ? `@${m.agentAlias} · ${m.description}` : `@${m.agentAlias}`;
  }
  // Under its agent row the alias is said already.
  // Stock mode / prose, when on, ride along quietly at the end.
  const tags = [m.stock && "stock", m.prose && "prose", serverNote(m)].filter(Boolean).join(" · ");
  const rest = `${formatContextWindow(m.contextWindow)} ctx · ${m.id}${tags ? ` · ${tags}` : ""}`;
  return inAgent ? rest : `@${m.agentAlias} · ${rest}`;
}

/** Pick the model and reasoning effort for the next message, grouped by device (or provider). */
export function ModelSheet({ current, currentReasoning, pilled = [], onPick, onClose, onBack }: ModelSheetProps) {
  useEscape(true, onBack ?? onClose);
  const listRef = useRef<HTMLDivElement | null>(null);
  const lastPointer = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    listRef.current?.querySelector(".model-row-active")?.scrollIntoView({ block: "center" });
  }, []);

  // Agents open in the list (one row per agent per device); the current model's starts open.
  const [openAgents, setOpenAgents] = useState<Set<string>>(() => {
    const k = current ? agentGroupKey(current) : null;
    return new Set(k ? [k] : []);
  });
  const toggleAgent = (key: string) =>
    setOpenAgents((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const allModels = models.value;
  const hasRemote = allModels.some((m) => Boolean(m.device));
  const localName = daemonIdentity.value?.deviceName || hostName.value || "This device";
  const peerList = peers.value;
  const deviceGroups = hasRemote ? groupModelsByDevice(allModels, localName) : [];
  const providerGroups = hasRemote ? [] : groupModelsByProvider(allModels);
  const levels = current ? reasoningLevels(current) : [];
  const effort = current ? clampReasoning(current, currentReasoning) : undefined;

  const renderModelRow = (m: ModelInfo, child = false) => {
    const selected = current?.id === m.id && current.provider === m.provider;
    const badgeLevel = m.supportsReasoning
      ? selected && effort
        ? effort
        : m.defaultReasoning
      : null;
    const isRemoteSession = m.runsOn === "remote-session";
    return (
      <button
        key={`${m.provider}:${m.id}`}
        type="button"
        class={`model-row${selected ? " model-row-active" : ""}${child ? " model-row-child" : ""}`}
        aria-pressed={selected}
        onPointerDown={(e) => {
          lastPointer.current = pointerTypeOf(e);
        }}
        onClick={(e) => {
          if (keepMenuOpen(e.shiftKey, pointerTypeOf(e) ?? lastPointer.current)) onPick(m, undefined, false, true);
          else onPick(m, selected ? effort : undefined, true);
        }}
      >
        <ProviderLogo provider={m.provider} size="sm" />
        <span class="model-row-copy">
          <span class="model-row-name">
            {modelLabel(m)}
            {m.nickname?.trim() && <span class="model-row-realname">{m.displayName}</span>}
          </span>
          <span class="model-row-desc">{modelSubtitle(m, child)}</span>
        </span>
        <span class="model-row-meta">
          {m.device && isRemoteSession && !child && (
            <span class="mesh-pill mesh-pill-purple">runs on {m.device.name}</span>
          )}
          {badgeLevel && (
            <span class={`effort-pill effort-pill-${badgeLevel}`}>
              {reasoningLabel(badgeLevel)}
            </span>
          )}
          {(selected || pilled.some((h) => parseModelHandle(h)?.provider === m.provider && parseModelHandle(h)?.model === m.id)) && (
            <Icon name="check" class="icon-sm model-row-check" />
          )}
        </span>
      </button>
    );
  };

  /** A device's (or provider's) models with each agent folded into one row. */
  const renderItems = (items: ModelInfo[]) =>
    groupAgentRows(items, (m) => m, (key) => openAgents.has(key)).map((r) => {
      if (r.kind === "item") return renderModelRow(r.item, r.child);
      const g = r.group;
      const first = g.models[0]!;
      const holdsCurrent = g.models.some((m) => current?.id === m.id && current.provider === m.provider);
      return (
        <button
          key={`agent-${g.key}`}
          type="button"
          class={holdsCurrent && !g.expanded ? "model-row model-agent-row model-row-active" : "model-row model-agent-row"}
          aria-expanded={g.expanded}
          onClick={() => toggleAgent(g.key)}
        >
          <ProviderLogo provider={first.provider} size="sm" />
          <span class="model-row-copy">
            <span class="model-row-name">{g.label}</span>
            <span class="model-row-desc">{`@${g.alias} · ${g.models.length} models`}</span>
          </span>
          <span class="model-row-meta">
            {first.runsOn === "remote-session" && first.device && (
              <span class="mesh-pill mesh-pill-purple">runs on {first.device.name}</span>
            )}
            <Icon name={g.expanded ? "caret-down" : "caret-right"} class="icon-xs model-agent-caret" />
          </span>
        </button>
      );
    });

  return (
    <div class={onBack ? "modal-backdrop sheet-page" : "modal-backdrop"} onClick={onClose}>
      <div class="modal-sheet model-sheet" role="dialog" aria-label="Model" onClick={(e) => e.stopPropagation()}>
        <div class={onBack ? "modal-header modal-header-back" : "modal-header"}>
          {onBack && (
            <button type="button" class="icon-btn" onClick={onBack} aria-label="Back">
              <Icon name="arrow-left" />
            </button>
          )}
          <h2 class="modal-title">Model</h2>
          <button type="button" class="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>

        {current && levels.length > 1 && (
          <div class="effort-row" role="radiogroup" aria-label="Reasoning effort">
            <span class="effort-label">Reasoning</span>
            <div class="effort-options">
              {levels.map((lvl) => {
                const active = lvl === effort;
                return (
                  <button
                    key={lvl}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    class={active ? `effort-chip effort-chip-${lvl} effort-chip-active` : `effort-chip effort-chip-${lvl}`}
                    onClick={() => onPick(current, lvl, false)}
                  >
                    {reasoningLabel(lvl)}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <AdapterControl model={current} />

        <div class="model-list" ref={listRef}>
          {allModels.length === 0 && <p class="model-empty">No models are available on this computer yet.</p>}
          {hasRemote
            ? deviceGroups.map((g) => {
                const rtt = g.deviceId
                  ? peerList.find((p) => p.deviceId === g.deviceId)?.rttMs
                  : undefined;
                return (
                  <div key={g.deviceId ?? "__local__"} class="model-group">
                    <div class="model-group-header model-group-device">
                      <Icon name={g.isLocal ? "laptop" : "link"} class="icon-xs" />
                      <span class="model-group-title">
                        {g.isLocal
                          ? `${g.deviceName} · This device`
                          : rtt != null
                            ? `${g.deviceName} · ${Math.round(rtt)} ms`
                            : g.deviceName}
                      </span>
                    </div>
                    {renderItems(g.items)}
                  </div>
                );
              })
            : providerGroups.map((g) => {
                const brand = providerBrandKey(g.provider);
                return (
                  <div key={g.provider} class="model-group" data-provider-brand={brand}>
                    <div class="model-group-header">
                      <ProviderLogo provider={g.provider} size="xs" />
                      <span class="model-group-title">{providerLabel(g.provider)}</span>
                    </div>
                    {renderItems(g.items)}
                  </div>
                );
              })}
        </div>
      </div>
    </div>
  );
}
