import { computed, signal } from "@preact/signals";
import type { ApprovalMode, ApprovalsInfo, DaemonEvent, ReviewerConfig } from "../lib/protocol.ts";
import { isDemoMesh } from "../lib/mesh-demo.ts";
import { activeSession, daemonSettings, devicesSheetOpen, isOwner, loadSessions, mcpSheetOpen, rpc, runOnSheetOpen, sessions, showToast } from "./store.ts";

/** The approvals sheet (`/approvals`, the composer's mode chip). */
export const approvalsSheetOpen = signal<boolean>(false);
/** The owner's approval settings, with the open session's (`approvals.get`). */
export const approvalsInfo = signal<ApprovalsInfo | null>(null);
export const approvalsLoading = signal<boolean>(false);

/** The daemon's default mode. */
export const defaultApprovalMode = computed<ApprovalMode>(() => daemonSettings.value.approvalMode ?? (daemonSettings.value.approvals ? "manual" : "unrestricted"));

/**
 * The open session's mode, from its summary (the daemon sends it when it
 * isn't Unrestricted); the default before a session exists.
 */
export const activeApprovalMode = computed<ApprovalMode>(() => {
  const s = activeSession.value;
  if (!s) return defaultApprovalMode.value;
  const summary = sessions.value.find((x) => x.id === s.id);
  return summary?.approvalMode ?? s.approvalMode ?? "unrestricted";
});

/** The composer's mode button shows in every mode, to the owner only. */
export const showApprovalChip = computed(() => isOwner.value);

/** Folds `approvals.updated` into the default mode and the session list. */
export function applyApprovalsEvent(event: DaemonEvent): boolean {
  if (event.type !== "approvals.updated") return false;
  const mode = event.mode ?? (event.enabled ? "manual" : "unrestricted");
  daemonSettings.value = { ...daemonSettings.value, approvals: event.enabled, approvalMode: mode };
  if (event.session) {
    const { id, mode: sessionMode } = event.session;
    sessions.value = sessions.value.map((s) =>
      s.id === id ? { ...s, approvalMode: sessionMode === "unrestricted" ? undefined : sessionMode } : s,
    );
    const open = activeSession.value;
    if (open?.id === id) activeSession.value = { ...open, approvalMode: sessionMode === "unrestricted" ? undefined : sessionMode };
  } else if (isOwner.value) {
    // The default changed: every session without an override follows it.
    void loadSessions();
  }
  if (approvalsSheetOpen.value) void loadApprovals();
  return true;
}

export function openApprovalsSheet(): void {
  if (!isOwner.value) return;
  devicesSheetOpen.value = false;
  mcpSheetOpen.value = false;
  runOnSheetOpen.value = false;
  approvalsSheetOpen.value = true;
  void loadApprovals();
}

export function closeApprovalsSheet(): void {
  approvalsSheetOpen.value = false;
}

function sessionParam(): { sessionId?: string } {
  const id = activeSession.value?.id;
  return id ? { sessionId: id } : {};
}

/**
 * A write's result. Without the session part (a default or an agent changed),
 * what applies to the open session may have moved too: ask again.
 */
function keepInfo(info: ApprovalsInfo): void {
  if (info.session || !activeSession.value) {
    approvalsInfo.value = info;
    return;
  }
  approvalsInfo.value = { ...info, session: approvalsInfo.value?.session };
  void loadApprovals();
}

export async function loadApprovals(): Promise<void> {
  if (isDemoMesh()) return;
  approvalsLoading.value = true;
  try {
    approvalsInfo.value = await rpc.call<ApprovalsInfo>("approvals.get", sessionParam());
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not load approval settings.");
  } finally {
    approvalsLoading.value = false;
  }
}

/**
 * Sets a mode: the default (neither id), an agent's, or a session's. `null`
 * clears an agent's or session's back to the level above.
 */
export async function setApprovalMode(mode: ApprovalMode | null, scope: { agentId?: string; sessionId?: string } = {}): Promise<void> {
  try {
    const info = await rpc.call<ApprovalsInfo>("approvals.set", { mode, ...scope });
    if (info) keepInfo(info);
    if (!scope.agentId && !scope.sessionId && mode) {
      daemonSettings.value = { ...daemonSettings.value, approvals: mode !== "unrestricted", approvalMode: mode };
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not change the approval mode.");
  }
}

/** The open session's mode becomes the default (and the session follows it again). */
export async function makeSessionModeDefault(mode: ApprovalMode): Promise<void> {
  const sessionId = activeSession.value?.id;
  await setApprovalMode(mode);
  if (sessionId) await setApprovalMode(null, { sessionId });
  await loadApprovals();
}

/** Sets the reviewer (globally, for an agent, or for a session; null clears an agent's or session's) or the protected list. */
export async function configureApprovals(opts: {
  reviewer?: ReviewerConfig | null;
  agentId?: string;
  sessionId?: string;
  protectedProcesses?: string[];
}): Promise<void> {
  try {
    const info = await rpc.call<ApprovalsInfo>("approvals.configure", opts);
    if (info) keepInfo(info);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not change the reviewer.");
  }
}

/** Allows an action a reviewer denied: once, or always (a session rule). */
export async function allowDeniedTool(sessionId: string, toolId: string, always = false): Promise<void> {
  try {
    await rpc.call("approvals.allowDenied", { sessionId, toolId, ...(always ? { always: true } : {}) });
    showToast(always ? "Allowed for this session. The agent was told." : "Allowed once. The agent was told it may run it again.");
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not allow that action.");
  }
}
