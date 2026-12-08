import { useEffect } from "preact/hooks";
import { GuestEndedView, InviteView, PairView, UnreachableView } from "./components/AuthViews.tsx";
import { ContextMenuHost } from "./components/ContextMenu.tsx";
import { DevicesSheet } from "./components/DevicesSheet.tsx";
import { RenameSessionDialog } from "./components/RenameSessionDialog.tsx";
import { FileViewer } from "./components/FileViewer.tsx";
import { Icon } from "./components/Icon.tsx";
import { McpSheet } from "./components/McpSheet.tsx";
import { RunOnSheet } from "./components/RunOnSheet.tsx";
import { SessionView } from "./components/SessionView.tsx";
import { SessionsList } from "./components/SessionsList.tsx";
import {
  activeSession,
  connectionStatus,
  guestEnded,
  handoffInProgress,
  hostUnreachable,
  initStore,
  isOwner,
  principal,
  route,
  storedAuth,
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

    // Owner: responsive split on desktop, single-pane navigation on phone
    const hasOpenSession = r.kind === "session" || Boolean(activeSession.value);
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
      <RunOnSheet />
      <FileViewer />
      <RenameSessionDialog />
      <ContextMenuHost />
      {toastMessage.value && (
        <div class="toast" role="status" aria-live="polite">
          {toastMessage.value}
        </div>
      )}
    </div>
  );
}
