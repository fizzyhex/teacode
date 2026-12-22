import { reasoningLabel, type ReasoningLevel } from "../lib/composer.ts";
import { APPROVAL_MODES, approvalModeIcon } from "../lib/approvals.ts";
import type { ModelInfo } from "../lib/protocol.ts";
import { activeApprovalMode, showApprovalChip } from "../state/approvals.ts";
import { Icon } from "./Icon.tsx";
import { ProviderLogo } from "./ProviderLogo.tsx";

/**
 * The composer's one settings chip: the approval mode's glyph, then the model
 * the next message goes to (and its reasoning, room allowing). It opens the
 * settings sheet. At rest the composer folds it to the glyph alone, so the
 * approval mode stays in sight and one tap away without raising the keyboard.
 * Non-owners can't change approvals: their glyph is the model's provider.
 */
export function ComposerChip({
  model,
  name,
  reasoning,
  showEffort = true,
  adapters,
  picked,
  onOpen,
}: {
  model: ModelInfo | null;
  name: string | null;
  reasoning: ReasoningLevel | undefined;
  /** The row has room for the reasoning after the name (it drops before the name truncates). */
  showEffort?: boolean;
  /** The adapters on in this session ("OpenUncensored 0.5"), for the chip's label. */
  adapters?: string | null;
  /** The next message goes to a model picked for it (a pill or the sheet), not the session's. */
  picked: boolean;
  onOpen: () => void;
}) {
  const owner = showApprovalChip.value;
  const mode = owner ? APPROVAL_MODES.find((m) => m.mode === activeApprovalMode.value) : undefined;
  if (!mode && !name) return null;
  const effort = reasoning && reasoning !== "none" ? reasoningLabel(reasoning) : null;
  const label = [name && `Model: ${name}${effort ? ` (${effort})` : ""}${adapters ? ` with ${adapters}` : ""}`, mode && `Approvals: ${mode.label}`].filter(Boolean).join(". ");
  return (
    <button
      type="button"
      class={`composer-chip${picked ? " composer-chip-picked" : ""}${name ? "" : " composer-chip-bare"}`}
      onClick={onOpen}
      aria-label={`${label}. Change`}
      title={label}
    >
      {mode ? (
        <Icon name={approvalModeIcon(mode.mode)} class={`composer-chip-mode approval-chip-${mode.mode}`} />
      ) : model ? (
        <ProviderLogo provider={model.provider} size="xs" class="composer-chip-mode" />
      ) : null}
      {name && (
        <span class="composer-chip-rest">
          <span class="composer-chip-name">{name}</span>
          {adapters && <span class="composer-chip-adapter" aria-hidden="true" />}
          {effort && showEffort && <span class={`composer-chip-effort effort-text-${reasoning}`}>{effort}</span>}
        </span>
      )}
    </button>
  );
}
