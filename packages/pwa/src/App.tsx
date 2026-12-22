import { useEffect } from "preact/hooks";
import { GuestEndedView, InviteView, PairView, UnreachableView } from "./components/AuthViews.tsx";
import { ContextMenuHost } from "./components/ContextMenu.tsx";
import { DevicesSheet } from "./components/DevicesSheet.tsx";
import { RenameSessionDialog } from "./components/RenameSessionDialog.tsx";
import { ReinstallPrompt } from "./components/ReinstallPrompt.tsx";
import { FileViewer } from "./components/FileViewer.tsx";
import { Icon } from "./components/Icon.tsx";
import { McpSheet } from "./components/McpSheet.tsx";
import { ApprovalsSheet } from "./components/ApprovalsSheet.tsx";
import { DiscordSheet } from "./components/DiscordSheet.tsx";
import { ProseLab } from "./components/ProseLab.tsx";
import { RunOnSheet } from "./components/RunOnSheet.tsx";
import { SessionView } from "./components/SessionView.tsx";
import { SessionsList } from "./components/SessionsList.tsx";
import {
  activeSessionId,
  announcement,
  connectionStatus,
  guestEnded,
  handoffInProgress,
  hostUnreachable,
  initStore,
  isOwner,
  principal,
  route,
  storedAuth,
  toastAction,
  toastMessage,
} from "./state/store.ts";

export function App() {
  useEffect(() => {
    initStore();
  }, []);

  const r = route.value;
  const p = principal.value;
  const auth = storedAuth.value;
  const status = connectionStatus.value;

  const renderBody = () => {
    if (handoffInProgress.value) {
      return (
        <div class="auth-screen">
          <div class="empty-state">
            <Icon name="teacup-fill" class="empty-mark cup-status cup-connecting" />
            <span class="shimmer-text">Finishing setup…</span>
          </div>
        </div>
      );
    }

    if (r.kind === "pair") {
      return <PairView initialCode={r.code} />;
    }

    if (r.kind === "invite" && (!p || auth?.token !== r.token)) {
      if (auth && auth.mode === "guest" && auth.token === r.token && status === "connecting") {
        return (
          <div class="auth-screen">
            <div class="empty-state">
              <Icon name="teacup-fill" class="empty-mark cup-status cup-connecting" />
              <span class="shimmer-text">Connecting to session…</span>
            </div>
          </div>
        );
      }
      return <InviteView token={r.token} />;
    }

    if (!p) {
      if (guestEnded.value && !auth) {
        return <GuestEndedView />;
      }
      if (auth && hostUnreachable.value) {
        return <UnreachableView />;
      }
      if (auth && (status === "connecting" || status === "reconnecting")) {
        return (
          <div class="auth-screen">
            <div class="empty-state">
              <Icon name="teacup-fill" class="empty-mark cup-status cup-connecting" />
              <span class="shimmer-text">Connecting to teacode…</span>
            </div>
          </div>
        );
      }
      return <PairView />;
    }

    // Guest: straight into their session
    if (!isOwner.value) {
      return (
        <div class="shell shell-guest">
          <SessionView />
        </div>
      );
    }

    // The prose lab takes the whole window (it has two panes of its own).
    if (r.kind === "prose-lab") return <ProseLab />;

    // Owner: responsive split on desktop, single-pane navigation on phone
    const hasOpenSession = r.kind === "session" || activeSessionId.value !== null;
    return (
      <div class={hasOpenSession ? "shell shell-owner shell-has-session" : "shell shell-owner"}>
        <SessionsList compact />
        <SessionView />
      </div>
    );
  };

  return (
    <div class="app-root">
      {renderBody()}
      <DevicesSheet />
      <McpSheet />
      <ApprovalsSheet />
      <DiscordSheet />
      <RunOnSheet />
      <FileViewer />
      <RenameSessionDialog />
      <ContextMenuHost />
      {p?.kind === "owner" && <ReinstallPrompt />}
      {toastMessage.value && (
        // A toast with an action is read out through the announcer below (its caller says so).
        <div
          class={toastAction.value ? "toast toast-with-action" : "toast"}
          role={toastAction.value ? undefined : "status"}
          aria-live={toastAction.value ? undefined : "polite"}
        >
          <span>{toastMessage.value}</span>
          {toastAction.value && (
            <button type="button" class="toast-action" onClick={toastAction.value.run}>
              {toastAction.value.label}
            </button>
          )}
        </div>
      )}
      <div class="sr-only" aria-live="polite" aria-atomic="true">
        {announcement.value}
      </div>
    </div>
  );
}
