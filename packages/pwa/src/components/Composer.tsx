import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  activeMacroQuery,
  activeMentionQuery,
  clampReasoning,
  fileLabel,
  insertToken,
  mentionFor,
  mentionsFromText,
  mentionTokens,
  modelForMention,
  presentFiles,
  reasoningLabel,
  searchModels,
  uniqueAliases,
  usableModels,
  type ActiveQuery,
  type MentionOverrides,
  type ReasoningLevel,
} from "../lib/composer.ts";
import type {
  FileRef,
  FileSearchHit,
  MacroInfo,
  MediaAttachmentInput,
  MediaKind,
  Mention,
  ModelInfo,
  ScheduleTrigger,
} from "../lib/protocol.ts";
import {
  activeSession,
  canChat,
  canDrive,
  isCurrentTurnActive,
  isOwner,
  macros,
  models,
  searchSessionFiles,
  sendChatMessage,
  sessionAgent,
  setSkillEnabled,
  showToast,
  stopCurrentTurn,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { ModelSheet } from "./ModelSheet.tsx";
import { ScheduleModal } from "./ScheduleModal.tsx";
import { useDismiss } from "./useDismiss.ts";

interface PendingAttachment {
  id: string;
  name: string;
  kind: MediaKind;
  mimeType: string;
  base64: string;
  originalFilename: string;
  previewUrl?: string;
}

type PickerRow =
  | { kind: "agent"; model: ModelInfo }
  | { kind: "file"; hit: FileSearchHit }
  | { kind: "macro"; macro: MacroInfo };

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

function macroMatches(list: MacroInfo[], query: string): MacroInfo[] {
  const q = query.trim().toLowerCase();
  if (!q) return list;
  return list.filter(
    (m) =>
      m.name.toLowerCase().includes(q) ||
      m.aliases.some((a) => a.toLowerCase().includes(q)) ||
      m.description.toLowerCase().includes(q),
  );
}

/** One model per agent for an empty `@`, every match once something is typed. */
function agentMatches(all: ModelInfo[], query: string): ModelInfo[] {
  if (query.trim()) return searchModels(all, query).slice(0, 8);
  const seen = new Set<string>();
  return usableModels(all).filter((m) => {
    const k = m.agentAlias.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

const isCoarsePointer = () => window.matchMedia?.("(pointer: coarse)")?.matches ?? false;

export function Composer() {
  const [draft, setDraft] = useState("");
  const [cursor, setCursor] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [sending, setSending] = useState(false);
  // Who the message goes to: per-`@alias` picks, or one pick from the model chip.
  const [overrides, setOverrides] = useState<MentionOverrides>({});
  const [choice, setChoice] = useState<Mention | null>(null);
  const [fileRefs, setFileRefs] = useState<FileRef[]>([]);
  const [fileHits, setFileHits] = useState<FileSearchHit[]>([]);
  const [highlighted, setHighlighted] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const plusRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const pendingCaret = useRef<number | null>(null);
  const searchSeq = useRef(0);

  const allModels = models.value;
  const sessionCwd = activeSession.value?.cwd;

  // What the caret is in the middle of typing: `@…` or `$…`.
  const mentionQ = activeMentionQuery(draft, cursor);
  const macroQ = mentionQ ? null : activeMacroQuery(draft, cursor);
  const active: (ActiveQuery & { kind: "mention" | "macro" }) | null =
    mentionQ && mentionQ.start !== dismissedAt
      ? { ...mentionQ, kind: "mention" }
      : macroQ && macroQ.start !== dismissedAt
        ? { ...macroQ, kind: "macro" }
        : null;

  const rows: PickerRow[] = !active
    ? []
    : active.kind === "macro"
      ? macroMatches(macros.value, active.query).map((macro) => ({ kind: "macro", macro }))
      : [
          ...agentMatches(allModels, active.query).map((model): PickerRow => ({ kind: "agent", model })),
          ...fileHits.map((hit): PickerRow => ({ kind: "file", hit })),
        ];
  const pickerOpen = rows.length > 0;
  const mentionQuery = active?.kind === "mention" ? active.query : null;

  useDismiss(plusRef, menuOpen, () => setMenuOpen(false));
  useDismiss(wrapRef, pickerOpen, () => setDismissedAt(active?.start ?? null));

  // Files for `@`, from the session's working folder.
  useEffect(() => {
    if (mentionQuery === null || !sessionCwd) {
      setFileHits([]);
      return;
    }
    const seq = ++searchSeq.current;
    const timer = setTimeout(() => {
      void searchSessionFiles(mentionQuery).then((hits) => {
        if (seq === searchSeq.current) setFileHits(hits);
      });
    }, 120);
    return () => clearTimeout(timer);
  }, [mentionQuery, sessionCwd]);

  useEffect(() => setHighlighted(0), [active?.kind, active?.query]);

  // Grow with the text up to the CSS max-height, then scroll; shrink back after sending.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
    if (pendingCaret.current !== null) {
      el.focus();
      el.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [draft]);

  if (!canChat.value) {
    return (
      <div class="composer-readonly">
        <strong>View only</strong>
        <span>You can follow along as it happens.</span>
      </div>
    );
  }

  const busy = isCurrentTurnActive.value;
  const canSend = (draft.trim().length > 0 || attachments.length > 0) && !sending;

  // The model chip: the first `@agent` in the text, else the chip's pick, else the session's agent.
  const textMentions = mentionsFromText(draft, allModels, overrides);
  const fallback = usableModels(allModels)[0];
  const target: Mention | null =
    textMentions[0] ?? choice ?? sessionAgent.value ?? (fallback ? mentionFor(fallback) : null);
  const targetModel = modelForMention(allModels, target);
  const targetReasoning = targetModel?.supportsReasoning
    ? clampReasoning(targetModel, target?.reasoning)
    : undefined;
  const chipName = targetModel?.displayName ?? target?.agent;

  const syncCaret = () => {
    const el = textareaRef.current;
    if (el) setCursor(el.selectionStart ?? el.value.length);
  };

  const setDraftAndCaret = (text: string, caret: number) => {
    pendingCaret.current = caret;
    setDraft(text);
    setCursor(caret);
  };

  const choose = (row: PickerRow) => {
    if (!active) return;
    if (row.kind === "macro") {
      const next = insertToken(draft, active.start, active.end, `$${row.macro.name}`);
      setDraftAndCaret(next.text, next.cursor);
      return;
    }
    if (row.kind === "agent") {
      const m = row.model;
      setOverrides((o) => ({ ...o, [m.agentAlias.toLowerCase()]: mentionFor(m) }));
      const next = insertToken(draft, active.start, active.end, `@${m.agentAlias}`);
      setDraftAndCaret(next.text, next.cursor);
      return;
    }
    const { hit } = row;
    const existing = fileRefs.find((f) => f.path === hit.absolutePath);
    const label = existing?.label ?? fileLabel(hit.path, hit.absolutePath, fileRefs);
    if (!existing) setFileRefs((refs) => [...refs, { label, path: hit.absolutePath }]);
    const next = insertToken(draft, active.start, active.end, `@${label}`);
    setDraftAndCaret(next.text, next.cursor);
  };

  const pickModel = (model: ModelInfo, reasoning: ReasoningLevel | undefined, close: boolean) => {
    const mention = mentionFor(model, reasoning);
    const first = mentionTokens(draft, uniqueAliases(usableModels(allModels)))[0];
    if (first) {
      // The text already names an agent: change who that is.
      setOverrides((o) => ({ ...o, [model.agentAlias.toLowerCase()]: mention }));
      if (first.alias.toLowerCase() !== model.agentAlias.toLowerCase()) {
        const text = `${draft.slice(0, first.start)}@${model.agentAlias}${draft.slice(first.end)}`;
        setDraft(text);
      }
    } else {
      setChoice(mention);
    }
    if (close) setModelSheetOpen(false);
  };

  const toAttachmentInputs = (): MediaAttachmentInput[] =>
    attachments.map((a) => ({
      name: a.name,
      kind: a.kind,
      mimeType: a.mimeType,
      base64: a.base64,
      originalFilename: a.originalFilename,
    }));

  const outgoing = (text: string) => ({
    mentions: textMentions.length > 0 ? mentionsFromText(text, allModels, overrides) : choice ? [choice] : [],
    files: presentFiles(text, fileRefs),
  });

  const clearComposer = () => {
    for (const a of attachments) {
      if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    }
    setDraft("");
    setCursor(0);
    setAttachments([]);
    setOverrides({});
    setChoice(null);
    setFileRefs([]);
    setDismissedAt(null);
  };

  const handleSend = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      const text = draft.trim();
      await sendChatMessage({ text, attachments: toAttachmentInputs(), ...outgoing(text) });
      clearComposer();
    } catch {
      // The store already said what went wrong; keep the draft.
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
      ...outgoing(text),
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
    if (pickerOpen && !e.isComposing) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setHighlighted((h) => (h + step + rows.length) % rows.length);
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        const row = rows[Math.min(highlighted, rows.length - 1)];
        if (row) {
          e.preventDefault();
          choose(row);
          return;
        }
      }
    }
    // Keyboards: Enter sends, Shift+Enter is a new line. Touch keyboards: Return is a new line.
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !isCoarsePointer()) {
      e.preventDefault();
      void handleSend();
    }
  };

  // Tapping a row must not take focus from the text box (that would drop the keyboard).
  const keepFocus = (e: Event) => e.preventDefault();

  const renderRow = (row: PickerRow, ix: number) => {
    const cls = ix === highlighted ? "picker-row picker-row-active" : "picker-row";
    if (row.kind === "agent") {
      const m = row.model;
      return (
        <button
          key={`a-${m.provider}-${m.id}`}
          type="button"
          role="option"
          aria-selected={ix === highlighted}
          class={cls}
          onPointerDown={keepFocus}
          onClick={() => choose(row)}
        >
          <span class="picker-agent">@{m.agentAlias}</span>
          <span class="picker-sub">{m.displayName}</span>
        </button>
      );
    }
    if (row.kind === "file") {
      const { hit } = row;
      const slash = hit.path.lastIndexOf("/");
      const name = hit.path.slice(slash + 1);
      const place = slash > 0 ? hit.path.slice(0, slash) : "";
      return (
        <button
          key={`f-${hit.path}`}
          type="button"
          role="option"
          aria-selected={ix === highlighted}
          class={cls}
          onPointerDown={keepFocus}
          onClick={() => choose(row)}
        >
          <Icon name={hit.kind === "dir" ? "folder" : "file-text"} class="icon-sm picker-file-icon" />
          <span class="picker-name">{name}</span>
          {place && <span class="picker-sub picker-place">{place}</span>}
        </button>
      );
    }
    const m = row.macro;
    const isSkill = m.kind === "skill";
    const enabled = m.enabled ?? true;
    return (
      <div
        key={`m-${m.id}`}
        role="option"
        aria-selected={ix === highlighted}
        class={isSkill && !enabled ? `${cls} picker-macro-off` : cls}
        onPointerDown={keepFocus}
        onClick={() => choose(row)}
      >
        <Icon name={isSkill ? "book-open" : "sparkle"} class="icon-sm picker-macro-icon" />
        <span class="picker-macro-copy">
          <span class="picker-macro-head">
            <span class="picker-macro-name">${m.name}</span>
            {isSkill && m.scope === "project" && <span class="picker-badge">cwd</span>}
          </span>
          {m.description && <span class="picker-sub">{m.description}</span>}
        </span>
        {isSkill && isOwner.value && (
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={enabled ? `Agents discover ${m.name}` : `Agents don't discover ${m.name}`}
            title={enabled ? "Agents can discover this skill" : "Hidden from agents; $ still works"}
            class={enabled ? "switch switch-on" : "switch"}
            onPointerDown={keepFocus}
            onClick={(e) => {
              e.stopPropagation();
              void setSkillEnabled(m.id, !enabled);
            }}
          >
            <span class="switch-knob" />
          </button>
        )}
      </div>
    );
  };

  const agentCount = rows.filter((r) => r.kind === "agent").length;

  return (
    <div class="composer-wrap" ref={wrapRef}>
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
        {pickerOpen && active && (
          <div class="popover composer-picker" role="listbox" aria-label={active.kind === "macro" ? "Macros" : "Mention"}>
            <div class="picker-list">
              {active.kind === "macro" && <div class="picker-heading">Macros</div>}
              {active.kind === "mention" && agentCount > 0 && <div class="picker-heading">Agents</div>}
              {rows.map((row, ix) => (
                <Fragment key={ix}>
                  {row.kind === "file" && ix === agentCount && <div class="picker-heading">Files</div>}
                  {renderRow(row, ix)}
                </Fragment>
              ))}
            </div>
          </div>
        )}

        <textarea
          ref={textareaRef}
          class="composer-input"
          rows={1}
          value={draft}
          onInput={(e) => {
            const el = e.target as HTMLTextAreaElement;
            setDraft(el.value);
            setCursor(el.selectionStart ?? el.value.length);
            if (dismissedAt !== null && !el.value.includes("@") && !el.value.includes("$")) setDismissedAt(null);
          }}
          onKeyDown={handleKeyDown}
          onKeyUp={syncCaret}
          onClick={syncCaret}
          onSelect={syncCaret}
          placeholder={busy ? "Steer the agent…" : "Message…"}
          aria-label="Message"
          enterkeyhint={isCoarsePointer() ? "enter" : "send"}
        />

        <div class="composer-toolbar">
          <div class="composer-plus-wrap" ref={plusRef}>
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
                  <Icon name="clock" class="icon-sm" />
                  <span>Schedule message</span>
                </button>
              </div>
            )}
          </div>

          {chipName && usableModels(allModels).length > 0 && (
            <button
              type="button"
              class={textMentions.length > 0 || choice ? "model-chip model-chip-set" : "model-chip"}
              onClick={() => setModelSheetOpen(true)}
              aria-label={`Model: ${chipName}. Change`}
            >
              <span class="model-chip-name">{chipName}</span>
              {targetReasoning && targetReasoning !== "none" && (
                <span class="model-chip-effort">{reasoningLabel(targetReasoning)}</span>
              )}
              <Icon name="caret-down" class="icon-xs" />
            </button>
          )}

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
      </div>

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/*,audio/*,video/*"
        class="sr-only"
        onChange={handleFilesSelected}
      />

      {modelSheetOpen && (
        <ModelSheet
          current={targetModel}
          currentReasoning={targetReasoning}
          onPick={pickModel}
          onClose={() => setModelSheetOpen(false)}
        />
      )}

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
