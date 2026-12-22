import { batch, computed, effect, signal } from "@preact/signals";
import { defaultDeviceName, detectClientKind, isStandalonePwa, sessionFolder } from "../lib/format.ts";
import {
  clearInstallHandoff,
  initInstallListeners,
  installTipRequested,
  prepareInstallHandoff,
  takeInstallCookie,
} from "../lib/install.ts";
import { captureLaunchIcon, takeReinstallFragment } from "../lib/reinstall.ts";
import { drafts } from "../lib/drafts.ts";
import { deviceLookup, thisDeviceOf } from "../lib/devices.ts";
import { pillTarget } from "../lib/device-settings.ts";
import { setDeviceLabelSource } from "../lib/pills.ts";
import { setProviderLabelSource } from "../lib/providers.ts";
import { isEmptySession } from "../lib/empty-session.ts";
import { endpointEntries, renameEndpoint, withoutEndpoint } from "../lib/endpoints.ts";
import { clearSessionFileCache } from "../lib/files.ts";
import { clearMediaCache } from "../lib/media.ts";
import { SessionCache, emptyDetail, keepSame, withSummary } from "../lib/session-cache.ts";
import { clearToolTexts } from "../lib/tool-text.ts";
import { clearReadingPlaces } from "../lib/transcript-window.ts";
import {
  DEMO_ACTIVE_SESSION,
  DEMO_IDENTITY,
  DEMO_LOCAL_MODELS,
  DEMO_MCP_SERVERS,
  DEMO_PAIRED_DEVICES,
  DEMO_PEERS,
  DEMO_REMOTE_SETTINGS,
  DEMO_REMOTE_MODELS,
  DEMO_SESSIONS,
  DEMO_SETTINGS,
  demoSessionDetail,
  demoInstallSequence,
  isDemoMesh,
} from "../lib/mesh-demo.ts";
import { adapterKey } from "../lib/adapters.ts";
import { RPC_ERROR_CODES } from "../lib/protocol.ts";
import type {
  AskAnswers,
  AskInfo,
  AskNotes,
  AccessLevel,
  AuthHelloResult,
  DaemonEvent,
  DaemonIdentity,
  DaemonSettingsInfo,
  DeviceInfo,
  FileRef,
  FileSearchHit,
  FileSearchResult,
  MacroInfo,
  McpServerInfo,
  McpTransport,
  MediaAttachmentInput,
  Mention,
  AdapterScales,
  ModelInfo,
  SessionAdapters,
  PeerInfo,
  PeerInstallProgress,
  PermissionRequest,
  Principal,
  RemoteSettingsPatch,
  ScheduleState,
  ScheduleTrigger,
  SessionDetail,
  SessionSummary,
  SubagentDetail,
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
import { applyDaemonEvent, streamingAfter, trackStreamingSections, turnKey, type StreamingThinking } from "./reducer.ts";
import { applyContextEvent, compactionInProgress, contextUsage, loadContextUsage } from "./context.ts";
import { applyComposerEvent, loadAgentCommands } from "./composer.ts";
import { applyApprovalsEvent, approvalsSheetOpen } from "./approvals.ts";
import { applyTipsEvent, loadTips } from "./tips.ts";
import { applyProseLabEvent } from "./prose-lab.ts";
import { applySubagentTabsEvent, openSubagentTab, resetSubagentTabs, settleSubagentTabs } from "./subagent-tabs.ts";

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
export const daemonIdentity = signal<DaemonIdentity | null>(null);

// teacode Mesh signals
export const peers = signal<PeerInfo[]>([]);
export const peersLoading = signal<boolean>(false);
export const meshNotImplemented = signal<boolean>(false);
export const pairedDevices = signal<DeviceInfo[]>([]);
export const daemonSettings = signal<DaemonSettingsInfo>({
  approvals: false,
  licensing: null,
  availableToDevices: false,
  endpoints: [],
});
export const installProgressByTarget = signal<Record<string, PeerInstallProgress[]>>({});
/** This device (for `@device` pills), once the daemon said who it is. */
export const thisDevice = computed(() => thisDeviceOf(daemonIdentity.value, hostName.value || "This device"));
// Device pills read their labels from this device and the peers (re-rendering when they change).
setDeviceLabelSource(() => deviceLookup(thisDevice.value, isOwner.value ? peers.value : []));
/** The device a pill opened Devices on, marked in the sheet. */
export const devicesFocus = signal<string | null>(null);
/** The device whose settings the Devices sheet shows: null for this one, else a linked device's id. */
export const devicesSelected = signal<string | null>(null);
/** A linked device's settings, as it last answered (`peer.settings.get` / `.set`). */
export interface RemoteSettingsState {
  deviceId: string;
  status: "loading" | "ready" | "error";
  settings?: DaemonSettingsInfo;
  error?: string;
}
export const remoteSettings = signal<RemoteSettingsState | null>(null);
export const mcpServers = signal<McpServerInfo[]>([]);
export const mcpLoading = signal<boolean>(false);
export const mcpNotImplemented = signal<boolean>(false);

// Modal sheets triggered from header or composer slash commands
export const devicesSheetOpen = signal<boolean>(false);
export const mcpSheetOpen = signal<boolean>(false);
export const runOnSheetOpen = signal<boolean>(false);
export const runOnPreselectDevice = signal<string | null>(null);

export const linkedPeers = computed<PeerInfo[]>(() =>
  peers.value.filter((p) => p.state === "linked"),
);

function isNotImplementedError(err: unknown): boolean {
  if (err instanceof RpcError && err.code === RPC_ERROR_CODES.notImplemented) return true;
  if (err instanceof Error && /not implemented|-32010/i.test(err.message)) return true;
  return false;
}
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
/**
 * The open session's id. Its detail changes with every word an agent writes;
 * whatever only needs to know which session it is (the whole list) reads this.
 */
export const activeSessionId = computed<string | null>(() => activeSession.value?.id ?? null);
/** The open session's subagents: what a message needs to name one, without following every word written. */
export const activeSubagents = computed<SubagentDetail[] | undefined>(() => activeSession.value?.subagents);
/** The session asked for while its detail is on its way: the list marks it at once. */
export const openingSessionId = signal<string | null>(null);
export const sessionLoading = signal<boolean>(false);
export const activeSubagentId = signal<string | null>(null);
export const sessionViewedAt = signal<Record<string, string>>(
  typeof window !== "undefined" ? loadSessionViewedMap() : {},
);
export const unreadSessionIds = signal<Record<string, boolean>>({});

// Subagent pills (state/subagent-tabs.ts): the one being viewed is open, and
// subagents first seen finished (a session opened) start closed.
effect(() => openSubagentTab(activeSession.value?.id, activeSubagentId.value));
effect(() => settleSubagentTabs(activeSession.value, activeSubagentId.peek()));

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
  if (activeSessionId.value === summary.id) return false;
  if (unreadSessionIds.value[summary.id]) return true;
  const viewed = sessionViewedAt.value[summary.id];
  return Boolean(viewed && summary.updatedAt > viewed);
}

/** The user has had the session open since its last update (so has seen its error). */
export function isSessionAcknowledged(summary: SessionSummary): boolean {
  if (activeSessionId.value === summary.id) return true;
  if (unreadSessionIds.value[summary.id]) return false;
  const viewed = sessionViewedAt.value[summary.id];
  return Boolean(viewed && viewed >= summary.updatedAt);
}

export const models = signal<ModelInfo[]>([]);
setProviderLabelSource(() => models.value);
/** Macros and skills for the open session (`$` in the composer). */
export const macros = signal<MacroInfo[]>([]);
export const permissions = signal<PermissionRequest[]>([]);
export const thinkingByKey = signal<Record<string, StreamingThinking>>({});
export const toolOutputs = signal<Record<string, string>>({});
/** Replies still being written, as `sessionId/sectionId` (state/reducer.ts trackStreamingSections). */
export const streamingSections = signal<ReadonlySet<string>>(new Set());

export const pushState = signal<PushSupportState>("unsupported");
export const pushBusy = signal<boolean>(false);
export const toastMessage = signal<string | null>(null);

let toastTimer: ReturnType<typeof setTimeout> | null = null;
/** Sessions this page created and has not yet written to (a reload forgets them). */
const createdHere = new Set<string>();
/** Per session: the composer holds a draft or a staged attachment (reported by the Composer). */
const composerContent = new Map<string, boolean>();
/** The session the user is in, from the moment it is asked for (its detail may still be loading). */
let openedSessionId: string | null = null;
/** Sessions the user was just in, shown at once on the way back. */
const sessionCache = new SessionCache();
/** Empty sessions being deleted: kept out of the list until the daemon has them gone. */
const pendingDeletes = new Set<string>();
let subscribedSessionId: string | null = null;
/** How long the session being left stays on screen while the next one loads, before "Loading session…". */
const LEAVE_AFTER_MS = 250;

/** Drop everything kept about sessions on this page (signing out, access gone). */
function forgetSessions(): void {
  sessionCache.clear();
  clearReadingPlaces();
  clearToolTexts();
  openedSessionId = null;
  openingSessionId.value = null;
}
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

/** A button on the toast (Undo), shown for as long as the toast is. */
export const toastAction = signal<{ label: string; run: () => void } | null>(null);

export function showToast(msg: string, opts: { action?: { label: string; run: () => void }; ms?: number } = {}): void {
  batch(() => {
    toastMessage.value = msg;
    toastAction.value = opts.action ?? null;
  });
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(dismissToast, opts.ms ?? 4000);
}

export function dismissToast(): void {
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = null;
  batch(() => {
    toastMessage.value = null;
    toastAction.value = null;
  });
}

/** Read out by a screen reader (a polite, visually hidden live region in App). */
export const announcement = signal("");
export function announce(msg: string): void {
  // Cleared first so the same words twice are still read twice.
  announcement.value = "";
  setTimeout(() => (announcement.value = msg), 30);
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

/** Agents' questions in the conversation shown (the main chat or the open subagent tab). */
export const currentAsks = computed<AskInfo[]>(() => {
  const s = activeSession.value;
  if (!s) return [];
  const sub = activeSubagentId.value ?? undefined;
  return (s.asks ?? []).filter((a) => a.subagentId === sub);
});

function upsertAsk(ask: AskInfo): void {
  const s = activeSession.value;
  if (!s || s.id !== ask.sessionId) return;
  const list = s.asks ?? [];
  const i = list.findIndex((a) => a.id === ask.id);
  activeSession.value = { ...s, asks: i < 0 ? [...list, ask] : list.map((a, j) => (j === i ? ask : a)) };
}

/** Answer an ask; false (with a toast) when the daemon refused. */
export async function answerAsk(ask: AskInfo, answers: AskAnswers, notes: AskNotes): Promise<boolean> {
  try {
    const next = await rpc.call<AskInfo>("ask.answer", {
      sessionId: ask.sessionId,
      askId: ask.id,
      answers,
      ...(Object.keys(notes).length > 0 ? { notes } : {}),
    });
    upsertAsk(next);
    return true;
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not send the answers.");
    return false;
  }
}

export async function dismissAsk(ask: AskInfo): Promise<void> {
  try {
    upsertAsk(await rpc.call<AskInfo>("ask.dismiss", { sessionId: ask.sessionId, askId: ask.id }));
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not dismiss the questions.");
  }
}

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
      if (hello.identity) daemonIdentity.value = hello.identity;
      if (hello.approvalMode) {
        daemonSettings.value = { ...daemonSettings.value, approvals: hello.approvalMode !== "unrestricted", approvalMode: hello.approvalMode };
      }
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
    forgetSessions();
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
  void loadAgentCommands();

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
  void loadPeers();
  void loadSettings();
  void loadTips();
  const listed = loadSessions();
  // A session opened by its link (a notification) doesn't wait for the list, which linked devices may hold up.
  const r = route.value;
  if (r.kind === "session") {
    await openSession(r.sessionId);
  }
  await listed;
}

/**
 * A session was deleted, by this page's own empty-session cleanup or by anyone
 * else: drop it from the list and every bit of state kept for it, and leave it
 * if it is the one on screen.
 */
function onSessionDeleted(id: string): void {
  // A share-link guest's access ends with its session; access.revoked says so.
  if (principal.value?.kind === "guest") return;
  // On screen, but the user has already asked for another: that one is still coming, so stay with it.
  const leaving = openedSessionId !== null && openedSessionId !== id;
  const wasOpen = openedSessionId === id || (!leaving && activeSession.value?.id === id);
  createdHere.delete(id);
  sessionCache.drop(id);
  composerContent.delete(id);
  drafts.clear(id);
  if (unreadSessionIds.value[id]) {
    const { [id]: _gone, ...rest } = unreadSessionIds.value;
    unreadSessionIds.value = rest;
  }
  if (id in sessionViewedAt.value) {
    const { [id]: _seen, ...rest } = sessionViewedAt.value;
    sessionViewedAt.value = rest;
    saveSessionViewedMap(rest);
  }
  const next = applyDaemonEvent(
    {
      session: activeSession.value,
      sessions: sessions.value,
      permissions: permissions.value,
      thinkingByKey: thinkingByKey.value,
      toolOutputs: toolOutputs.value,
    },
    { type: "session.deleted", sessionId: id },
  );
  batch(() => {
    sessions.value = next.sessions;
    permissions.value = next.permissions;
    thinkingByKey.value = next.thinkingByKey;
    if (!wasOpen) activeSession.value = next.session;
  });
  if (!wasOpen) return;
  // Go home, replacing the entry so Back doesn't return to a session that is gone.
  closeActiveSession();
  sessionCache.drop(id);
  navigateToHash("#", true);
  route.value = { kind: "home" };
  showToast("That session was deleted.");
}

function handleDaemonEvent(event: DaemonEvent): void {
  // Prose lab runs are hidden sessions: their events are the lab page's alone.
  if (applyProseLabEvent(event)) return;
  if (event.type === "session.updated" && pendingDeletes.has(event.session.id)) return;
  if (event.type === "session.deleted") {
    onSessionDeleted(event.sessionId);
    return;
  }
  // The detail being fetched has these words in it; what is shown until then may have missed some before them.
  if (event.type === "section.delta" && event.sessionId === openingSessionId.value) return;
  // Slash catalogs and prompt suggestions (state/composer.ts).
  if (applyComposerEvent(event)) return;
  if (applyApprovalsEvent(event)) return;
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
    forgetSessions();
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
    models.value = isDemoMesh()
      ? [...event.models, ...DEMO_REMOTE_MODELS.filter((rm) => !event.models.some((m) => m.provider === rm.provider && m.id === rm.id))]
      : event.models;
    return;
  }

  if (event.type === "settings.updated") {
    daemonSettings.value = event.settings;
    // A voice install under way tells as it goes: look at its progress again.
    if (deviceDependencies.value?.voice?.state === "installing") void refreshDependencies();
    return;
  }

  if (event.type === "peers.updated") {
    peers.value = event.peers;
    peersLoading.value = false;
    // A device that went offline or was unlinked can't be configured from here any more.
    const selected = devicesSelected.value;
    if (selected && !event.peers.some((p) => p.deviceId === selected && p.state === "linked")) {
      devicesSelected.value = null;
      remoteSettings.value = null;
    }
    // Opened from a device's pill before it answered: its settings once it does.
    configureFocused(devicesFocus.value);
    return;
  }

  if (event.type === "peer.install.progress") {
    applyPeerInstallProgress({
      target: event.target,
      step: event.step,
      status: event.status,
      message: event.message,
    });
    return;
  }

  if (event.type === "mcp.updated") {
    mcpServers.value = event.servers;
    mcpLoading.value = false;
    return;
  }

  if (event.type === "devices.updated") {
    pairedDevices.value = event.devices;
    return;
  }

  if (applyTipsEvent(event)) return;
  applyContextEvent(event);
  const writing = trackStreamingSections(streamingSections.value, event);
  if (writing !== streamingSections.value) streamingSections.value = writing;
  applySubagentTabsEvent(event, { sessionId: activeSession.value?.id, subagentId: activeSubagentId.value });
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

  // Reinstalling for a new icon (lib/reinstall.ts): the installed app's icon,
  // and the browser handoff the installed app opened this tab with.
  captureLaunchIcon(isStandalonePwa());
  const reinstallToken = takeReinstallFragment();

  const initialRoute = parseHashRoute(window.location.hash);
  route.value = initialRoute;

  if (isDemoMesh()) {
    batch(() => {
      connectionStatus.value = "connected";
      principal.value = { id: "owner", kind: "owner", name: "cayde" };
      hostName.value = DEMO_IDENTITY.deviceName;
      daemonIdentity.value = DEMO_IDENTITY;
      peers.value = DEMO_PEERS.map((p) => ({ ...p }));
      pairedDevices.value = DEMO_PAIRED_DEVICES.map((d) => ({ ...d }));
      daemonSettings.value = {
        ...DEMO_SETTINGS,
        endpoints: DEMO_SETTINGS.endpoints.map((e) => ({ ...e })),
      };
      models.value = [...DEMO_LOCAL_MODELS, ...DEMO_REMOTE_MODELS];
      sessions.value = DEMO_SESSIONS.map((s) => ({ ...s }));
      activeSession.value = DEMO_ACTIVE_SESSION;
      mcpServers.value = DEMO_MCP_SERVERS.map((s) => ({ ...s, tools: [...s.tools] }));
    });
    void loadAgentCommands();
    // Sessions open from the list in the demo too.
    window.addEventListener("hashchange", () => {
      const nextRoute = parseHashRoute(window.location.hash);
      route.value = nextRoute;
      if (nextRoute.kind === "session") void openSession(nextRoute.sessionId);
    });
    return;
  }

  const saved = loadStoredAuth();
  storedAuth.value = saved;

  // Only consume/strip `?handoff=` when we're going to redeem it (!saved) or when
  // already running inside the installed standalone PWA. In a regular Safari tab
  // with `saved` auth, keep `?handoff=` in the URL so Share -> Add to Home Screen
  // bookmarks the handoff URL.
  const handoffToken = !saved || isStandalonePwa() ? consumeHandoffParam() : null;
  // A new iOS Home Screen app inherits Safari's cookies (17.2+), the install handoff among them.
  const cookieToken = isStandalonePwa() ? takeInstallCookie() : null;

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
  if (reinstallToken) {
    // Signed in as the installed app's device; a page already signed in as it keeps its token.
    void completeHandoff([reinstallToken], saved);
    return;
  }
  const installTokens = [...new Set([handoffToken, cookieToken].filter((t): t is string => Boolean(t)))];
  if (installTokens.length > 0 && !saved) {
    void completeHandoff(installTokens, null);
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

/**
 * Redeem a handoff (the first of `tokens` that works) and sign in with what it
 * gives. `saved`: what this page already holds, offered to a browser handoff
 * and used as it is if every token fails.
 */
async function completeHandoff(tokens: string[], saved: StoredAuth | null): Promise<void> {
  handoffInProgress.value = true;
  authError.value = null;
  revokedReason.value = null;
  const kind = detectClientKind();
  const current = saved?.mode === "owner" ? saved.token : undefined;
  let failure: unknown = null;
  try {
    for (const token of tokens) {
      try {
        const res = await rpc.redeemHandoff(token, defaultDeviceName(), kind, current);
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
        return;
      } catch (err) {
        failure = err;
      }
    }
    if (saved) {
      armConnectGraceTimer();
      rpc.connectWithToken(saved.token, saved.name, saved.kind);
      return;
    }
    authError.value =
      failure instanceof Error ? failure.message : "Could not transfer your session. Pair with a code instead.";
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
  forgetSessions();
  resetSubagentTabs();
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
  if (isDemoMesh()) {
    sessions.value = DEMO_SESSIONS.map((s) => ({ ...s }));
    return;
  }
  sessionsLoading.value = true;
  try {
    const list = await rpc.call<SessionSummary[]>(
      "session.list",
      query ? { query, includePeers: true } : { includePeers: true },
    );
    sessions.value = Array.isArray(list) ? keepSame(sessions.value, list.filter((s) => !pendingDeletes.has(s.id))) : [];
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not load sessions.");
  } finally {
    sessionsLoading.value = false;
  }
}

export async function createSession(opts?: string | { title?: string; cwd?: string; device?: string }): Promise<void> {
  const params: Record<string, unknown> = {};
  if (typeof opts === "string") {
    if (opts) params.title = opts;
  } else if (opts) {
    if (opts.title) params.title = opts.title;
    if (opts.cwd) params.cwd = opts.cwd;
    if (opts.device) params.device = opts.device;
  }
  if (isDemoMesh()) {
    const devName = params.device
      ? peers.value.find((p) => p.deviceId === params.device)?.name ?? String(params.device)
      : hostName.value || "This device";
    showToast(`Demo: would create session on ${devName}${params.cwd ? ` in ${String(params.cwd)}` : ""}`);
    return;
  }
  try {
    const created = await rpc.call<SessionSummary>("session.create", params);
    if (created?.id) {
      createdHere.add(created.id);
      // Nothing is in it yet: it opens without waiting for the daemon to say so.
      sessionCache.put(emptyDetail(created));
      navigateToHash(formatSessionHash(created.id));
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not create session.");
  }
}

// ---------------------------------------------------------------------------
// Rename, and delete with Undo (the sessions list's swipe actions)
// ---------------------------------------------------------------------------

/** How long a deleted session can be brought back before `session.delete` goes. */
export const UNDO_DELETE_MS = 5000;
/** Sessions deleted from the list whose `session.delete` waits out the Undo toast. */
export const deferredDeletes = signal<ReadonlySet<string>>(new Set());
/** The session an Undo just brought back: its row plays its way back in, once. */
export const restoredSessionId = signal<string | null>(null);
const deferredTimers = new Map<string, ReturnType<typeof setTimeout>>();
let flushOnHideBound = false;

/** Whether this page may rename and delete `s` from the list: the owner, and its device online. */
export function canEditSession(s: SessionSummary): boolean {
  return isOwner.value && !s.offline;
}

/**
 * Delete a session, with a few seconds to take it back: it leaves the list at
 * once and the daemon is told when the Undo toast runs out (or straight away
 * if the page is hidden or closed first, so the intent is never dropped).
 */
export function deleteSessionWithUndo(id: string): void {
  // One Undo at a time: one still waiting goes now.
  flushDeferredDeletes();
  bindFlushOnHide();
  pendingDeletes.add(id);
  sessionCache.drop(id);
  deferredDeletes.value = new Set([...deferredDeletes.value, id]);
  if (openedSessionId === id || activeSession.value?.id === id) {
    // Never discarded as empty on the way out: this delete is the one that goes.
    openedSessionId = null;
    closeActiveSession();
    navigateToHash("#", true);
    route.value = { kind: "home" };
  }
  deferredTimers.set(
    id,
    setTimeout(() => commitDeferredDelete(id), UNDO_DELETE_MS),
  );
  showToast("Session deleted", { action: { label: "Undo", run: () => undoSessionDelete(id) }, ms: UNDO_DELETE_MS });
  announce(`Session deleted. Undo is available for ${UNDO_DELETE_MS / 1000} seconds.`);
}

export function undoSessionDelete(id: string): void {
  const timer = deferredTimers.get(id);
  if (!timer) return;
  clearTimeout(timer);
  deferredTimers.delete(id);
  pendingDeletes.delete(id);
  const next = new Set(deferredDeletes.value);
  next.delete(id);
  batch(() => {
    deferredDeletes.value = next;
    restoredSessionId.value = id;
  });
  dismissToast();
  announce("Session restored");
  // A reconnect while it waited listed sessions without it: ask again.
  if (!sessions.value.some((s) => s.id === id)) void loadSessions();
}

/** Send every delete still waiting on its Undo, now. */
export function flushDeferredDeletes(): void {
  for (const id of [...deferredTimers.keys()]) commitDeferredDelete(id);
}

function commitDeferredDelete(id: string): void {
  const timer = deferredTimers.get(id);
  if (!timer) return;
  clearTimeout(timer);
  deferredTimers.delete(id);
  const settle = () => {
    pendingDeletes.delete(id);
    const next = new Set(deferredDeletes.value);
    next.delete(id);
    deferredDeletes.value = next;
  };
  if (isDemoMesh()) {
    batch(() => {
      sessions.value = sessions.value.filter((s) => s.id !== id);
      settle();
    });
    return;
  }
  rpc
    .call("session.delete", { id })
    .then(() => {
      onSessionDeleted(id);
      settle();
    })
    .catch((err: unknown) => {
      // Not deleted after all: it comes back, and the user is told.
      batch(() => {
        settle();
        restoredSessionId.value = id;
      });
      showToast(err instanceof Error && err.message ? `Could not delete: ${err.message}` : "Could not delete that session.");
    });
}

function bindFlushOnHide(): void {
  if (flushOnHideBound) return;
  flushOnHideBound = true;
  window.addEventListener("pagehide", flushDeferredDeletes);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushDeferredDeletes();
  });
}

/**
 * Unset a session's folder, so it works in the home folder (`~`). Shown at once; put back if the
 * daemon refuses. A new session's pending default folder is dropped too.
 */
export async function unsetSessionFolder(id: string): Promise<void> {
  const before = sessions.value.find((s) => s.id === id) ?? (activeSession.value?.id === id ? activeSession.value : undefined);
  if (!before) return;
  const apply = (patch: { cwd: string | undefined; pendingCwd: string | undefined; cwdAuto: boolean | undefined }) =>
    batch(() => {
      sessions.value = sessions.value.map((s) => (s.id === id ? { ...s, ...patch } : s));
      if (activeSession.value?.id === id) activeSession.value = { ...activeSession.value, ...patch };
    });
  apply({ cwd: "~", pendingCwd: undefined, cwdAuto: undefined });
  if (isDemoMesh()) return;
  try {
    await rpc.call("session.setCwd", { sessionId: id, cwd: null });
  } catch (err) {
    apply({ cwd: before.cwd, pendingCwd: before.pendingCwd, cwdAuto: before.cwdAuto });
    showToast(err instanceof Error && err.message ? err.message : "Could not change the folder.");
  }
}

/**
 * How strongly a model's adapters apply in a session, from its next reply on ({}: off). Shown
 * at once; put back if the daemon refuses.
 */
export async function setSessionAdapters(id: string, model: Pick<ModelInfo, "provider" | "id">, scales: AdapterScales): Promise<void> {
  const before = sessions.value.find((s) => s.id === id)?.adapters ?? (activeSession.value?.id === id ? activeSession.value.adapters : undefined);
  const apply = (adapters: SessionAdapters | undefined) =>
    batch(() => {
      sessions.value = sessions.value.map((s) => (s.id === id ? { ...s, adapters } : s));
      if (activeSession.value?.id === id) activeSession.value = { ...activeSession.value, adapters };
    });
  apply({ ...before, [adapterKey(model)]: scales });
  if (isDemoMesh()) return;
  try {
    await rpc.call("session.setAdapters", { sessionId: id, provider: model.provider, model: model.id, adapters: scales });
  } catch (err) {
    apply(before);
    showToast(err instanceof Error && err.message ? err.message : "Could not change the adapter.");
  }
}

/** Give a session a new title (shown at once; put back if the daemon refuses). */
export async function renameSession(id: string, title: string): Promise<void> {
  const next = title.trim().slice(0, 200);
  const before = sessions.value.find((s) => s.id === id)?.title;
  if (!next || next === before) return;
  const retitle = (t: string) =>
    batch(() => {
      sessions.value = sessions.value.map((s) => (s.id === id ? { ...s, title: t } : s));
      if (activeSession.value?.id === id) activeSession.value = { ...activeSession.value, title: t };
    });
  retitle(next);
  if (isDemoMesh()) return;
  try {
    await rpc.call("session.rename", { id, title: next });
  } catch (err) {
    if (before !== undefined) retitle(before);
    showToast(err instanceof Error && err.message ? err.message : "Could not rename that session.");
  }
}

// ---------------------------------------------------------------------------
// teacode Mesh actions (peers, settings, MCP)
// ---------------------------------------------------------------------------

export function openDevicesSheet(focusDevice: string | null = null): void {
  if (!isOwner.value) return;
  devicesFocus.value = focusDevice;
  // The sheet opens on this device; a linked one is a tap on the mesh away,
  // unless it was opened from that device's pill (configureFocused).
  devicesSelected.value = null;
  remoteSettings.value = null;
  mcpSheetOpen.value = false;
  approvalsSheetOpen.value = false;
  runOnSheetOpen.value = false;
  devicesSheetOpen.value = true;
  configureFocused(focusDevice);
  if (!isDemoMesh()) {
    void loadPeers().then(() => configureFocused(focusDevice));
    void loadSettings();
    void loadPairedDevices();
  }
}

/** Opened from a linked, online device's pill: its settings, over the mesh (once the peer list says it is). */
function configureFocused(deviceId: string | null): void {
  if (!deviceId || !devicesSheetOpen.value || devicesFocus.value !== deviceId || devicesSelected.value === deviceId) return;
  if (pillTarget(peers.value, deviceId, daemonIdentity.value?.deviceId ?? null).configure) void selectDevicesTarget(deviceId);
}

export function openMcpSheet(): void {
  if (!isOwner.value) return;
  devicesSheetOpen.value = false;
  runOnSheetOpen.value = false;
  approvalsSheetOpen.value = false;
  mcpSheetOpen.value = true;
  if (!isDemoMesh()) {
    void loadMcpServers(false);
  }
}

export function openRunOnSheet(preselectDevice: string | null = null): void {
  devicesSheetOpen.value = false;
  mcpSheetOpen.value = false;
  runOnPreselectDevice.value = preselectDevice;
  runOnSheetOpen.value = true;
}

export async function loadPairedDevices(): Promise<void> {
  if (isDemoMesh()) return;
  try {
    const list = await rpc.call<DeviceInfo[]>("devices.list", {});
    if (Array.isArray(list)) pairedDevices.value = list;
  } catch {
    // Non-fatal
  }
}

export async function revokePairedDevice(id: string): Promise<void> {
  pairedDevices.value = pairedDevices.value.filter((d) => d.id !== id);
  if (isDemoMesh()) {
    showToast("Device revoked");
    return;
  }
  try {
    await rpc.call("devices.revoke", { id });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not revoke device.");
  }
}

export async function loadPeers(): Promise<void> {
  if (isDemoMesh()) return;
  peersLoading.value = true;
  try {
    const list = await rpc.call<PeerInfo[]>("peers.list", {});
    peers.value = Array.isArray(list) ? list : [];
    meshNotImplemented.value = false;
  } catch (err) {
    if (isNotImplementedError(err)) {
      meshNotImplemented.value = true;
    }
  } finally {
    peersLoading.value = false;
  }
}

export async function discoverPeers(): Promise<void> {
  if (isDemoMesh()) {
    showToast("Tailnet refreshed");
    return;
  }
  peersLoading.value = true;
  try {
    const list = await rpc.call<PeerInfo[]>("peers.discover", {});
    peers.value = Array.isArray(list) ? list : [];
    meshNotImplemented.value = false;
  } catch (err) {
    if (isNotImplementedError(err)) {
      meshNotImplemented.value = true;
    } else {
      showToast(err instanceof Error ? err.message : "Could not scan tailnet.");
    }
  } finally {
    peersLoading.value = false;
  }
}

export async function linkPeer(peer: PeerInfo, code?: string): Promise<void> {
  if (isDemoMesh()) {
    peers.value = peers.value.map((p) =>
      p.deviceId === peer.deviceId ? { ...p, state: "linked", rttMs: 19 } : p,
    );
    showToast(`Linked ${peer.name}`);
    return;
  }
  try {
    const params: Record<string, unknown> = { deviceId: peer.deviceId };
    if (peer.tailscale?.dnsName) params.dnsName = peer.tailscale.dnsName;
    if (code?.trim()) params.code = code.trim();
    const updated = await rpc.call<PeerInfo>("peer.link", params);
    if (updated) {
      peers.value = peers.value.map((p) => (p.deviceId === updated.deviceId ? updated : p));
    }
  } catch (err) {
    if (isNotImplementedError(err)) {
      meshNotImplemented.value = true;
    } else {
      showToast(err instanceof Error ? err.message : "Could not link device.");
    }
  }
}

export async function unlinkPeer(deviceId: string): Promise<void> {
  if (isDemoMesh()) {
    peers.value = peers.value.map((p) =>
      p.deviceId === deviceId ? { ...p, state: "linkable", rttMs: undefined } : p,
    );
    showToast("Device unlinked");
    return;
  }
  try {
    await rpc.call("peer.unlink", { deviceId });
    await loadPeers();
  } catch (err) {
    if (isNotImplementedError(err)) {
      meshNotImplemented.value = true;
    } else {
      showToast(err instanceof Error ? err.message : "Could not unlink device.");
    }
  }
}

export function applyPeerInstallProgress(ev: PeerInstallProgress): void {
  const prev = installProgressByTarget.value;
  const list = prev[ev.target] ? [...prev[ev.target]!] : [];
  const idx = list.findIndex((x) => x.step === ev.step);
  if (idx >= 0) list[idx] = ev;
  else list.push(ev);
  installProgressByTarget.value = { ...prev, [ev.target]: list };
}

export async function installOrUpgradePeer(
  peer: PeerInfo,
  upgrade: boolean,
  sandbox = false,
): Promise<void> {
  const target = peer.ssh?.alias || peer.ssh?.host || peer.deviceId;
  applyPeerInstallProgress({
    target,
    step: "connect",
    status: "running",
    message: `Connecting to ${target}…`,
  });
  if (isDemoMesh()) {
    const seq = demoInstallSequence(target);
    for (const step of seq) {
      await new Promise((r) => setTimeout(r, 240));
      applyPeerInstallProgress(step);
    }
    peers.value = peers.value.map((p) =>
      p.deviceId === peer.deviceId ? { ...p, state: "linked", rttMs: 18 } : p,
    );
    showToast(`Installed and linked ${target}`);
    return;
  }
  try {
    await rpc.call("peer.install", {
      target,
      ...(upgrade ? { upgrade: true } : {}),
      ...(sandbox ? { sandbox: true } : {}),
    });
  } catch (err) {
    if (isNotImplementedError(err)) {
      meshNotImplemented.value = true;
    } else {
      showToast(err instanceof Error ? err.message : "SSH install failed.");
    }
  }
}

export async function loadSettings(): Promise<void> {
  if (isDemoMesh()) return;
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.get", {});
    if (res) daemonSettings.value = res;
  } catch {
    // Graceful on v1 or -32010
  }
}

/** Agent memory across sessions (Devices -> This device -> Memory). */
/** Undoes the memory save or delete of a session's row (owner only). The row updates from the daemon's event. */
export async function undoMemoryChange(sessionId: string, toolId: string, subagentId?: string): Promise<void> {
  try {
    await rpc.call("memory.undo", { sessionId, toolId, ...(subagentId ? { subagentId } : {}) });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not undo that memory change.");
  }
}

export async function setMemory(enabled: boolean): Promise<void> {
  const before = daemonSettings.value;
  daemonSettings.value = { ...before, memory: enabled };
  if (isDemoMesh()) return;
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.set", { memory: enabled });
    if (res) daemonSettings.value = res;
  } catch (err) {
    daemonSettings.value = before;
    if (!isNotImplementedError(err)) {
      showToast(err instanceof Error ? err.message : "Could not update setting.");
    }
  }
}

/** "Open sites from web results without asking" on this device. */
export async function setOpenSearchResults(on: boolean): Promise<void> {
  const before = daemonSettings.value;
  daemonSettings.value = { ...before, openSearchResults: on };
  if (isDemoMesh()) return;
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.set", { openSearchResults: on });
    if (res) daemonSettings.value = res;
  } catch (err) {
    daemonSettings.value = before;
    if (!isNotImplementedError(err)) showToast(err instanceof Error ? err.message : "Could not update setting.");
  }
}

export async function setWebSearch(webSearch: NonNullable<DaemonSettingsInfo["webSearch"]>): Promise<void> {
  const before = daemonSettings.value;
  daemonSettings.value = { ...before, webSearch };
  if (isDemoMesh()) return;
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.set", { webSearch });
    if (res) daemonSettings.value = res;
    void refreshDependencies();
  } catch (err) {
    daemonSettings.value = before;
    if (!isNotImplementedError(err)) {
      showToast(err instanceof Error ? err.message : "Could not update web search setting.");
    }
  }
}

export const deviceDependencies = signal<import("../lib/protocol.ts").DeviceDependenciesInfo | null>(null);
export const installingDependency = signal<string | null>(null);

export async function refreshDependencies(): Promise<void> {
  if (isDemoMesh()) return;
  try {
    const res = await rpc.call<import("../lib/protocol.ts").DeviceDependenciesInfo>("dependencies.status", {});
    if (res) deviceDependencies.value = res;
  } catch {
    // Older daemon without dependencies.status
  }
}

export async function setSandboxTools(patch: { toolchain?: boolean; python?: boolean }): Promise<void> {
  const before = daemonSettings.value;
  const next = { ...(before.sandboxTools ?? {}), ...patch };
  daemonSettings.value = { ...before, sandboxTools: next };
  if (isDemoMesh()) return;
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.set", { sandboxTools: next });
    if (res) daemonSettings.value = res;
    void refreshDependencies();
  } catch (err) {
    daemonSettings.value = before;
    if (!isNotImplementedError(err)) {
      showToast(err instanceof Error ? err.message : "Could not update sandbox tools setting.");
    }
  }
}

export async function installDependency(
  target: "git" | "agent-browser" | "uv" | "sandbox-toolchain" | "sandbox-python" | "voice" | "voice-remove",
): Promise<{ ok: boolean; output: string }> {
  if (isDemoMesh()) return { ok: true, output: "Demo mode" };
  installingDependency.value = target;
  try {
    const res = await rpc.call<{
      ok: boolean;
      output: string;
      dependencies?: import("../lib/protocol.ts").DeviceDependenciesInfo;
    }>("dependencies.install", { target });
    if (res?.dependencies) deviceDependencies.value = res.dependencies;
    if (res?.output) showToast(res.output);
    return { ok: Boolean(res?.ok), output: res?.output ?? "" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : `Could not install ${target}.`;
    showToast(msg);
    return { ok: false, output: msg };
  } finally {
    installingDependency.value = null;
  }
}

/** A linked device's optional tools, as shown on its settings page (`peer.dependencies.status`). */
export const remoteDependencies = signal<{ deviceId: string; deps: import("../lib/protocol.ts").DeviceDependenciesInfo } | null>(null);
/** The linked device whose voice downloads are being installed or removed from here. */
export const remoteInstalling = signal<string | null>(null);
let remoteDepsPoll: ReturnType<typeof setTimeout> | null = null;

export async function refreshRemoteDependencies(deviceId: string): Promise<void> {
  if (remoteDepsPoll) clearTimeout(remoteDepsPoll);
  remoteDepsPoll = null;
  if (remoteDependencies.value?.deviceId !== deviceId) remoteDependencies.value = null;
  if (isDemoMesh()) return;
  try {
    const deps = await rpc.call<import("../lib/protocol.ts").DeviceDependenciesInfo>("peer.dependencies.status", { deviceId });
    if (!deps || remoteSettings.value?.deviceId !== deviceId) return;
    remoteDependencies.value = { deviceId, deps };
    // That device reports progress to its own clients only: look again while it downloads.
    if (deps.voice?.state === "installing") remoteDepsPoll = setTimeout(() => void refreshRemoteDependencies(deviceId), 2000);
  } catch {
    // An older teacode there, or the link dropped: no optional tools shown.
  }
}

/** Install or remove a linked device's voice downloads over the mesh. */
export async function installRemoteDependency(deviceId: string, target: "voice" | "voice-remove"): Promise<void> {
  if (isDemoMesh()) return;
  remoteInstalling.value = deviceId;
  try {
    const res = await rpc.call<{ ok: boolean; output: string; dependencies?: import("../lib/protocol.ts").DeviceDependenciesInfo }>(
      "peer.dependencies.install",
      { deviceId, target },
    );
    if (res?.output) showToast(res.output);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not change that device's voice downloads.");
  } finally {
    remoteInstalling.value = null;
    void refreshRemoteDependencies(deviceId);
  }
}

/** Voice settings: the ElevenLabs key (`""` clears it) or the models. */
export async function setVoice(patch: { elevenLabsKey?: string; asr?: string; tts?: string }): Promise<boolean> {
  if (isDemoMesh()) return true;
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.set", { voice: patch });
    if (res) daemonSettings.value = res;
    void refreshDependencies();
    return true;
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not update voice settings.");
    return false;
  }
}

export async function setMagicImages(patch: {
  enabled?: boolean;
  licence?: "any" | "commercial" | "cc0";
  hideSensitive?: boolean;
  clientId?: string;
  clientSecret?: string;
  clearKey?: boolean;
}): Promise<boolean> {
  const before = daemonSettings.value;
  const prevMagic = before.magicImages ?? {
    enabled: false,
    hasKey: false,
    verified: false,
    licence: "any" as const,
    hideSensitive: true,
  };
  daemonSettings.value = {
    ...before,
    magicImages: {
      ...prevMagic,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.licence !== undefined ? { licence: patch.licence } : {}),
      ...(patch.hideSensitive !== undefined ? { hideSensitive: patch.hideSensitive } : {}),
      ...(patch.clearKey ? { hasKey: false, verified: false } : {}),
    },
  };
  if (isDemoMesh()) return true;
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.set", { magicImages: patch });
    if (res) daemonSettings.value = res;
    return true;
  } catch (err) {
    daemonSettings.value = before;
    if (!isNotImplementedError(err)) {
      showToast(err instanceof Error ? err.message : "Could not update magic images setting.");
    }
    return false;
  }
}

export async function registerMagicImagesKey(name: string, email: string): Promise<{ ok: boolean; error?: string }> {
  if (isDemoMesh()) return { ok: true };
  try {
    const res = await rpc.call<{ ok: boolean; settings?: DaemonSettingsInfo }>("magicImages.register", {
      name,
      email,
    });
    if (res?.settings) daemonSettings.value = res.settings;
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not register Openverse key.";
    showToast(message);
    return { ok: false, error: message };
  }
}

/**
 * Show `deviceId`'s settings in the Devices sheet (null: this device's). A linked
 * device is asked over the mesh; what it says replaces the sheet's rows.
 */
export async function selectDevicesTarget(deviceId: string | null): Promise<void> {
  devicesSelected.value = deviceId;
  if (!deviceId) {
    remoteSettings.value = null;
    return;
  }
  if (isDemoMesh()) {
    const demo = DEMO_REMOTE_SETTINGS[deviceId];
    remoteSettings.value = demo
      ? { deviceId, status: "ready", settings: structuredClone(demo) }
      : { deviceId, status: "error", error: "That device isn't linked." };
    return;
  }
  const kept = remoteSettings.value?.deviceId === deviceId ? remoteSettings.value.settings : undefined;
  remoteSettings.value = { deviceId, status: "loading", ...(kept ? { settings: kept } : {}) };
  try {
    const settings = await rpc.call<DaemonSettingsInfo>("peer.settings.get", { deviceId });
    if (devicesSelected.value === deviceId) remoteSettings.value = { deviceId, status: "ready", settings };
  } catch (err) {
    if (devicesSelected.value !== deviceId) return;
    const error =
      err instanceof RpcError && err.code === -32601
        ? "This device's teacode can't change other devices' settings yet."
        : err instanceof Error
          ? err.message
          : "Couldn't reach that device.";
    remoteSettings.value = { deviceId, status: "error", error };
  }
}

/**
 * Change a linked device's settings (`peer.settings.set`): switches and choices only,
 * shown at once as `shown`, put back if the device refuses.
 */
export async function setRemoteSettings(deviceId: string, patch: RemoteSettingsPatch, shown: DaemonSettingsInfo): Promise<boolean> {
  const before = remoteSettings.value;
  if (before?.deviceId !== deviceId) return false;
  remoteSettings.value = { ...before, settings: shown };
  if (isDemoMesh()) {
    DEMO_REMOTE_SETTINGS[deviceId] = structuredClone(shown);
    return true;
  }
  try {
    const settings = await rpc.call<DaemonSettingsInfo>("peer.settings.set", { deviceId, patch });
    if (remoteSettings.value?.deviceId === deviceId) remoteSettings.value = { deviceId, status: "ready", settings };
    return true;
  } catch (err) {
    if (remoteSettings.value?.deviceId === deviceId) remoteSettings.value = before;
    showToast(err instanceof Error ? err.message : "Could not change that device's settings.");
    return false;
  }
}

export async function setAvailableToDevices(enabled: boolean): Promise<void> {
  const before = daemonSettings.value;
  daemonSettings.value = { ...before, availableToDevices: enabled };
  if (isDemoMesh()) return;
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.set", { availableToDevices: enabled });
    if (res) daemonSettings.value = res;
  } catch (err) {
    daemonSettings.value = before;
    if (!isNotImplementedError(err)) {
      showToast(err instanceof Error ? err.message : "Could not update setting.");
    }
  }
}

/** Saves the endpoint list (`settings.set` replaces it whole); `shown` is what to show until the daemon answers. */
async function saveEndpoints(
  shown: DaemonSettingsInfo["endpoints"],
  entries: ReturnType<typeof endpointEntries>,
  failure: string,
): Promise<boolean> {
  const before = daemonSettings.value;
  daemonSettings.value = { ...before, endpoints: shown };
  if (isDemoMesh()) return true;
  try {
    const res = await rpc.call<DaemonSettingsInfo>("settings.set", { endpoints: entries });
    if (res) daemonSettings.value = res;
    return true;
  } catch (err) {
    daemonSettings.value = before;
    showToast(err instanceof Error ? err.message : failure);
    return false;
  }
}

/** Adds an endpoint; the daemon gives it an id made from its name. */
export async function addOpenAICompatEndpoint(ep: { name: string; baseUrl: string; apiKey?: string }): Promise<void> {
  const list = daemonSettings.value.endpoints;
  const shown = [...list, { id: "", name: ep.name, baseUrl: ep.baseUrl, hasApiKey: Boolean(ep.apiKey) }];
  const entries = [...endpointEntries(list), { name: ep.name, baseUrl: ep.baseUrl, ...(ep.apiKey ? { apiKey: ep.apiKey } : {}) }];
  if ((await saveEndpoints(shown, entries, "Could not save endpoint.")) && isDemoMesh()) showToast(`Added ${ep.name}`);
}

/** Renames an endpoint: only the name people see changes; its models and sessions stay as they are. */
export async function renameOpenAICompatEndpoint(id: string, name: string): Promise<void> {
  const next = renameEndpoint(daemonSettings.value.endpoints, id, name);
  await saveEndpoints(next, endpointEntries(next), "Could not rename endpoint.");
}

export async function removeOpenAICompatEndpoint(id: string): Promise<void> {
  const next = withoutEndpoint(daemonSettings.value.endpoints, id);
  await saveEndpoints(next, endpointEntries(next), "Could not remove endpoint.");
}

export async function loadMcpServers(refresh = false): Promise<void> {
  if (isDemoMesh()) return;
  mcpLoading.value = true;
  try {
    const list = await rpc.call<McpServerInfo[]>("mcp.list", { includePeers: true, refresh });
    mcpServers.value = Array.isArray(list) ? list : [];
    mcpNotImplemented.value = false;
  } catch (err) {
    if (isNotImplementedError(err)) {
      mcpNotImplemented.value = true;
    } else {
      showToast(err instanceof Error ? err.message : "Could not load MCP servers.");
    }
  } finally {
    mcpLoading.value = false;
  }
}

export async function setMcpServerEnabled(
  serverId: string,
  deviceId: string,
  enabled: boolean,
): Promise<void> {
  const localId = daemonIdentity.value?.deviceId;
  const isLocal = !localId || localId === deviceId;
  const before = mcpServers.value;
  mcpServers.value = before.map((s) =>
    s.id === serverId && s.device.id === deviceId
      ? {
          ...s,
          enabled,
          status: enabled ? (isDemoMesh() ? "ready" : "connecting") : "disabled",
          error: enabled ? s.error : undefined,
        }
      : s,
  );
  if (isDemoMesh()) return;
  try {
    const updated = await rpc.call<McpServerInfo>("mcp.setEnabled", {
      serverId,
      enabled,
      ...(isLocal ? {} : { device: deviceId }),
    });
    if (updated) {
      mcpServers.value = mcpServers.value.map((s) =>
        s.id === updated.id && s.device.id === updated.device.id ? updated : s,
      );
    }
  } catch (err) {
    mcpServers.value = before;
    if (isNotImplementedError(err)) mcpNotImplemented.value = true;
    else showToast(err instanceof Error ? err.message : "Could not toggle MCP server.");
  }
}

export async function restartMcpServer(serverId: string, deviceId: string): Promise<void> {
  const localId = daemonIdentity.value?.deviceId;
  const isLocal = !localId || localId === deviceId;
  mcpServers.value = mcpServers.value.map((s) =>
    s.id === serverId && s.device.id === deviceId
      ? { ...s, status: isDemoMesh() ? "ready" : "connecting", error: undefined }
      : s,
  );
  if (isDemoMesh()) {
    showToast("MCP server restarted");
    return;
  }
  try {
    const updated = await rpc.call<McpServerInfo>("mcp.restart", {
      serverId,
      ...(isLocal ? {} : { device: deviceId }),
    });
    if (updated) {
      mcpServers.value = mcpServers.value.map((s) =>
        s.id === updated.id && s.device.id === updated.device.id ? updated : s,
      );
    }
  } catch (err) {
    if (isNotImplementedError(err)) mcpNotImplemented.value = true;
    else showToast(err instanceof Error ? err.message : "Could not restart MCP server.");
  }
}

export async function addMcpServer(opts: {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  url?: string;
}): Promise<void> {
  if (isDemoMesh()) {
    const local = {
      id: daemonIdentity.value?.deviceId ?? "dev-workstation",
      name: hostName.value || "workstation",
    };
    mcpServers.value = [
      ...mcpServers.value,
      {
        id: `teacode:${opts.name}`,
        name: opts.name,
        device: local,
        source: "teacode",
        transport: opts.transport,
        command: opts.command,
        args: opts.args,
        url: opts.url,
        enabled: true,
        status: "ready",
        tools: [],
      },
    ];
    showToast(`Added MCP server ${opts.name}`);
    return;
  }
  try {
    const created = await rpc.call<McpServerInfo>("mcp.add", opts);
    if (created) mcpServers.value = [...mcpServers.value, created];
  } catch (err) {
    if (isNotImplementedError(err)) mcpNotImplemented.value = true;
    else showToast(err instanceof Error ? err.message : "Could not add MCP server.");
  }
}

export async function removeMcpServer(serverId: string): Promise<void> {
  mcpServers.value = mcpServers.value.filter(
    (s) => !(s.id === serverId && s.source === "teacode"),
  );
  if (isDemoMesh()) {
    showToast("MCP server removed");
    return;
  }
  try {
    await rpc.call("mcp.remove", { serverId });
  } catch (err) {
    if (isNotImplementedError(err)) mcpNotImplemented.value = true;
    else showToast(err instanceof Error ? err.message : "Could not remove MCP server.");
  }
}

/** The composer reports whether it holds a draft or staged attachment, which keeps an empty session. */
export function reportComposerContent(sessionId: string, hasContent: boolean): void {
  if (hasContent) composerContent.set(sessionId, true);
  else composerContent.delete(sessionId);
}

/**
 * Leaving a session this page created and never used deletes it, as the
 * desktop app does: gone from the list at once, no toast.
 */
function discardIfEmpty(id: string): void {
  const detail = activeSession.value?.id === id ? activeSession.value : null;
  const empty = isEmptySession({
    id,
    createdHere: createdHere.has(id),
    owner: isOwner.value,
    hasComposerContent: composerContent.get(id) === true,
    summary: sessions.value.find((s) => s.id === id) ?? null,
    detail,
  });
  if (!empty) return;
  createdHere.delete(id);
  composerContent.delete(id);
  drafts.clear(id);
  sessionCache.drop(id);
  pendingDeletes.add(id);
  sessions.value = sessions.value.filter((s) => s.id !== id);
  rpc
    .call("session.delete", { id })
    .catch(() => {})
    .finally(() => pendingDeletes.delete(id));
}

/** Keep the session being left, as it is on screen now. */
function keepLeft(nextId: string | null): void {
  const left = activeSession.value;
  if (left && left.id !== nextId && !pendingDeletes.has(left.id)) sessionCache.put(left);
}

/** A session as it is now, with what its replies being written say so far. */
export async function fetchSession(sessionId: string): Promise<SessionDetail> {
  return rpc.call<SessionDetail>("session.get", { id: sessionId, previews: true, openReplies: true });
}

/** Show a detail just fetched; the replies it holds half-written are the ones being written. */
export function showSession(detail: SessionDetail): void {
  batch(() => {
    activeSession.value = detail;
    streamingSections.value = streamingAfter(streamingSections.value, detail);
  });
}

export async function openSession(sessionId: string): Promise<void> {
  if (subscribedSessionId && subscribedSessionId !== sessionId) {
    rpc.call("session.unsubscribe", { id: subscribedSessionId }).catch(() => {});
    subscribedSessionId = null;
  }
  if (openedSessionId && openedSessionId !== sessionId) discardIfEmpty(openedSessionId);
  openedSessionId = sessionId;
  keepLeft(sessionId);

  // Seen recently: as it was then, with what the list knows of it now, until the fresh detail lands.
  const kept = activeSession.value?.id === sessionId ? null : sessionCache.get(sessionId);
  batch(() => {
    sessionLoading.value = true;
    openingSessionId.value = sessionId;
    activeSubagentId.value = null;
    if (!kept) return;
    activeSession.value = withSummary(kept, sessions.value.find((s) => s.id === sessionId));
    contextUsage.value = null;
    compactionInProgress.value = null;
    macros.value = [];
  });
  if (isDemoMesh()) {
    const demo = demoSessionDetail(sessionId);
    batch(() => {
      if (demo) activeSession.value = demo;
      sessionLoading.value = false;
      openingSessionId.value = null;
    });
    if (demo) markSessionViewed(sessionId, demo.updatedAt);
    return;
  }
  // The user may have moved on while the daemon answered: the last one asked for wins.
  const current = () => openedSessionId === sessionId;
  // The one being left doesn't stay under the new one's name for long.
  const leave = setTimeout(() => {
    if (current() && activeSession.value && activeSession.value.id !== sessionId) activeSession.value = null;
  }, LEAVE_AFTER_MS);
  try {
    // Asked for first, so nothing said after the detail was put together is missed.
    subscribedSessionId = sessionId;
    const subscribed = rpc.call("session.subscribe", { id: sessionId });
    subscribed.catch(() => {});
    const detail = await fetchSession(sessionId);
    if (!current()) return;
    batch(() => {
      showSession(detail);
      openingSessionId.value = null;
      contextUsage.value = null;
      compactionInProgress.value = null;
    });
    void loadContextUsage(sessionId);
    markSessionViewed(sessionId, detail.updatedAt);
    if (canChat.value) void loadMacros(sessionId);
    // Every approval still waiting in this session is sent again right after its
    // detail, so drop cards that may have been answered while we weren't listening.
    permissions.value = permissions.value.filter((p) => p.sessionId !== sessionId);
    await subscribed;
  } catch (err) {
    if (!current()) return;
    const why = err instanceof Error ? err.message : "Could not open session.";
    // What is on screen came from before: say so, rather than let it pass for current.
    showToast(kept && activeSession.value?.id === sessionId ? `Could not refresh this session, so it may be out of date. ${why}` : why);
  } finally {
    clearTimeout(leave);
    if (current()) {
      sessionLoading.value = false;
      openingSessionId.value = null;
    }
  }
}

export function closeActiveSession(): void {
  if (openedSessionId) discardIfEmpty(openedSessionId);
  keepLeft(null);
  openedSessionId = null;
  openingSessionId.value = null;
  sessionLoading.value = false;
  if (subscribedSessionId) {
    rpc.call("session.unsubscribe", { id: subscribedSessionId }).catch(() => {});
    subscribedSessionId = null;
  }
  activeSession.value = null;
  activeSubagentId.value = null;
  macros.value = [];
  contextUsage.value = null;
  compactionInProgress.value = null;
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
  // No folder yet (a new session's default is made at the first message), or home: nothing to search.
  if (!session || !sessionFolder(session.cwd)) return [];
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

  // Written to: it stays, even if the user leaves before the reply lands.
  createdHere.delete(session.id);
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

/**
 * "Move to background" on a running tool's card: its agent's call returns at
 * once and the tool runs on (a Claude Code command may take a few seconds:
 * Claude registers it a moment after it starts).
 */
export async function moveToolToBackground(sessionId: string, toolId: string): Promise<void> {
  if (!sessionId) return;
  try {
    const res = await rpc.call<{ moved?: boolean }>("tool.background", { sessionId, toolId });
    if (!res?.moved) showToast("It couldn't be moved to the background (it may have just finished).");
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Could not move it to the background.");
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
