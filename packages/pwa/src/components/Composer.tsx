import { Fragment } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  activeMacroQuery,
  activeMentionQueryForModels,
  activeSlashQuery,
  agentDefaultModel,
  baseAlias,
  groupAgentRows,
  clampReasoning,
  commandInfo,
  enterRunsTypedSlash,
  fileLabel,
  filterSlashCommands,
  formatContextWindow,
  insertToken,
  leadingMentionsFromText,
  leadingMentionTokens,
  mentionFor,
  mentionsFromText,
  modelForMention,
  nextMentionLabel,
  parseSlashInput,
  pickedSlashEdit,
  presentFiles,
  reasoningLabel,
  reasoningLevels,
  runnableSlash,
  searchPickerEntries,
  slashAvailable,
  SLASH_COMMANDS,
  stripSlashQuery,
  uniqueAliases,
  usableModels,
  defaultModel,
  type ActiveQuery,
  type AgentGroup,
  type MentionOverrides,
  type PickerEntry,
  type ReasoningLevel,
  type SlashCommand,
} from "../lib/composer.ts";
import { tokenizeUserText } from "../lib/chips.ts";
import {
  applyEditToText,
  backspaceEdit,
  chipRangesFromParts,
  indentEdit,
  inFence,
  mdShortcut,
  mirrorLines,
  moveLinesEdit,
  newlineEdit,
  shortcutEdit,
  type Edit,
} from "../lib/composer-md.ts";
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
import { folderChip, sessionFolder } from "../lib/format.ts";
import { providerBrandKey, providerLabel } from "../lib/providers.ts";
import {
  activeSession,
  activeSubagentId,
  canChat,
  canDrive,
  daemonIdentity,
  hostName,
  isCurrentTurnActive,
  isOwner,
  macros,
  models,
  openDevicesSheet,
  openMcpSheet,
  openRunOnSheet,
  peers,
  reportComposerContent,
  searchSessionFiles,
  sendChatMessage,
  sessionAgent,
  setSkillEnabled,
  showToast,
  stopCurrentTurn,
  unsetSessionFolder,
  thisDevice,
} from "../state/store.ts";
import { CommandCard } from "./CommandCard.tsx";
import { ComposerMirror } from "./ComposerMirror.tsx";
import { FolderChip } from "./FolderChip.tsx";
import { ComposerChip } from "./ComposerChip.tsx";
import { adaptersText } from "../lib/adapters.ts";
import { composerRowOpen } from "../lib/composer-chip.ts";
import { openApprovalsSheet } from "../state/approvals.ts";
import { openDiscordSheet } from "../state/discord.ts";
import { Icon } from "./Icon.tsx";
import { ComposerSheet } from "./ComposerSheet.tsx";
import { ProviderLogo } from "./ProviderLogo.tsx";
import { ScheduleModal } from "./ScheduleModal.tsx";
import { SendButton } from "./SendButton.tsx";
import { ContextRing } from "./ContextRing.tsx";
import { clearKeepArg, runClear, runCompaction } from "../state/context.ts";
import { useDismiss } from "./useDismiss.ts";
// Model pills, vendor slash commands, ghost text, shift-click (composer stream).
import {
  modelLabel,
  parseModelHandle,
  pillDeleteRange,
  pillLabel,
  reconcilePills,
  toCanonical,
} from "@teacode/protocol/mentions";
import type { AgentCommand } from "../lib/protocol.ts";
import { commandInsert, commandProvider, filterAgentCommands } from "../lib/agent-commands.ts";
import { acceptGhost, ghostVisible } from "../lib/ghost.ts";
import {
  displayOf,
  handleFor,
  highlightAliases,
  instancePill,
  instanceRows,
  keepMenuOpen,
  leadingInstance,
  leadingMentions as leadingMentionsOf,
  type InstanceRow,
  leadingPillsEnd,
  pillRanges,
  PillHistory,
  settleSelection,
  spliceText,
  togglePill,
  type Pill,
} from "../lib/pills.ts";
import { drafts, type DraftAttachment } from "../lib/drafts.ts";
import { agentCatalogs, composerPillRequest, openModelProfile } from "../state/composer.ts";
import {
  devicePillAtPoint,
  pillAtPoint,
  pointerTypeOf,
  useBlurOnKeyboardHide,
  composerRowFit,
  useRowRoom,
  usePromptSuggestion,
} from "./composer-extras.ts";
import { deviceHits, deviceMenuFacts, devicePill, type DeviceHit } from "../lib/devices.ts";
import { pillDevice } from "../lib/pills.ts";
import { pillMenu } from "../lib/context-menus.ts";
import { openContextMenu } from "./ContextMenu.tsx";
import { osIconName } from "./Icon.tsx";
import { vendorSubagentComposer } from "../lib/vendor-subagents.ts";

type PendingAttachment = DraftAttachment;

type PickerRow =
  | { kind: "slash"; command: SlashCommand }
  | { kind: "agentCmd"; command: AgentCommand }
  | { kind: "model"; entry: PickerEntry; isSubRow: boolean; child?: boolean; groupKey?: string | null }
  | { kind: "agent"; group: AgentGroup }
  | { kind: "file"; hit: FileSearchHit }
  /** One of the session's subagents (`@Subagent #1`). */
  | { kind: "instance"; instance: InstanceRow }
  /** One of the user's devices (`@coi-sim`): this one, a linked peer, a tailnet device. */
  | { kind: "device"; device: DeviceHit }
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

function modelRowSubtitle(m: ModelInfo, inAgent = false): string {
  if (m.role === "licensing" || m.contextWindow <= 0) {
    return m.description ? `@${m.agentAlias} · ${m.description}` : `@${m.agentAlias}`;
  }
  // Under its agent row the alias is said already.
  const rest = `${formatContextWindow(m.contextWindow)} ctx · ${m.id}`;
  return inAgent ? rest : `@${m.agentAlias} · ${rest}`;
}

function modelKey(m: ModelInfo): string {
  return `${m.provider}:${m.id}`;
}

const isCoarsePointer = () => window.matchMedia?.("(pointer: coarse)")?.matches ?? false;

export function Composer() {
  // The composer is keyed per session: what was typed or staged when the user left it comes back.
  const draftSessionId = useRef(activeSession.value?.id ?? null);
  const restored = useRef<{ text: string; pills: Pill[]; attachments: PendingAttachment[]; fileRefs: FileRef[] } | null>(null);
  if (restored.current === null) {
    const saved = draftSessionId.current ? drafts.load(draftSessionId.current) : null;
    const shown = displayOf(saved?.text ?? "", models.value, activeSession.value?.subagents ?? []);
    restored.current = {
      text: shown.text,
      pills: shown.pills,
      attachments: saved?.attachments ?? [],
      fileRefs: saved?.fileRefs ?? [],
    };
  }
  const [draft, setDraft] = useState(restored.current.text);
  const [cursor, setCursor] = useState(restored.current.text.length);
  const [menuOpen, setMenuOpen] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  // Focus in the composer box. Leaving it folds the row a beat later, so a tap
  // that blurs the textarea still lands on the control it was aimed at.
  const [focused, setFocused] = useState(false);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [attachments, setAttachments] = useState<PendingAttachment[]>(restored.current.attachments);
  const [sending, setSending] = useState(false);
  // Who the message goes to: per-`@alias` (or `@alias #2`) picks, or one pick from the model chip.
  const [overrides, setOverrides] = useState<MentionOverrides>({});
  const [choice, setChoice] = useState<Mention | null>(null);
  const [fileRefs, setFileRefs] = useState<FileRef[]>(restored.current.fileRefs);
  const [fileHits, setFileHits] = useState<FileSearchHit[]>([]);
  const [highlighted, setHighlighted] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  // Optional inline expansion when `@` query is empty (touch-friendly effort picking).
  const [expandedModelKey, setExpandedModelKey] = useState<string | null>(null);
  // The agent (one row per agent per device) whose models are listed beneath it.
  const [expandedAgentKey, setExpandedAgentKey] = useState<string | null>(null);
  // An agent closed by hand while a search would open it on its own.
  const [collapsedAgentKey, setCollapsedAgentKey] = useState<string | null>(null);
  const setAgentOpen = (key: string, open: boolean) => {
    setExpandedAgentKey(open ? key : null);
    setCollapsedAgentKey(open ? null : key);
  };

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const plusRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const pickerListRef = useRef<HTMLDivElement | null>(null);
  const pendingCaret = useRef<number | null>(null);
  const caretBeforeKey = useRef<number | null>(null);
  const activeAtStartRef = useRef<number | null>(null);
  const searchSeq = useRef(0);

  // --- Model pills: the textarea holds labels (`@Opus 5.5`), `pills` the handles behind them.
  const [pills, setPillsState] = useState<Pill[]>(restored.current.pills);
  const pillsRef = useRef<Pill[]>(restored.current.pills);
  const setPills = (p: Pill[]) => {
    pillsRef.current = p;
    setPillsState(p);
  };
  const pillHistory = useRef(new PillHistory());
  const [composing, setComposing] = useState(false);
  /** Where shift-click left a fresh `@` / `$` to keep its picker open (removed if the picker closes on it). */
  const multiAddAt = useRef<number | null>(null);
  const lastPointerType = useRef<string | undefined>(undefined);
  const suggestion = usePromptSuggestion(activeSession.value?.id);
  useBlurOnKeyboardHide(textareaRef);
  const rowRoom = useRowRoom(toolbarRef);
  useEffect(
    () => () => {
      if (blurTimer.current) clearTimeout(blurTimer.current);
    },
    [],
  );
  // A draft or staged attachment keeps an empty session when the user leaves it.
  const hasContent = draft.trim().length > 0 || attachments.length > 0;
  const composerSessionId = activeSession.value?.id;
  useEffect(() => {
    if (composerSessionId) reportComposerContent(composerSessionId, hasContent);
  }, [composerSessionId, hasContent]);
  // Keep the session's draft current (in memory and, for the text, in localStorage).
  useEffect(() => {
    const id = draftSessionId.current;
    if (!id) return;
    drafts.save(id, { text: toCanonical(draft, pills), fileRefs, attachments });
  }, [draft, pills, fileRefs, attachments]);
  // ---

  const allModels = models.value;
  const sessionCwd = sessionFolder(activeSession.value?.cwd);
  const macroList = macros.value;

  // Chips (`@agent`, `@file`, `$macro`, `[image #1]`), model pills and live
  // markdown, drawn behind the textarea by the mirror.
  const chips = useMemo(() => {
    const pillChips = pillRanges(draft, pills, allModels);
    const rest = chipRangesFromParts(
      tokenizeUserText(draft, {
        aliases: highlightAliases(allModels),
        files: fileRefs,
        macroNames: macroList.flatMap((m) => [m.name, ...m.aliases]),
        mediaNames: attachments.map((a) => a.name),
      }),
    ).filter((c) => !pills.some((p) => c.start < p.end && p.start < c.end));
    return [...pillChips, ...rest].sort((a, b) => a.start - b.start);
  }, [draft, pills, allModels, fileRefs, macroList, attachments]);
  const mirror = useMemo(() => mirrorLines(draft, chips), [draft, chips]);

  // What the caret is in the middle of typing: `/…` (at start), `@…`, or `$…`.
  const slashQ = activeSlashQuery(draft, cursor);
  const rawMentionQ = slashQ
    ? null
    : activeMentionQueryForModels(draft, cursor, allModels, activeAtStartRef.current);
  // A pill's own `@` never opens the picker.
  const mentionQ = rawMentionQ && pills.some((p) => p.start === rawMentionQ.start) ? null : rawMentionQ;
  const macroQ = slashQ || mentionQ ? null : activeMacroQuery(draft, cursor);

  const active: (ActiveQuery & { kind: "slash" | "mention" | "macro" }) | null =
    slashQ && slashQ.start !== dismissedAt
      ? { ...slashQ, kind: "slash" }
      : mentionQ && mentionQ.start !== dismissedAt
        ? { ...mentionQ, kind: "mention" }
        : macroQ && macroQ.start !== dismissedAt
          ? { ...macroQ, kind: "macro" }
          : null;

  activeAtStartRef.current = active?.kind === "mention" ? active.start : null;

  // The model chip: the pills and `@agent`s the message starts with (one further
  // in is only named, the current agent still answers), else the chip's pick,
  // else the session's agent, else the owner's default model.
  const resolveLegacy = (alias: string) => mentionsFromText(`@${alias}`, allModels, overrides)[0] ?? null;
  const leadingMentions = leadingMentionsOf({ text: draft, pills }, allModels, overrides, resolveLegacy);
  const fallback = defaultModel(allModels);
  const target: Mention | null =
    leadingMentions[0] ?? choice ?? sessionAgent.value ?? (fallback ? mentionFor(fallback) : null);
  const targetModel = modelForMention(allModels, target);

  // Build rows for the active picker.
  let rows: PickerRow[] = [];
  if (active?.kind === "slash") {
    const own = filterSlashCommands(active.query, isOwner.value, canChat.value, undefined, canDrive.value);
    rows = own.map((command): PickerRow => ({ kind: "slash", command }));
    // Then the vendor agent's own commands (teacode's names win).
    const provider = commandProvider(targetModel, agentCatalogs.value);
    if (provider) {
      const taken = SLASH_COMMANDS.map((c) => c.name);
      for (const command of filterAgentCommands(agentCatalogs.value[provider]!, active.query, taken)) {
        rows.push({ kind: "agentCmd", command });
      }
    }
  } else if (active?.kind === "macro") {
    rows = macroMatches(macros.value, active.query).map((macro): PickerRow => ({ kind: "macro", macro }));
  } else if (active?.kind === "mention") {
    const entries = searchPickerEntries(allModels, active.query, true);
    const seenBase = new Set<string>();
    const flatRows: Array<{ entry: PickerEntry; isSubRow: boolean }> = [];
    for (const entry of entries) {
      const k = modelKey(entry.model);
      const isSubRow = entry.reasoning !== null && seenBase.has(k);
      if (entry.reasoning === null) seenBase.add(k);
      flatRows.push({ entry, isSubRow });

      // When query is empty, allow expanding a single model's effort levels inline on tap.
      if (
        active.query.trim() === "" &&
        entry.reasoning === null &&
        expandedModelKey === k
      ) {
        const lvls = reasoningLevels(entry.model);
        if (lvls.length >= 2) {
          for (const lvl of lvls) {
            flatRows.push({ entry: { model: entry.model, reasoning: lvl }, isSubRow: true });
          }
        }
      }
    }
    const modelRows: PickerRow[] = groupAgentRows(
      flatRows,
      (r) => r.entry.model,
      (key) => (key === expandedAgentKey ? true : key === collapsedAgentKey ? false : undefined),
      active.query.trim() !== "",
    ).map((r): PickerRow =>
      r.kind === "group"
        ? { kind: "agent", group: r.group }
        : { kind: "model", entry: r.item.entry, isSubRow: r.item.isSubRow, child: r.child, groupKey: r.groupKey },
    );
    // The session's subagent instances, in their own section (not the tab you're in).
    const instances = instanceRows(activeSession.value?.subagents ?? [], active.query)
      .filter((r) => r.id !== activeSubagentId.value)
      .map((instance): PickerRow => ({ kind: "instance", instance }));
    // This device, linked peers and tailnet devices (peers are the owner's to see).
    const devices = deviceHits(thisDevice.value, isOwner.value ? peers.value : [], active.query).map(
      (device): PickerRow => ({ kind: "device", device }),
    );
    rows = [
      ...modelRows,
      ...instances,
      ...fileHits.map((hit): PickerRow => ({ kind: "file", hit })),
      ...devices,
    ];
  }

  const pickerOpen = rows.length > 0;
  // The card over the composer: the draft starts with a command Enter would run (the menu is closed).
  const slashDraft = pickerOpen || attachments.length > 0 ? null : parseSlashInput(draft);
  const slashCard =
    slashDraft && slashAvailable(slashDraft.command, isOwner.value, canChat.value, canDrive.value) ? slashDraft : null;
  const mentionQuery = active?.kind === "mention" ? active.query : null;

  useDismiss(plusRef, menuOpen, () => setMenuOpen(false));
  useDismiss(wrapRef, pickerOpen, () => {
    if (!dropMultiAddTrigger()) setDismissedAt(active?.start ?? null);
  });

  // Files for `@`, from the session's working folder (skip when query contains spaces, which are model+tier searches).
  useEffect(() => {
    if (mentionQuery === null || !sessionCwd || mentionQuery.includes(" ")) {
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

  useEffect(() => {
    setHighlighted(0);
    setExpandedModelKey(null);
    setExpandedAgentKey(null);
    setCollapsedAgentKey(null);
  }, [active?.kind, active?.query]);

  // Keep the keyboard-highlighted picker row visible when scrolling.
  useEffect(() => {
    if (!pickerOpen) return;
    const activeEl = pickerListRef.current?.querySelector(".picker-row-active");
    if (activeEl && "scrollIntoView" in activeEl) {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [highlighted, pickerOpen]);

  /** Keeps the mirror on the textarea's scroll position and text width (a scrollbar narrows it). */
  const syncMirror = () => {
    const el = textareaRef.current;
    const m = mirrorRef.current;
    if (!el || !m) return;
    m.style.right = `${el.offsetWidth - el.clientWidth}px`;
    m.style.height = `${el.clientHeight}px`;
    m.scrollTop = el.scrollTop;
  };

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
    syncMirror();
    // A suggestion shown as ghost text sizes the box too.
  }, [draft, suggestion]);

  // Newlines and Backspace arrive as `beforeinput` from hardware and touch
  // keyboards alike (Android often sends no usable keydown for either).
  const beforeInputRef = useRef<(e: InputEvent) => void>(() => {});
  const canChatNow = canChat.value;
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const onBeforeInput = (e: InputEvent) => beforeInputRef.current(e);
    el.addEventListener("beforeinput", onBeforeInput);
    return () => el.removeEventListener("beforeinput", onBeforeInput);
  }, [canChatNow]);

  if (!canChat.value) {
    return (
      <div class="composer-readonly">
        <strong>View only</strong>
        <span>You can follow along as it happens.</span>
      </div>
    );
  }

  const busy = isCurrentTurnActive.value;
  const ghostOn = ghostVisible(draft, suggestion, composing, pickerOpen);
  const canSend = (draft.trim().length > 0 || attachments.length > 0) && !sending;

  const targetReasoning = targetModel?.supportsReasoning
    ? clampReasoning(targetModel, target?.reasoning)
    : undefined;
  const chipName = targetModel ? modelLabel(targetModel) : target?.agent;
  // At rest (unfocused, nothing staged) the row folds to +, the mode glyph, the ring and send.
  const rowOpen = composerRowOpen({
    focused,
    hasDraft: hasContent || pills.length > 0,
    modelPicked: leadingMentions.length > 0 || Boolean(choice),
    menuOpen: modelSheetOpen || menuOpen || scheduleOpen,
  });
  // What the row has room for: the folder chip drops (to the sheet) first, then the reasoning.
  const chipShownName = chipName && usableModels(allModels).length > 0 ? chipName : null;
  const rowFolder = isOwner.value && activeSession.value ? folderChip(activeSession.value) : null;
  const rowFit = composerRowFit(rowRoom, {
    name: chipShownName,
    effort: targetReasoning && targetReasoning !== "none" ? reasoningLabel(targetReasoning) : null,
    folder: rowFolder?.label ?? null,
    clearable: rowFolder?.clearable ?? false,
  });

  /** Keeps the caret out of pills (`from`: where it was, so arrows go on past). */
  const syncCaret = (from?: number) => {
    const el = textareaRef.current;
    if (!el) return;
    const s = el.selectionStart ?? el.value.length;
    const e = el.selectionEnd ?? s;
    const settled = settleSelection(pillsRef.current, s, e, from);
    if (settled.start !== s || settled.end !== e) el.setSelectionRange(settled.start, settled.end);
    setCursor(settled.end);
  };

  /** Applies a text change to the draft and its pills together; the caret lands at `caret`. */
  const editDraft = (start: number, end: number, insert: string, caret: number) => {
    const next = spliceText({ text: draft, pills }, start, end, insert);
    setPills(next.pills);
    pillHistory.current.record(next);
    setDraftAndCaret(next.text, caret);
  };

  /** Replaces the active `@query` with a pill for `model` (toggles it with Shift, keeping the picker open). */
  const insertModelPill = (m: ModelInfo, reasoning: ReasoningLevel | null, start: number, end: number, keepOpen: boolean) => {
    const handle = handleFor(m, reasoning);
    let next = togglePill({ text: draft, pills }, start, end, handle, pillLabel(m), keepOpen);
    let caret = next.cursor;
    if (keepOpen) {
      // A fresh `@` after it keeps the picker open with an empty query.
      const at = next.cursor;
      const pad = at > 0 && !/\s/.test(next.text[at - 1]!) ? " " : "";
      const t = next.text.slice(0, at) + pad + "@" + next.text.slice(at);
      const shift = pad.length + 1;
      next = {
        ...next,
        text: t,
        pills: next.pills.map((p) => (p.start >= at ? { ...p, start: p.start + shift, end: p.end + shift } : p)),
      };
      caret = at + shift;
      multiAddAt.current = caret - 1;
    } else {
      multiAddAt.current = null;
    }
    setPills(next.pills);
    pillHistory.current.record(next);
    activeAtStartRef.current = null;
    setDismissedAt(null);
    setDraftAndCaret(next.text, caret);
  };

  /** The picker closed: drop a lone `@` / `$` shift-click left behind. */
  const dropMultiAddTrigger = () => {
    const at = multiAddAt.current;
    multiAddAt.current = null;
    if (at === null || !active || active.start !== at || active.query !== "") return false;
    editDraft(at, at + 1, "", at);
    return true;
  };

  /**
   * Applies a markdown edit as the browser's own text insertion, so it is one
   * step on the textarea's undo stack and fires the usual `input` event.
   */
  const applyEdit = (edit: Edit) => {
    const el = textareaRef.current;
    if (!el) return;
    const expected = applyEditToText(el.value, edit);
    el.focus();
    el.setSelectionRange(edit.start, edit.end);
    let ok = edit.start === edit.end && !edit.text;
    if (!ok) {
      try {
        ok = document.execCommand(edit.text ? "insertText" : "delete", false, edit.text);
      } catch {
        ok = false;
      }
    }
    if (!ok || el.value !== expected) {
      el.value = expected;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.setSelectionRange(edit.selStart, edit.selEnd);
    setCursor(edit.selEnd);
  };

  beforeInputRef.current = (e: InputEvent) => {
    const el = textareaRef.current;
    if (!el || e.isComposing || !e.cancelable) return;
    const s = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? s;
    let edit: Edit | null = null;
    // Backspace or Delete at a pill's edge takes the whole pill.
    const forward = e.inputType === "deleteContentForward";
    const pillCut =
      s === end && (forward || e.inputType === "deleteContentBackward")
        ? pillDeleteRange(pillsRef.current, s, forward)
        : null;
    if (pillCut) {
      edit = { start: pillCut.start, end: pillCut.end, text: "", selStart: pillCut.start, selEnd: pillCut.start };
    } else if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") {
      edit = newlineEdit(el.value, s, end);
    } else if (e.inputType === "deleteContentBackward") {
      edit = backspaceEdit(el.value, s, end);
    }
    if (!edit) return;
    e.preventDefault();
    applyEdit(edit);
  };

  const setDraftAndCaret = (text: string, caret: number) => {
    pendingCaret.current = caret;
    setDraft(text);
    setCursor(caret);
  };

  // "Mention" on a device pill's menu: its pill at the caret.
  const pillRequest = composerPillRequest.value;
  useEffect(() => {
    if (!pillRequest) return;
    composerPillRequest.value = null;
    const at = Math.min(cursor, draft.length);
    const lead = at > 0 && !/\s/.test(draft[at - 1]!) ? " " : "";
    const base = lead ? spliceText({ text: draft, pills }, at, at, lead) : { text: draft, pills };
    const next = togglePill(base, at + lead.length, at + lead.length, pillRequest.handle, pillRequest.label, false);
    setPills(next.pills);
    pillHistory.current.record(next);
    setDraftAndCaret(next.text, next.cursor);
    textareaRef.current?.focus();
  }, [pillRequest]);

  /** Does a slash command; `args` is what followed its name. */
  const runSlashAction = (action: SlashCommand["action"], args: string) => {
    if (action === "clear") void runClear(clearKeepArg(args));
    else if (action === "compact") void runCompaction(args);
    else if (action === "schedule") setScheduleOpen(true);
    else if (action === "devices") openDevicesSheet();
    else if (action === "mcp") openMcpSheet();
    else if (action === "approvals") openApprovalsSheet();
    else if (action === "discord") openDiscordSheet();
  };

  const choose = (row: PickerRow, keepOpen = false) => {
    if (!active) return;
    if (row.kind === "instance" || row.kind === "device") {
      const { handle, label } =
        row.kind === "device" ? devicePill(row.device) : instancePill(activeSession.value?.subagents ?? [], row.instance.id);
      const next = togglePill({ text: draft, pills }, active.start, active.end, handle, label, false);
      activeAtStartRef.current = null;
      setPills(next.pills);
      pillHistory.current.record(next);
      setDraftAndCaret(next.text, next.cursor);
      return;
    }
    if (row.kind === "agentCmd") {
      // `/name ` for the agent itself; the rest of the line stays.
      const ins = commandInsert(row.command);
      const restStart = draft[active.end] === " " ? active.end + 1 : active.end;
      setDismissedAt(null);
      editDraft(0, restStart, ins.text, ins.cursor);
      return;
    }
    if (row.kind === "slash") {
      const stripEnd = draft[active.end] === " " ? active.end + 1 : active.end;
      setDismissedAt(null);
      if (row.command.runsOnSend) {
        // A command that acts on the session is typed out for Enter to run, the caret after it.
        const picked = pickedSlashEdit(draft, active.start, active.end, row.command);
        editDraft(active.start, stripEnd, picked.text.slice(active.start, picked.cursor), picked.cursor);
        return;
      }
      editDraft(active.start, stripEnd, "", active.start);
      runSlashAction(row.command.action, "");
      return;
    }
    if (row.kind === "macro") {
      const next = insertToken(draft, active.start, active.end, `$${row.macro.name}`);
      const inserted = next.text.length - draft.length + (active.end - active.start);
      if (keepOpen) {
        // A fresh `$` keeps the picker open for the next one.
        multiAddAt.current = next.cursor;
        setDismissedAt(null);
        editDraft(active.start, active.end, next.text.slice(active.start, active.start + inserted) + "$", next.cursor + 1);
      } else {
        multiAddAt.current = null;
        editDraft(active.start, active.end, next.text.slice(active.start, active.start + inserted), next.cursor);
      }
      return;
    }
    if (row.kind === "agent") {
      // Picking the agent itself picks its default model.
      const model = agentDefaultModel(row.group.models);
      if (model) choose({ kind: "model", entry: { model, reasoning: null }, isSubRow: false }, keepOpen);
      return;
    }
    if (row.kind === "model") {
      const { model: m, reasoning: pickedReasoning } = row.entry;
      if (runsOnPeer(m)) {
        // A vendor agent on a linked device runs there: offer "Run on" with it picked.
        const stripEnd = draft[active.end] === " " ? active.end + 1 : active.end;
        activeAtStartRef.current = null;
        editDraft(active.start, stripEnd, "", active.start);
        openRunOnSheet(m.device.id);
        return;
      }
      setExpandedModelKey(null);
      insertModelPill(m, pickedReasoning, active.start, active.end, keepOpen);
      return;
    }
    const { hit } = row;
    const existing = fileRefs.find((f) => f.path === hit.absolutePath);
    const label = existing?.label ?? fileLabel(hit.path, hit.absolutePath, fileRefs);
    if (!existing) setFileRefs((refs) => [...refs, { label, path: hit.absolutePath }]);
    activeAtStartRef.current = null;
    const next = insertToken(draft, active.start, active.end, `@${label}`);
    const inserted = next.text.length - draft.length + (active.end - active.start);
    editDraft(active.start, active.end, next.text.slice(active.start, active.start + inserted), next.cursor);
  };

  const pickModel = (model: ModelInfo, reasoning: ReasoningLevel | undefined, close: boolean, multi = false) => {
    if (runsOnPeer(model)) {
      setModelSheetOpen(false);
      openRunOnSheet(model.device.id);
      return;
    }
    const d = { text: draft, pills };
    const leadEnd = leadingPillsEnd(d);
    if (multi) {
      // Shift+click: another pill up front (or that one off again); the sheet stays.
      const at = leadEnd;
      const next = togglePill(d, at, at, handleFor(model), pillLabel(model), true);
      setPills(next.pills);
      pillHistory.current.record(next);
      setDraftAndCaret(next.text, next.removed ? Math.min(next.cursor, next.text.length) : next.text.length);
      return;
    }
    const firstPill = leadEnd > 0 ? pills.find((p) => p.start === d.text.search(/\S/)) : undefined;
    const mention = mentionFor(model, reasoning);
    const first = leadingMentionTokens(draft, uniqueAliases(usableModels(allModels)))[0];
    if (firstPill) {
      // The message starts with a pill: it now names this model.
      const shown = `@${pillLabel(model)}`;
      const next = spliceText(d, firstPill.start, firstPill.end, shown);
      const pillsAfter = [...next.pills, { start: firstPill.start, end: firstPill.start + shown.length, handle: handleFor(model, reasoning ?? null) }].sort(
        (x, y) => x.start - y.start,
      );
      setPills(pillsAfter);
      pillHistory.current.record({ text: next.text, pills: pillsAfter });
      setDraft(next.text);
    } else if (first) {
      // The text already names an agent: change who that is (preserving any ` #N` suffix).
      const base = baseAlias(first.alias);
      const suffix = first.alias.slice(base.length);
      const newLabel =
        base.toLowerCase() === model.agentAlias.toLowerCase()
          ? first.alias
          : `${model.agentAlias}${suffix}`;
      setOverrides((o) => ({ ...o, [newLabel.toLowerCase()]: mention }));
      if (newLabel.toLowerCase() !== first.alias.toLowerCase()) {
        editDraft(first.start, first.end, `@${newLabel}`, cursor);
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

  // Leading pills and mentions answer (the chip's pick yields to them); otherwise the chip's
  // pick answers and any `@agent` typed further in is only named. `text` is canonical:
  // pills are handles there, so only hand-typed `@Alias`es count as typed.
  const outgoingMentions = (text: string): Mention[] => {
    const typed = mentionsFromText(text, allModels, overrides);
    if (leadingMentions.length > 0) {
      const lead = [...leadingMentions];
      for (const m of typed) {
        if (!lead.some((x) => x.agent.toLowerCase() === m.agent.toLowerCase() && x.model === m.model)) lead.push(m);
      }
      return lead;
    }
    if (!choice) return typed;
    return [choice, ...typed.filter((m) => m.agent.toLowerCase() !== choice.agent.toLowerCase())];
  };

  const outgoing = (text: string) => ({
    mentions: outgoingMentions(text),
    files: presentFiles(text, fileRefs),
  });

  /** What is sent and saved: each pill back to its handle. */
  const canonicalDraft = () => toCanonical(draft, pills).trim();

  const clearComposer = () => {
    for (const a of attachments) {
      if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
    }
    setDraft("");
    setPills([]);
    multiAddAt.current = null;
    setCursor(0);
    setAttachments([]);
    setOverrides({});
    setChoice(null);
    setFileRefs([]);
    setDismissedAt(null);
    setExpandedModelKey(null);
    // Sent (or scheduled): the draft is spent.
    if (draftSessionId.current) drafts.clear(draftSessionId.current);
  };

  const handleSend = async (opts: { noFollowUp?: boolean } = {}) => {
    if (!canSend) return;
    // One of teacode's own commands as the whole message runs here.
    const slash = attachments.length === 0 ? runnableSlash(draft, isOwner.value, canChat.value, canDrive.value) : null;
    if (slash) {
      if (slash.command.action === "schedule") {
        // Only `/schedule ` goes; the rest is the draft to schedule.
        editDraft(0, /^\s*\/\S+\s*/.exec(draft)![0].length, "", 0);
      } else {
        clearComposer();
      }
      runSlashAction(slash.command.action, slash.args);
      return;
    }
    setSending(true);
    try {
      const text = canonicalDraft();
      // A message that starts with `@Subagent #N` goes to that subagent: follow it to its tab.
      const routedTo = leadingInstance({ text: draft, pills });
      await sendChatMessage({ text, attachments: toAttachmentInputs(), ...outgoing(text), ...opts });
      clearComposer();
      if (routedTo && activeSession.value?.subagents.some((s) => s.id === routedTo)) activeSubagentId.value = routedTo;
    } catch {
      // The store already said what went wrong; keep the draft.
    } finally {
      setSending(false);
    }
  };

  const handleScheduleConfirm = async (trigger: ScheduleTrigger, modalText?: string) => {
    // The modal edits plain text: unchanged, it keeps the draft's pills.
    const text = modalText !== undefined && modalText.trim() !== draft.trim() ? modalText.trim() : canonicalDraft();
    if (!text && attachments.length === 0) return;
    await sendChatMessage({
      text,
      attachments: toAttachmentInputs(),
      ...outgoing(text),
      schedule: trigger,
    });
    // The scheduled tray above the composer shows it: no toast to say so again.
    clearComposer();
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
      const found = prev.find((a) => a.id === id);
      if (found?.previewUrl) URL.revokeObjectURL(found.previewUrl);
      return prev.filter((a) => a.id !== id);
    });
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const el = e.currentTarget as HTMLTextAreaElement;
    const selStart = el.selectionStart ?? 0;
    const selEnd = el.selectionEnd ?? selStart;
    // Markdown shortcuts own their keys while the composer has focus, ahead of
    // the browser's (Ctrl+B, Ctrl+K, …) and anything listening further up.
    const shortcut = mdShortcut(e);
    if (shortcut) {
      e.preventDefault();
      e.stopPropagation();
      const edit = shortcutEdit(shortcut, el.value, selStart, selEnd, chips);
      if (edit) applyEdit(edit);
      return;
    }
    // Tab or Right takes the agent's suggestion into an empty composer (never sends it).
    const ghost = acceptGhost(el.value, suggestion, e.key, composing || e.isComposing, pickerOpen);
    if (ghost !== null && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setDraftAndCaret(ghost, ghost.length);
      return;
    }
    // Arrows step over a pill in one go.
    if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && selStart === selEnd && !pickerOpen) {
      const right = e.key === "ArrowRight";
      const p = pillsRef.current.find((x) => (right ? x.start === selStart : x.end === selStart));
      if (p) {
        e.preventDefault();
        const ix = right ? p.end : p.start;
        el.setSelectionRange(ix, ix);
        setCursor(ix);
        return;
      }
    }
    // A command's card above the composer: Esc takes the command out.
    if (e.key === "Escape" && slashCard && !pickerOpen) {
      e.preventDefault();
      clearComposer();
      return;
    }
    if (pickerOpen) {
      if (e.key === "Escape") {
        e.preventDefault();
        if (!dropMultiAddTrigger()) setDismissedAt(active?.start ?? null);
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setHighlighted((h) => (h + step + rows.length) % rows.length);
        return;
      }
      // Right opens an agent's models, Left closes them (back onto the agent row).
      // Anywhere else the arrows move the caret as usual.
      if ((e.key === "ArrowRight" || e.key === "ArrowLeft") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const hi = Math.min(highlighted, rows.length - 1);
        const row = rows[hi];
        if (row?.kind === "agent" && (e.key === "ArrowRight") !== row.group.expanded) {
          e.preventDefault();
          setAgentOpen(row.group.key, e.key === "ArrowRight");
          return;
        }
        if (e.key === "ArrowLeft" && row?.kind === "model" && row.child && row.groupKey) {
          e.preventDefault();
          const groupIx = rows.findIndex((r) => r.kind === "agent" && r.group.key === row.groupKey);
          setAgentOpen(row.groupKey, false);
          if (groupIx >= 0) setHighlighted(groupIx);
          return;
        }
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        const row = rows[Math.min(highlighted, rows.length - 1)];
        if (row) {
          e.preventDefault();
          // A session command typed out in full: the second Enter would only repeat it, so this one runs it.
          if (e.key === "Enter" && row.kind === "slash" && enterRunsTypedSlash(draft, row.command)) void handleSend();
          else choose(row);
          return;
        }
      }
    }
    // Keyboards: Enter sends, Shift+Enter is a new line; in a code block Enter
    // is a new line too. Touch keyboards: Return is a new line. New lines
    // continue lists (see beforeinput).
    if (e.key === "Enter" && !e.shiftKey && !isCoarsePointer() && !inFence(el.value, selStart)) {
      e.preventDefault();
      void handleSend();
      return;
    }
    if (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const edit = indentEdit(el.value, selStart, selEnd, e.shiftKey);
      if (edit) {
        e.preventDefault();
        applyEdit(edit);
      }
      return;
    }
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const edit = moveLinesEdit(el.value, selStart, selEnd, e.key === "ArrowUp");
      if (edit) {
        e.preventDefault();
        applyEdit(edit);
      }
    }
  };

  // Tapping a row must not take focus from the text box (that would drop the keyboard).
  const keepFocus = (e: Event) => {
    lastPointerType.current = pointerTypeOf(e);
    e.preventDefault();
  };
  /** Shift+click acts and keeps the picker open (not for touch). */
  const keep = (e: MouseEvent) => keepMenuOpen(e.shiftKey, pointerTypeOf(e) ?? lastPointerType.current);

  const groupMentionByProvider = active?.kind === "mention" && active.query.trim() === "";

  const renderRow = (row: PickerRow, ix: number) => {
    const isActive = ix === highlighted;
    const cls = isActive ? "picker-row picker-row-active" : "picker-row";

    if (row.kind === "slash") {
      const cmd = row.command;
      return (
        <button
          key={`cmd-${cmd.name}`}
          type="button"
          role="option"
          aria-selected={isActive}
          class={`${cls} picker-cmd-row`}
          onPointerDown={keepFocus}
          onClick={() => choose(row)}
        >
          <Icon
            name={cmd.icon}
            class={isActive ? "icon-sm picker-cmd-icon picker-cmd-icon-active" : "icon-sm picker-cmd-icon"}
          />
          <span class="picker-cmd-copy">
            <span class="picker-cmd-name">
              /{cmd.name}
              {cmd.hint && <span class="picker-cmd-hint">{cmd.hint}</span>}
            </span>
            <span class="picker-sub">{cmd.description}</span>
          </span>
        </button>
      );
    }

    if (row.kind === "agentCmd") {
      const cmd = row.command;
      return (
        <button
          key={`acmd-${cmd.name}`}
          type="button"
          role="option"
          aria-selected={isActive}
          class={`${cls} picker-cmd-row picker-agent-cmd-row`}
          onPointerDown={keepFocus}
          onClick={() => choose(row)}
        >
          {targetModel && <ProviderLogo provider={targetModel.provider} size="xs" class="picker-cmd-logo" />}
          <span class="picker-cmd-copy">
            <span class="picker-cmd-name">
              /{cmd.name}
              {cmd.argumentHint && <span class="picker-cmd-hint">{cmd.argumentHint}</span>}
            </span>
            {cmd.description && <span class="picker-sub">{cmd.description}</span>}
          </span>
        </button>
      );
    }

    if (row.kind === "agent") {
      const g = row.group;
      const first = g.models[0]!;
      return (
        <div
          key={`a-${g.key}`}
          role="option"
          aria-selected={isActive}
          aria-expanded={g.expanded}
          class={`${cls} picker-model-row picker-agent-row`}
          onPointerDown={keepFocus}
          onClick={() => setAgentOpen(g.key, !g.expanded)}
        >
          <ProviderLogo provider={first.provider} size="sm" />
          <span class="picker-model-copy">
            <span class="picker-model-name">{g.label}</span>
            <span class="picker-sub">{`@${g.alias} · ${g.models.length} models`}</span>
          </span>
          <Icon name={g.expanded ? "caret-down" : "caret-right"} class="icon-xs picker-agent-caret" />
        </div>
      );
    }

    if (row.kind === "model") {
      const { model: m, reasoning } = row.entry;
      if (row.isSubRow && reasoning) {
        const isDefault = reasoning === m.defaultReasoning;
        return (
          <button
            key={`m-${m.provider}-${m.id}-${reasoning}`}
            type="button"
            role="option"
            aria-selected={isActive}
            class={`${cls} picker-effort-subrow`}
            onPointerDown={keepFocus}
            onClick={(e) => choose(row, keep(e))}
          >
            <span class="picker-effort-branch" aria-hidden="true">↳</span>
            <span class={`effort-pill effort-pill-${reasoning}`}>{reasoningLabel(reasoning)}</span>
            {isDefault && <span class="picker-effort-default">default</span>}
          </button>
        );
      }

      const badgeLevel = reasoning ?? (m.supportsReasoning ? m.defaultReasoning : null);
      const canExpandInline =
        groupMentionByProvider && reasoning === null && reasoningLevels(m).length >= 2;
      const k = modelKey(m);
      const isExpanded = expandedModelKey === k;

      return (
        <div
          key={`m-${m.provider}-${m.id}-${reasoning ?? "base"}`}
          role="option"
          aria-selected={isActive}
          class={row.child ? `${cls} picker-model-row picker-row-child` : `${cls} picker-model-row`}
          onPointerDown={keepFocus}
          onClick={(e) => choose(row, keep(e))}
        >
          <ProviderLogo provider={m.provider} size="sm" />
          <span class="picker-model-copy">
            <span class="picker-model-name">
              {modelLabel(m)}
              {m.nickname?.trim() && <span class="picker-model-realname">{m.displayName}</span>}
            </span>
            <span class="picker-sub">{modelRowSubtitle(m, row.child)}</span>
          </span>
          {pills.some((p) => p.handle === handleFor(m, reasoning)) && (
            <Icon name="check" class="icon-xs picker-pilled" aria-label="In the message" />
          )}
          {badgeLevel && (
            canExpandInline ? (
              <button
                type="button"
                class={`effort-pill effort-pill-${badgeLevel} effort-pill-btn${isExpanded ? " effort-pill-open" : ""}`}
                aria-expanded={isExpanded}
                aria-label={`Choose reasoning effort for ${m.displayName}`}
                title="Pick reasoning effort"
                onPointerDown={keepFocus}
                onClick={(e) => {
                  e.stopPropagation();
                  setExpandedModelKey((cur) => (cur === k ? null : k));
                }}
              >
                {reasoningLabel(badgeLevel)}
              </button>
            ) : (
              <span class={`effort-pill effort-pill-${badgeLevel}`}>
                {reasoningLabel(badgeLevel)}
              </span>
            )
          )}
        </div>
      );
    }

    if (row.kind === "instance") {
      const r = row.instance;
      return (
        <button
          key={`sub-${r.id}`}
          type="button"
          role="option"
          aria-selected={isActive}
          class={cls}
          title={r.title || undefined}
          onPointerDown={keepFocus}
          onClick={() => choose(row)}
        >
          {r.running ? <span class="pulse-dot" aria-hidden="true" /> : <Icon name="arrow-bend-down-right" class="icon-sm picker-file-icon" />}
          <span class="picker-name">{r.label}</span>
          {r.title && <span class="picker-sub picker-place">{r.title}</span>}
        </button>
      );
    }

    if (row.kind === "device") {
      const d = row.device;
      return (
        <button
          key={`dev-${d.id}`}
          type="button"
          role="option"
          aria-selected={isActive}
          class={d.online ? `${cls} picker-device-row is-online` : `${cls} picker-device-row`}
          title={d.hostName ? `${d.name} (${d.hostName})` : undefined}
          onPointerDown={keepFocus}
          onClick={() => choose(row)}
        >
          <Icon name={osIconName(d.os)} class="icon-sm picker-file-icon" />
          <span class="picker-device-name">{d.name}</span>
          <span class="picker-sub picker-device-detail">{d.detail}</span>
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
          aria-selected={isActive}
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
        key={`macro-${m.id}`}
        role="option"
        aria-selected={isActive}
        class={isSkill && !enabled ? `${cls} picker-macro-off` : cls}
        onPointerDown={keepFocus}
        onClick={(e) => choose(row, keep(e))}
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

  const pickerTitle =
    active?.kind === "slash" ? "Commands" : active?.kind === "macro" ? "Macros" : "Mention";
  const pickerQueryBadge =
    active?.kind === "slash"
      ? `/${active.query}`
      : active?.kind === "macro"
        ? `$${active.query}`
        : active?.kind === "mention"
          ? `@${active.query}`
          : null;

  let lastProvider: string | null = null;
  const hasRemoteModels = allModels.some((m) => Boolean(m.device));
  const localDeviceName = daemonIdentity.value?.deviceName || hostName.value || "This device";

  // A Claude subagent's tab: messages go to it while it runs; once it has finished they can't.
  const vendorSub = vendorSubagentComposer(activeSession.value?.subagents ?? [], activeSubagentId.value);
  if (vendorSub === "finished") {
    return (
      <div class="composer-readonly">
        <strong>Subagent finished</strong>
        <span>This Claude subagent has finished, so messages can't reach it any more. Write to the main chat instead.</span>
      </div>
    );
  }

  return (
    <div class="composer-wrap" ref={wrapRef}>
      {slashCard && (
        <CommandCard
          input={slashCard}
          onCancel={() => {
            clearComposer();
            textareaRef.current?.focus();
          }}
        />
      )}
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

      <div
        class="composer-box"
        onFocusIn={() => {
          if (blurTimer.current) clearTimeout(blurTimer.current);
          blurTimer.current = null;
          setFocused(true);
        }}
        onFocusOut={(e) => {
          const box = e.currentTarget as HTMLElement;
          if (e.relatedTarget instanceof Node && box.contains(e.relatedTarget)) return;
          if (blurTimer.current) clearTimeout(blurTimer.current);
          blurTimer.current = setTimeout(() => {
            blurTimer.current = null;
            if (!box.contains(document.activeElement)) setFocused(false);
          }, 250);
        }}
      >
        {pickerOpen && active && (
          <div class="popover composer-picker" role="listbox" aria-label={pickerTitle}>
            <div class="picker-header">
              <span class="picker-header-title">{pickerTitle}</span>
              {pickerQueryBadge && (
                <span class={`picker-header-query picker-header-query-${active.kind}`}>
                  {pickerQueryBadge}
                </span>
              )}
            </div>
            <div class="picker-list" ref={pickerListRef}>
              {rows.map((row, ix) => {
                let providerHeading: string | null = null;
                let deviceHeading: { label: string; remote: boolean } | null = null;
                const headed =
                  groupMentionByProvider &&
                  ((row.kind === "model" && !row.isSubRow && !row.child) || row.kind === "agent");
                if (headed) {
                  const m = row.kind === "agent" ? row.group.models[0]! : row.entry.model;
                  if (hasRemoteModels) {
                    // Linked devices in the list: one heading per device, as in the model sheet.
                    const k = m.device?.id ?? "__local__";
                    if (lastProvider !== k) {
                      lastProvider = k;
                      const rtt = m.device ? peers.value.find((p) => p.deviceId === m.device!.id)?.rttMs : undefined;
                      deviceHeading = m.device
                        ? { label: rtt != null ? `${m.device.name} · ${Math.round(rtt)} ms` : m.device.name, remote: true }
                        : { label: `${localDeviceName} · This device`, remote: false };
                    }
                  } else {
                    // An agent row names itself; it heads its own "Agents" run.
                    const p = row.kind === "agent" ? "__agents__" : m.provider;
                    if (lastProvider !== p) {
                      lastProvider = p;
                      providerHeading = p;
                    }
                  }
                }
                return (
                  <Fragment key={ix}>
                    {deviceHeading && (
                      <div class="picker-heading picker-device-heading">
                        <Icon name={deviceHeading.remote ? "link" : "laptop"} class="icon-2xs" />
                        {deviceHeading.label}
                      </div>
                    )}
                    {providerHeading === "__agents__" && <div class="picker-heading">Agents</div>}
                    {providerHeading && providerHeading !== "__agents__" && (
                      <div
                        class="picker-heading picker-provider-heading"
                        data-provider-brand={providerBrandKey(providerHeading)}
                      >
                        <span
                          class="model-group-dot"
                          data-provider-brand={providerBrandKey(providerHeading)}
                          aria-hidden="true"
                        />
                        {providerLabel(providerHeading)}
                      </div>
                    )}
                    {row.kind === "instance" && rows[ix - 1]?.kind !== "instance" && (
                      <div class="picker-heading">Subagents</div>
                    )}
                    {row.kind === "file" && rows[ix - 1]?.kind !== "file" && (
                      <div class="picker-heading">Files</div>
                    )}
                    {row.kind === "device" && rows[ix - 1]?.kind !== "device" && (
                      <div class="picker-heading">Devices</div>
                    )}
                    {row.kind === "agentCmd" && rows[ix - 1]?.kind !== "agentCmd" && targetModel && (
                      <div class="picker-heading">{providerLabel(targetModel.provider)}</div>
                    )}
                    {renderRow(row, ix)}
                  </Fragment>
                );
              })}
            </div>
          </div>
        )}

        <div class="composer-field">
          <ComposerMirror lines={mirror} mirrorRef={mirrorRef} />
          <textarea
            ref={textareaRef}
            class={ghostOn ? "composer-input composer-input-ghost" : "composer-input"}
            rows={1}
            value={draft}
            onInput={(e) => {
              const el = e.target as HTMLTextAreaElement;
              // Keep pills atomic (a cut pill goes whole); undo and redo bring theirs back.
              const kind = (e as InputEvent).inputType;
              const restored =
                kind === "historyUndo" || kind === "historyRedo" ? pillHistory.current.lookup(el.value) : undefined;
              const r = restored
                ? { text: el.value, pills: restored, cursor: el.selectionStart ?? el.value.length }
                : reconcilePills({ text: draft, pills: pillsRef.current }, el.value, el.selectionStart ?? undefined);
              setPills(r.pills);
              pillHistory.current.record(r);
              if (r.text !== el.value) setDraftAndCaret(r.text, r.cursor);
              else {
                setDraft(el.value);
                setCursor(el.selectionStart ?? el.value.length);
              }
              if (
                dismissedAt !== null &&
                !el.value.startsWith("/") &&
                !el.value.includes("@") &&
                !el.value.includes("$")
              ) {
                setDismissedAt(null);
              }
            }}
            onKeyDown={(e) => {
              caretBeforeKey.current = textareaRef.current?.selectionStart ?? null;
              handleKeyDown(e);
            }}
            onKeyUp={() => syncCaret(caretBeforeKey.current ?? undefined)}
            onClick={(e) => {
              // A click on a pill opens its model's card; the caret goes to its edge.
              const el = e.currentTarget as HTMLTextAreaElement;
              const caret = el.selectionStart ?? 0;
              const hit = el.selectionEnd === caret ? pillAtPoint(mirrorRef.current, pills, caret, e.clientX, e.clientY) : null;
              syncCaret();
              const device = hit ? pillDevice(hit) : null;
              if (device) {
                openDevicesSheet(device);
                return;
              }
              const h = hit ? parseModelHandle(hit.handle) : null;
              if (h) openModelProfile(h, mirrorRef.current);
            }}
            onContextMenu={(e) => {
              // A device pill: its own menu (Mention, Open Devices, Copy name / ssh command).
              if (e.shiftKey) return;
              const hit = devicePillAtPoint(mirrorRef.current, draft, pills, e.clientX, e.clientY);
              const id = hit ? pillDevice(hit) : null;
              if (!id) return;
              e.preventDefault();
              const facts = deviceMenuFacts(thisDevice.value, isOwner.value ? peers.value : [], id);
              openContextMenu(
                { label: "Device", title: facts.name, target: e.currentTarget as HTMLElement, entries: pillMenu({ kind: "device", ...facts }) },
                { x: e.clientX, y: e.clientY },
                pointerTypeOf(e) === "touch" ? "touch" : "mouse",
                e.currentTarget as HTMLElement,
              );
            }}
            onSelect={() => {
              const el = textareaRef.current;
              // A lone caret never rests in a pill; ranges settle on keyup and click.
              if (el && el.selectionStart === el.selectionEnd) syncCaret(cursor);
              else if (el) setCursor(el.selectionEnd ?? 0);
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onScroll={syncMirror}
            placeholder={ghostOn ? suggestion! : vendorSub === "open" ? "Message the subagent…" : busy ? "Steer the agent…" : "Message…"}
            aria-label="Message"
            enterkeyhint={isCoarsePointer() ? "enter" : "send"}
          />
        </div>

        <div ref={toolbarRef} class={rowOpen ? "composer-toolbar" : "composer-toolbar composer-toolbar-rest"}>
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

          <ComposerChip
            model={targetModel}
            name={chipShownName}
            reasoning={targetReasoning}
            showEffort={rowFit.effort}
            adapters={isOwner.value ? adaptersText(activeSession.value, targetModel) : null}
            picked={leadingMentions.length > 0 || Boolean(choice)}
            onOpen={() => setModelSheetOpen(true)}
          />

          {rowFit.folder && activeSession.value && (
            <span class="composer-folder">
              <FolderChip session={activeSession.value} onUnset={() => void unsetSessionFolder(activeSession.value!.id)} />
            </span>
          )}

          <div class="composer-actions">
            <ContextRing />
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
            <SendButton
              disabled={!canSend}
              busy={busy}
              onSend={() => void handleSend()}
              onSendWithoutFollowUp={() => void handleSend({ noFollowUp: true })}
            />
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
        <ComposerSheet
          current={targetModel}
          name={chipName ?? null}
          currentReasoning={targetReasoning}
          pilled={pills.map((p) => p.handle)}
          onPick={pickModel}
          folderInRow={rowFit.folder}
          onUnsetFolder={() => void unsetSessionFolder(activeSession.value!.id)}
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

/** A vendor agent on a linked device: it runs in a session there, never as a mention here. */
function runsOnPeer(m: ModelInfo): m is ModelInfo & { device: NonNullable<ModelInfo["device"]> } {
  return m.runsOn === "remote-session" && Boolean(m.device);
}
