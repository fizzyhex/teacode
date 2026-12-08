import { effect, type ReadonlySignal } from "@preact/signals";
import type { Principal } from "@teacode/protocol";
import type { DaemonRpcClient } from "./rpc.ts";
import { formatSessionHash, navigateToHash } from "./routing.ts";

/** While the user keeps using the app, re-report at most this often (the daemon's push gate wants fresh activity). */
const ACTIVE_REPORT_MS = 60_000;

export interface PresenceSnapshot {
  focused: boolean;
  visible: boolean;
  sessionId: string | null;
}

/** What `client.presence` should say right now. */
export function presenceSnapshot(doc: Pick<Document, "visibilityState" | "hasFocus">, sessionId: string | null): PresenceSnapshot {
  const visible = doc.visibilityState === "visible";
  return { focused: visible && doc.hasFocus(), visible, sessionId: visible ? sessionId : null };
}

/**
 * Tell the daemon what this window shows and whether it's in use, so a phone
 * push about a session waits while that session is on screen here. Sent on
 * sign-in, focus, visibility and session changes, and at most once a minute
 * while the user is active.
 */
export function startPresenceReporting(
  rpc: DaemonRpcClient,
  principal: ReadonlySignal<Principal | null>,
  sessionId: ReadonlySignal<string | null>,
): () => void {
  let last = "";
  let lastAt = 0;
  const report = (force = false) => {
    if (!principal.value) return;
    const snap = presenceSnapshot(document, sessionId.value);
    const key = JSON.stringify(snap);
    const now = Date.now();
    if (!force && key === last && now - lastAt < ACTIVE_REPORT_MS) return;
    last = key;
    lastAt = now;
    void rpc.call("client.presence", { ...snap }).catch(() => {
      // An older daemon without the method: nothing to hold pushes back with.
    });
  };
  const onChange = () => report();
  const onActivity = () => {
    if (Date.now() - lastAt >= ACTIVE_REPORT_MS) report(true);
  };
  document.addEventListener("visibilitychange", onChange);
  window.addEventListener("focus", onChange);
  window.addEventListener("blur", onChange);
  for (const type of ["pointerdown", "keydown", "wheel", "touchstart"] as const) {
    window.addEventListener(type, onActivity, { passive: true, capture: true });
  }
  // Signed in (again) or another session opened: say so straight away.
  const stop = effect(() => {
    void principal.value;
    void sessionId.value;
    report(true);
  });
  return () => {
    stop();
    document.removeEventListener("visibilitychange", onChange);
    window.removeEventListener("focus", onChange);
    window.removeEventListener("blur", onChange);
    for (const type of ["pointerdown", "keydown", "wheel", "touchstart"] as const) {
      window.removeEventListener(type, onActivity, { capture: true });
    }
  };
}

/** A notification tapped while this window was open: the service worker asks it to show that session. */
export function listenForNotificationOpens(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as { type?: unknown; sessionId?: unknown } | null;
    if (data?.type !== "teacode.openSession" || typeof data.sessionId !== "string" || !data.sessionId) return;
    navigateToHash(formatSessionHash(data.sessionId));
  });
}
