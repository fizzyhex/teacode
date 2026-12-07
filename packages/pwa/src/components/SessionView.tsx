import { useEffect, useRef, useState } from "preact/hooks";
import { navigateToHash } from "../lib/routing.ts";
import {
  accessLevel,
  activeSession,
  activeSubagentId,
  connectionStatus,
  isOwner,
  sessionLoading,
  signOut,
} from "../state/store.ts";
import { ApprovalStack } from "./ApprovalCard.tsx";
import { Composer } from "./Composer.tsx";
import { Icon } from "./Icon.tsx";
import { NotificationButton } from "./NotificationButton.tsx";
import { ScheduledTray } from "./ScheduledTray.tsx";
import { Transcript } from "./Transcript.tsx";

function accessLabel(lvl: string | null): string {
  if (lvl === "drive") return "Drive";
  if (lvl === "chat") return "Chat";
  if (lvl === "view") return "View only";
  return "";
}

export function SessionView() {
  const session = activeSession.value;
  const subId = activeSubagentId.value;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  const activeSubagent = subId
    ? session?.subagents.find((s) => s.id === subId) ?? null
    : null;

  const messages = activeSubagent ? activeSubagent.messages : session?.messages ?? [];
  const sections = activeSubagent ? activeSubagent.sections : session?.sections ?? [];
  const tools = activeSubagent ? activeSubagent.tools : session?.tools ?? [];

  const contentCount =
    messages.length +
    sections.length +
    tools.length +
    sections.reduce((acc, s) => acc + s.content.length, 0);

  useEffect(() => {
    if (!atBottom) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [contentCount, atBottom, subId, session?.id]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAtBottom(dist < 80);
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setAtBottom(true);
  };

  if (sessionLoading.value && !session) {
    return (
      <main class="session-pane">
        <div class="empty-state">
          <span class="shimmer-text">Loading session…</span>
        </div>
      </main>
    );
  }

  if (!session) {
    return (
      <main class="session-pane session-pane-empty">
        <div class="empty-state">
          <Icon name="teacup-fill" class="empty-mark" />
          <p class="empty-title">Select a session</p>
          <p class="empty-subtitle">Choose a session from the list or start a new one.</p>
        </div>
      </main>
    );
  }

  const status = connectionStatus.value;
  const lvl = accessLevel.value;

  return (
    <main class="session-pane">
      <header class="session-header">
        <div class="session-header-left">
          {isOwner.value && (
            <button
              type="button"
              class="icon-btn mobile-only"
              onClick={() => navigateToHash("#")}
              aria-label="Back to sessions"
            >
              <Icon name="arrow-left" />
            </button>
          )}
          <span
            class={isOwner.value ? "cup-wrap mobile-only" : "cup-wrap"}
            title={
              status === "connected"
                ? "Connected"
                : status === "reconnecting"
                  ? "Reconnecting…"
                  : status === "connecting"
                    ? "Connecting…"
                    : "Offline"
            }
            aria-label={
              status === "connected"
                ? "Connected"
                : status === "reconnecting"
                  ? "Reconnecting"
                  : status === "connecting"
                    ? "Connecting"
                    : "Offline"
            }
          >
            <Icon name="teacup-fill" class={`brand-mark cup-status cup-${status}`} />
          </span>
          <div class="session-title-wrap">
            <h1 class="session-title">{session.title || "Untitled session"}</h1>
            {!isOwner.value && lvl && (
              <span class="chip">{accessLabel(lvl)}</span>
            )}
          </div>
        </div>

        <div class="header-actions">
          {status !== "connected" && (
            <span class="conn-label">
              {status === "reconnecting"
                ? "Reconnecting…"
                : status === "connecting"
                  ? "Connecting…"
                  : "Offline"}
            </span>
          )}
          <NotificationButton />
          {!isOwner.value && (
            <button type="button" class="text-btn text-btn-xs" onClick={signOut}>
              Leave
            </button>
          )}
        </div>
      </header>

      {session.subagents.length > 0 && (
        <nav class="subagent-bar" aria-label="Subagents">
          <button
            type="button"
            class={!subId ? "subagent-pill subagent-pill-active" : "subagent-pill"}
            onClick={() => {
              activeSubagentId.value = null;
            }}
          >
            Main
          </button>
          {session.subagents.map((sub) => (
            <button
              key={sub.id}
              type="button"
              class={subId === sub.id ? "subagent-pill subagent-pill-active" : "subagent-pill"}
              onClick={() => {
                activeSubagentId.value = sub.id;
              }}
            >
              {sub.status === "running" && <span class="pulse-dot" aria-hidden="true" />}
              {sub.status === "failed" && <Icon name="warning" class="icon-xs sub-icon-failed" />}
              {sub.status === "stopped" && <Icon name="pause" class="icon-xs sub-icon-stopped" />}
              <span>{sub.title || sub.displayName || sub.model}</span>
            </button>
          ))}
        </nav>
      )}

      <div class="transcript-scroll" ref={scrollRef} onScroll={handleScroll}>
        <div class="transcript-inner">
          <Transcript
            sessionId={session.id}
            messages={messages}
            sections={sections}
            tools={tools}
          />
        </div>
      </div>

      {!atBottom && (
        <button
          type="button"
          class="jump-bottom-btn"
          onClick={scrollToBottom}
          aria-label="Jump to latest"
        >
          <Icon name="arrow-down" class="icon-xs" />
        </button>
      )}

      <div class="session-dock">
        <ApprovalStack />
        <ScheduledTray />
        <Composer />
      </div>
    </main>
  );
}
