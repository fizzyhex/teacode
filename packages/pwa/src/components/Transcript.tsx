import { signal } from "@preact/signals";
import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { hasFileToken } from "../lib/composer.ts";
import { formatClockTime } from "../lib/format.ts";
import { fetchSessionFile } from "../lib/files.ts";
import { extractMediaRelativePath, fetchAuthenticatedMedia } from "../lib/media.ts";
import type {
  AskInfo,
  ChatSection,
  CompactionInfo,
  MediaAttachment,
  ToolReview,
  ToolRunInfo,
  TurnInfo,
  UserMessage,
} from "../lib/protocol.ts";
import {
  activeSession,
  activeSubagentId,
  canDrive,
  currentThinking,
  editUnreadMessage,
  isAuthorOf,
  isCurrentTurnActive,
  models,
  retractUnreadMessage,
  isOwner,
  sendUnreadNow,
  storedAuth,
  toolOutputs,
  undoMemoryChange,
} from "../state/store.ts";
import { useConfirmTap } from "./useConfirmTap.ts";
import { CompactionBreak, CompactingBreak } from "./CompactionBreak.tsx";
import { compactionInProgress } from "../state/context.ts";
import { DeliveryTicks } from "./DeliveryTicks.tsx";
import { NO_FOLLOW_UP_LABEL, shouldShowDeliveryTicks } from "../lib/delivery.ts";
import { hiddenSwitchRowIds } from "../lib/handover.ts";
import { holdLine } from "../lib/line-hold.ts";
import { dropReadWrappers, imageRuns, type ReadRowInfo } from "../lib/read-rows.ts";
import { formatTurnSummary, groupFolded, planTurnTools, turnEntries, type TurnFold } from "../lib/turn-tools.ts";
import { groupReplies, sectionByline, type ReplyGroup } from "../lib/section-author.ts";
import { ReplyCard, type ReplyPart } from "./ReplyCard.tsx";
import { AskCard } from "./AskCard.tsx";
import { SiteChips } from "./SiteChips.tsx";
import { TipNote } from "./TipNote.tsx";
import { shownDeviceTip } from "../state/tips.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { FileChip, UserText, useUserMessageMenu } from "./MessageBody.tsx";
import { useContextMenu } from "./ContextMenu.tsx";
import { imageMenu, toolRowMenu } from "../lib/context-menus.ts";
import { item as menuItem } from "../lib/context-menu.ts";
import { reviewDetail, reviewSummary } from "../lib/approvals.ts";
import { allowDeniedTool } from "../state/approvals.ts";
import { CommandText, OutputText } from "./RichCode.tsx";
// Model pills and the profile card (composer stream).
import { implicitRouteTitle, plainText } from "../lib/pills.ts";
import { PillField } from "./PillField.tsx";
import {
  MessageActionBar,
  shouldIgnoreMessageTap,
  useCopyFeedback,
  type MessageActionItem,
} from "./MessageActionBar.tsx";

/** SVG can carry script: shown only through <img> (which never runs it), never opened as a page. */
function isSvgPath(rawPath: string): boolean {
  return /\.svg$/i.test(rawPath.trim());
}

const svgImageUrls = new Map<string, Promise<string | null>>();

/**
 * The daemon sends SVG as text/plain so it can't run as a page. Re-type the
 * bytes as an image for <img>, which renders SVG without running any script.
 */
function svgImageUrl(blobUrl: string): Promise<string | null> {
  let pending = svgImageUrls.get(blobUrl);
  if (!pending) {
    pending = fetch(blobUrl)
      .then((res) => res.blob())
      .then((blob) => URL.createObjectURL(new Blob([blob], { type: "image/svg+xml" })))
      .catch(() => null);
    svgImageUrls.set(blobUrl, pending);
  }
  return pending;
}

function AuthenticatedImage({
  sessionId,
  rawPath,
  alt,
}: {
  sessionId: string;
  rawPath: string;
  alt: string;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const token = storedAuth.value?.token ?? "";
  const svg = isSvgPath(rawPath);
  // Desktop: the picture's menu (an SVG never opens as a page of its own).
  const picRef = useRef<HTMLElement>(null);
  useContextMenu(
    picRef,
    () => ({ label: "Image", title: alt, sessionId, target: picRef.current, entries: imageMenu({ path: rawPath, canView: !svg }) }),
    { longPress: ".media-img" },
  );

  useEffect(() => {
    let active = true;
    setFailed(false);
    // A picture in the session's own media folder comes from there; any other
    // (a `tc read` of a file anywhere) through the file route, which serves what
    // an agent's tool call read.
    const load = extractMediaRelativePath(sessionId, rawPath)
      ? fetchAuthenticatedMedia(sessionId, rawPath, token)
      : fetchSessionFile(sessionId, rawPath, token).then((r) => r.file?.url ?? null);
    void load
      .then((url) => (url && svg ? svgImageUrl(url) : url))
      .then((url) => {
        if (!active) return;
        if (url) setSrc(url);
        else setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [sessionId, rawPath, token, svg]);

  if (failed) {
    return <span class="media-fallback">{alt}</span>;
  }
  if (!src) {
    return <span class="media-placeholder">Loading image…</span>;
  }
  const img = <img src={src} alt={alt} class="media-img" loading="lazy" />;
  // An SVG opened as a page would run on the app's origin: inline only.
  if (svg)
    return (
      <span ref={picRef} class="media-link">
        {img}
      </span>
    );
  return (
    <a ref={picRef as RefObject<HTMLAnchorElement>} href={src} target="_blank" rel="noopener noreferrer" class="media-link">
      {img}
    </a>
  );
}

function AttachmentRow({
  sessionId,
  attachments,
}: {
  sessionId: string;
  attachments: MediaAttachment[];
}) {
  return (
    <div class="media-grid">
      {attachments.map((att) =>
        att.kind === "image" ? (
          <AuthenticatedImage
            key={att.id}
            sessionId={sessionId}
            rawPath={att.displayPath || att.path}
            alt={att.originalFilename || att.name}
          />
        ) : (
          <span key={att.id} class="chip">
            <Icon name="paperclip" class="icon-xs" />
            <span>{att.originalFilename || att.name}</span>
          </span>
        ),
      )}
    </div>
  );
}

function UserMessageBubble({
  sessionId,
  message,
  actionBarVisible,
  actionBarDocked,
  onSelect,
}: {
  sessionId: string;
  message: UserMessage;
  actionBarVisible: boolean;
  actionBarDocked: boolean;
  onSelect: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.text);
  const [busy, setBusy] = useState(false);
  const [copied, triggerCopy] = useCopyFeedback();
  const [retractArmed, retractTap] = useConfirmTap(() => void retractUnreadMessage(message.id));
  const bubbleRef = useRef<HTMLElement>(null);

  const isUnread = message.delivery === "unread";
  const mine = isAuthorOf(message.author?.id);
  // Sent without follow-up: sending it now would defeat the point.
  const canSendNow = isUnread && !message.noFollowUp && (mine || canDrive.value);
  // Name other people's messages; your own need no label.
  // Except from Discord: there, even the owner's messages say where they came from.
  const fromDiscord = message.author?.via === "discord";
  const showAuthor =
    message.author && (fromDiscord || (!mine && (message.author.kind === "guest" || message.sender !== "parent")));
  const files = message.files ?? [];
  // Files are highlighted where the text names them; list only any it doesn't.
  const unnamedFiles = files.filter((f) => !hasFileToken(message.text, f.label));

  const saveEdit = async () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    setBusy(true);
    try {
      await editUnreadMessage(message.id, trimmed);
      setEditing(false);
    } finally {
      setBusy(false);
    }
  };

  const startEdit = () => {
    setDraft(message.text);
    setEditing(true);
  };
  useUserMessageMenu(bubbleRef, sessionId, {
    message,
    plain: plainText(message.text, models.value, activeSession.value?.subagents),
    mine,
    canSendNow,
    editing,
    onEdit: startEdit,
  });

  const actions: MessageActionItem[] = [
    {
      id: "copy",
      label: copied ? "Copied" : "Copy",
      icon: copied ? "check" : "copy",
      tone: copied ? "leaf" : "default",
      onAction: () => triggerCopy(plainText(message.text, models.value, activeSession.value?.subagents)),
    },
  ];
  if (isUnread && mine) {
    actions.push(
      {
        id: "retract",
        label: retractArmed ? "Tap again to retract" : "Retract",
        icon: "trash",
        tone: "danger",
        armed: retractArmed,
        onAction: retractTap,
      },
      {
        id: "edit",
        label: "Edit",
        icon: "pencil-simple",
        onAction: startEdit,
      },
    );
  }
  if (canSendNow) {
    actions.push({
      id: "send-now",
      label: "Send now",
      icon: "paper-plane-right-fill",
      tone: "leaf",
      onAction: () => void sendUnreadNow(message.id),
    });
  }

  return (
    <article
      ref={bubbleRef}
      class={isUnread ? "msg-row msg-row-user msg-row-unread" : "msg-row msg-row-user"}
      aria-label="User message"
      onClick={(e) => {
        if (!editing && !shouldIgnoreMessageTap(e.target)) {
          onSelect();
        }
      }}
    >
      <div class="msg-user-card" title={implicitRouteTitle(message, models.value) ?? undefined}>
        {showAuthor && message.author && (
          <div class="msg-user-meta">
            <span class="author-tag">
              {fromDiscord && message.author.avatarUrl && (
                <img class="author-avatar" src={message.author.avatarUrl} alt="" width={14} height={14} loading="lazy" referrerpolicy="no-referrer" />
              )}
              {message.author.name}
              {fromDiscord ? <span class="author-via">· Discord</span> : message.author.kind === "guest" ? " · Guest" : ""}
            </span>
          </div>
        )}

        {editing ? (
          <div class="msg-edit-box">
            <PillField multiline class="textarea" rows={2} value={draft} onChange={setDraft} />
            <div class="msg-edit-actions">
              <button
                type="button"
                class="btn btn-primary btn-xs"
                disabled={busy}
                onClick={() => void saveEdit()}
              >
                Save
              </button>
              <button
                type="button"
                class="btn btn-secondary btn-xs"
                onClick={() => {
                  setDraft(message.text);
                  setEditing(false);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <UserText sessionId={sessionId} message={message} />
        )}

        {message.attachments && message.attachments.length > 0 && (
          <AttachmentRow sessionId={sessionId} attachments={message.attachments} />
        )}

        {unnamedFiles.length > 0 && (
          <div class="file-refs">
            {unnamedFiles.map((f) => (
              <FileChip key={f.path} sessionId={sessionId} file={f} />
            ))}
          </div>
        )}

        <div class="msg-user-footer">
          {message.noFollowUp && (
            <span class="msg-no-follow-up" title={NO_FOLLOW_UP_LABEL} aria-label={NO_FOLLOW_UP_LABEL} role="img">
              <Icon name="bell-slash" class="icon-xs" />
            </span>
          )}
          <span class="msg-time">{formatClockTime(message.timestamp)}</span>
          {shouldShowDeliveryTicks(message) && (
            <DeliveryTicks
              delivery={message.delivery}
              sentAt={message.timestamp}
              readAt={message.readAt}
              noFollowUp={message.noFollowUp}
            />
          )}
        </div>
      </div>

      {!editing && (
        <MessageActionBar
          actions={actions}
          align="right"
          visible={isUnread || actionBarVisible}
          docked={actionBarDocked}
          ariaLabel="User message actions"
        />
      )}
    </article>
  );
}

/** Same words as the desktop: quiet when it went well, said plainly when it didn't. */
export function toolStatusLabel(tool: ToolRunInfo): string | null {
  switch (tool.status) {
    case "backgrounded":
      return "Background";
    case "interrupted":
      return "Stopped";
    case "failed":
      return typeof tool.exitCode === "number" && tool.exitCode !== 0 ? `exit ${tool.exitCode}` : "Failed";
    case "completed":
      return typeof tool.exitCode === "number" && tool.exitCode !== 0 ? `exit ${tool.exitCode}` : null;
    default:
      return null;
  }
}

function toolStatusIcon(tool: ToolRunInfo): IconName {
  switch (tool.status) {
    case "backgrounded":
      return "stack";
    case "interrupted":
      return "pause";
    case "failed":
      return "x";
    default:
      return toolKindIcon(tool.tool);
  }
}

/** A finished tool shows what kind of thing it did, tinted green. */
function toolKindIcon(tool: string): IconName {
  switch (tool) {
    case "bash":
    case "shell":
      return "terminal";
    case "read":
      return "file-text";
    case "edit":
    case "write":
      return "pencil-simple";
    case "skill":
      return "book-open";
    case "memory":
      return "stack";
    default:
      return "check";
  }
}

type ImageTool = ReadRowInfo & { title?: string };

/** The file's own name, whichever way round the path is written. */
function imageFileName(tool: ImageTool): string {
  const path = tool.imagePath || tool.mediaPath || "";
  return path.split(/[\\/]/).filter(Boolean).pop() || tool.title || tool.tool;
}

/**
 * Images a read (or a capture) brought in, drawn as themselves, side by side
 * (desktop: the image tiles of `ConvRow::Images`), however the agent ran it.
 */
function ReadImages({ sessionId, tools }: { sessionId: string; tools: ImageTool[] }) {
  return (
    <div class="read-images">
      {tools.map((tool) => {
        const path = tool.imagePath || tool.mediaPath || "";
        const name = imageFileName(tool);
        return (
          <figure key={tool.id} id={`tool-${tool.id}`} class="read-image" title={path}>
            <AuthenticatedImage sessionId={sessionId} rawPath={path} alt={name} />
            <figcaption class="read-image-name">{name}</figcaption>
          </figure>
        );
      })}
    </div>
  );
}

function ToolRunRow({ sessionId, tool }: { sessionId: string; tool: ToolRunInfo }) {
  const review = tool.review;
  const denied = review?.decision === "deny";
  // A denial is open while its turn runs (its reason and the Allow buttons), then folds to one row.
  const [expanded, setExpanded] = useState(() => denied && isCurrentTurnActive.value);
  // Streamed while this client watched; otherwise what the daemon kept (after a reload).
  const streamedOutput = toolOutputs.value[tool.id] ?? tool.output;
  const mediaPath = tool.mediaPath || tool.imagePath;
  // A delegation's card (a teacode or Claude subagent): opens that subagent's tab.
  const delegatedTo =
    tool.tool === "delegate" && tool.path ? activeSession.value?.subagents.find((s) => s.id === tool.path) : undefined;
  const hasDetails = Boolean(
    denied || tool.command || tool.detail || tool.diff || streamedOutput || mediaPath || tool.path,
  );

  const label = denied ? "denied" : toolStatusLabel(tool);
  // How it was reviewed: on hover (title) and long-press (the menu's title).
  const reviewLine = review ? reviewSummary(review) : undefined;
  // Desktop: the tool row's menu (copy its command or log path).
  const rowRef = useRef<HTMLDivElement>(null);
  useContextMenu(
    rowRef,
    (origin) => {
      if (!origin.closest(".tool-summary")) return null;
      const entries = toolRowMenu({ ...tool, canDrive: canDrive.value });
      return {
        label: "Tool",
        ...(reviewLine ? { title: reviewLine } : {}),
        sessionId,
        entries:
          entries.length === 0 && reviewLine
            ? [menuItem("Copy review", { type: "copy", text: reviewLine, what: "Review" }, { icon: "copy" })]
            : entries,
      };
    },
    { longPress: ".tool-summary" },
  );

  // A memory save or delete: Undo on the row (owner), "undone" once it was.
  const memoryUndo = tool.memoryUndo;
  const undone = memoryUndo?.undone === true;
  const [undoing, setUndoing] = useState(false);
  const undo = async () => {
    setUndoing(true);
    try {
      await undoMemoryChange(sessionId, tool.id, activeSubagentId.value ?? undefined);
    } finally {
      setUndoing(false);
    }
  };

  return (
    <div
      ref={rowRef}
      id={`tool-${tool.id}`}
      class={`tool-row tool-row-${tool.status}${denied ? " tool-row-denied" : ""}${memoryUndo ? " tool-row-undoable" : ""}${undone ? " tool-row-undone" : ""}`}
    >
      {memoryUndo && (
        <span class="tool-row-action">
          {undone ? (
            <span class="tool-undone">Undone</span>
          ) : isOwner.value ? (
            <button
              type="button"
              class="tool-undo"
              disabled={undoing}
              onClick={() => void undo()}
              title="Put this memory back as it was"
            >
              Undo
            </button>
          ) : null}
        </span>
      )}
      <button
        type="button"
        class="tool-summary"
        onClick={() => hasDetails && setExpanded((e) => !e)}
        disabled={!hasDetails}
        aria-expanded={hasDetails ? expanded : undefined}
        title={reviewLine}
      >
        <span class={`tool-status-icon tool-status-${denied ? "denied" : tool.status}`}>
          {denied ? (
            <Icon name="shield-fill" class="icon-xs" />
          ) : tool.status === "running" ? (
            <span class="pulse-dot" aria-hidden="true" />
          ) : (
            <Icon name={toolStatusIcon(tool)} class="icon-xs" />
          )}
        </span>
        <span class="tool-name">{tool.tool}</span>
        <span
          class={denied ? "tool-title tool-title-denied" : tool.status === "running" ? "tool-title shimmer-text" : "tool-title"}
        >
          {tool.title}
        </span>

        {(tool.addedLines !== undefined || tool.removedLines !== undefined) && (
          <span class="tool-diff-counts">
            {tool.addedLines ? <span class="diff-add">+{tool.addedLines}</span> : null}
            {tool.removedLines ? <span class="diff-del">-{tool.removedLines}</span> : null}
          </span>
        )}

        {label && <span class={`tool-state tool-state-${denied ? "denied" : tool.status}`}>{label}</span>}

        {hasDetails && <Icon name="caret-down" class="tool-chevron icon-xs" />}
      </button>

      <SiteChips tool={tool} />

      {expanded && hasDetails && (
        <div class="tool-details">
          {denied && review && <DeniedReview sessionId={sessionId} toolId={tool.id} review={review} />}
          {tool.command && <CommandText command={tool.command} />}
          {delegatedTo ? (
            <button type="button" class="tool-open-subagent" onClick={() => (activeSubagentId.value = delegatedTo.id)}>
              <Icon name="arrow-square-out" class="icon-xs" />
              Open {delegatedTo.title || "the subagent"}
            </button>
          ) : (
            tool.path && !tool.command && <div class="tool-path">{tool.path}</div>
          )}
          {tool.detail && <div class="tool-detail-text">{tool.detail}</div>}
          {tool.diff && <pre class="tool-pre tool-pre-diff">{tool.diff}</pre>}
          {streamedOutput && <OutputText command={tool.command} output={streamedOutput} />}
          {mediaPath && (!tool.mediaKind || tool.mediaKind === "image") && (
            <AuthenticatedImage sessionId={sessionId} rawPath={mediaPath} alt={tool.title} />
          )}
        </div>
      )}
    </div>
  );
}

/** A reviewer's denial: why, who and how fast, and the way past it (drivers only). */
function DeniedReview({ sessionId, toolId, review }: { sessionId: string; toolId: string; review: ToolReview }) {
  const [busy, setBusy] = useState(false);
  const allow = async (always: boolean) => {
    setBusy(true);
    try {
      await allowDeniedTool(sessionId, toolId, always);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="tool-review-denied">
      {review.reason && (
        <div class="tool-review-reason">
          <span class="tool-review-key">Reviewer:</span> {review.reason}
        </div>
      )}
      <div class="tool-review-meta">{reviewDetail(review)}</div>
      {canDrive.value && (
        <div class="tool-review-actions">
          <button type="button" class="btn btn-secondary btn-xs" disabled={busy} onClick={() => void allow(false)}>
            Allow once
          </button>
          <button type="button" class="btn btn-secondary btn-xs" disabled={busy} onClick={() => void allow(true)}>
            Always allow this
          </button>
        </div>
      )}
    </div>
  );
}

type TimelineItem =
  | { kind: "message"; sortKey: string; order: number; data: UserMessage }
  | { kind: "section"; sortKey: string; order: number; data: ChatSection }
  | { kind: "tool"; sortKey: string; order: number; data: ToolRunInfo }
  | { kind: "ask"; sortKey: string; order: number; data: AskInfo }
  | { kind: "compaction"; sortKey: string; order: number; data: CompactionInfo }
  | { kind: "turn"; sortKey: string; order: number; data: TurnInfo }
  | { kind: "turn-error"; sortKey: string; order: number; data: TurnInfo };

export function buildTimeline(
  messages: UserMessage[],
  sections: ChatSection[],
  tools: ToolRunInfo[],
  asks: AskInfo[] = [],
  compactions: CompactionInfo[] = [],
  turns: readonly TurnInfo[] = [],
): TimelineItem[] {
  const items: TimelineItem[] = [];
  asks.forEach((a, idx) => items.push({ kind: "ask", sortKey: a.createdAt, order: 30_000 + idx, data: a }));
  compactions.forEach((c, idx) =>
    items.push({ kind: "compaction", sortKey: c.timestamp, order: 40_000 + idx, data: c }),
  );
  messages.forEach((m, idx) =>
    items.push({ kind: "message", sortKey: m.timestamp, order: idx, data: m }),
  );
  tools.forEach((t, idx) =>
    items.push({ kind: "tool", sortKey: t.startedAt, order: 10_000 + idx, data: t }),
  );
  sections.forEach((s, idx) =>
    items.push({ kind: "section", sortKey: s.createdAt, order: 20_000 + idx, data: s }),
  );
  // An ended turn's "Worked for …" line opens the turn and folds its tool calls
  // (lib/turn-tools.ts). A failed turn also says why where it ended, not only in
  // a toast that may never have been seen.
  items.push(...turnEntries(turns));
  items.sort((a, b) => {
    const cmp = a.sortKey.localeCompare(b.sortKey);
    return cmp !== 0 ? cmp : a.order - b.order;
  });
  return items;
}

export function Transcript({
  sessionId,
  home = false,
  messages,
  sections,
  tools,
  asks = [],
  turns = [],
}: {
  sessionId: string;
  /** A new session: its greeting stands in for the empty state. */
  home?: boolean;
  messages: UserMessage[];
  sections: ChatSection[];
  tools: ToolRunInfo[];
  asks?: AskInfo[];
  turns?: readonly TurnInfo[];
}) {
  // The main conversation's compactions and clears, or the subagent's clears.
  const subId = activeSubagentId.value;
  const compactions = subId
    ? activeSession.value?.subagents.find((s) => s.id === subId)?.compactions
    : activeSession.value?.compactions;
  // A shell call that is only `cd`s and `tc read`s gives way to its reads, and
  // their images are drawn as images (lib/read-rows.ts).
  const items = useMemo(
    () => dropReadWrappers(buildTimeline(messages, sections, tools, asks, compactions, turns)),
    [messages, sections, tools, asks, compactions, turns],
  );
  const imageGroups = useMemo(() => imageRuns(items), [items]);
  const compacting = compactionInProgress.value?.sessionId === sessionId && !activeSubagentId.value;
  const hiddenSwitchRows = useMemo(() => hiddenSwitchRowIds(items), [items]);
  const openTurns = openTurnTools.value;
  const folds = useMemo(
    () => planTurnTools(items, (turnId) => openTurns.has(`${sessionId}:${turnId}`)),
    [items, openTurns, sessionId],
  );
  const units = useMemo(() => groupFolded(items, folds), [items, folds]);
  // A run of replies by one model is one message, with its tool calls in it.
  const replies = useMemo(() => groupReplies(units), [units]);
  const replyKeys = useMemo(() => {
    const keys = new Map<string, string>();
    for (const r of replies) if (r.kind === "reply") for (const s of r.sections) keys.set(s.id, r.key);
    return keys;
  }, [replies]);
  const sectionKey = (id: string) => replyKeys.get(id) ?? `s-${id}`;
  const thinking = currentThinking.value;
  const active = isCurrentTurnActive.value;
  // teacode's own tip is the latest item, only while the session is idle: it
  // never sits in the way of a reply streaming in, nor moves as one grows.
  const deviceTip = active || subId ? null : shownDeviceTip.value;
  const [focusedKey, setFocusedKey] = useState<string | null>(null);

  useEffect(() => {
    setFocusedKey(null);
  }, [sessionId]);

  const latestMsgKey = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === "message") return `m-${it.data.id}`;
      if (it.kind === "section") return replyKeys.get(it.data.id) ?? `s-${it.data.id}`;
    }
    return null;
  }, [items, replyKeys]);

  // The transcript keeps a slot under its last item (see `.transcript-items`)
  // for the last message's action bar or, while a turn runs, the thinking row.
  // Neither takes room of its own there, so replies arriving and turns starting
  // or ending never shift the chat. A bar higher up (a tapped message, an
  // unread one) sits in the flow below its message.
  const last = items[items.length - 1];
  const lastKey =
    !last ||
    last.kind === "tool" ||
    last.kind === "ask" ||
    last.kind === "compaction" ||
    last.kind === "turn" ||
    last.kind === "turn-error"
      ? null
      : last.kind === "message"
        ? `m-${last.data.id}`
        : sectionKey(last.data.id);
  const dockedKey = active || deviceTip ? null : lastKey;
  const barVisible = (key: string) =>
    focusedKey !== null ? focusedKey === key : !active && key === latestMsgKey;

  const toggleFocus = (key: string) => {
    setFocusedKey((prev) => (prev === key ? null : key));
  };

  if (items.length === 0 && !active) {
    // A new session has its own greeting (HomeScene.tsx).
    if (home) return null;
    return (
      <div class="transcript-empty">
        <Icon name="teacup-fill" class="empty-mark" />
        <p class="empty-title">Ready when you are</p>
        <p class="empty-subtitle">Send a message to start this session.</p>
      </div>
    );
  }

  return (
    <div
      class="transcript-items"
      onClick={(e) => {
        if (e.target === e.currentTarget) setFocusedKey(null);
      }}
    >
      {replies.map((r) => (r.kind === "reply" ? renderReply(r) : renderUnit(r.unit)))}

      {compacting && <CompactingBreak />}

      {deviceTip && <TipNote key={`tip-${deviceTip.id}`} tip={deviceTip} />}

      {active && (
        <div class="thinking-row" role="status" aria-live="polite">
          <Icon name="sparkle" class="thinking-icon icon-xs" />
          <span class="shimmer-text">
            {thinking?.agent ? `${thinking.agent} is working…` : "Working…"}
          </span>
          {/* Reasoning from before the reply now streaming sits above it, not here. */}
          {thinking?.text && !thinking.stale && (
            <span class="thinking-snippet">
              {thinking.text.slice(-120).trim()}
            </span>
          )}
        </div>
      )}
    </div>
  );

  function renderUnit(unit: (typeof units)[number]) {
    return unit.kind === "folded" ? (
      <FoldedTools
        key={unitKey(unit)}
        open={unit.open}
        onReveal={() => setTurnToolsOpen(`${sessionId}:${unit.turnId}`, true)}
      >
        {unit.items.map(renderItem)}
      </FoldedTools>
    ) : (
      renderItem(unit.item)
    );
  }

  function unitKey(unit: (typeof units)[number]): string {
    if (unit.kind === "folded") return `f-${(unit.items[0]!.data as ToolRunInfo).id}`;
    return `${unit.item.kind}-${(unit.item.data as { id: string }).id}`;
  }

  /** One model's message: its replies, and its tool calls between and after them (lib/section-author.ts). */
  function renderReply(reply: ReplyGroup<(typeof units)[number]>) {
    const key = reply.key;
    const parts = reply.members.flatMap((unit): ReplyPart[] => {
      if (unit.kind === "item" && unit.item.kind === "section") return [{ kind: "section", section: unit.item.data }];
      const node = renderUnit(unit);
      return node ? [{ kind: "step", key: unitKey(unit), node }] : [];
    });
    return (
      <ReplyCard
        key={key}
        sessionId={sessionId}
        parts={parts}
        sections={reply.sections}
        byline={sectionByline(reply.sections[0]!, messages, models.value)}
        actionBarVisible={barVisible(key)}
        actionBarDocked={key === dockedKey}
        onSelect={() => toggleFocus(key)}
      />
    );
  }

  function renderItem(item: TimelineItem) {
        if (item.kind === "message") {
          const key = `m-${item.data.id}`;
          return (
            <UserMessageBubble
              key={key}
              sessionId={sessionId}
              message={item.data}
              actionBarVisible={barVisible(key)}
              actionBarDocked={key === dockedKey}
              onSelect={() => toggleFocus(key)}
            />
          );
        }
        if (item.kind === "compaction") {
          return <CompactionBreak key={`c-${item.data.id}`} sessionId={sessionId} compaction={item.data} />;
        }
        // Every reply is drawn in its message (renderReply).
        if (item.kind === "section") return null;
        if (item.kind === "ask") return <AskCard key={`a-${item.data.id}`} ask={item.data} />;
        if (item.kind === "turn") {
          const turnKey = `${sessionId}:${item.data.id}`;
          return (
            <TurnLine
              key={`turn-${item.data.id}`}
              turn={item.data}
              fold={folds.turns.get(item.data.id)}
              onToggle={() => setTurnToolsOpen(turnKey, !openTurnTools.value.has(turnKey))}
            />
          );
        }
        if (item.kind === "turn-error") {
          return (
            <p key={`turn-error-${item.data.id}`} class="turn-error" role="note">
              Turn failed: {item.data.error?.trim()}
            </p>
          );
        }
        // The agent's own `tc switch` run: the handover line says it already.
        if (hiddenSwitchRows.has(item.data.id)) return null;
        if (item.data.tool === "handover") {
          // `tc switch`: one quiet line ("Copilot handed over to Claude Code").
          return (
            <div key={`t-${item.data.id}`} class="handover-line">
              <Icon name="arrow-bend-down-right" class="icon-xs" />
              <span>{item.data.title}</span>
            </div>
          );
        }
        if (imageGroups.followers.has(item.data.id)) return null;
        const images = imageGroups.lead.get(item.data.id);
        if (images) return <ReadImages key={`t-${item.data.id}`} sessionId={sessionId} tools={images} />;
        return <ToolRunRow key={`t-${item.data.id}`} sessionId={sessionId} tool={item.data} />;
  }
}

/** Which ended turns' tool calls are open, by `session:turn`. Only for this page load: every turn starts folded. */
const openTurnTools = signal<ReadonlySet<string>>(new Set());

function setTurnToolsOpen(key: string, open: boolean) {
  if (openTurnTools.value.has(key) === open) return;
  const next = new Set(openTurnTools.value);
  if (open) next.add(key);
  else next.delete(key);
  openTurnTools.value = next;
}

/** True when the reader asked the system for less motion: toggles then snap. */
function reducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Applies `change` to a fold with its transitions off, and lays it out before they come back on. */
function withoutEasing(el: HTMLElement, change: () => void) {
  el.classList.add("instant");
  change();
  void el.offsetHeight;
  el.classList.remove("instant");
}

/**
 * A run of an ended turn's tool rows. Opening and folding ease the run's
 * height (a grid row going 0fr to 1fr) and opacity while the rows slide down
 * from under the "Worked for …" line, which stays where it is (see
 * `.turn-tools` in styles.css; reduced motion snaps instead). Folded, the rows stay in the
 * page, hidden until found, so the browser's find in page still reaches them
 * and opens their turn.
 */
function FoldedTools({
  open,
  onReveal,
  children,
}: {
  open: boolean;
  onReveal: () => void;
  children: ComponentChildren;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const reveal = useRef(onReveal);
  reveal.current = onReveal;
  const first = useRef(true);
  // Set before paint, so folded rows never flash in. The `open` class is the
  // grid's target size; it is driven here, not by the render, so a toggle can
  // sequence "show, then grow" and "shrink, then hide".
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const snap = first.current || reducedMotion();
    first.current = false;
    let hideLater: number | undefined;
    if (open) {
      el.removeAttribute("hidden");
      if (!el.classList.contains("open")) {
        if (snap) withoutEasing(el, () => el.classList.add("open"));
        else {
          void el.offsetHeight; // the folded size is laid out before it grows
          el.classList.add("open");
        }
      }
    } else if (snap) {
      withoutEasing(el, () => {
        el.classList.remove("open");
        el.setAttribute("hidden", "until-found");
      });
    } else {
      el.classList.remove("open");
      // `transitionend` hides it; this is for when it never fires (a page in the background).
      hideLater = window.setTimeout(() => {
        if (!el.classList.contains("open")) el.setAttribute("hidden", "until-found");
      }, 400);
    }
    return () => window.clearTimeout(hideLater);
  }, [open]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // The browser has already shown the match's rows (it dropped `hidden`):
    // open without easing, so it scrolls to where the text will stay.
    const onMatch = () => {
      withoutEasing(el, () => el.classList.add("open"));
      reveal.current();
    };
    // Hidden again once the fold has shrunk to nothing.
    const onEnd = (e: TransitionEvent) => {
      if (e.target !== el || e.propertyName !== "grid-template-rows") return;
      if (!el.classList.contains("open")) el.setAttribute("hidden", "until-found");
    };
    el.addEventListener("beforematch", onMatch);
    el.addEventListener("transitionend", onEnd);
    return () => {
      el.removeEventListener("beforematch", onMatch);
      el.removeEventListener("transitionend", onEnd);
    };
  }, []);
  return (
    <div ref={ref} class="turn-tools">
      <div class="turn-tools-rows">{children}</div>
    </div>
  );
}

/** An ended turn's line: "Worked for … ∙ 14 tool calls ∙ Burnt …", opening its tool calls when it folds any. */
function TurnLine({ turn, fold, onToggle }: { turn: TurnInfo; fold?: TurnFold; onToggle: () => void }) {
  const count = fold?.count ?? 0;
  return count > 0 ? (
    <button
      type="button"
      class="turn-line turn-line-toggle"
      aria-expanded={fold!.expanded}
      onClick={(e) => {
        holdLine(e.currentTarget);
        onToggle();
      }}
    >
      <span>{formatTurnSummary(turn, count)}</span>
      <Icon name="caret-right" class="turn-line-caret icon-xs" />
    </button>
  ) : (
    <p class="turn-line">{formatTurnSummary(turn, 0)}</p>
  );
}
