import { useRef, useState } from "preact/hooks";
import type { MediaAttachmentInput, MediaKind, ScheduleTrigger } from "../lib/protocol.ts";
import {
  canChat,
  canDrive,
  isCurrentTurnActive,
  sendChatMessage,
  showToast,
  stopCurrentTurn,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { ScheduleModal } from "./ScheduleModal.tsx";

interface PendingAttachment {
  id: string;
  name: string;
  kind: MediaKind;
  mimeType: string;
  base64: string;
  originalFilename: string;
  previewUrl?: string;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
    reader.readAsDataURL(file);
  });
}

function classifyMediaKind(mime: string): MediaKind {
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "image";
}

export function Composer() {
  const [draft, setDraft] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  if (!canChat.value) {
    return (
      <div class="composer-readonly">
        <span>View only access for this session</span>
      </div>
    );
  }

  const busy = isCurrentTurnActive.value;
  const canSend = (draft.trim().length > 0 || attachments.length > 0) && !sending;

  const toAttachmentInputs = (): MediaAttachmentInput[] =>
    attachments.map((a) => ({
      name: a.name,
      kind: a.kind,
      mimeType: a.mimeType,
      base64: a.base64,
      originalFilename: a.originalFilename,
    }));

  const clearComposer = () => {
    for (const a of attachments) {
      if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    }
    setDraft("");
    setAttachments([]);
  };

  const handleSend = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      await sendChatMessage({
        text: draft.trim(),
        attachments: toAttachmentInputs(),
      });
      clearComposer();
    } finally {
      setSending(false);
    }
  };

  const handleScheduleConfirm = async (trigger: ScheduleTrigger, modalText?: string) => {
    const text = (modalText ?? draft).trim();
    if (!text && attachments.length === 0) return;
    await sendChatMessage({
      text,
      attachments: toAttachmentInputs(),
      schedule: trigger,
    });
    clearComposer();
    showToast("Message scheduled.");
  };

  const handleFilesSelected = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length === 0) return;

    const added: PendingAttachment[] = [];
    for (const file of files) {
      if (file.size > 20 * 1024 * 1024) {
        showToast(`${file.name} is larger than 20 MB.`);
        continue;
      }
      try {
        const base64 = await fileToBase64(file);
        const kind = classifyMediaKind(file.type || "image/png");
        const count = attachments.length + added.length + 1;
        added.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          name: `${kind} #${count}`,
          kind,
          mimeType: file.type || "application/octet-stream",
          base64,
          originalFilename: file.name,
          previewUrl: kind === "image" ? URL.createObjectURL(file) : undefined,
        });
      } catch (err) {
        showToast(err instanceof Error ? err.message : "Could not attach file.");
      }
    }
    if (added.length > 0) {
      setAttachments((prev) => [...prev, ...added]);
    }
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => {
      const target = prev.find((a) => a.id === id);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((a) => a.id !== id);
    });
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      // On desktop keyboards, Enter sends; Shift+Enter inserts a newline.
      const isCoarsePointer = window.matchMedia?.("(pointer: coarse)")?.matches ?? false;
      if (!isCoarsePointer) {
        e.preventDefault();
        void handleSend();
      }
    }
  };

  return (
    <div class="composer-wrap">
      {attachments.length > 0 && (
        <div class="attachment-strip">
          {attachments.map((att) => (
            <div key={att.id} class="attachment-chip">
              {att.previewUrl ? (
                <img src={att.previewUrl} alt={att.originalFilename} class="attachment-thumb" />
              ) : (
                <Icon name="paperclip" class="icon-xs" />
              )}
              <span class="attachment-name">{att.originalFilename}</span>
              <button
                type="button"
                class="icon-btn icon-btn-xs"
                aria-label={`Remove ${att.originalFilename}`}
                onClick={() => removeAttachment(att.id)}
              >
                <Icon name="x" />
              </button>
            </div>
          ))}
        </div>
      )}

      <div class="composer-box">
        <div class="composer-plus-wrap">
          <button
            type="button"
            class="icon-btn composer-plus-btn"
            onClick={() => setMenuOpen((o) => !o)}
            aria-label="Add attachment or schedule"
            aria-expanded={menuOpen}
          >
            <Icon name="plus" />
          </button>

          {menuOpen && (
            <div class="popover composer-menu" role="menu">
              <button
                type="button"
                class="menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  fileInputRef.current?.click();
                }}
              >
                <Icon name="paperclip" class="icon-sm" />
                <span>Attach file</span>
              </button>
              <button
                type="button"
                class="menu-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  setScheduleOpen(true);
                }}
              >
                <Icon name="stack" class="icon-sm" />
                <span>Schedule message</span>
              </button>
            </div>
          )}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,audio/*,video/*"
          class="sr-only"
          onChange={handleFilesSelected}
        />

        <textarea
          ref={textareaRef}
          class="composer-input"
          rows={1}
          value={draft}
          onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
          onKeyDown={handleKeyDown}
          placeholder={busy ? "Steer the agent…" : "Message…"}
          aria-label="Message"
        />

        <div class="composer-actions">
          {busy && canDrive.value && (
            <button
              type="button"
              class="btn-circle btn-circle-stop"
              onClick={() => void stopCurrentTurn()}
              title="Stop turn"
              aria-label="Stop turn"
            >
              <Icon name="stop-fill" />
            </button>
          )}
          <button
            type="button"
            class="btn-circle btn-circle-send"
            disabled={!canSend}
            onClick={() => void handleSend()}
            title={busy ? "Send steer" : "Send message"}
            aria-label={busy ? "Send steer" : "Send message"}
          >
            <Icon name="paper-plane-right-fill" />
          </button>
        </div>
      </div>

      {scheduleOpen && (
        <ScheduleModal
          title="Schedule message"
          confirmLabel="Schedule"
          initialText={draft}
          requireText={draft.trim().length === 0}
          onConfirm={handleScheduleConfirm}
          onClose={() => setScheduleOpen(false)}
        />
      )}
    </div>
  );
}
