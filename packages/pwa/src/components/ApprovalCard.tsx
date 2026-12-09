import { useState } from "preact/hooks";
import type { PermissionOption, PermissionRequest } from "../lib/protocol.ts";
import { currentPermissions, respondToPermission } from "../state/store.ts";
import { Icon } from "./Icon.tsx";

function optionButtonClass(kind: PermissionOption["kind"]): string {
  switch (kind) {
    case "allow_once":
    case "allow_always":
      return "btn btn-approve btn-sm";
    case "reject_once":
    case "reject_always":
      return "btn btn-secondary btn-sm";
  }
}

function ApprovalItem({ req }: { req: PermissionRequest }) {
  const [busy, setBusy] = useState(false);

  const choose = async (optionId: string | null) => {
    setBusy(true);
    try {
      await respondToPermission(req.requestId, optionId);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="approval-card" role="region" aria-label="Approval requested">
      <div class="approval-header">
        <Icon name="shield-check" class="approval-icon" />
        <div class="approval-heading">
          <div class="approval-title">{req.title}</div>
          <div class="approval-meta">
            {req.kind ? `${req.kind} · ` : ""}
            {req.providerId}
          </div>
        </div>
      </div>

      {req.reviewReason && (
        <div class="approval-reason">
          <span class="approval-reason-key">Reviewer:</span> {req.reviewReason}
        </div>
      )}

      {req.command && <pre class="approval-code">{req.command}</pre>}
      {req.path && !req.command && <div class="approval-path">{req.path}</div>}
      {req.diff && <pre class="approval-code approval-diff">{req.diff}</pre>}

      <div class="approval-actions">
        {req.options.map((opt) => (
          <button
            key={opt.optionId}
            type="button"
            class={optionButtonClass(opt.kind)}
            disabled={busy}
            onClick={() => void choose(opt.optionId)}
          >
            {opt.name}
          </button>
        ))}
        {req.options.length === 0 && (
          <button
            type="button"
            class="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => void choose(null)}
          >
            Deny
          </button>
        )}
        {req.reviewer && <span class="approval-reviewer">{req.reviewer}</span>}
      </div>
    </div>
  );
}

export function ApprovalStack() {
  const list = currentPermissions.value;
  if (list.length === 0) return null;

  return (
    <div class="approval-stack">
      {list.map((req) => (
        <ApprovalItem key={req.requestId} req={req} />
      ))}
    </div>
  );
}
