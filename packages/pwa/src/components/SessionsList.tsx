import { useState } from "preact/hooks";
import { formatRelativeTime, shortenCwd } from "../lib/format.ts";
import { formatSessionHash, navigateToHash } from "../lib/routing.ts";
import {
  activeSession,
  createSession,
  hostName,
  sessions,
  sessionsLoading,
  signOut,
} from "../state/store.ts";
import { ConnectionCup } from "./ConnectionCup.tsx";
import { Icon } from "./Icon.tsx";
import { InstallButton } from "./InstallButton.tsx";
import { NotificationButton } from "./NotificationButton.tsx";
import { useConfirmTap } from "./useConfirmTap.ts";

export function SessionsList({ compact = false }: { compact?: boolean }) {
  const [query, setQuery] = useState("");
  const [forgetArmed, forgetTap] = useConfirmTap(signOut);
  const currentId = activeSession.value?.id;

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
                return (
                  <li key={s.id}>
                    <button
                      type="button"
                      class={isSelected ? "session-row session-row-active" : "session-row"}
                      aria-current={isSelected ? "page" : undefined}
                      onClick={() => navigateToHash(formatSessionHash(s.id))}
                    >
                      <div class="session-row-top">
                        <span class="session-row-title">{s.title || "Untitled session"}</span>
                        <span class="session-row-time">{formatRelativeTime(s.updatedAt)}</span>
                      </div>

                      <div class="session-row-meta">
                        {s.activeTurn ? (
                          <span class="session-live">
                            <span class="pulse-dot" aria-hidden="true" />
                            <span class="shimmer-text">Working…</span>
                          </span>
                        ) : (
                          <span class="session-cwd">
                            {cwdShort && <Icon name="folder" class="icon-xs" />}
                            <span>{cwdShort || "No folder"}</span>
                          </span>
                        )}
                        {s.runningSubagents > 0 && (
                          <span class="chip chip-purple">
                            {s.runningSubagents === 1 ? "1 subagent" : `${s.runningSubagents} subagents`}
                          </span>
                        )}
                      </div>
                    </button>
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
