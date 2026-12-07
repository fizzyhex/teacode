import { useState } from "preact/hooks";
import { formatScheduleTrigger } from "../lib/format.ts";
import type { ScheduledMessage } from "../lib/protocol.ts";
import {
  canDrive,
  currentSchedule,
  isAuthorOf,
  scheduleMove,
  scheduleRemove,
  scheduleResume,
  scheduleSendNow,
  scheduleUpdate,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { ScheduleModal } from "./ScheduleModal.tsx";

export function ScheduledTray() {
  const schedule = currentSchedule.value;
  const [rescheduleItem, setRescheduleItem] = useState<ScheduledMessage | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");

  if (!schedule || (schedule.items.length === 0 && !schedule.paused)) {
    return null;
  }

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
        <span class="scheduled-title">
          Scheduled · {schedule.items.length}
        </span>
        {showPaused && !hasMixed && (
          <div class="scheduled-paused">
            <span class="paused-label">
              <Icon name="pause" class="icon-xs" />
              <span>Paused</span>
            </span>
            {canDrive.value && (
              <button
                type="button"
                class="btn btn-secondary btn-xs"
                onClick={() => void scheduleResume()}
              >
                <Icon name="play-fill" class="icon-xs" />
                <span>Resume</span>
              </button>
            )}
          </div>
        )}
      </div>

      {showPaused && hasMixed && (
        <div class="scheduled-turnend-paused">
          <span class="scheduled-turnend-label">
            After this turn{turnEndItems.length > 1 ? ` · ${turnEndItems.length}` : ""}
          </span>
          <div class="scheduled-paused">
            <span class="paused-label">
              <Icon name="pause" class="icon-xs" />
              <span>Paused</span>
            </span>
            {canDrive.value && (
              <button
                type="button"
                class="btn btn-secondary btn-xs"
                onClick={() => void scheduleResume()}
              >
                <Icon name="play-fill" class="icon-xs" />
                <span>Resume</span>
              </button>
            )}
          </div>
        </div>
      )}

      <ul class="scheduled-list" role="list">
        {schedule.items.map((item) => {
          const mine = isAuthorOf(item.author.id);
          const canTouch = canDrive.value || mine;
          const turnEndIdx =
            item.trigger.kind === "turnEnd"
              ? turnEndItems.findIndex((t) => t.id === item.id)
              : -1;
          const isEditing = editingId === item.id;

          return (
            <li
              key={item.id}
              class={item.state === "missed" ? "scheduled-item scheduled-item-missed" : "scheduled-item"}
            >
              <div class="scheduled-item-main">
                <div class="scheduled-badges">
                  <span class={item.state === "missed" ? "chip chip-amber" : "chip"}>
                    {item.state === "missed"
                      ? "Missed"
                      : formatScheduleTrigger(item.trigger, item.fireAt)}
                  </span>
                  {item.author.kind === "guest" && (
                    <span class="scheduled-author">{item.author.name}</span>
                  )}
                  {item.attachmentCount > 0 && (
                    <span class="chip">{item.attachmentCount} file</span>
                  )}
                </div>

                {isEditing ? (
                  <div class="inline-edit">
                    <input
                      type="text"
                      class="input input-sm"
                      value={editDraft}
                      onInput={(e) => setEditDraft((e.target as HTMLInputElement).value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void commitEdit(item.id);
                        } else if (e.key === "Escape") {
                          setEditingId(null);
                        }
                      }}
                    />
                    <button
                      type="button"
                      class="btn btn-primary btn-xs"
                      onClick={() => void commitEdit(item.id)}
                    >
                      Save
                    </button>
                    <button
                      type="button"
                      class="btn btn-secondary btn-xs"
                      onClick={() => setEditingId(null)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <p class="scheduled-text">{item.text}</p>
                )}
              </div>

              {canTouch && !isEditing && (
                <div class="scheduled-actions">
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
                  <button
                    type="button"
                    class="text-btn text-btn-xs"
                    onClick={() => void scheduleSendNow(item.id)}
                  >
                    Send now
                  </button>
                  <button
                    type="button"
                    class="text-btn text-btn-xs"
                    onClick={() => setRescheduleItem(item)}
                  >
                    Reschedule
                  </button>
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
