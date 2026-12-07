import { useEffect, useRef, useState } from "preact/hooks";
import { formatRelativeTime, shortenCwd } from "../lib/format.ts";
import { formatSessionHash, navigateToHash } from "../lib/routing.ts";
import { deriveSessionStatus } from "../lib/session-status.ts";
import {
  activeSession,
  createSession,
  hostName,
  isSessionUnread,
  models,
  permissions,
  sessions,
  sessionsLoading,
  signOut,
} from "../state/store.ts";
import { ConnectionCup } from "./ConnectionCup.tsx";
import { Icon } from "./Icon.tsx";
import { InstallButton } from "./InstallButton.tsx";
import { NotificationButton } from "./NotificationButton.tsx";
import { SessionStatusCluster } from "./SessionStatusCluster.tsx";
import { useConfirmTap } from "./useConfirmTap.ts";

const LONG_PRESS_MS = 450;
const POPOVER_TTL_MS = 3000;

export function SessionsList({ compact = false }: { compact?: boolean }) {
  const [query, setQuery] = useState("");
  const [forgetArmed, forgetTap] = useConfirmTap(signOut);
  const [detailPopover, setDetailPopover] = useState<{ id: string; text: string } | null>(null);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const popoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressedRef = useRef<string | null>(null);
  const pressOriginRef = useRef<{ x: number; y: number } | null>(null);

  const currentId = activeSession.value?.id;
  const modelList = models.value;
  const permList = permissions.value;

  useEffect(() => {
    return () => {
      if (pressTimerRef.current) clearTimeout(pressTimerRef.current);
      if (popoverTimerRef.current) clearTimeout(popoverTimerRef.current);
    };
  }, []);

  const cancelLongPress = () => {
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
    pressOriginRef.current = null;
  };

  const showRowDetail = (id: string, text: string) => {
    if (!text) return;
    setDetailPopover({ id, text });
    if (popoverTimerRef.current) clearTimeout(popoverTimerRef.current);
    popoverTimerRef.current = setTimeout(() => {
      setDetailPopover((cur) => (cur?.id === id ? null : cur));
      popoverTimerRef.current = null;
    }, POPOVER_TTL_MS);
  };

  const startLongPress = (id: string, tooltip: string, e: PointerEvent) => {
    if (!tooltip) return;
    cancelLongPress();
    pressOriginRef.current = { x: e.clientX, y: e.clientY };
    pressTimerRef.current = setTimeout(() => {
      pressTimerRef.current = null;
      longPressedRef.current = id;
      showRowDetail(id, tooltip);
    }, LONG_PRESS_MS);
  };

  const moveLongPress = (e: PointerEvent) => {
    const origin = pressOriginRef.current;
    if (!origin) return;
    if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 8) {
      cancelLongPress();
    }
  };

  const q = query.trim().toLowerCase();
  const filtered = q
    ? sessions.value.filter(
        (s) => s.title.toLowerCase().includes(q) || (s.cwd ?? "").toLowerCase().includes(q),
      )
    : sessions.value;

  return (
    <aside class={compact ? "sessions-pane sessions-pane-sidebar" : "sessions-pane"}>
      <header class="pane-header">
        <div class="brand-cluster">
          <ConnectionCup />
          <div class="brand-meta">
            <span class="brand-title">teacode</span>
            {hostName.value && <span class="brand-host">{hostName.value}</span>}
          </div>
        </div>

        <div class="header-actions">
          <InstallButton />
          <NotificationButton />
        </div>
      </header>

      {sessions.value.length > 0 && (
        <div class="search-bar">
          <Icon name="magnifying-glass" class="search-icon" />
          <input
            type="search"
            class="search-input"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
            placeholder="Search sessions"
            aria-label="Search sessions"
          />
        </div>
      )}

      <div class="sessions-scroll">
        {sessionsLoading.value && filtered.length === 0 ? (
          <div class="empty-state">
            <span class="shimmer-text">Loading sessions…</span>
          </div>
        ) : q && filtered.length === 0 ? (
          <div class="empty-state">
            <p class="empty-title">No matching sessions</p>
          </div>
        ) : (
          <>
            <ul class="session-list" role="list">
              {!q && (
                <li key="__new__">
                  <button
                    type="button"
                    class="session-row session-row-new"
                    onClick={() => void createSession()}
                  >
                    <Icon name="plus" class="icon-sm session-row-new-icon" />
                    <span class="session-row-new-label">New session</span>
                  </button>
                </li>
              )}
              {filtered.map((s) => {
                const isSelected = s.id === currentId;
                const cwdShort = shortenCwd(s.cwd);
                const status = deriveSessionStatus(s, {
                  models: modelList,
                  permissions: permList,
                  unread: isSessionUnread(s),
                  isSelected,
                });
                const popoverOpen = detailPopover?.id === s.id;
                return (
                  <li key={s.id} class="session-list-item">
                    <button
                      type="button"
                      class={isSelected ? "session-row session-row-active" : "session-row"}
                      aria-current={isSelected ? "page" : undefined}
                      onPointerDown={(e) => startLongPress(s.id, status.tooltip, e)}
                      onPointerMove={moveLongPress}
                      onPointerUp={cancelLongPress}
                      onPointerCancel={cancelLongPress}
                      onPointerLeave={cancelLongPress}
                      onContextMenu={(e) => {
                        if (status.tooltip) {
                          e.preventDefault();
                          showRowDetail(s.id, status.tooltip);
                        }
                      }}
                      onClick={() => {
                        if (longPressedRef.current === s.id) {
                          longPressedRef.current = null;
                          return;
                        }
                        if (detailPopover) setDetailPopover(null);
                        navigateToHash(formatSessionHash(s.id));
                      }}
                    >
                      <div class="session-row-top">
                        <span class="session-row-title">{s.title || "Untitled session"}</span>
                        <span class="session-row-time">{formatRelativeTime(s.updatedAt)}</span>
                      </div>

                      <div class="session-row-meta">
                        <span class="session-cwd">
                          {cwdShort && <Icon name="folder" class="icon-xs" />}
                          <span>{cwdShort || "No folder"}</span>
                        </span>
                        <SessionStatusCluster status={status} />
                      </div>
                    </button>
                    {popoverOpen && detailPopover && (
                      <div
                        class="session-status-popover"
                        role="tooltip"
                        onClick={() => setDetailPopover(null)}
                      >
                        {detailPopover.text}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {!q && filtered.length === 0 && (
              <div class="empty-state">
                <Icon name="teacup-fill" class="empty-mark" />
                <p class="empty-title">No sessions yet</p>
              </div>
            )}
          </>
        )}
      </div>

      <footer class="pane-footer">
        <button
          type="button"
          class={forgetArmed ? "text-btn text-btn-danger" : "text-btn"}
          onClick={forgetTap}
        >
          {forgetArmed ? "Tap again to forget this device" : "Forget this device"}
        </button>
      </footer>
    </aside>
  );
}
