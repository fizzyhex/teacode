import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { subagentTabMenu, transcriptMenu } from "../lib/context-menus.ts";
import { followSuspended, lineHoldActive, resumeFollow } from "../lib/line-hold.ts";
import { isHome } from "../lib/empty-session.ts";
import { navigateToHash } from "../lib/routing.ts";
import { placeKey, readingPlace } from "../lib/transcript-window.ts";
import {
  activeSession,
  activeSubagentId,
  currentAsks,
  isOwner,
  sessionLoading,
  sessions,
  signOut,
} from "../state/store.ts";
import { openSubagentPills } from "../state/subagent-tabs.ts";
import { ApprovalStack } from "./ApprovalCard.tsx";
import { Composer } from "./Composer.tsx";
import { HomeScene } from "./HomeScene.tsx";
import { ModelProfileHost } from "./ModelProfile.tsx";
import { ConnectionCup, connectionProblem } from "./ConnectionCup.tsx";
import { hasTextSelection, useContextMenu } from "./ContextMenu.tsx";
import { Icon } from "./Icon.tsx";
import { NotificationButton } from "./NotificationButton.tsx";
import { RunningTasks } from "./RunningTasks.tsx";
import { ScheduledTray } from "./ScheduledTray.tsx";
import { Transcript } from "./Transcript.tsx";
import { useConfirmTap } from "./useConfirmTap.ts";

export function SessionView() {
  const session = activeSession.value;
  const subId = activeSubagentId.value;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [leaveArmed, leaveTap] = useConfirmTap(signOut);

  const activeSubagent = subId
    ? session?.subagents.find((s) => s.id === subId) ?? null
    : null;

  const messages = activeSubagent ? activeSubagent.messages : session?.messages ?? [];
  const sections = activeSubagent ? activeSubagent.sections : session?.sections ?? [];
  const tools = activeSubagent ? activeSubagent.tools : session?.tools ?? [];
  const asks = currentAsks.value;
  const turns = activeSubagent ? activeSubagent.turns : session?.turns ?? [];

  const contentCount =
    messages.length +
    sections.length +
    tools.length +
    asks.length +
    sections.reduce((acc, s) => acc + s.content.length, 0);

  const atBottomRef = useRef(atBottom);
  atBottomRef.current = atBottom;

  // Another session or subagent opens at its end, following it, or where the reader left it.
  const view = session ? placeKey(session.id, subId) : null;
  useLayoutEffect(() => {
    resumeFollow();
    const el = scrollRef.current;
    if (!el || !view) return;
    const place = readingPlace(view);
    el.scrollTop = place ? place.scrollTop : el.scrollHeight;
    atBottomRef.current = !place;
    setAtBottom(!place);
  }, [view]);

  useEffect(() => {
    if (!atBottomRef.current || lineHoldActive() || followSuspended()) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [contentCount, atBottom, subId, session?.id]);

  // Stay pinned to the latest message when the transcript grows or the pane
  // resizes without new content (pictures and code loading, rotation, the keyboard).
  const hasSession = Boolean(session);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      // Not while a toggled "Worked for …" line is held in place (lib/line-hold.ts).
      if (atBottomRef.current && !lineHoldActive() && !followSuspended()) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [hasSession]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 2) resumeFollow();
    setAtBottom(dist < 80 && !followSuspended());
  };

  const scrollToBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    resumeFollow();
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setAtBottom(true);
  };

  // Desktop: the chat background's menu (empty space and the quiet lines between messages).
  useContextMenu(scrollRef, (origin) =>
    origin === scrollRef.current || origin.matches(".transcript-inner, .transcript-items") || origin.closest(".thinking-row, .turn-end, .handover-line")
      ? {
          label: "Chat",
          sessionId: activeSession.value?.id,
          selectRoot: scrollRef.current?.querySelector<HTMLElement>(".transcript-items") ?? null,
          entries: transcriptMenu({ hasSelection: hasTextSelection(), owner: isOwner.value }),
        }
      : null,
  );

  // The Main and subagent pills stand for the desktop's tabs: their menu (Copy Tab ID).
  const tabsRef = useRef<HTMLElement | null>(null);
  useContextMenu(
    tabsRef,
    (origin) => {
      const pill = origin.closest<HTMLElement>("[data-sub-id]");
      const sid = activeSession.value?.id;
      if (!pill || !sid) return null;
      return {
        label: "Tab",
        entries: subagentTabMenu({
          sessionId: sid,
          subagentId: pill.dataset.subId || null,
          owner: isOwner.value,
          title: sessions.value.find((x) => x.id === sid)?.title ?? activeSession.value?.title ?? "",
        }),
      };
    },
    { longPress: "[data-sub-id]" },
  );

  if (sessionLoading.value && !session) {
    return (
      <main class="session-pane">
        <HomeScene key="home" on={false} sessionId="" />
        <div class="empty-state">
          <span class="shimmer-text">Loading session…</span>
        </div>
      </main>
    );
  }

  if (!session) {
    return (
      <main class="session-pane session-pane-empty">
        <HomeScene key="home" on sessionId="" hint="Choose a session from the list or start a new one." />
      </main>
    );
  }

  const problem = connectionProblem();
  const owner = isOwner.value;
  const home = !subId && isHome(session);
  // Subagents that handed back while not viewed have no pill (their card opens them).
  const pills = openSubagentPills(session, subId);

  return (
    <main class={home ? "session-pane session-pane-home" : "session-pane"}>
      <HomeScene key="home" on={home} sessionId={session.id} />
      <header class={owner ? "session-header" : "session-header session-header-guest"}>
        <div class="session-header-left">
          {owner && (
            <button
              type="button"
              class="icon-btn header-back mobile-only"
              onClick={() => navigateToHash("#")}
              aria-label="Back to sessions"
            >
              <Icon name="arrow-left" />
            </button>
          )}
          <ConnectionCup class={owner ? "mobile-only" : undefined} />
          <div class="session-title-wrap">
            <h1 class="session-title">{session.title || "Untitled session"}</h1>
            {problem && <span class="conn-label">{problem}</span>}
          </div>
        </div>

        <div class="header-actions">
          {/* Side by side with the list, the owner already has its bell. */}
          <NotificationButton class={owner ? "mobile-only" : undefined} />
          {!owner && (
            <button
              type="button"
              class={leaveArmed ? "text-btn text-btn-danger" : "text-btn"}
              onClick={leaveTap}
            >
              {leaveArmed ? "Leave?" : "Leave"}
            </button>
          )}
        </div>
      </header>

      {pills.length > 0 && (
        <nav ref={tabsRef} class="subagent-bar" aria-label="Subagents">
          <button
            type="button"
            data-sub-id=""
            class={!subId ? "subagent-pill subagent-pill-active" : "subagent-pill"}
            onClick={() => {
              activeSubagentId.value = null;
            }}
          >
            Main
          </button>
          {pills.map((sub) => (
            <button
              key={sub.id}
              type="button"
              data-sub-id={sub.id}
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
            key={view}
            sessionId={session.id}
            home={home}
            messages={messages}
            sections={sections}
            tools={tools}
            asks={asks}
            turns={turns}
          />
        </div>
      </div>

      <div class="session-dock">
        {!atBottom && (
          <button
            type="button"
            class="jump-bottom-btn"
            onClick={scrollToBottom}
            aria-label="Jump to latest"
          >
            <Icon name="arrow-down" class="icon-sm" />
          </button>
        )}
        <ApprovalStack />
        <ScheduledTray />
        <RunningTasks />
        <Composer key={session.id} />
        <ModelProfileHost />
      </div>
    </main>
  );
}
