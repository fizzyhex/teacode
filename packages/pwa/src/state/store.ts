import { batch, computed, signal } from "@preact/signals";
import { defaultDeviceName, detectClientKind, isStandalonePwa } from "../lib/format.ts";
import {
  clearInstallHandoff,
  initInstallListeners,
  installTipRequested,
  prepareInstallHandoff,
} from "../lib/install.ts";
import { clearSessionFileCache } from "../lib/files.ts";
import { clearMediaCache } from "../lib/media.ts";
import type {
  AccessLevel,
  AuthHelloResult,
  DaemonEvent,
  FileRef,
  FileSearchHit,
  FileSearchResult,
  MacroInfo,
  MediaAttachmentInput,
  Mention,
  ModelInfo,
  PermissionRequest,
  Principal,
  ScheduleState,
  ScheduleTrigger,
  SessionDetail,
  SessionSummary,
} from "../lib/protocol.ts";
import {
  disableWebPush,
  enableWebPush,
  getPushSupportState,
  type PushSupportState,
} from "../lib/push.ts";
import {
  clearHash,
  consumeHandoffParam,
  consumeInstallTipParam,
  formatSessionHash,
  navigateToHash,
  parseHashRoute,
  probeDaemonReachability,
  type HashRoute,
  type ReachabilityState,
} from "../lib/routing.ts";
import { DaemonRpcClient, RpcError, type ConnectionStatus } from "../lib/rpc.ts";
import {
  clearStoredAuth,
  loadGuestName,
  loadSessionViewedMap,
  loadStoredAuth,
  saveGuestName,
  saveSessionViewedMap,
  saveStoredAuth,
  type StoredAuth,
} from "../lib/storage.ts";
import { applyDaemonEvent, turnKey, type StreamingThinking } from "./reducer.ts";

// ---------------------------------------------------------------------------
// Core signals
// ---------------------------------------------------------------------------

export const route = signal<HashRoute>(
  typeof window !== "undefined" ? parseHashRoute(window.location.hash) : { kind: "home" },
);
export const connectionStatus = signal<ConnectionStatus>("disconnected");
export const storedAuth = signal<StoredAuth | null>(null);
export const principal = signal<Principal | null>(null);
export const hostName = signal<string>("");
export const authError = signal<string | null>(null);
export const revokedReason = signal<string | null>(null);
export const hostUnreachable = signal<boolean>(false);
export const reachabilityState = signal<ReachabilityState>("unknown");
export const handoffInProgress = signal<boolean>(false);
/**
 * A guest's visit ended: they left (and may rejoin with the same link) or the
 * owner ended the invite. Guests never see the owner's pairing screen.
 */
export const guestEnded = signal<{ title: string; reason: string | null; rejoinToken: string | null } | null>(
  null,
);

export const sessions = signal<SessionSummary[]>([]);
export const sessionsLoading = signal<boolean>(false);
export const activeSession = signal<SessionDetail | null>(null);
export const sessionLoading = signal<boolean>(false);
export const activeSubagentId = signal<string | null>(null);
export const sessionViewedAt = signal<Record<string, string>>(
  typeof window !== "undefined" ? loadSessionViewedMap() : {},
);
export const unreadSessionIds = signal<Record<string, boolean>>({});

export function markSessionViewed(sessionId: string, timestamp?: string): void {
  const now = new Date().toISOString();
  const stamp = timestamp && timestamp > now ? timestamp : now;
  const prev = sessionViewedAt.value;
  const nextViewed = { ...prev, [sessionId]: stamp };
  sessionViewedAt.value = nextViewed;
  saveSessionViewedMap(nextViewed);
  if (unreadSessionIds.value[sessionId]) {
    const nextUnread = { ...unreadSessionIds.value };
    delete nextUnread[sessionId];
    unreadSessionIds.value = nextUnread;
  }
}

export function isSessionUnread(summary: SessionSummary): boolean {
  if (activeSession.value?.id === summary.id) return false;
  if (unreadSessionIds.value[summary.id]) return true;
  const viewed = sessionViewedAt.value[summary.id];
  return Boolean(viewed && summary.updatedAt > viewed);
}

export const models = signal<ModelInfo[]>([]);
/** Macros and skills for the open session (`$` in the composer). */
export const macros = signal<MacroInfo[]>([]);
export const permissions = signal<PermissionRequest[]>([]);
export const thinkingByKey = signal<Record<string, StreamingThinking>>({});
export const toolOutputs = signal<Record<string, string>>({});

export const pushState = signal<PushSupportState>("unsupported");
export const pushBusy = signal<boolean>(false);
export const toastMessage = signal<string | null>(null);

let toastTimer: ReturnType<typeof setTimeout> | null = null;
let subscribedSessionId: string | null = null;
let connectGraceTimer: ReturnType<typeof setTimeout> | null = null;
let probingReachability = false;
let networkListenersBound = false;

function clearConnectGraceTimer(): void {
  if (connectGraceTimer) {
    clearTimeout(connectGraceTimer);
    connectGraceTimer = null;
  }
}

function armConnectGraceTimer(): void {
  clearConnectGraceTimer();
  connectGraceTimer = setTimeout(() => {
    connectGraceTimer = null;
    if (!principal.value && storedAuth.value) {
      hostUnreachable.value = true;
      void refreshReachability();
    }
  }, 5000);
}

async function refreshReachability(): Promise<void> {
  if (probingReachability) return;
  probingReachability = true;
  try {
    reachabilityState.value = await probeDaemonReachability();
  } finally {
    probingReachability = false;
  }
}

export function showToast(msg: string): void {
  toastMessage.value = msg;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastMessage.value = null;
    toastTimer = null;
  }, 4000);
}

// ---------------------------------------------------------------------------
// Derived access helpers
// ---------------------------------------------------------------------------

export const isOwner = computed(() => principal.value?.kind === "owner");
export const accessLevel = computed<AccessLevel | "owner" | null>(() => {
  const p = principal.value;
  if (!p) return null;
  if (p.kind === "owner") return "owner";
  return p.level ?? "view";
});

export const canChat = computed(() => {
  const lvl = accessLevel.value;
  return lvl === "owner" || lvl === "chat" || lvl === "drive";
});

export const canDrive = computed(() => {
  const lvl = accessLevel.value;
  return lvl === "owner" || lvl === "drive";
});

/** Who the next message goes to when it names no one: the session's current agent. */
export const sessionAgent = computed<Mention | null>(() => {
  const s = activeSession.value;
  if (!s) return null;
  if (activeSubagentId.value) {
    const sub = s.subagents.find((x) => x.id === activeSubagentId.value);
    if (sub) return { agent: sub.displayName || sub.model, model: sub.model, reasoning: sub.effort };
  }
  return s.activeAgents[0] ?? null;
});

export const currentSchedule = computed<ScheduleState | null>(() => {
  const s = activeSession.value;
  if (!s) return null;
  const subId = activeSubagentId.value ?? undefined;
  return s.schedules.find((st) => (st.subagentId ?? undefined) === subId) ?? null;
});

export const currentThinking = computed<StreamingThinking | null>(() => {
  const s = activeSession.value;
  if (!s) return null;
  const key = turnKey(s.id, activeSubagentId.value ?? undefined);
  return thinkingByKey.value[key] ?? null;
});

export const isCurrentTurnActive = computed<boolean>(() => {
  const s = activeSession.value;
  if (!s) return false;
  const subId = activeSubagentId.value;
  if (subId) {
    const sub = s.subagents.find((x) => x.id === subId);
    return sub?.status === "running" || Boolean(currentThinking.value);
  }
  return Boolean(s.activeTurn || currentThinking.value);
});

export const currentPermissions = computed<PermissionRequest[]>(() => {
  const s = activeSession.value;
  if (!s || !canDrive.value) return [];
  return permissions.value.filter((p) => p.sessionId === s.id);
});

export function isAuthorOf(authorId?: string): boolean {
  const p = principal.value;
  if (!p || !authorId) return false;
  return p.id === authorId;
}

// ---------------------------------------------------------------------------
// RPC client instance
// ---------------------------------------------------------------------------

export const rpc = new DaemonRpcClient({
  onStatusChange(status) {
    connectionStatus.value = status;
  },
  onAuthenticated(hello: AuthHelloResult) {
    clearConnectGraceTimer();
    batch(() => {
      principal.value = hello.principal;
      hostName.value = hello.host;
      authError.value = null;
      revokedReason.value = null;
      hostUnreachable.value = false;
      reachabilityState.value = "reachable";
    });
    void onAfterAuthenticated(hello);
  },
  onEvent(event: DaemonEvent) {
    handleDaemonEvent(event);
  },
  onAuthFailure(reason: string) {
    clearConnectGraceTimer();
    // A guest whose link stopped working lands on the "invite has ended" card, not on pairing.
    const guest = storedAuth.value?.mode === "guest" && route.value.kind !== "invite";
    if (guest) {
      clearStoredAuth();
      storedAuth.value = null;
    }
    batch(() => {
      if (guest) guestEnded.value = { title: activeSession.value?.title ?? "", reason, rejoinToken: null };
      authError.value = reason;
      principal.value = null;
      hostUnreachable.value = false;
    });
  },
  onConnectAttemptFailed() {
    if (!principal.value && storedAuth.value) {
      clearConnectGraceTimer();
      hostUnreachable.value = true;
      void refreshReachability();
    }
  },
});

async function onAfterAuthenticated(hello: AuthHelloResult): Promise<void> {
  void refreshPushState();

  // Fetch models list for usageReset agent picker
  rpc
    .call<ModelInfo[]>("models.list", {})
    .then((list) => {
      if (Array.isArray(list)) models.value = list;
    })
    .catch(() => {
      // Non-fatal
    });

  if (hello.principal.kind === "guest" && hello.principal.sessionId) {
    const targetId = hello.principal.sessionId;
    if (route.value.kind !== "session" || route.value.sessionId !== targetId) {
      navigateToHash(formatSessionHash(targetId), true);
      route.value = { kind: "session", sessionId: targetId };
    }
    await openSession(targetId);
    return;
  }

  // Owner: load sessions list and open routed session if any
  void prepareInstallHandoff(rpc);
  await loadSessions();
  const r = route.value;
  if (r.kind === "session") {
    await openSession(r.sessionId);
  }
}

function handleDaemonEvent(event: DaemonEvent): void {
  if (event.type === "access.revoked") {
    const msg =
      event.reason === "device_revoked"
        ? "This device was removed by the owner."
        : event.reason === "invite_expired"
          ? "This invite link has expired. Ask the owner for a new one."
          : "The owner closed this invite. Ask them for a new link if you need one.";
    const wasGuest = principal.value?.kind === "guest";
    const title = activeSession.value?.title ?? "";
    clearStoredAuth();
    clearMediaCache();
    clearSessionFileCache();
    clearInstallHandoff();
    batch(() => {
      if (wasGuest) guestEnded.value = { title, reason: msg, rejoinToken: null };
      storedAuth.value = null;
      principal.value = null;
      activeSession.value = null;
      sessions.value = [];
      permissions.value = [];
      revokedReason.value = wasGuest ? null : msg;
    });
    return;
  }

  if (event.type === "access.changed") {
    principal.value = event.principal;
    const lvl = event.principal.level;
    if (lvl) {
      showToast(
        lvl === "view"
          ? "You can now view this session."
          : lvl === "chat"
            ? "You can now chat in this session."
            : "You can now drive this session.",
      );
    }
    return;
  }

  if (event.type === "models.updated") {
    models.value = event.models;
    return;
  }

  const prevSessions = sessions.value;
  const next = applyDaemonEvent(
    {
      session: activeSession.value,
      sessions: prevSessions,
      permissions: permissions.value,
      thinkingByKey: thinkingByKey.value,
      toolOutputs: toolOutputs.value,
    },
    event,
  );

  // Track unread replies for sessions not currently open.
  let nextUnread = unreadSessionIds.value;
  const openId = activeSession.value?.id;
  if (event.type === "turn.finished" && !event.subagentId) {
    if (event.sessionId === openId) {
      markSessionViewed(event.sessionId, event.finishedAt);
    } else if (!nextUnread[event.sessionId]) {
      nextUnread = { ...nextUnread, [event.sessionId]: true };
    }
  } else if (event.type === "session.updated") {
    const prev = prevSessions.find((s) => s.id === event.session.id);
    if (event.session.id === openId) {
      markSessionViewed(event.session.id, event.session.updatedAt);
    } else if (
      prev &&
      prev.activeTurn &&
      !event.session.activeTurn &&
      !nextUnread[event.session.id]
    ) {
      nextUnread = { ...nextUnread, [event.session.id]: true };
    }
  }

  batch(() => {
    activeSession.value = next.session;
    sessions.value = next.sessions;
    permissions.value = next.permissions;
    thinkingByKey.value = next.thinkingByKey;
    toolOutputs.value = next.toolOutputs;
    if (nextUnread !== unreadSessionIds.value) unreadSessionIds.value = nextUnread;
  });
}

// ---------------------------------------------------------------------------
// Lifecycle & actions
// ---------------------------------------------------------------------------

export function initStore(): void {
  initInstallListeners();

  if (consumeInstallTipParam()) {
    installTipRequested.value = true;
  }

  const initialRoute = parseHashRoute(window.location.hash);
  route.value = initialRoute;

  const saved = loadStoredAuth();
  storedAuth.value = saved;

  // Only consume/strip `?handoff=` when we're going to redeem it (!saved) or when
  // already running inside the installed standalone PWA. In a regular Safari tab
  // with `saved` auth, keep `?handoff=` in the URL so Share -> Add to Home Screen
  // bookmarks the handoff URL.
  const handoffToken = !saved || isStandalonePwa() ? consumeHandoffParam() : null;

  window.addEventListener("hashchange", () => {
    const nextRoute = parseHashRoute(window.location.hash);
    route.value = nextRoute;
    handleRouteChange(nextRoute);
  });

  if (!networkListenersBound && typeof window !== "undefined") {
    networkListenersBound = true;
    window.addEventListener("online", () => {
      if (storedAuth.value && !principal.value) {
        retryConnection();
      }
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      if (principal.value?.kind === "owner") {
        void prepareInstallHandoff(rpc);
      } else if (storedAuth.value && !principal.value) {
        retryConnection();
      }
    });
  }

  // If launched from a dynamic manifest `start_url` (?handoff=...) without stored auth,
  // redeem the one-time transfer token automatically so the user never has to re-pair.
  if (handoffToken && !saved) {
    void completeHandoff(handoffToken);
    return;
  }

  if (initialRoute.kind === "pair") {
    // Pairing view handles auth.pair
    return;
  }

  if (initialRoute.kind === "invite") {
    // If we already saved this exact invite token and a guest name, connect straight away.
    if (saved && saved.mode === "guest" && saved.token === initialRoute.token) {
      armConnectGraceTimer();
      rpc.connectWithToken(saved.token, saved.name, saved.kind);
      return;
    }
    const existingName = loadGuestName();
    if (existingName && saved && saved.token === initialRoute.token) {
      armConnectGraceTimer();
      rpc.connectWithToken(saved.token, existingName, detectClientKind());
      return;
    }
    // Otherwise InviteView asks for the guest's display name once.
    return;
  }

  if (saved) {
    armConnectGraceTimer();
    rpc.connectWithToken(saved.token, saved.name, saved.kind);
  }
}

async function completeHandoff(token: string): Promise<void> {
  handoffInProgress.value = true;
  authError.value = null;
  revokedReason.value = null;
  try {
    const kind = detectClientKind();
    const res = await rpc.redeemHandoff(token, defaultDeviceName(), kind);
    const auth: StoredAuth = {
      token: res.token,
      deviceId: res.deviceId,
      name: res.name,
      kind,
      mode: "owner",
    };
    saveStoredAuth(auth);
    storedAuth.value = auth;
    route.value = { kind: "home" };
    armConnectGraceTimer();
    rpc.connectWithToken(auth.token, auth.name, auth.kind);
  } catch (err) {
    authError.value =
      err instanceof Error
        ? err.message
        : "Could not transfer your session. Pair with a code instead.";
  } finally {
    handoffInProgress.value = false;
  }
}

export function retryConnection(): void {
  if (!storedAuth.value) return;
  reachabilityState.value = "unknown";
  armConnectGraceTimer();
  rpc.retryNow();
  void refreshReachability();
}

function handleRouteChange(nextRoute: HashRoute): void {
  if (!principal.value) return;
  if (nextRoute.kind === "session") {
    if (activeSession.value?.id !== nextRoute.sessionId) {
      void openSession(nextRoute.sessionId);
    }
  } else if (nextRoute.kind === "home" && principal.value.kind === "owner") {
    closeActiveSession();
    void loadSessions();
  }
}

export async function completePairing(code: string, deviceName: string): Promise<void> {
  const kind = detectClientKind();
  const cleanCode = code.trim();
  const cleanName = deviceName.trim();
  if (!cleanCode) throw new Error("Enter the pairing code shown on your desktop.");
  if (!cleanName) throw new Error("Enter a name for this device.");

  authError.value = null;
  revokedReason.value = null;

  const { token, deviceId } = await rpc.pairWithCode(cleanCode, cleanName, kind);
  const auth: StoredAuth = {
    token,
    deviceId,
    name: cleanName,
    kind,
    mode: "owner",
  };
  saveStoredAuth(auth);
  storedAuth.value = auth;
  clearHash();
  route.value = { kind: "home" };
  rpc.connectWithToken(auth.token, auth.name, auth.kind);
}

export function completeGuestInvite(token: string, displayName: string): void {
  const cleanName = displayName.trim();
  if (!cleanName) {
    authError.value = "Enter your name to join the session.";
    return;
  }
  const kind = detectClientKind();
  saveGuestName(cleanName);
  const auth: StoredAuth = {
    token: token.trim(),
    name: cleanName,
    kind,
    mode: "guest",
  };
  saveStoredAuth(auth);
  storedAuth.value = auth;
  authError.value = null;
  revokedReason.value = null;
  guestEnded.value = null;
  rpc.connectWithToken(auth.token, auth.name, auth.kind);
}

export function signOut(): void {
  const auth = storedAuth.value;
  const leaving =
    auth?.mode === "guest"
      ? { title: activeSession.value?.title ?? "", reason: null, rejoinToken: auth.token }
      : null;
  clearConnectGraceTimer();
  rpc.disconnect();
  clearStoredAuth();
  clearMediaCache();
  clearSessionFileCache();
  clearInstallHandoff();
  subscribedSessionId = null;
  batch(() => {
    guestEnded.value = leaving;
    storedAuth.value = null;
    principal.value = null;
    hostName.value = "";
    activeSession.value = null;
    activeSubagentId.value = null;
    sessions.value = [];
    unreadSessionIds.value = {};
    permissions.value = [];
    thinkingByKey.value = {};
    toolOutputs.value = {};
    authError.value = null;
    revokedReason.value = null;
    hostUnreachable.value = false;
    reachabilityState.value = "unknown";
  });
  clearHash();
  route.value = { kind: "home" };
}

export async function loadSessions(query?: string): Promise<void> {
  sessionsLoading.value = true;
  try {
    const list = await rpc.call<SessionSummary[]>(
      "session.list",
      query ? { query } : {},
    );
    sessions.value = Array.isArray(list) ? list : [];
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not load sessions.");
  } finally {
    sessionsLoading.value = false;
  }
}

export async function createSession(title?: string): Promise<void> {
  try {
    const created = await rpc.call<SessionSummary>("session.create", title ? { title } : {});
    if (created?.id) {
      navigateToHash(formatSessionHash(created.id));
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not create session.");
  }
}

export async function openSession(sessionId: string): Promise<void> {
  if (subscribedSessionId && subscribedSessionId !== sessionId) {
    rpc.call("session.unsubscribe", { id: subscribedSessionId }).catch(() => {});
    subscribedSessionId = null;
  }

  sessionLoading.value = true;
  activeSubagentId.value = null;
  try {
    const detail = await rpc.call<SessionDetail>("session.get", { id: sessionId });
    activeSession.value = detail;
    markSessionViewed(sessionId, detail.updatedAt);
    if (canChat.value) void loadMacros(sessionId);
    // Subscribing replays every approval still waiting in this session, so
    // drop cards that may have been answered while we weren't listening.
    permissions.value = permissions.value.filter((p) => p.sessionId !== sessionId);
    await rpc.call("session.subscribe", { id: sessionId });
    subscribedSessionId = sessionId;
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not open session.");
  } finally {
    sessionLoading.value = false;
  }
}

export function closeActiveSession(): void {
  if (subscribedSessionId) {
    rpc.call("session.unsubscribe", { id: subscribedSessionId }).catch(() => {});
    subscribedSessionId = null;
  }
  activeSession.value = null;
  activeSubagentId.value = null;
  macros.value = [];
}

export async function loadMacros(sessionId: string): Promise<void> {
  try {
    const list = await rpc.call<MacroInfo[]>("macros.list", { sessionId });
    if (activeSession.value?.id === sessionId && Array.isArray(list)) macros.value = list;
  } catch {
    // Non-fatal: the composer just offers no macros.
  }
}

/** Owner only: whether agents discover a skill on their own (`$skill` still works when off). */
export async function setSkillEnabled(skillId: string, enabled: boolean): Promise<void> {
  const session = activeSession.value;
  const before = macros.value;
  macros.value = before.map((m) => (m.id === skillId ? { ...m, enabled } : m));
  try {
    const list = await rpc.call<MacroInfo[]>("skills.setEnabled", {
      skillId,
      enabled,
      ...(session ? { sessionId: session.id } : {}),
    });
    if (Array.isArray(list)) {
      // Keep rows where they are, so a toggle never moves the list under a finger.
      const byId = new Map(list.map((m) => [m.id, m]));
      const kept = macros.value.flatMap((m) => {
        const next = byId.get(m.id);
        return next ? [next] : [];
      });
      macros.value = [...kept, ...list.filter((m) => !kept.some((x) => x.id === m.id))];
    }
  } catch (err) {
    macros.value = before;
    showToast(err instanceof Error ? err.message : "Could not update the skill.");
  }
}

/** Files and folders in the open session's working folder, for `@` mentions. */
export async function searchSessionFiles(query: string): Promise<FileSearchHit[]> {
  const session = activeSession.value;
  if (!session?.cwd) return [];
  try {
    const res = await rpc.call<FileSearchResult>("files.search", { sessionId: session.id, query, limit: 12 });
    return res?.files ?? [];
  } catch {
    return [];
  }
}

export async function sendChatMessage(opts: {
  text: string;
  attachments?: MediaAttachmentInput[];
  mentions?: Mention[];
  files?: FileRef[];
  schedule?: ScheduleTrigger;
  /** Send without follow-up: the agent reads it next turn; no turn starts for it. */
  noFollowUp?: boolean;
}): Promise<void> {
  const session = activeSession.value;
  if (!session) return;

  const params: Record<string, unknown> = {
    sessionId: session.id,
    text: opts.text,
    mentions: opts.mentions ?? [],
  };
  if (opts.files && opts.files.length > 0) {
    params.files = opts.files;
  }
  if (activeSubagentId.value) {
    params.subagentId = activeSubagentId.value;
  }
  if (opts.attachments && opts.attachments.length > 0) {
    params.attachments = opts.attachments;
  }
  if (opts.schedule) {
    params.schedule = opts.schedule;
  }
  if (opts.noFollowUp) {
    params.noFollowUp = true;
  }

  try {
    await rpc.call("chat.send", params);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not send message.");
    throw err;
  }
}

export async function stopCurrentTurn(): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  try {
    await rpc.call("chat.stop", {
      sessionId: session.id,
      ...(activeSubagentId.value ? { subagentId: activeSubagentId.value } : {}),
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not stop turn.");
  }
}

export async function sendUnreadNow(messageId: string): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  try {
    await rpc.call("message.sendNow", {
      sessionId: session.id,
      ...(activeSubagentId.value ? { subagentId: activeSubagentId.value } : {}),
      messageId,
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not send message now.");
  }
}

export async function editUnreadMessage(messageId: string, text: string): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  try {
    await rpc.call("message.edit", {
      sessionId: session.id,
      ...(activeSubagentId.value ? { subagentId: activeSubagentId.value } : {}),
      messageId,
      text,
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not edit message.");
  }
}

export async function retractUnreadMessage(messageId: string): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  try {
    await rpc.call("message.retract", {
      sessionId: session.id,
      ...(activeSubagentId.value ? { subagentId: activeSubagentId.value } : {}),
      messageId,
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not retract message.");
  }
}

export async function scheduleSendNow(itemId: string): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  try {
    await rpc.call("schedule.sendNow", {
      sessionId: session.id,
      ...(activeSubagentId.value ? { subagentId: activeSubagentId.value } : {}),
      itemId,
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not send scheduled message.");
  }
}

export async function scheduleRemove(itemId: string): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  try {
    await rpc.call("schedule.remove", {
      sessionId: session.id,
      ...(activeSubagentId.value ? { subagentId: activeSubagentId.value } : {}),
      itemId,
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not remove scheduled message.");
  }
}

export async function scheduleMove(itemId: string, index: number): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  try {
    await rpc.call("schedule.move", {
      sessionId: session.id,
      ...(activeSubagentId.value ? { subagentId: activeSubagentId.value } : {}),
      itemId,
      index,
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not reorder scheduled message.");
  }
}

export async function scheduleUpdate(
  itemId: string,
  patch: { text?: string; trigger?: ScheduleTrigger },
): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  try {
    await rpc.call("schedule.update", {
      sessionId: session.id,
      ...(activeSubagentId.value ? { subagentId: activeSubagentId.value } : {}),
      itemId,
      ...patch,
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not update scheduled message.");
  }
}

export async function scheduleResume(): Promise<void> {
  const session = activeSession.value;
  if (!session) return;
  try {
    await rpc.call("schedule.resume", {
      sessionId: session.id,
      ...(activeSubagentId.value ? { subagentId: activeSubagentId.value } : {}),
    });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not resume scheduled messages.");
  }
}

export async function respondToPermission(
  requestId: string,
  optionId: string | null,
): Promise<void> {
  try {
    await rpc.call("permission.respond", { requestId, optionId });
    permissions.value = permissions.value.filter((p) => p.requestId !== requestId);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not send response.");
  }
}

export async function refreshPushState(): Promise<void> {
  pushState.value = await getPushSupportState();
}

export async function toggleNotifications(): Promise<void> {
  if (pushBusy.value) return;
  pushBusy.value = true;
  try {
    if (pushState.value === "enabled") {
      pushState.value = await disableWebPush(rpc);
      showToast("Notifications disabled.");
    } else {
      const next = await enableWebPush(rpc);
      pushState.value = next;
      if (next === "enabled") {
        showToast("Notifications enabled.");
      } else if (next === "denied") {
        showToast("Notifications are blocked in your browser settings.");
      }
    }
  } catch (err) {
    if (err instanceof RpcError && err.code === -32601) {
      showToast("Push notifications are not enabled on this server.");
    } else {
      showToast(err instanceof Error ? err.message : "Could not update notifications.");
    }
  } finally {
    pushBusy.value = false;
  }
}
