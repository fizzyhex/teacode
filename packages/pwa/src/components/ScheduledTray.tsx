import { signal } from "@preact/signals";
import { useRef, useState } from "preact/hooks";
import { scheduledItemMenu } from "../lib/context-menus.ts";
import { formatScheduleTrigger } from "../lib/format.ts";
import type { ScheduledMessage } from "../lib/protocol.ts";
import {
  activeSession,
  canDrive,
  currentSchedule,
  isAuthorOf,
  models,
  scheduleMove,
  scheduleRemove,
  scheduleResume,
  scheduleSendNow,
  scheduleUpdate,
} from "../state/store.ts";
import { useContextMenu } from "./ContextMenu.tsx";
import { Icon } from "./Icon.tsx";
import { ScheduleModal } from "./ScheduleModal.tsx";
import { plainText } from "../lib/pills.ts";
import { PillField } from "./PillField.tsx";

/** Folded away by the user; stays that way across sessions until they open it again. */
const trayCollapsed = signal(false);

function PausedControls() {
  return (
    <div class="scheduled-paused">
      <span class="paused-label">
        <Icon name="pause" class="icon-xs" />
        <span>Paused</span>
      </span>
      {canDrive.value && (
        <button type="button" class="btn btn-secondary btn-xs" onClick={() => void scheduleResume()}>
          <Icon name="play-fill" class="icon-xs" />
          <span>Resume</span>
        </button>
      )}
    </div>
  );
}

export function ScheduledTray() {
  const schedule = currentSchedule.value;
  const [rescheduleItem, setRescheduleItem] = useState<ScheduledMessage | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");

  // A scheduled message's menu (desktop: the scheduled row's), by right-click, a held finger or the menu key.
  const listRef = useRef<HTMLUListElement | null>(null);
  useContextMenu(
    listRef,
    (origin) => {
      const row = origin.closest<HTMLElement>("[data-item-id]");
      const items = currentSchedule.value?.items ?? [];
      const item = row ? items.find((i) => i.id === row.dataset.itemId) : undefined;
      if (!item) return null;
      const mine = isAuthorOf(item.author.id);
      if (!canDrive.value && !mine) return null;
      const turnEnd = items.filter((i) => i.trigger.kind === "turnEnd");
      return {
        label: "Scheduled message",
        title: plainText(item.text, models.value, activeSession.value?.subagents),
        entries: scheduledItemMenu({
          id: item.id,
          missed: item.state === "missed",
          canEditText: mine,
          turnEndIndex: turnEnd.findIndex((t) => t.id === item.id),
          turnEndCount: turnEnd.length,
        }),
        handle: (a) => {
          if (a.type === "scheduleEditTrigger") setRescheduleItem(item);
          else if (a.type === "scheduleEditText") startEdit(item);
          else return false;
          return true;
        },
      };
    },
    { longPress: "[data-item-id]" },
  );

  if (!schedule || (schedule.items.length === 0 && !schedule.paused)) {
    return null;
  }

  const collapsed = trayCollapsed.value;
  const turnEndItems = schedule.items.filter((i) => i.trigger.kind === "turnEnd");
  const otherItems = schedule.items.filter((i) => i.trigger.kind !== "turnEnd");
  const hasMixed = turnEndItems.length > 0 && otherItems.length > 0;
  const showPaused = schedule.paused && turnEndItems.length > 0;

  const startEdit = (item: ScheduledMessage) => {
    setEditingId(item.id);
    setEditDraft(item.text);
  };

  const commitEdit = async (itemId: string) => {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    await scheduleUpdate(itemId, { text: trimmed });
    setEditingId(null);
  };

  return (
    <section class="scheduled-tray" aria-label="Scheduled messages">
      <div class="scheduled-header">
        <button
          type="button"
          class="scheduled-toggle"
          aria-expanded={!collapsed}
          onClick={() => {
            trayCollapsed.value = !collapsed;
          }}
        >
          <Icon name="clock" class="icon-sm scheduled-toggle-icon" />
          <span class="scheduled-title">Scheduled · {schedule.items.length}</span>
          <Icon name="caret-down" class="icon-xs scheduled-chevron" />
        </button>
        {showPaused && (!hasMixed || collapsed) && <PausedControls />}
      </div>

      {!collapsed && (
        <>
          {showPaused && hasMixed && (
            <div class="scheduled-turnend-paused">
              <span class="scheduled-turnend-label">
                After this turn{turnEndItems.length > 1 ? ` · ${turnEndItems.length}` : ""}
              </span>
              <PausedControls />
            </div>
          )}

          <ul ref={listRef} class="scheduled-list" role="list">
            {schedule.items.map((item) => {
              const mine = isAuthorOf(item.author.id);
              const canTouch = canDrive.value || mine;
              const turnEndIdx =
                item.trigger.kind === "turnEnd" ? turnEndItems.findIndex((t) => t.id === item.id) : -1;
              const isEditing = editingId === item.id;
              const isOpen = canTouch && (selectedId === item.id || isEditing);
              const missed = item.state === "missed";

              return (
                <li
                  key={item.id}
                  class={[
                    "scheduled-item",
                    missed ? "scheduled-item-missed" : "",
                    isOpen ? "scheduled-item-open" : "",
                  ].join(" ")}
                >
                  {isEditing ? (
                    <div class="inline-edit">
                      <PillField
                        class="input input-sm"
                        value={editDraft}
                        ariaLabel="Message"
                        onChange={setEditDraft}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void commitEdit(item.id);
                          } else if (e.key === "Escape") {
                            setEditingId(null);
                          }
                        }}
                      />
                      <button type="button" class="btn btn-primary btn-xs" onClick={() => void commitEdit(item.id)}>
                        Save
                      </button>
                      <button type="button" class="btn btn-secondary btn-xs" onClick={() => setEditingId(null)}>
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      class="scheduled-row"
                      data-item-id={item.id}
                      disabled={!canTouch}
                      aria-expanded={canTouch ? isOpen : undefined}
                      onClick={() => setSelectedId(isOpen ? null : item.id)}
                    >
                      <span class={missed ? "chip chip-amber" : "chip"}>
                        {missed ? "Missed" : formatScheduleTrigger(item.trigger, item.fireAt)}
                      </span>
                      <span class="scheduled-text">{plainText(item.text, models.value, activeSession.value?.subagents)}</span>
                      {item.attachmentCount > 0 && (
                        <span class="scheduled-files" title={`${item.attachmentCount} attached`}>
                          <Icon name="paperclip" class="icon-xs" />
                          {item.attachmentCount > 1 ? item.attachmentCount : ""}
                        </span>
                      )}
                      {item.author.kind === "guest" && <span class="scheduled-author">{item.author.name}</span>}
                    </button>
                  )}

                  {isOpen && !isEditing && (
                    <div class="scheduled-actions">
                      <button type="button" class="text-btn text-btn-xs text-btn-leaf" onClick={() => void scheduleSendNow(item.id)}>
                        Send now
                      </button>
                      <button type="button" class="text-btn text-btn-xs" onClick={() => setRescheduleItem(item)}>
                        Reschedule
                      </button>
                      <span class="scheduled-actions-spacer" />
                      {turnEndIdx > 0 && (
                        <button
                          type="button"
                          class="icon-btn icon-btn-xs"
                          title="Move up"
                          aria-label="Move up"
                          onClick={() => void scheduleMove(item.id, turnEndIdx - 1)}
                        >
                          <Icon name="caret-up" />
                        </button>
                      )}
                      {turnEndIdx !== -1 && turnEndIdx < turnEndItems.length - 1 && (
                        <button
                          type="button"
                          class="icon-btn icon-btn-xs"
                          title="Move down"
                          aria-label="Move down"
                          onClick={() => void scheduleMove(item.id, turnEndIdx + 1)}
                        >
                          <Icon name="caret-down" />
                        </button>
                      )}
                      {mine && (
                        <button
                          type="button"
                          class="icon-btn icon-btn-xs"
                          title="Edit message"
                          aria-label="Edit message"
                          onClick={() => startEdit(item)}
                        >
                          <Icon name="pencil-simple" />
                        </button>
                      )}
                      <button
                        type="button"
                        class="icon-btn icon-btn-xs icon-btn-danger"
                        title="Remove"
                        aria-label="Remove"
                        onClick={() => void scheduleRemove(item.id)}
                      >
                        <Icon name="trash" />
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}

      {rescheduleItem && (
        <ScheduleModal
          title="Reschedule message"
          confirmLabel="Update schedule"
          initialTrigger={rescheduleItem.trigger}
          onConfirm={async (trigger) => {
            await scheduleUpdate(rescheduleItem.id, { trigger });
          }}
          onClose={() => setRescheduleItem(null)}
        />
      )}
    </section>
  );
}
