import { useEffect, useMemo, useState } from "preact/hooks";
import { formatClockTime } from "../lib/format.ts";
import { renderMarkdown } from "../lib/markdown.ts";
import { fetchAuthenticatedMedia } from "../lib/media.ts";
import type {
  ChatSection,
  MediaAttachment,
  ToolRunInfo,
  UserMessage,
} from "../lib/protocol.ts";
import {
  canDrive,
  currentThinking,
  editUnreadMessage,
  isAuthorOf,
  isCurrentTurnActive,
  retractUnreadMessage,
  sendUnreadNow,
  storedAuth,
  toolOutputs,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";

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

  useEffect(() => {
    let active = true;
    setFailed(false);
    void fetchAuthenticatedMedia(sessionId, rawPath, token)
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
  if (svg) return <span class="media-link">{img}</span>;
  return (
    <a href={src} target="_blank" rel="noopener noreferrer" class="media-link">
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
}: {
  sessionId: string;
  message: UserMessage;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(message.text);
  const [busy, setBusy] = useState(false);

  const isUnread = message.delivery === "unread";
  const wasSteerRead = message.delivery === "read" && Boolean(message.readAt);
  const mine = isAuthorOf(message.author?.id);
  const canSendNow = isUnread && (mine || canDrive.value);
  const showAuthor =
    message.author && (message.author.kind === "guest" || (!mine && message.sender !== "parent"));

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

  return (
    <article
      class={isUnread ? "msg-row msg-row-user msg-row-unread" : "msg-row msg-row-user"}
      aria-label="User message"
    >
      <div class="msg-user-card">
        {(showAuthor || isUnread) && (
          <div class="msg-user-meta">
            {showAuthor && message.author && (
              <span class="author-tag">
                {message.author.name}
                {message.author.kind === "guest" ? " · Guest" : ""}
              </span>
            )}
            {isUnread && (
              <span class="unread-badge">
                <Icon name="envelope-simple" class="icon-xs" />
                <span>Unread</span>
              </span>
            )}
          </div>
        )}

        {editing ? (
          <div class="msg-edit-box">
            <textarea
              class="textarea"
              rows={2}
              value={draft}
              onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)}
            />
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
          <p class="msg-user-text">{message.text}</p>
        )}

        {message.attachments && message.attachments.length > 0 && (
          <AttachmentRow sessionId={sessionId} attachments={message.attachments} />
        )}

        {message.files && message.files.length > 0 && (
          <div class="file-refs">
            {message.files.map((f) => (
              <span key={f.path} class="chip">
                {f.label}
              </span>
            ))}
          </div>
        )}

        <div class="msg-user-footer">
          <span class="msg-time">
            {formatClockTime(message.timestamp)}
            {wasSteerRead && message.readAt ? ` · Read ${formatClockTime(message.readAt)}` : ""}
          </span>

          {isUnread && !editing && (
            <div class="msg-actions">
              {canSendNow && (
                <button
                  type="button"
                  class="text-btn text-btn-xs text-btn-leaf"
                  onClick={() => void sendUnreadNow(message.id)}
                >
                  Send now
                </button>
              )}
              {mine && (
                <>
                  <button
                    type="button"
                    class="text-btn text-btn-xs"
                    onClick={() => {
                      setDraft(message.text);
                      setEditing(true);
                    }}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    class="text-btn text-btn-xs text-btn-danger"
                    onClick={() => void retractUnreadMessage(message.id)}
                  >
                    Retract
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}

function AssistantSectionView({ section }: { section: ChatSection }) {
  const html = useMemo(() => renderMarkdown(section.content), [section.content]);

  return (
    <article class="msg-row msg-row-assistant" aria-label="Assistant response">
      {section.pinned && (
        <div class="section-pin-badge">
          <Icon name="push-pin-fill" class="icon-xs" />
          <span>Pinned</span>
        </div>
      )}
      <div class="md-body" dangerouslySetInnerHTML={{ __html: html }} />
    </article>
  );
}

function ToolRunRow({ sessionId, tool }: { sessionId: string; tool: ToolRunInfo }) {
  const [expanded, setExpanded] = useState(false);
  const streamedOutput = toolOutputs.value[tool.id];
  const mediaPath = tool.mediaPath || tool.imagePath;
  const hasDetails = Boolean(
    tool.command || tool.detail || tool.diff || streamedOutput || mediaPath || tool.path,
  );

  const statusIcon =
    tool.status === "completed"
      ? "check"
      : tool.status === "failed"
        ? "warning"
        : tool.status === "backgrounded"
          ? "pause"
          : "terminal";

  return (
    <div class={`tool-row tool-row-${tool.status}`}>
      <button
        type="button"
        class="tool-summary"
        onClick={() => hasDetails && setExpanded((e) => !e)}
        disabled={!hasDetails}
      >
        <span class={`tool-status-icon tool-status-${tool.status}`}>
          <Icon name={statusIcon} class="icon-xs" />
        </span>
        <span class="tool-name">{tool.tool}</span>
        <span class={tool.status === "running" ? "tool-title shimmer-text" : "tool-title"}>
          {tool.title}
        </span>

        {(tool.addedLines !== undefined || tool.removedLines !== undefined) && (
          <span class="tool-diff-counts">
            {tool.addedLines ? <span class="diff-add">+{tool.addedLines}</span> : null}
            {tool.removedLines ? <span class="diff-del">-{tool.removedLines}</span> : null}
          </span>
        )}

        {hasDetails && (
          <Icon name={expanded ? "caret-up" : "caret-down"} class="tool-chevron icon-xs" />
        )}
      </button>

      {expanded && hasDetails && (
        <div class="tool-details">
          {tool.command && <pre class="tool-pre">$ {tool.command}</pre>}
          {tool.path && !tool.command && <div class="tool-path">{tool.path}</div>}
          {tool.detail && <div class="tool-detail-text">{tool.detail}</div>}
          {tool.diff && <pre class="tool-pre tool-pre-diff">{tool.diff}</pre>}
          {streamedOutput && <pre class="tool-pre">{streamedOutput}</pre>}
          {mediaPath && (!tool.mediaKind || tool.mediaKind === "image") && (
            <AuthenticatedImage sessionId={sessionId} rawPath={mediaPath} alt={tool.title} />
          )}
        </div>
      )}
    </div>
  );
}

type TimelineItem =
  | { kind: "message"; sortKey: string; order: number; data: UserMessage }
  | { kind: "section"; sortKey: string; order: number; data: ChatSection }
  | { kind: "tool"; sortKey: string; order: number; data: ToolRunInfo };

export function buildTimeline(
  messages: UserMessage[],
  sections: ChatSection[],
  tools: ToolRunInfo[],
): TimelineItem[] {
  const items: TimelineItem[] = [];
  messages.forEach((m, idx) =>
    items.push({ kind: "message", sortKey: m.timestamp, order: idx, data: m }),
  );
  tools.forEach((t, idx) =>
    items.push({ kind: "tool", sortKey: t.startedAt, order: 10_000 + idx, data: t }),
  );
  sections.forEach((s, idx) =>
    items.push({ kind: "section", sortKey: s.createdAt, order: 20_000 + idx, data: s }),
  );
  items.sort((a, b) => {
    const cmp = a.sortKey.localeCompare(b.sortKey);
    return cmp !== 0 ? cmp : a.order - b.order;
  });
  return items;
}

export function Transcript({
  sessionId,
  messages,
  sections,
  tools,
}: {
  sessionId: string;
  messages: UserMessage[];
  sections: ChatSection[];
  tools: ToolRunInfo[];
}) {
  const items = useMemo(
    () => buildTimeline(messages, sections, tools),
    [messages, sections, tools],
  );
  const thinking = currentThinking.value;
  const active = isCurrentTurnActive.value;

  if (items.length === 0 && !active) {
    return (
      <div class="transcript-empty">
        <Icon name="teacup-fill" class="empty-mark" />
        <p class="empty-title">Ready when you are</p>
        <p class="empty-subtitle">Send a message to start this session.</p>
      </div>
    );
  }

  return (
    <div class="transcript-items">
      {items.map((item) => {
        if (item.kind === "message") {
          return (
            <UserMessageBubble
              key={`m-${item.data.id}`}
              sessionId={sessionId}
              message={item.data}
            />
          );
        }
        if (item.kind === "section") {
          return <AssistantSectionView key={`s-${item.data.id}`} section={item.data} />;
        }
        return <ToolRunRow key={`t-${item.data.id}`} sessionId={sessionId} tool={item.data} />;
      })}

      {active && (
        <div class="thinking-row" role="status" aria-live="polite">
          <Icon name="sparkle" class="thinking-icon icon-xs" />
          <span class="shimmer-text">
            {thinking?.agent ? `${thinking.agent} is working…` : "Working…"}
          </span>
          {thinking?.text && (
            <span class="thinking-snippet">
              {thinking.text.slice(-120).trim()}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
