import { useLayoutEffect, useRef } from "preact/hooks";
import {
  clampReasoning,
  formatContextWindow,
  groupModelsByDevice,
  groupModelsByProvider,
  reasoningLabel,
  reasoningLevels,
  type ReasoningLevel,
} from "../lib/composer.ts";
import type { ModelInfo } from "../lib/protocol.ts";
import { providerBrandKey, providerLabel } from "../lib/providers.ts";
import { daemonIdentity, hostName, models, peers } from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { ProviderLogo } from "./ProviderLogo.tsx";
import { useEscape } from "./useDismiss.ts";

interface ModelSheetProps {
  /** What the message goes to now. */
  current: ModelInfo | null;
  currentReasoning?: ReasoningLevel;
  onPick: (model: ModelInfo, reasoning: ReasoningLevel | undefined, close: boolean) => void;
  onClose: () => void;
}

function modelSubtitle(m: ModelInfo): string {
  if (m.role === "licensing" || m.contextWindow <= 0) {
    return m.description ? `@${m.agentAlias} · ${m.description}` : `@${m.agentAlias}`;
  }
  return `@${m.agentAlias} · ${formatContextWindow(m.contextWindow)} ctx · ${m.id}`;
}

/** Pick the model and reasoning effort for the next message, grouped by device (or provider). */
export function ModelSheet({ current, currentReasoning, onPick, onClose }: ModelSheetProps) {
  useEscape(true, onClose);
  const listRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    listRef.current?.querySelector(".model-row-active")?.scrollIntoView({ block: "center" });
  }, []);

  const allModels = models.value;
  const hasRemote = allModels.some((m) => Boolean(m.device));
  const localName = daemonIdentity.value?.deviceName || hostName.value || "This device";
  const peerList = peers.value;
  const deviceGroups = hasRemote ? groupModelsByDevice(allModels, localName) : [];
  const providerGroups = hasRemote ? [] : groupModelsByProvider(allModels);
  const levels = current ? reasoningLevels(current) : [];
  const effort = current ? clampReasoning(current, currentReasoning) : undefined;

  const renderModelRow = (m: ModelInfo) => {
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
        class={selected ? "model-row model-row-active" : "model-row"}
        aria-pressed={selected}
        onClick={() => onPick(m, selected ? effort : undefined, true)}
      >
        <ProviderLogo provider={m.provider} size="sm" />
        <span class="model-row-copy">
          <span class="model-row-name">{m.displayName}</span>
          <span class="model-row-desc">{modelSubtitle(m)}</span>
        </span>
        <span class="model-row-meta">
          {m.device ? (
            isRemoteSession ? (
              <span class="mesh-pill mesh-pill-purple">runs on {m.device.name}</span>
            ) : (
              <span class="mesh-pill mesh-pill-leaf mesh-pill-icon">
                <Icon name="link" class="icon-2xs" />
                <span>{m.device.name}</span>
              </span>
            )
          ) : hasRemote ? (
            <span class="mesh-pill">{localName}</span>
          ) : null}
          {badgeLevel && (
            <span class={`effort-pill effort-pill-${badgeLevel}`}>
              {reasoningLabel(badgeLevel)}
            </span>
          )}
          {selected && <Icon name="check" class="icon-sm model-row-check" />}
        </span>
      </button>
    );
  };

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

        <div class="model-list" ref={listRef}>
          {allModels.length === 0 && <p class="model-empty">No models are available on this computer yet.</p>}
          {hasRemote
            ? deviceGroups.map((g) => {
                const rtt = g.deviceId
                  ? peerList.find((p) => p.deviceId === g.deviceId)?.rttMs
                  : undefined;
                return (
                  <div key={g.deviceId ?? "__local__"} class="model-group">
                    <div class="model-group-header">
                      <Icon name={g.isLocal ? "laptop" : "link"} class="icon-xs" />
                      <span class="model-group-title">
                        {g.isLocal
                          ? `${g.deviceName} · This device`
                          : rtt != null
                            ? `${g.deviceName} · ${Math.round(rtt)} ms`
                            : g.deviceName}
                      </span>
                    </div>
                    {g.items.map(renderModelRow)}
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
                    {g.items.map(renderModelRow)}
                  </div>
                );
              })}
        </div>
      </div>
    </div>
  );
}
