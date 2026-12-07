import { useState } from "preact/hooks";
import { formatRelativeTime, shortenCwd } from "../lib/format.ts";
import { formatSessionHash, navigateToHash } from "../lib/routing.ts";
import {
  activeSession,
  connectionStatus,
  createSession,
  hostName,
  loadSessions,
  sessions,
  sessionsLoading,
  signOut,
} from "../state/store.ts";
import { Icon } from "./Icon.tsx";
import { NotificationButton } from "./NotificationButton.tsx";

export function SessionsList({ compact = false }: { compact?: boolean }) {
  const [query, setQuery] = useState("");
  const currentId = activeSession.value?.id;
  const status = connectionStatus.value;

  const filtered = query.trim()
    ? sessions.value.filter(
        (s) =>
          s.title.toLowerCase().includes(query.trim().toLowerCase()) ||
          (s.cwd ?? "").toLowerCase().includes(query.trim().toLowerCase()),
      )
    : sessions.value;

  return (
    <aside class={compact ? "sessions-pane sessions-pane-sidebar" : "sessions-pane"}>
      <header class="pane-header">
        <div class="brand-cluster">
          <span
            class="cup-wrap"
            title={
              status === "connected"
                ? "Connected"
                : status === "reconnecting"
                  ? "Reconnecting…"
                  : status === "connecting"
                    ? "Connecting…"
                    : "Disconnected"
            }
            aria-label={
              status === "connected"
                ? "Connected"
                : status === "reconnecting"
                  ? "Reconnecting"
                  : status === "connecting"
                    ? "Connecting"
                    : "Disconnected"
            }
          >
            <Icon name="teacup-fill" class={`brand-mark cup-status cup-${status}`} />
          </span>
          <div class="brand-meta">
            <span class="brand-title">teacode</span>
            {hostName.value && <span class="brand-host">{hostName.value}</span>}
          </div>
        </div>

        <div class="header-actions">
          <NotificationButton />
          <button
            type="button"
            class="icon-btn"
            onClick={() => void loadSessions()}
            title="Refresh sessions"
            aria-label="Refresh sessions"
          >
            <Icon name="arrow-clockwise" />
          </button>
          <button
            type="button"
            class="icon-btn"
            onClick={() => void createSession()}
            title="New session"
            aria-label="New session"
          >
            <Icon name="plus" />
          </button>
        </div>
      </header>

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

      <div class="sessions-scroll">
        {sessionsLoading.value && filtered.length === 0 ? (
          <div class="empty-state">
            <span class="shimmer-text">Loading sessions…</span>
          </div>
        ) : filtered.length === 0 ? (
          <div class="empty-state">
            <p class="empty-title">{query.trim() ? "No matching sessions" : "No sessions yet"}</p>
            {!query.trim() && (
              <button type="button" class="btn btn-secondary btn-sm" onClick={() => void createSession()}>
                Start a session
              </button>
            )}
          </div>
        ) : (
          <ul class="session-list" role="list">
            {filtered.map((s) => {
              const isSelected = s.id === currentId;
              const cwdShort = shortenCwd(s.cwd);
              return (
                <li key={s.id}>
                  <button
                    type="button"
                    class={isSelected ? "session-row session-row-active" : "session-row"}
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
                      ) : cwdShort ? (
                        <span class="session-cwd">
                          <Icon name="folder" class="icon-xs" />
                          <span>{cwdShort}</span>
                        </span>
                      ) : (
                        <span class="session-cwd">No folder</span>
                      )}

                      {s.runningTools > 0 && (
                        <span class="chip chip-leaf">{s.runningTools} running</span>
                      )}
                      {s.runningSubagents > 0 && (
                        <span class="chip chip-purple">{s.runningSubagents} sub</span>
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <footer class="pane-footer">
        <button type="button" class="text-btn" onClick={signOut}>
          Forget this device
        </button>
      </footer>
    </aside>
  );
}
