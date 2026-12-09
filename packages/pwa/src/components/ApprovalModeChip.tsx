import { APPROVAL_MODES, approvalModeIcon } from "../lib/approvals.ts";
import { activeApprovalMode, openApprovalsSheet, showApprovalChip } from "../state/approvals.ts";
import { Icon } from "./Icon.tsx";

/**
 * The composer's approval mode button: one glyph per mode (an open lock, a
 * shield with a star, a raised hand), no label. It shows in every mode,
 * Unrestricted included: icon-only is small enough, and it keeps the setting
 * findable. Owner only. Tapping it opens the approvals sheet.
 */
export function ApprovalModeChip() {
  if (!showApprovalChip.value) return null;
  const mode = APPROVAL_MODES.find((m) => m.mode === activeApprovalMode.value);
  if (!mode) return null;
  return (
    <button
      type="button"
      class={`icon-btn approval-chip approval-chip-${mode.mode}`}
      onClick={openApprovalsSheet}
      aria-label={`Approvals: ${mode.label}. Change`}
      title={`Approvals: ${mode.label}`}
    >
      <Icon name={approvalModeIcon(mode.mode)} />
    </button>
  );
}
