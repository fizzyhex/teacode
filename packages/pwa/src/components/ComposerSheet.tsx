import { useEffect, useState } from "preact/hooks";
import { clampReasoning, formatContextWindow, reasoningLabel, reasoningLevels, type ReasoningLevel } from "../lib/composer.ts";
import { serverNote } from "../lib/adapters.ts";
import { modelFamily } from "../lib/composer-chip.ts";
import { folderChip, shortenCwd, type FolderChip } from "../lib/format.ts";
import type { ModelInfo } from "../lib/protocol.ts";
import { approvalsInfo, approvalsLoading, loadApprovals, openApprovalsSheet, showApprovalChip } from "../state/approvals.ts";
import { activeSession, isOwner } from "../state/store.ts";
import { modelLabel } from "@teacode/protocol/mentions";
import { SessionApprovals } from "./ApprovalsSheet.tsx";
import { AdapterControl } from "./AdapterControl.tsx";
import { Icon } from "./Icon.tsx";
import { ModelSheet } from "./ModelSheet.tsx";
import { ProviderLogo } from "./ProviderLogo.tsx";
import { useEscape } from "./useDismiss.ts";

interface ComposerSheetProps {
  current: ModelInfo | null;
  /** Shown when no model row matches (an agent named only by alias). */
  name: string | null;
  currentReasoning?: ReasoningLevel;
  pilled?: readonly string[];
  /** As ModelSheet's. */
  onPick: (model: ModelInfo, reasoning: ReasoningLevel | undefined, close: boolean, multi?: boolean) => void;
  /** The composer's row shows the folder chip itself; the sheet leaves it out. */
  folderInRow?: boolean;
  onUnsetFolder: () => void;
  onClose: () => void;
}

/** The folder row's second line: where it is, and for a new session's default, when it's made. */
function folderSub(folder: FolderChip, session: { cwd?: string; pendingCwd?: string } | null): string {
  if (folder.kind === "home") return "Your home folder";
  if (folder.kind === "pending") return `${session?.pendingCwd ?? ""} · made when you send`;
  return shortenCwd(session?.cwd);
}

/**
 * The composer chip's sheet, titled by the model's family ("Claude"): the
 * model (its list one level down), reasoning, this session's approval mode
 * and the working folder, in one place.
 */
export function ComposerSheet(props: ComposerSheetProps) {
  const [page, setPage] = useState<"home" | "models">("home");
  const [moved, setMoved] = useState(false);
  const owner = showApprovalChip.value;
  useEffect(() => {
    if (owner) void loadApprovals();
  }, [owner]);

  if (page === "models") {
    return (
      <ModelSheet
        current={props.current}
        currentReasoning={props.currentReasoning}
        pilled={props.pilled}
        onPick={props.onPick}
        onClose={props.onClose}
        onBack={() => {
          setMoved(true);
          setPage("home");
        }}
      />
    );
  }
  return <ComposerSheetHome {...props} still={moved} owner={owner} onModels={() => setPage("models")} />;
}

function ComposerSheetHome({
  current,
  name,
  currentReasoning,
  onPick,
  folderInRow,
  onUnsetFolder,
  onClose,
  still,
  owner,
  onModels,
}: ComposerSheetProps & { still: boolean; owner: boolean; onModels: () => void }) {
  useEscape(true, onClose);
  const levels = current ? reasoningLevels(current) : [];
  const effort = current ? clampReasoning(current, currentReasoning) : undefined;
  const title = current ? modelFamily(current) : "Model";
  const session = activeSession.value;
  const folder = isOwner.value && session ? folderChip(session) : null;
  const toApprovals = () => {
    onClose();
    openApprovalsSheet();
  };

  return (
    <div class={still ? "modal-backdrop sheet-page" : "modal-backdrop"} onClick={onClose}>
      <div class="modal-sheet mesh-sheet composer-sheet" role="dialog" aria-label={`${title} settings`} onClick={(e) => e.stopPropagation()}>
        <div class="modal-header">
          <h2 class="modal-title composer-sheet-title">
            {current && <ProviderLogo provider={current.provider} size="sm" />}
            {title}
          </h2>
          <button type="button" class="icon-btn" onClick={onClose} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>

        <div class="mesh-sheet-body composer-sheet-body">
          <section class="composer-sheet-section" aria-label="Model">
            <button type="button" class="composer-sheet-row" onClick={onModels} aria-label={`Model: ${current ? modelLabel(current) : (name ?? "none")}. Change`}>
              <span class="composer-sheet-row-copy">
                <span class="composer-sheet-row-title">{current ? modelLabel(current) : (name ?? "Choose a model")}</span>
                {current && (
                  <span class="composer-sheet-row-sub">
                    {current.contextWindow > 0 ? `${formatContextWindow(current.contextWindow)} context · ${serverNote(current) ?? current.id}` : `@${current.agentAlias}`}
                  </span>
                )}
              </span>
              <span class="composer-sheet-row-action">
                Change
                <Icon name="caret-right" class="icon-xs" />
              </span>
            </button>

            {current && levels.length > 1 && (
              <div class="composer-sheet-effort" role="radiogroup" aria-label="Reasoning effort">
                <span class="composer-sheet-key">Reasoning</span>
                <div class="effort-options">
                  {levels.map((lvl) => {
                    const on = lvl === effort;
                    return (
                      <button
                        key={lvl}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        class={on ? `effort-chip effort-chip-${lvl} effort-chip-active` : `effort-chip effort-chip-${lvl}`}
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
          </section>

          {owner && (
            <section class="composer-sheet-section" aria-label="Approvals">
              <div class="composer-sheet-label">
                <h3 class="mesh-section-label">Approvals</h3>
                <button type="button" class="composer-sheet-more" onClick={toApprovals}>
                  All settings
                  <Icon name="caret-right" class="icon-xs" />
                </button>
              </div>
              {approvalsInfo.value || !session ? (
                <SessionApprovals info={approvalsInfo.value} onChangeReviewer={toApprovals} />
              ) : (
                <p class="mesh-empty">{approvalsLoading.value ? "Loading…" : "Approval settings aren't available."}</p>
              )}
            </section>
          )}

          {/* The folder chip moves here when the composer's row has no room for it. */}
          {folder && !folderInRow && (
            <section class="composer-sheet-section" aria-label="Working folder">
              <h3 class="mesh-section-label">Working folder</h3>
              <div class={`composer-sheet-folder folder-chip-${folder.kind}`} title={folder.title}>
                <Icon name="folder" class="icon-sm" />
                <span class="composer-sheet-row-copy">
                  <span class="composer-sheet-row-title">{folder.label}</span>
                  <span class="composer-sheet-row-sub">{folderSub(folder, session)}</span>
                </span>
                {folder.clearable && (
                  <button type="button" class="approvals-link" onClick={onUnsetFolder}>
                    Use home
                  </button>
                )}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
