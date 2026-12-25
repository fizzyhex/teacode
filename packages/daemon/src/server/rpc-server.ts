import type { Server, ServerWebSocket } from "bun";
import { randomUUID } from "node:crypto";
import { hostname as osHostname, release as osRelease } from "node:os";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { isNonLocalPath } from "@teacode/protocol/file-links";
import {
  PROTOCOL_VERSION,
  RemoteSettingsPatchSchema,
  RemoteDependencyInstallTargetSchema,
  RpcErrorCodes,
  type RemoteSettingsPatch,
  type RemoteDependencyInstallTarget,
  type DeviceDependenciesInfo,
  RpcMethods,
  RpcRequestSchema,
  SESSION_REF_PARAMS,
  localizeSessionRef,
  type AuthHelloResult,
  type Author,
  type ClientCapability,
  type DaemonEvent,
  type DeviceInfo,
  type DaemonSettingsInfo,
  type FileSearchResult,
  type FineTuneExportResult,
  type FineTuneListResult,
  type FineTuneStatus,
  type InviteInfo,
  type MediaAttachmentInput,
  type PairingCode,
  type PresenceInfo,
  type Principal,
  type ApprovalMode,
  type ReasoningLevel,
  type ReviewerConfig,
  type RpcMethodName,
  type RpcResponse,
  type SessionDetail,
  type ScheduleTrigger,
  type SessionAgentSummary,
  appIconId,
  AdapterScales,
} from "@teacode/protocol";
import type { SessionEngine, UiCommandEvent, UiCommandRouter } from "../engine/session-engine.ts";
import {
  gitCreateBranch,
  gitCreateWorktree,
  gitRemoveWorktree,
  gitStatus,
  gitSwitch,
} from "../git/git.ts";
import { FileSearchIndex } from "../storage/file-search.ts";
import { ReflectionService } from "../reflection/reflection-service.ts";
import { memoryRoot } from "../memory/memory-store.ts";
import { resolveCwd } from "../storage/paths.ts";
import {
  changedDefaultModel,
  cleanNickname,
  mergeEndpointKeys,
  mergeMagicImages,
  mergeVoice,
  parseAppIcon,
  parseSandboxTools,
  parseWebSearch,
  nicknameKey,
  readSettings,
  settingsInfo,
  writeSettings,
  type MagicImagesSettings,
  type WebSearchSettings,
} from "../storage/settings.ts";
import { getDeviceDependenciesInfo, installDeviceDependency } from "../dependencies/dependencies.ts";
import { BACKING_HEADER, faviconPeerRequest, type FaviconIcon } from "../tools/favicons.ts";
import { fetchSearxngJson, resolveSearxngUrl } from "../tools/web-tools.ts";
import { AccessStore, type StoredDevice, type StoredInvite } from "../auth/access-store.ts";
import { authorize, levelAtLeast, preauthAllowed, ruleFor } from "../auth/authorization.ts";
import { HandoffManager } from "../auth/handoff.ts";
import { HostPolicy } from "../auth/host-policy.ts";
import { pairingAddresses, PairingManager } from "../auth/pairing.ts";
import { ownerName } from "../auth/principal.ts";
import { serverMemoryIn } from "../models/server-memory.ts";
import { teacodeHome } from "../models/native/common.ts";
import { LOCAL_OPENAI_SERVERS } from "../models/openai-compat.ts";
import {
  daemonIdentity,
  healthResponse,
  loadDeviceIdentity,
  type StoredDeviceIdentity,
} from "../mesh/device-identity.ts";
import { MeshRpcError, MeshService, type MeshOptions } from "../mesh/mesh-service.ts";
import { PeerInstaller, setInstallCompletionHandler } from "../mesh/ssh-installer.ts";
import { sshTargetName } from "../mesh/peer-names.ts";
import { PushService } from "../push/push-service.ts";
import { DiscordService, type DiscordServiceOptions } from "../discord/service.ts";
import { DISCORD_AUTHOR_PREFIX } from "../discord/access.ts";
import { DiscordProxy } from "../discord/proxy/index.ts";
import { ProseLab, type ProseLabOptions } from "../discord/prose-lab.ts";
import { FineTuneStore } from "../finetune/store.ts";
import { exportFileName, exportJsonl } from "../finetune/export.ts";
import { pairInfo } from "../finetune/info.ts";
import { DiscordAutomations, type DiscordAutomationsOptions } from "../discord/automations/index.ts";
import { mayRespond } from "../models/native/permissions.ts";
import { machineAttendance, systemIdleProbe, type ClientPresence, type IdleProbe } from "../push/attendance.ts";
import { RemoteManager, type ListenerGrant, type ListenerKind } from "../remote/remote-manager.ts";
import type { McpAddInput } from "../mcp/mcp-config.ts";
import { authorizeAgentCall, handleAgentApiHolding, handleDiscordAgentApi, type AgentCaller } from "./agent-api.ts";
import { tokensEqual } from "../auth/tokens.ts";
import {
  isWebSocketUpgrade,
  notFound,
  peerFileRequest,
  peerMediaRequest,
  PwaAssets,
  relayPeerFile,
  serveMedia,
  serveSessionFile,
  withSecurityHeaders,
  type PwaSource,
  type SessionFileTranscript,
} from "./web.ts";
import { statTranscriptFiles } from "./file-stat.ts";
import { previewDetail } from "./detail-preview.ts";
import { TipService, type TipDetector, type TipRunner } from "../tips/tip-service.ts";
import { autostartDetector, claudeUpdateDetector, missingGitDetector } from "../tips/detectors.ts";
import { updateDetector } from "../tips/update-check.ts";

interface ClientState {
  connId: string;
  subscribedSessions: Set<string>;
  /** Null until auth.hello succeeds; nothing but auth.hello/auth.pair is accepted before. */
  principal: Principal | null;
  capabilities: Set<ClientCapability>;
  /** Increases with each successful hello; picks the most recent executor. */
  authSeq: number;
  helloTimer: ReturnType<typeof setTimeout> | null;
  /** Peer address, for per-address limits (pairing attempts, connections waiting to sign in). */
  remoteAddress: string;
  /**
   * Which listener it came in on, which is also where it came from: "main" is
   * the daemon itself (this machine, or the LAN if bound there); "serve" is
   * the loopback listener only `tailscale serve` proxies to (the tailnet);
   * "share" is the guest-only listener only Funnel proxies to (the internet).
   */
  gateway: Gateway;
  /** "serve" only: the Tailscale-User-Login header tailscaled set (teacode Mesh linking). */
  tailscaleUser?: string;
  /** Its latest `client.presence` report (the push gate). */
  presence?: { focused: boolean; visible: boolean; sessionId?: string; activeAt: number };
}

type Gateway = "main" | ListenerKind;

/** Where a call on a namespaced session id (`@<deviceId>/<id>`) goes. */
interface PeerSessionTarget {
  deviceId: string;
  /** The id on that peer. */
  sessionId: string;
  /** Which param held it. */
  param: "id" | "sessionId";
}

/** A loopback listener Tailscale proxies to. */
interface Listener {
  server: Server<ClientState>;
  port: number;
  /** Null: sealed. Tailscale may still point here, but every request is refused. */
  grant: (ListenerGrant & { hosts: HostPolicy }) | null;
}

/** A frame before auth.hello is a token and a client name: anything bigger is not a sign-in. */
const MAX_PREAUTH_FRAME_BYTES = 8 * 1024;
/** Largest frame after sign-in (attachments arrive as base64 in chat.send). */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
/** The same on the public share gateway, where anyone on the internet can connect. */
const MAX_SHARE_FRAME_BYTES = 10 * 1024 * 1024;

export interface RpcServerOptions {
  port?: number;
  hostname?: string;
  /** Where `daemon-token` and `auth.json` live. Defaults to TEACODE_HOME or ~/.teacode. */
  home?: string;
  /** Clock for invite expiry and pairing codes (tests). */
  now?: () => number;
  /** Close connections that haven't called auth.hello within this time. Default 10 s. */
  helloTimeoutMs?: number;
  /** How often expired invites are swept. Default 30 s. */
  sweepIntervalMs?: number;
  /** Most connections allowed to wait for auth.hello at once, per listener; more get 503. Default 32. */
  maxUnauthenticated?: number;
  /**
   * Most of those from one address (tailnet and internet peers, and non-loopback
   * peers of the daemon itself). Default 4.
   */
  maxUnauthenticatedPerAddress?: number;
  /** The hello timeout on the public share gateway. Default 5 s (or helloTimeoutMs, if shorter). */
  shareHelloTimeoutMs?: number;
  /** How often to retry removing a Tailscale handler that wouldn't go. Default 30 s. */
  remoteRetryMs?: number;
  /** The `tailscale` CLI as an argv prefix (tests use a fake). Null: not installed. Default: discover. */
  tailscale?: string[] | null;
  /** The built phone app. Default: TEACODE_PWA_DIR, else packages/pwa's buildPwa(). Null: none. */
  pwa?: PwaSource | null;
  /** Which Web Push endpoints may be used. Default: the browsers' push services over HTTPS. */
  pushEndpointAllowed?: (url: URL) => boolean;
  /**
   * Is anyone at this machine (the push gate)? Default: the OS probe
   * (attendance.ts). Null: none; client focus stands in.
   */
  idleProbe?: IdleProbe | null;
  /** How long a handoff push waits for a next turn. Default 1.5 s. */
  pushSettleMs?: number;
  /** teacode Mesh overrides (tests: peer connector, discovery probes). */
  mesh?: MeshOptions;
  /** Tip overrides (tests: detectors instead of the built-in ones, a runner instead of spawning). */
  tips?: { detectors?: TipDetector[]; runner?: TipRunner };
  /** Discord overrides (tests: a fake Discord's API root, shorter waits). Default API: TEACODE_DISCORD_API, else discord.com. */
  discord?: Omit<DiscordServiceOptions, "home" | "deviceId" | "log">;
  /** Discord automations overrides (tests: a fake clock, shorter timeouts). */
  discordAutomations?: Pick<DiscordAutomationsOptions, "now" | "timeoutMs" | "cronTimer">;
  /** Prose lab overrides (tests: a temp source file, no settle wait). */
  proseLab?: Pick<ProseLabOptions, "sourcePath" | "settleMs">;
}

/** WebSocket close codes the access layer uses. */
export const CloseCodes = {
  unauthenticated: 4401,
  accessRevoked: 4403,
} as const;

/** Events only the owner's own clients receive. */
const OWNER_ONLY_EVENTS = new Set<DaemonEvent["type"]>([
  "devices.updated",
  "pair.completed",
  "invites.updated",
  "remote.updated",
  "settings.updated",
  "peers.updated",
  "peer.install.progress",
  "mcp.updated",
  "tips.updated",
  "usage.updated",
]);
/** Events that are only ever sent to one connection, never broadcast. */
const TARGETED_EVENTS = new Set<DaemonEvent["type"]>([
  "browser.command",
  "tab.command",
  "model.chunk",
  "access.revoked",
  "access.changed",
]);
/** Global events every principal receives, guests included (hello reports the same state). */
const EVERYONE_EVENTS = new Set<DaemonEvent["type"]>(["approvals.updated", "licensing.updated"]);
/** Session events guests never see: terminals belong to the owner's machine. */
const OWNER_SESSION_EVENTS = new Set<DaemonEvent["type"]>(["terminal.data", "terminal.exit"]);

/**
 * A session summary (or detail) as a share-link guest sees it: a terminal
 * keeps its tile, so its status still shows, but is called "Terminal"
 * rather than by the command it runs.
 */
export function guestSessionView<T extends { agents?: SessionAgentSummary[] }>(s: T): T {
  if (!s.agents?.some((a) => a.kind === "terminal")) return s;
  return { ...s, agents: s.agents.map((a) => (a.kind === "terminal" ? { ...a, label: "Terminal" } : a)) };
}

/** A teacode Mesh method whose implementation hasn't landed yet. */
function notImplemented(what: string): RpcFailure {
  return new RpcFailure(RpcErrorCodes.notImplemented, `Not implemented yet: ${what}`);
}

class RpcFailure extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export class DaemonRpcServer implements UiCommandRouter {
  private server: Server<ClientState> | null = null;
  private readonly clients = new Set<ServerWebSocket<ClientState>>();
  private unsubscribeEngine: (() => void) | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private authSeq = 0;
  private sweeping = false;
  private hosts: HostPolicy | null = null;
  private bound: { hostname: string; port: number } | null = null;
  readonly access: AccessStore;
  private readonly pairing: PairingManager;
  private readonly handoff: HandoffManager;
  readonly remote: RemoteManager;
  readonly push: PushService;
  private readonly pwa: PwaAssets;
  private readonly listeners: Partial<Record<ListenerKind, Listener>> = {};
  private detachPush: (() => void) | null = null;
  private detachDiscord: (() => Promise<void>) | null = null;
  /** The Discord bot, on the device that hosts it (`discord.configure`). */
  readonly discord: DiscordService;
  /** Agents' Discord access (`tc discord`, `/api/discord/*`): turn caps, permission mirroring, per-turn cards. */
  readonly discordProxy: DiscordProxy;
  readonly proseLab: ProseLab;
  /** Fine Tune's pairs, opened on first use (`<home>/finetune.db`). */
  private fineTuneDb: FineTuneStore | null = null;
  private detachDiscordProxy: (() => void) | null = null;
  /** Discord automations: scripts on gateway events or cron, under the grant their card approved. */
  readonly discordAutomations: DiscordAutomations;
  private readonly home: string;
  private readonly fileSearch = new FileSearchIndex();
  /** This daemon's stable device id and name (`<home>/device.json`). */
  readonly device: StoredDeviceIdentity;
  /** teacode Mesh: linked peers, federated sessions, remote models. */
  readonly mesh: MeshService;
  /** `peer.install` (created on first use). */
  private peerInstaller: PeerInstaller | null = null;
  /** Decisions left for the owner by teacode's own detectors. */
  readonly tips: TipService;
  private readonly reflection: ReflectionService;

  constructor(
    private readonly engine: SessionEngine,
    private readonly opts: RpcServerOptions = {},
  ) {
    const now = opts.now ?? Date.now;
    const home = opts.home ?? teacodeHome();
    this.home = home;
    // Daemon-wide settings kept in `<TEACODE_HOME>/settings.json`.
    const initialSettings = readSettings(home);
    this.engine.approvals.load(initialSettings.approvals);
    this.engine.onApprovalsSaved = (approvals) => {
      writeSettings(this.home, { approvals });
      // Auto review may now ask Claude Code for more than the installed copy does.
      void this.tips?.refresh();
    };
    this.engine.registry.setLicensingPref(initialSettings.licensing);
    this.reflection = new ReflectionService({ store: engine.store, home });
    this.tips = new TipService({
      home,
      now,
      runner: opts.tips?.runner,
      emit: (tips) => this.broadcastEvent({ type: "tips.updated", tips }),
    });
    this.tips.setDetectors(
      opts.tips?.detectors ?? [
        autostartDetector({ endpoints: () => readSettings(this.home).endpoints }),
        missingGitDetector(),
        claudeUpdateDetector({
          need: () => this.engine.approvals.claudeUpdateNeeded(),
          redetect: () => void this.engine.registry.providers?.detect("claude-code").catch(() => {}),
        }),
        updateDetector(),
      ],
    );
    this.engine.approvals.onOwnReviewerBlocked = () => void this.tips.refresh();
    this.engine.registry.setNicknames(initialSettings.nicknames);
    this.engine.registry.setModelBehaviors(initialSettings.modelBehaviors);
    this.engine.store.picksSince = initialSettings.defaultModelSince;
    this.engine.registry.setDefaultModel(initialSettings.defaultModel ?? null);
    this.engine.registry.setServerMemory(serverMemoryIn(home));
    void this.engine.registry.setOpenAICompatEndpoints(initialSettings.endpoints).catch(() => {});
    this.device = loadDeviceIdentity(home);
    this.engine.mcp.setDevice(this.device);
    this.discord = new DiscordService({
      home,
      deviceId: this.device.id,
      api: opts.discord?.api,
      settleMs: opts.discord?.settleMs,
      typingRenewMs: opts.discord?.typingRenewMs,
      commandDeferMs: opts.discord?.commandDeferMs,
      chunkDelayMs: opts.discord?.chunkDelayMs,
      statusThrottleMs: opts.discord?.statusThrottleMs,
      progressAfterMs: opts.discord?.progressAfterMs,
      progressEditGapMs: opts.discord?.progressEditGapMs,
      previewGapMs: opts.discord?.previewGapMs,
      progressDurationAfterMs: opts.discord?.progressDurationAfterMs,
      progressTickMs: opts.discord?.progressTickMs,
      emojiBuild: opts.discord?.emojiBuild,
      now: opts.discord?.now,
      answerOnlyMs: opts.discord?.answerOnlyMs,
      // The sandbox core (S1): the engine's SandboxService unless a test passes its own.
      sandbox: opts.discord?.sandbox ?? engine.sandbox,
      log: (msg) => console.warn(msg),
    });
    this.discordProxy = new DiscordProxy({
      engine,
      context: () => this.discord.proxyContext,
      automations: () => this.discordAutomations,
      denyRoots: [home],
      log: (msg) => console.warn(msg),
    });
    this.discordAutomations = new DiscordAutomations({
      home,
      engine,
      proxy: this.discordProxy,
      daemonHttp: () => (this.bound ? `http://${HostPolicy.callbackHost(this.bound.hostname)}:${this.bound.port}` : undefined),
      refreshIntents: () => this.discord.refreshIntents(),
      commandDeferMs: opts.discord?.commandDeferMs,
      ...opts.discordAutomations,
      log: (msg) => console.warn(msg),
    });
    this.discord.setAutomations(this.discordAutomations);
    this.proseLab = new ProseLab({ engine, denyRoots: [home], ...opts.proseLab });
    this.access = new AccessStore(home, now);
    this.pairing = new PairingManager(now);
    this.handoff = new HandoffManager(now);
    this.pwa = new PwaAssets(opts.pwa);
    this.push = new PushService({
      home,
      access: this.access,
      endpointAllowed: opts.pushEndpointAllowed,
      idleProbe: opts.idleProbe === undefined ? systemIdleProbe() : opts.idleProbe,
      presence: () => this.clientPresence(),
      idleMinutes: () => readSettings(this.home).pushIdleMinutes,
      peerUnattended: (deviceId) => this.peerUnattended(deviceId),
      settleMs: opts.pushSettleMs,
    });
    this.remote = new RemoteManager(
      home,
      {
        sessionExists: async (id) => Boolean(await this.engine.store.loadMeta(id).catch(() => null)),
        openListener: (kind, grant, port) => this.openListener(kind, grant, port),
        sealListener: (kind) => this.sealListener(kind),
        releaseListener: (kind) => this.releaseListener(kind),
        emitStatus: (status) => this.broadcastEvent({ type: "remote.updated", status }),
      },
      { tailscale: opts.tailscale, retryMs: opts.remoteRetryMs, daemonPort: () => this.bound?.port },
    );
    this.mesh = new MeshService(
      {
        home,
        device: this.device,
        access: this.access,
        registry: this.engine.registry,
        tmpRoot: this.engine.store.paths.tmpRoot,
        tailscale: opts.tailscale,
        serveUrl: () => this.remote.serveUrl,
        redeemPairingCode: (code, remote) => this.pairing.redeem(code, remote),
        broadcast: (event) => {
          this.broadcastEvent(event);
          // A linked device's handoffs and questions notify the phones paired here.
          this.push.observe(event);
        },
        deviceOnline: (id) => [...this.clients].some((ws) => ws.data.principal?.deviceId === id),
        revokeDevice: (id) => this.revokeDevice(id),
        devicesChanged: () => this.emitDevicesUpdated(),
        mcpChanged: () => this.engine.mcp.peersChanged(),
        ensureServed: async () => {
          if (!this.remote.serveUrl && readSettings(this.home).availableToDevices) await this.remote.serveStart();
          return this.remote.serveUrl;
        },
        selfRenamed: () => this.engine.mcp.setDevice(this.device),
      },
      opts.mesh,
    );
    // Linked devices' MCP servers join this daemon's /mcp list and agent tools.
    this.engine.mcp.setPeerProvider(this.mesh.mcp);
    this.engine.setPeerWebSearch((deviceId, query, limit) => this.mesh.callPeerWebSearch(deviceId, query, limit));
    // `@device` mentions: notes from this daemon's view of the mesh.
    this.engine.setDeviceDirectory({
      self: () => ({
        deviceId: this.device.id,
        name: this.device.name,
        os: process.platform,
        osRelease: osRelease(),
        hostName: osHostname(),
        tailnetName: this.mesh.selfTailnetName(),
      }),
      peers: () => this.mesh.list(),
      modelCount: (id) => this.engine.registry.list().filter((m) => m.device?.id === id).length,
      mcpServers: (id) =>
        this.mesh.mcp
          .listRemote()
          .filter((s) => s.device.id === id && s.enabled)
          .map((s) => s.name),
    });
    // A daemon installed over SSH hands back a token it accepts from us: link it (both ways) straight away.
    setInstallCompletionHandler((r) =>
      this.mesh.completeInstall({
        url: r.url,
        token: r.token,
        identity: r.identity,
        dnsName: new URL(r.url).hostname,
        sshAlias: sshTargetName(r.target),
      }),
    );
  }

  /** The random per-process token agents send to `/api/*`. */
  get agentToken(): string {
    return this.access.agentToken;
  }

  start(): { port: number; url: string } {
    const port = this.opts.port ?? Number(process.env.TEACODE_PORT ?? 4789);
    const hostname = this.opts.hostname ?? process.env.TEACODE_HOST ?? "127.0.0.1";

    this.unsubscribeEngine = this.engine.onEvent((event) => this.broadcastEvent(event));
    this.tips.start();
    this.engine.setUiCommandRouter(this);
    // `tc switch` tickets act with their message author's access as it is now.
    this.engine.setAuthorAccessCheck((author, sessionId) => {
      if (author.kind === "owner") return true;
      if (author.id.startsWith(DISCORD_AUTHOR_PREFIX)) return this.discord.canChat(author.id, sessionId);
      const invite = this.access.getInvite(author.id);
      return Boolean(
        invite && !this.access.isExpired(invite) && invite.sessionId === sessionId && levelAtLeast(invite.level, "chat"),
      );
    });

    const self = this;
    this.server = Bun.serve<ClientState>({
      port,
      hostname,
      async fetch(req, server) {
        return self.handleHttp(req, server, "main");
      },
      websocket: this.websocketHandlers("main"),
    });

    const boundPort = this.server.port ?? port;
    this.bound = { hostname, port: boundPort };
    this.hosts = new HostPolicy(hostname, boundPort);
    this.engine.setDaemonHttpUrl(`http://${HostPolicy.callbackHost(hostname)}:${boundPort}`, this.access.agentToken);
    this.sweepTimer = setInterval(() => this.sweepExpired(), this.opts.sweepIntervalMs ?? 30_000);
    this.detachPush = this.push.attach(this.engine, {
      sessionTitle: async (id) =>
        localizeSessionRef(id, this.device.id)?.deviceId
          ? this.mesh.cachedSession(id)?.title
          : (await this.engine.store.loadMeta(id).catch(() => null))?.title,
      agentInfo: (author) => {
        const model =
          author.provider && author.model
            ? this.engine.registry.findModel(author.provider, author.model)
            : author.model
              ? this.engine.registry.list().find((m) => m.id === author.model)
              : undefined;
        return {
          name: author.label,
          ...(model?.nickname ? { nickname: model.nickname } : {}),
          ...(model?.role ? { role: model.role } : {}),
        };
      },
    });
    this.detachDiscord = this.discord.attach(this.engine, {
      guestSendParams: (params) => this.guestSendParams(params),
      denyRoots: [this.home],
      inviteLabel: (inviteId) => this.access.getInvite(inviteId)?.label,
      settingsChanged: () => this.broadcastEvent({ type: "settings.updated", settings: settingsInfo(readSettings(this.home)) }),
      fineTune: () => this.fineTune,
    });
    this.detachDiscordProxy = this.discordProxy.attach();
    void this.proseLab.start().catch((err: unknown) => console.warn(`prose lab: cleanup failed: ${String(err)}`));
    // Undo Tailscale settings a previous daemon left behind (only ever our own).
    void this.remote.cleanupStale().catch(() => {});
    // "Available to my devices": served on the tailnet from the start.
    if (readSettings(this.home).availableToDevices) void this.remote.serveStart().catch(() => {});
    this.mesh.start();
    return { port: boundPort, url: `ws://${HostPolicy.urlHost(hostname)}:${boundPort}` };
  }

  /** The same WebSocket handling for the daemon and the Tailscale listeners. */
  private websocketHandlers(gateway: Gateway) {
    const helloTimeoutMs = this.opts.helloTimeoutMs ?? 10_000;
    const timeout =
      gateway === "share" ? Math.min(helloTimeoutMs, this.opts.shareHelloTimeoutMs ?? 5_000) : helloTimeoutMs;
    return {
      maxPayloadLength: gateway === "share" ? MAX_SHARE_FRAME_BYTES : MAX_FRAME_BYTES,
      open: (ws: ServerWebSocket<ClientState>) => {
        this.clients.add(ws);
        ws.data.helloTimer = setTimeout(() => {
          if (!ws.data.principal) ws.close(CloseCodes.unauthenticated, "Sign-in timed out");
        }, timeout);
      },
      close: (ws: ServerWebSocket<ClientState>) => this.onClose(ws),
      message: async (ws: ServerWebSocket<ClientState>, message: string | Buffer) => {
        if (!ws.data.principal && message.length > MAX_PREAUTH_FRAME_BYTES) {
          ws.close(1009, "Sign in first");
          return;
        }
        const text = typeof message === "string" ? message : new TextDecoder().decode(message);
        await this.handleMessage(ws, text);
      },
    };
  }

  // ---------------------------------------------------------------------------
  // Remote: the served tailnet name and the share gateway
  // ---------------------------------------------------------------------------

  /**
   * The loopback listener `tailscale serve` (kind "serve") or Funnel ("share")
   * proxies to: same HTTP and RPC handling, but no /api, and on "share" only
   * invites to the shared session may sign in and there is no pairing.
   * Everything that arrives here came through Tailscale, whatever its Host
   * header says. `grant` null: bound but refusing everything. Returns its URL.
   */
  private openListener(kind: ListenerKind, grant: ListenerGrant | null, port = 0): string {
    let listener = this.listeners[kind];
    if (listener) {
      // Re-granted (e.g. shared again): nobody admitted under the old grant stays.
      this.sealListener(kind);
    } else {
      const self = this;
      const server = Bun.serve<ClientState>({
        port,
        hostname: "127.0.0.1",
        async fetch(req, srv) {
          return self.handleHttp(req, srv, kind);
        },
        websocket: this.websocketHandlers(kind),
      });
      listener = { server, port: server.port ?? port, grant: null };
      this.listeners[kind] = listener;
    }
    if (grant) {
      const hosts = new HostPolicy("127.0.0.1", listener.port, { gateway: true });
      hosts.addPublic(kind, grant.host.host, grant.host.origin);
      listener.grant = { ...grant, hosts };
    }
    return `http://127.0.0.1:${listener.port}`;
  }

  /** Refuse everything from now on and drop every connection made through this listener; the port stays bound. */
  private sealListener(kind: ListenerKind): void {
    const listener = this.listeners[kind];
    if (listener) listener.grant = null;
    for (const ws of [...this.clients]) {
      if (ws.data.gateway !== kind) continue;
      ws.close(CloseCodes.accessRevoked, kind === "share" ? "Sharing stopped" : "No longer served");
    }
  }

  /** Close the listener and free its port. */
  private releaseListener(kind: ListenerKind): void {
    const listener = this.listeners[kind];
    this.sealListener(kind);
    if (!listener) return;
    delete this.listeners[kind];
    listener.server.stop(true);
  }

  /** What a session's transcript names, for /files and `files.stat` (main session and subagents). */
  private async fileTranscript(sessionId: string): Promise<SessionFileTranscript | null> {
    const d = await this.engine.store.getSessionDetail(sessionId);
    if (!d) return null;
    const shellDirs = await this.engine.shellDirs(sessionId);
    return {
      cwd: d.cwd,
      ...(shellDirs ? { shellDirs } : {}),
      sections: [...d.sections, ...d.subagents.flatMap((s) => s.sections)],
      messages: [...d.messages, ...d.subagents.flatMap((s) => s.messages)],
      tools: [...d.tools, ...d.subagents.flatMap((s) => s.tools)],
    };
  }

  /**
   * Who a `/api/*` bearer token belongs to: the owner, the daemon's agent
   * token, or a session's own token (auth/agent-tokens.ts). Null: refused.
   */
  private agentCaller(token: string): AgentCaller | null {
    if (!token) return null;
    const bound = this.engine.agentTokens.resolve(token);
    if (bound) return { kind: "session", sessionId: bound.sessionId, sandboxed: bound.sandboxed };
    if (tokensEqual(token, this.access.agentToken)) return { kind: "agent" };
    if (this.access.isCallbackToken(token)) return { kind: "owner" };
    return null;
  }

  /** A file of a linked device's session, asked of that device by `ask`. For the owner alone, as peer sessions are. */
  private async relayFromPeer(
    req: Request,
    server: Server<ClientState>,
    gateway: Gateway,
    ask: (method: "GET" | "HEAD") => Promise<Response | null>,
  ): Promise<Response> {
    const principal = this.principalForToken(bearerToken(req), gateway);
    if (principal?.kind !== "owner") {
      return principal ? notFound() : new Response("Sign in to see this file.", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    server.timeout(req, 0);
    const res = await ask(req.method);
    if (!res) {
      return Response.json({ reason: "unreachable" }, { status: 502, headers: { "Cache-Control": "no-store" } });
    }
    return relayPeerFile(res);
  }

  /** Who a bearer token belongs to, for /media. On the share gateway only invites to the shared session count. */
  private principalForToken(token: string, gateway: Gateway): Principal | null {
    const match = this.access.match(token);
    if (!match || match.kind === "agent") return null;
    if (match.kind === "owner") {
      if (gateway === "share") return null;
      return { id: "owner", kind: "owner", name: ownerName(), deviceId: match.deviceId };
    }
    if (this.access.isExpired(match.invite)) return null;
    if (gateway === "share" && match.invite.sessionId !== this.listeners.share?.grant?.sessionId) return null;
    return {
      id: match.invite.id,
      kind: "guest",
      name: "",
      level: match.invite.level,
      sessionId: match.invite.sessionId,
    };
  }

  // ---------------------------------------------------------------------------
  // HTTP: health, agent callbacks, WebSocket upgrade
  // ---------------------------------------------------------------------------

  private async handleHttp(req: Request, server: Server<ClientState>, gateway: Gateway): Promise<Response | undefined> {
    const res = await this.routeHttp(req, server, gateway);
    return res && withSecurityHeaders(res);
  }

  private async routeHttp(req: Request, server: Server<ClientState>, gateway: Gateway): Promise<Response | undefined> {
    const url = new URL(req.url);
    if (gateway === "main" && url.pathname === "/health") {
      return Response.json(healthResponse(this.device));
    }
    let hosts = this.hosts!;
    let onlySession: string | undefined;
    if (gateway !== "main") {
      // A sealed (or closed) listener answers nothing.
      const grant = this.listeners[gateway]?.grant;
      if (!grant) return notFound();
      hosts = grant.hosts;
      onlySession = gateway === "share" ? grant.sessionId : undefined;
    }
    if (!hosts.hostAllowed(req.headers.get("host")) || !hosts.originAllowed(req.headers.get("origin"))) {
      return new Response("Forbidden", { status: 403 });
    }
    // Linked devices find out who answers at a tailnet name (teacode Mesh discovery).
    if (gateway === "serve" && url.pathname === "/health") {
      return Response.json(healthResponse(this.device));
    }

    // Claude Code's Anthropic calls when its classifier is a teacode model (secret path, loopback listener only).
    if (gateway === "main" && url.pathname.startsWith("/anthropic/")) {
      server.timeout(req, 0);
      try {
        return (await this.engine.anthropicGateway.handle(req, url.pathname, url.search)) ?? notFound();
      } catch (err) {
        return Response.json({ type: "error", error: { type: "api_error", message: err instanceof Error ? err.message : String(err) } }, { status: 502 });
      }
    }

    // Agents' Discord calls carry their turn's capability instead of the agent token (see discord/proxy).
    if (gateway === "main" && url.pathname.startsWith("/api/discord/")) {
      if (req.method !== "POST") return Response.json({ error: "Use POST for this route." }, { status: 405 });
      // A turn's cap is used from that session's agent shells, which also hold
      // the session's token: both must be shown, for the same session. An
      // automation's run cap (an approved script, no agent shell) stands alone.
      const found = this.discordProxy.caps.lookup(bearerToken(req));
      if (found && "cap" in found && !found.cap.automation) {
        const caller = this.agentCaller(req.headers.get("x-teacode-agent-token")?.trim() ?? "");
        if (!caller) return Response.json({ error: "Missing or invalid agent token (X-Teacode-Agent-Token)." }, { status: 401 });
        if (caller.kind === "session" && caller.sessionId !== found.cap.sessionId) {
          return Response.json({ error: "This token belongs to another session." }, { status: 403 });
        }
      }
      server.timeout(req, 0);
      try {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        return await handleDiscordAgentApi(this.engine, this.discordProxy, url.pathname, bearerToken(req), body ?? {});
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
      }
    }

    if (gateway === "main" && url.pathname.startsWith("/api/")) {
      const caller = this.agentCaller(bearerToken(req));
      if (!caller) {
        return Response.json({ error: "Missing or invalid daemon token." }, { status: 401 });
      }
      if (req.method !== "POST") {
        return Response.json({ error: "Use POST for this route." }, { status: 405 });
      }
      // Bun drops a request that sends no bytes for 10s; agent calls are often
      // silent far longer (`/api/bash` waits up to its yield, `tc delegate`
      // until the subagent is done, a `tc browser` wait, an MCP tool call).
      server.timeout(req, 0);
      try {
        const raw = (await req.json()) as unknown;
        const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        const bound = await authorizeAgentCall(this.engine, caller, body);
        if (!bound.ok) return bound.res;
        return await handleAgentApiHolding(this.engine, url.pathname, body, bound.ctx);
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
      }
    }

    if (url.pathname.startsWith("/media/")) {
      // A linked device's session: its uploads are on that device's disk, so it answers (as for /files below).
      const peer = peerMediaRequest(url.pathname, this.device.id);
      if (peer?.deviceId) {
        return this.relayFromPeer(req, server, gateway, (method) =>
          this.mesh.fetchPeerMedia(peer.deviceId!, peer.sessionId, peer.path, method),
        );
      }
      return serveMedia(req, peer ? `/media/${peer.sessionId}/${peer.path}` : url.pathname, {
        paths: this.engine.store.paths,
        principal: this.principalForToken(bearerToken(req), gateway),
        onlySession,
      });
    }

    // A site's favicon for the chips beside web cards (tools/favicons.ts): fetched by the
    // daemon from the site itself, only for sites a card named. Any signed-in client.
    // `/favicon/@<device>/<host>`: a linked device's session's site, from that device's
    // daemon over the mesh link (it opened the site, so it has the icon); a copy is
    // kept here. Peer sessions are the owner's alone, so that form is too.
    if (url.pathname.startsWith("/favicon/")) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
      }
      const principal = this.principalForToken(bearerToken(req), gateway);
      if (!principal) {
        return new Response("Sign in to see this icon.", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }
      let rest: string;
      try {
        rest = decodeURIComponent(url.pathname.slice("/favicon/".length));
      } catch {
        return notFound();
      }
      const peer = faviconPeerRequest(rest);
      if (peer === "bad") return notFound();
      let icon: FaviconIcon | null;
      if (peer && peer.deviceId !== this.device.id) {
        if (principal.kind !== "owner") return notFound();
        icon = await this.engine.favicons
          .fromPeer(peer.host, (host) => this.mesh.fetchPeerFavicon(peer.deviceId, host))
          .catch(() => null);
      } else {
        icon = await this.engine.favicons.iconInfo(peer ? peer.host : rest).catch(() => null);
      }
      if (!icon) return new Response("No icon.", { status: 404, headers: { "Cache-Control": "no-store" } });
      return new Response(req.method === "HEAD" ? null : icon.png, {
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "private, max-age=86400",
          ...(icon.backing ? { [BACKING_HEADER]: "light" } : {}),
        },
      });
    }

    if (url.pathname.startsWith("/files/")) {
      // A linked device's session (`/files/@<device>/<id>/<ref>`, the id
      // URL-encoded or not): that device's transcript names the file and its
      // disk holds it, so it answers. Peer sessions are the owner's alone.
      const peer = peerFileRequest(url.pathname, this.device.id);
      if (peer?.deviceId) {
        return this.relayFromPeer(req, server, gateway, (method) =>
          this.mesh.fetchPeerFile(peer.deviceId!, peer.sessionId, peer.ref, method),
        );
      }
      return serveSessionFile(req, peer ? `/files/${peer.sessionId}/${peer.ref}` : url.pathname, {
        source: { transcript: (sessionId) => this.fileTranscript(sessionId) },
        principal: this.principalForToken(bearerToken(req), gateway),
        onlySession,
        denyRoots: [this.home],
      });
    }

    if (!isWebSocketUpgrade(req) || (url.pathname !== "/" && url.pathname !== "/ws")) {
      const wantsHandoff =
        gateway !== "share" &&
        (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/manifest.webmanifest");
      const rawHandoff = wantsHandoff ? url.searchParams.get("handoff")?.trim() : undefined;
      const handoffToken = rawHandoff && this.handoff.isActive(rawHandoff) ? rawHandoff : undefined;
      return this.pwa.serve(req, url.pathname, {
        ...(handoffToken ? { handoffToken } : {}),
        // This device's app icon, for the page's favicon and the install manifest.
        appIcon: () => appIconId(readSettings(this.home).appIcon),
      });
    }

    // Counted per listener, so strangers on a shared link or the tailnet can't
    // crowd out this machine's own clients; and per address within it.
    const remoteAddress = peerAddress(req, server, gateway);
    const capAddress = gateway !== "main" || !isLoopbackAddress(remoteAddress);
    let waiting = 0;
    let waitingHere = 0;
    for (const ws of this.clients) {
      if (ws.data.principal || ws.data.gateway !== gateway) continue;
      waiting++;
      if (ws.data.remoteAddress === remoteAddress) waitingHere++;
    }
    if (
      waiting >= (this.opts.maxUnauthenticated ?? 32) ||
      (capAddress && waitingHere >= (this.opts.maxUnauthenticatedPerAddress ?? 4))
    ) {
      return new Response("Too many connections are waiting to sign in. Try again shortly.", { status: 503 });
    }

    const data: ClientState = {
      connId: randomUUID(),
      subscribedSessions: new Set<string>(),
      principal: null,
      capabilities: new Set(),
      authSeq: 0,
      helloTimer: null,
      remoteAddress,
      gateway,
      // Set by tailscaled on the serve listener (it drops any value the client sent).
      tailscaleUser: gateway === "serve" ? req.headers.get("tailscale-user-login")?.trim() || undefined : undefined,
    };
    if (server.upgrade(req, { data })) {
      return undefined;
    }
    return new Response("Expected a WebSocket upgrade.", { status: 400 });
  }

  private onClose(ws: ServerWebSocket<ClientState>): void {
    this.clients.delete(ws);
    if (ws.data.helloTimer) clearTimeout(ws.data.helloTimer);
    this.mesh.connectionClosed(ws.data.connId);
    this.engine.promptSuggestions.unwatchAll(ws.data.connId);
    this.engine.failUiCommandsFor(
      ws.data.connId,
      "The teacode desktop app disconnected before the command finished. Reopen it and try again.",
    );
    const p = ws.data.principal;
    ws.data.principal = null;
    if (p?.deviceId) this.emitDevicesUpdated();
    if (p?.kind === "guest") this.emitInvitesUpdated();
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  private send(ws: ServerWebSocket<ClientState>, payload: unknown): void {
    ws.send(JSON.stringify(payload));
  }

  private sendEvent(ws: ServerWebSocket<ClientState>, event: DaemonEvent): void {
    this.send(ws, { jsonrpc: "2.0", method: "event", params: event });
  }

  private eventVisibleTo(event: DaemonEvent, ws: ServerWebSocket<ClientState>): boolean {
    const p = ws.data.principal;
    if (!p) return false;
    if (TARGETED_EVENTS.has(event.type)) return false;
    if (OWNER_ONLY_EVENTS.has(event.type)) return p.kind === "owner";
    // One session's mode change goes to guests of that session only.
    if (event.type === "approvals.updated" && event.session && p.kind === "guest") return event.session.id === p.sessionId;
    if (EVERYONE_EVENTS.has(event.type)) return true;

    const eventSessionId =
      "sessionId" in event ? event.sessionId : "session" in event ? (event.session?.id ?? null) : null;
    // A prose lab run: only the lab page that follows it (session.subscribe), never a list.
    if (eventSessionId !== null && this.engine.isLabSession(eventSessionId)) {
      return p.kind === "owner" && ws.data.subscribedSessions.has(eventSessionId);
    }

    if (p.kind === "guest") {
      // Only their session; nothing global (providers, models) and no terminals.
      return eventSessionId !== null && eventSessionId === p.sessionId && !OWNER_SESSION_EVENTS.has(event.type);
    }
    // Owner: provider/model events are global; session.updated and session.deleted
    // feed the sidebar; other session events go to subscribers (or everyone, if
    // not subscribed to any).
    return (
      eventSessionId === null ||
      event.type === "session.updated" ||
      event.type === "session.deleted" ||
      ws.data.subscribedSessions.size === 0 ||
      ws.data.subscribedSessions.has(eventSessionId)
    );
  }

  private isSessionShared(sessionId: string): boolean {
    return this.access.listInvites(sessionId).some((i) => !this.access.isExpired(i));
  }

  private broadcastEvent(event: DaemonEvent): void {
    const outEvent: DaemonEvent =
      event.type === "session.updated" && this.isSessionShared(event.session.id)
        ? { ...event, session: { ...event.session, shared: true } }
        : event;
    const payload = JSON.stringify({ jsonrpc: "2.0", method: "event", params: outEvent });
    // Guests get the same event with terminals unnamed (built once, if needed).
    let guestPayload: string | undefined;
    const forGuest = () =>
      (guestPayload ??=
        outEvent.type === "session.updated"
          ? JSON.stringify({
              jsonrpc: "2.0",
              method: "event",
              params: { ...outEvent, session: guestSessionView(outEvent.session) },
            })
          : payload);
    let lapsed = false;
    for (const ws of this.clients) {
      if (!this.eventVisibleTo(outEvent, ws)) continue;
      // Don't wait for the sweep: a guest whose invite ended gets nothing more.
      if (ws.data.principal?.kind === "guest" && !this.inviteStillValid(ws.data.principal.id)) {
        lapsed = true;
        continue;
      }
      ws.send(ws.data.principal?.kind === "guest" ? forGuest() : payload);
    }
    if (lapsed && !this.sweeping) this.sweepExpired();
  }

  /**
   * A client that opens a session (session.get / session.subscribe) after an
   * approval prompt was raised missed its `permission.requested` broadcast:
   * send it every request of that session still waiting, to this client only
   * and under the same visibility rules. Clients dedupe by requestId.
   */
  private replayPendingPermissions(ws: ServerWebSocket<ClientState>, sessionId: string): void {
    const p = ws.data.principal;
    if (p?.kind === "guest" && !this.inviteStillValid(p.id)) return;
    for (const request of this.engine.registry.permissions.pending(sessionId)) {
      const event: DaemonEvent = { type: "permission.requested", sessionId: request.sessionId, request };
      if (this.eventVisibleTo(event, ws)) this.sendEvent(ws, event);
    }
  }

  /** ask.answer / ask.dismiss / ask.list (see engine/asks.ts); `by` names who answered. */
  private async askRpc(method: "ask.answer" | "ask.dismiss" | "ask.list", params: Record<string, unknown>, by?: string): Promise<unknown> {
    const sessionId = params.sessionId as string;
    if (!(await this.engine.store.loadMeta(sessionId).catch(() => null))) throw new Error(`Session ${sessionId} not found`);
    if (method === "ask.list") return this.engine.asks.list(sessionId);
    const askId = params.askId as string;
    if (method === "ask.dismiss") {
      return this.engine.asks.dismiss({ sessionId, askId, reason: params.reason as string | undefined, by });
    }
    return this.engine.asks.answer({
      sessionId,
      askId,
      answers: params.answers as Record<string, string[]>,
      notes: params.notes as Record<string, string> | undefined,
      by,
    });
  }

  /**
   * Who answered an ask, named only when the session has had guests: in a
   * session only its owner has ever used, "Answered by <owner>" says nothing.
   */
  private answererName(sessionId: string, name: string | undefined): string | undefined {
    if (!name || typeof sessionId !== "string") return undefined;
    return this.access.listInvites(sessionId).length > 0 ? name : undefined;
  }

  private inviteStillValid(inviteId: string): boolean {
    const invite = this.access.getInvite(inviteId);
    return Boolean(invite && !this.access.isExpired(invite));
  }

  /** UiCommandRouter: whether an owner client that can run it is connected. */
  canDispatch(capability: ClientCapability): boolean {
    for (const ws of this.clients) {
      if (ws.data.principal?.kind === "owner" && ws.data.capabilities.has(capability)) return true;
    }
    return false;
  }

  /** UiCommandRouter: send to the most recently authenticated owner client that can run it. */
  dispatch(event: UiCommandEvent, capability: ClientCapability): string | null {
    let best: ServerWebSocket<ClientState> | null = null;
    for (const ws of this.clients) {
      if (ws.data.principal?.kind !== "owner" || !ws.data.capabilities.has(capability)) continue;
      if (!best || ws.data.authSeq > best.data.authSeq) best = ws;
    }
    if (!best) return null;
    this.sendEvent(best, event);
    return best.data.connId;
  }

  /**
   * An executor answered a UI command with params that don't validate: fail the
   * command now, rather than leave the agent waiting out the timeout. Only the
   * connection the command went to can fail it.
   */
  private failUnreadableUiAnswer(ws: ServerWebSocket<ClientState>, method: string, params: unknown): void {
    if (method !== "browser.commandResult" && method !== "tab.commandResult") return;
    if (ws.data.principal?.kind !== "owner") return;
    const requestId = (params as { requestId?: unknown } | null | undefined)?.requestId;
    if (typeof requestId !== "string") return;
    this.engine.resolveUiCommand(
      requestId,
      { ok: false, error: "The teacode desktop app sent an answer teacode couldn't read. Update the desktop app and try again." },
      ws.data.connId,
    );
  }

  // ---------------------------------------------------------------------------
  // Access: devices, invites, revocation
  // ---------------------------------------------------------------------------

  private deviceInfo(d: StoredDevice): DeviceInfo {
    let online = false;
    for (const ws of this.clients) if (ws.data.principal?.deviceId === d.id) online = true;
    return { id: d.id, name: d.name, kind: d.kind, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, online };
  }

  private inviteInfo(i: StoredInvite): InviteInfo {
    const online: string[] = [];
    for (const ws of this.clients) {
      const p = ws.data.principal;
      if (p?.kind === "guest" && p.id === i.id) online.push(p.name);
    }
    return {
      id: i.id,
      sessionId: i.sessionId,
      level: i.level,
      label: i.label,
      createdAt: i.createdAt,
      expiresAt: i.expiresAt,
      online,
    };
  }

  private emitDevicesUpdated(): void {
    this.broadcastEvent({ type: "devices.updated", devices: this.access.listDevices().map((d) => this.deviceInfo(d)) });
  }

  private emitInvitesUpdated(): void {
    this.broadcastEvent({
      type: "invites.updated",
      invites: this.access
        .listInvites()
        .filter((i) => !this.access.isExpired(i))
        .map((i) => this.inviteInfo(i)),
    });
  }

  /** Tell a connection it lost access, then close it. */
  private revokeConnection(
    ws: ServerWebSocket<ClientState>,
    reason: "device_revoked" | "invite_revoked" | "invite_expired",
  ): void {
    this.sendEvent(ws, { type: "access.revoked", reason });
    ws.data.principal = null;
    ws.close(CloseCodes.accessRevoked, "Access revoked");
  }

  /**
   * Drop expired invites and disconnect their guests. Runs on a timer; also
   * callable directly (tests).
   */
  sweepExpired(): void {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const removed = this.access.removeExpiredInvites();
      const removedIds = removed.map((i) => i.id);
      let dropped = false;
      for (const ws of [...this.clients]) {
        const p = ws.data.principal;
        if (p?.kind !== "guest") continue;
        if (removedIds.includes(p.id)) {
          this.revokeConnection(ws, "invite_expired");
          dropped = true;
        } else if (!this.access.getInvite(p.id)) {
          this.revokeConnection(ws, "invite_revoked");
          dropped = true;
        }
      }
      for (const invite of removed) this.dropGuestSchedules(invite.sessionId, invite.id);
      if (removed.length > 0) this.push.prune();
      if (removed.length > 0 || dropped) this.emitInvitesUpdated();
    } finally {
      this.sweeping = false;
    }
  }

  /** A guest who lost access leaves nothing behind to run in their name. */
  private dropGuestSchedules(sessionId: string, inviteId: string): void {
    void this.engine.removeScheduledFromAuthor(sessionId, inviteId).catch(() => {});
  }

  /** Re-read a guest's invite so level changes and revocations apply to the very next call. */
  private refreshGuest(ws: ServerWebSocket<ClientState>): boolean {
    const p = ws.data.principal;
    if (p?.kind !== "guest") return true;
    const invite = this.access.getInvite(p.id);
    if (!invite) {
      this.revokeConnection(ws, "invite_revoked");
      return false;
    }
    if (this.access.isExpired(invite)) {
      this.sweepExpired();
      if (ws.data.principal) this.revokeConnection(ws, "invite_expired");
      return false;
    }
    p.level = invite.level;
    return true;
  }

  private pairingAddresses(): string[] {
    const { hostname, port } = this.bound!;
    return pairingAddresses({ servedUrl: this.remote.serveUrl, bindHostname: hostname, port });
  }

  // ---------------------------------------------------------------------------
  // JSON-RPC
  // ---------------------------------------------------------------------------

  private sendError(
    ws: ServerWebSocket<ClientState>,
    id: string | number,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    this.send(ws, { jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } } satisfies RpcResponse);
  }

  private async handleMessage(ws: ServerWebSocket<ClientState>, raw: string): Promise<void> {
    // Anything still in flight through a sealed Tailscale listener is dropped.
    if (ws.data.gateway !== "main" && !this.listeners[ws.data.gateway]?.grant) return;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.sendError(ws, 0, -32700, "Parse error");
      return;
    }

    const reqParsed = RpcRequestSchema.safeParse(parsedJson);
    if (!reqParsed.success) {
      this.sendError(ws, 0, -32600, "Invalid JSON-RPC request");
      return;
    }

    const req = reqParsed.data;
    const method = req.method as RpcMethodName;
    const schema = RpcMethods[method];

    const rule = ruleFor(method);
    if (
      rule?.kind === "preauth" &&
      !preauthAllowed(method, ws.data.gateway) &&
      (!ws.data.principal || ws.data.gateway === "share")
    ) {
      // A sign-in this listener doesn't take: pairing on a shared link, or a
      // daemon link handshake anywhere but the tailnet `serve` listener.
      const message =
        method === "auth.pair" || method === "auth.handoff.redeem"
          ? "Pairing isn't available on a shared link."
          : "This sign-in is only accepted from your tailnet.";
      this.sendError(ws, req.id, RpcErrorCodes.forbidden, message);
      ws.close(CloseCodes.unauthenticated, "Not signed in");
      return;
    }
    if (!ws.data.principal && rule?.kind !== "preauth") {
      this.sendError(ws, req.id, RpcErrorCodes.unauthenticated, "Sign in first: the connection must start with auth.hello.");
      ws.close(CloseCodes.unauthenticated, "Not signed in");
      return;
    }

    if (!schema) {
      this.sendError(ws, req.id, -32601, `Method not found: ${req.method}`);
      return;
    }

    const paramsParsed = schema.safeParse(req.params ?? {});
    if (!paramsParsed.success) {
      this.failUnreadableUiAnswer(ws, method, req.params);
      this.sendError(ws, req.id, -32602, "Invalid params", paramsParsed.error.flatten());
      return;
    }
    const params = paramsParsed.data as Record<string, unknown>;
    // `@<this device>/<id>` is a plain local id; `@<peer>/<id>` goes to that peer.
    const peerTarget = this.resolveSessionRef(method, params);

    if (!this.refreshGuest(ws)) return;
    const decision = authorize(ws.data.principal, method, params, (requestId) =>
      this.engine.registry.permissions.pending().find((r) => r.requestId === requestId)?.sessionId,
    );
    if (
      decision.ok &&
      (method === "models.list" || method === "agentCommands.list") &&
      ws.data.gateway === "share" &&
      ws.data.principal?.kind === "guest" &&
      ws.data.principal.level === "view"
    ) {
      // Which models this machine has is nothing a viewer on the internet needs.
      this.sendError(ws, req.id, RpcErrorCodes.forbidden, "Viewers on a shared link can't list models.");
      return;
    }
    if (!decision.ok) {
      const code = decision.reason === "unauthenticated" ? RpcErrorCodes.unauthenticated : RpcErrorCodes.forbidden;
      this.sendError(ws, req.id, code, decision.message);
      return;
    }

    try {
      if (peerTarget) {
        // Peer sessions are the owner's alone: guests only ever see their one local session.
        if (ws.data.principal?.kind !== "owner") {
          throw new RpcFailure(RpcErrorCodes.forbidden, "You only have access to the session you were invited to.");
        }
        const result = await this.callPeerSession(ws, method, params, peerTarget);
        this.send(ws, { jsonrpc: "2.0", id: req.id, result } satisfies RpcResponse);
        return;
      }
      if (ws.data.principal?.kind === "guest" && typeof params.subagentId === "string") {
        await this.requireGuestSubagent(params.sessionId as string, params.subagentId);
      }
      await this.requireAuthorship(ws, method, params, decision.ownItemsOnly);
      const result = await this.dispatchRpc(ws, method, params);
      // Words written since the detail was put together were sent before it: they belong in it.
      if (method === "session.get" && params.openReplies && result) this.engine.liveReplies.addTo(result as SessionDetail);
      this.send(ws, { jsonrpc: "2.0", id: req.id, result } satisfies RpcResponse);
      if (method === "session.subscribe" || method === "session.get") {
        this.replayPendingPermissions(ws, params.id as string);
      }
    } catch (err: unknown) {
      if (err instanceof RpcFailure || err instanceof MeshRpcError) {
        this.sendError(ws, req.id, err.code, err.message);
        if (err.code === RpcErrorCodes.unauthenticated) ws.close(CloseCodes.unauthenticated, "Not signed in");
        return;
      }
      this.sendError(ws, req.id, -32000, err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * For methods in SESSION_REF_PARAMS: rewrites `@<this device>/<id>` to `<id>`
   * in place, and returns where a `@<peer>/<id>` call should go (null: here).
   */
  private resolveSessionRef(method: RpcMethodName, params: Record<string, unknown>): PeerSessionTarget | null {
    const param = (SESSION_REF_PARAMS as Partial<Record<RpcMethodName, "id" | "sessionId">>)[method];
    if (!param || typeof params[param] !== "string") return null;
    const ref = localizeSessionRef(params[param] as string, this.device.id);
    // The schema already refused anything that isn't a plain or namespaced id.
    if (!ref) return null;
    if (ref.deviceId === null) {
      params[param] = ref.sessionId;
      return null;
    }
    return { deviceId: ref.deviceId, sessionId: ref.sessionId, param };
  }

  /**
   * Proxy a session call to the linked peer that owns it (see MeshService),
   * except subscriptions: those stay here, keyed by the namespaced id, since
   * the peer already sends this daemon every event of its sessions.
   */
  private async callPeerSession(
    ws: ServerWebSocket<ClientState>,
    method: RpcMethodName,
    params: Record<string, unknown>,
    target: PeerSessionTarget,
  ): Promise<unknown> {
    const ref = `@${target.deviceId}/${target.sessionId}`;
    if (method === "session.subscribe") {
      ws.data.subscribedSessions.add(ref);
      return { ok: true };
    }
    if (method === "session.unsubscribe") {
      ws.data.subscribedSessions.delete(ref);
      return { ok: true };
    }
    return this.mesh.callPeerSession(method, params, target);
  }

  /** Remove a device record and drop its connections (devices.revoke without the Mesh side). */
  private revokeDevice(id: string): void {
    if (!this.access.removeDevice(id)) return;
    this.handoff.revokeForDevice(id);
    this.push.prune();
    for (const other of [...this.clients]) {
      if (other.data.principal?.deviceId === id) this.revokeConnection(other, "device_revoked");
    }
    this.emitDevicesUpdated();
  }

  /** A guest may only address subagents that exist in their own session. */
  private async requireGuestSubagent(sessionId: string, subagentId: string): Promise<void> {
    const meta = await this.engine.store.loadSubagentMeta(sessionId, subagentId).catch(() => null);
    if (!meta || meta.sessionId !== sessionId) {
      throw new RpcFailure(RpcErrorCodes.forbidden, "That subagent isn't part of this session.");
    }
  }

  /**
   * Only a message's author may change its words (anyone else's edit would go
   * out under the author's name): message.edit/retract and schedule text.
   * Guests at "chat" (`ownItemsOnly`) may act only on what they wrote.
   */
  private async requireAuthorship(
    ws: ServerWebSocket<ClientState>,
    method: RpcMethodName,
    params: Record<string, unknown>,
    ownItemsOnly: boolean,
  ): Promise<void> {
    const me = ws.data.principal?.id;
    const sessionId = params.sessionId as string;
    const subagentId = params.subagentId as string | undefined;
    if (method.startsWith("message.")) {
      const msg = await this.engine.findUserMessage(sessionId, subagentId, params.messageId as string);
      if (!msg) return; // The engine says it's gone.
      const authorOnly = method === "message.edit" || method === "message.retract";
      if ((authorOnly || ownItemsOnly) && msg.entry.author?.id !== me) {
        throw new RpcFailure(RpcErrorCodes.forbidden, "Only the person who wrote that message can do that.");
      }
      return;
    }
    if (method.startsWith("schedule.") && typeof params.itemId === "string") {
      const item = await this.engine.getScheduledItem(sessionId, subagentId, params.itemId);
      if (!item || item.author.id === me) return;
      if (ownItemsOnly) {
        throw new RpcFailure(RpcErrorCodes.forbidden, "You can only change messages you scheduled yourself.");
      }
      if (method === "schedule.update" && params.text !== undefined) {
        throw new RpcFailure(RpcErrorCodes.forbidden, "Only the person who wrote a scheduled message can change its text.");
      }
    }
  }

  private authorOf(ws: ServerWebSocket<ClientState>): Author {
    const p = ws.data.principal!;
    return { id: p.id, kind: p.kind, name: p.name };
  }

  private helloResult(principal: Principal): AuthHelloResult {
    const identity = daemonIdentity(this.device);
    return {
      principal,
      protocolVersion: PROTOCOL_VERSION,
      capabilities: identity.capabilities,
      identity,
      host: osHostname(),
      approvals: this.engine.registry.permissions.approvalsEnabled,
      approvalMode: this.engine.approvals.getConfig().mode,
      licensing: this.engine.registry.getLicensingPref(),
    };
  }

  private authHello(ws: ServerWebSocket<ClientState>, params: Record<string, unknown>): AuthHelloResult {
    const client = params.client as { name: string; kind: string; capabilities: ClientCapability[] };
    const match = this.access.match(String(params.token ?? ""));
    if (!match || match.kind === "agent") {
      throw new RpcFailure(
        RpcErrorCodes.unauthenticated,
        "This token isn't valid. Pair this device again, or ask the session owner for a new invite.",
      );
    }
    if (
      ws.data.gateway === "share" &&
      (match.kind !== "guest" || match.invite.sessionId !== this.listeners.share?.grant?.sessionId)
    ) {
      // A shared link is for guests of that session only; owner and device tokens never travel over it.
      throw new RpcFailure(RpcErrorCodes.unauthenticated, "This link only accepts invites to the shared session.");
    }
    let principal: Principal;
    if (match.kind === "owner") {
      principal = { id: "owner", kind: "owner", name: ownerName(), deviceId: match.deviceId };
      ws.data.capabilities = new Set(client.capabilities);
      if (match.deviceId) this.access.touchDevice(match.deviceId);
    } else {
      if (this.access.isExpired(match.invite)) {
        this.sweepExpired();
        throw new RpcFailure(RpcErrorCodes.unauthenticated, "This invite has expired. Ask the session owner for a new one.");
      }
      principal = {
        id: match.invite.id,
        kind: "guest",
        name: client.name,
        level: match.invite.level,
        sessionId: match.invite.sessionId,
      };
      // Guests never execute UI commands, whatever they declare.
      ws.data.capabilities = new Set();
    }
    ws.data.principal = principal;
    ws.data.authSeq = ++this.authSeq;
    if (ws.data.helloTimer) {
      clearTimeout(ws.data.helloTimer);
      ws.data.helloTimer = null;
    }
    if (principal.deviceId) this.emitDevicesUpdated();
    if (principal.kind === "guest") this.emitInvitesUpdated();
    return this.helloResult(principal);
  }

  private authPair(params: Record<string, unknown>, remote: string): { token: string; deviceId: string } {
    const outcome = this.pairing.redeem(String(params.code ?? ""), remote);
    if (outcome === "rateLimited") {
      throw new RpcFailure(
        RpcErrorCodes.rateLimited,
        "Too many wrong codes. Wait a few minutes, then start pairing again on your desktop.",
      );
    }
    if (outcome === "invalid") {
      throw new Error("That pairing code isn't valid or has expired. Check it, or start pairing again on your desktop.");
    }
    const device = params.device as { name: string; kind: DeviceInfo["kind"] };
    const { device: stored, token } = this.access.addDevice(device.name, device.kind);
    this.broadcastEvent({ type: "pair.completed", device: this.deviceInfo(stored) });
    this.emitDevicesUpdated();
    return { token, deviceId: stored.id };
  }

  private authHandoffCreate(ws: ServerWebSocket<ClientState>): { token: string; expiresAt: number } {
    const deviceId = ws.data.principal?.deviceId;
    const deviceName = deviceId ? this.access.getDevice(deviceId)?.name : undefined;
    return this.handoff.create({ deviceId, deviceName });
  }

  /** An installed app opening itself in the browser: only a paired device can, and the token is never logged. */
  private authHandoffBrowser(ws: ServerWebSocket<ClientState>): { token: string; expiresAt: number } {
    const deviceId = ws.data.principal?.deviceId;
    const device = deviceId ? this.access.getDevice(deviceId) : undefined;
    if (!device) {
      throw new RpcFailure(RpcErrorCodes.forbidden, "Only a paired device can open itself in the browser.");
    }
    return this.handoff.create({ deviceId: device.id, deviceName: device.name, purpose: "browser" });
  }

  private authHandoffRedeem(
    params: Record<string, unknown>,
    remote: string,
  ): { token: string; deviceId: string; name: string } {
    const outcome = this.handoff.redeem(String(params.token ?? ""), remote);
    if (outcome.status === "rateLimited") {
      throw new RpcFailure(
        RpcErrorCodes.rateLimited,
        "Too many failed transfer attempts. Pair this device with a code instead.",
      );
    }
    if (outcome.status === "invalid") {
      throw new Error("That transfer link has expired or was already used. Pair with a code, or re-add from your browser.");
    }
    const device = params.device as { name: string; kind: DeviceInfo["kind"] };
    if (outcome.purpose === "browser") {
      // The browser signs in as the installed app's device, which keeps its own
      // token: a second token for it, or the one this browser already holds for it.
      const stored = outcome.deviceId ? this.access.getDevice(outcome.deviceId) : undefined;
      if (!stored) throw new Error("This device was removed by the owner. Pair again on your desktop.");
      const current = typeof params.current === "string" ? params.current : "";
      const held = current ? this.access.match(current) : null;
      if (held?.kind === "owner" && held.deviceId === stored.id) {
        return { token: current, deviceId: stored.id, name: stored.name };
      }
      const added = this.access.addDeviceToken(stored.id);
      if (!added) throw new Error("This device was removed by the owner. Pair again on your desktop.");
      this.emitDevicesUpdated();
      return { token: added.token, deviceId: stored.id, name: stored.name };
    }
    if (outcome.deviceId) {
      const rotated = this.access.rotateDeviceToken(outcome.deviceId, {
        name: outcome.deviceName || device.name,
        kind: device.kind,
      });
      if (!rotated) {
        throw new Error("This device was removed by the owner. Pair again on your desktop.");
      }
      this.emitDevicesUpdated();
      return { token: rotated.token, deviceId: rotated.device.id, name: rotated.device.name };
    }
    const { device: stored, token } = this.access.addDevice(device.name, device.kind);
    this.emitDevicesUpdated();
    return { token, deviceId: stored.id, name: stored.name };
  }

  /** What a guest's chat.send may carry: no session cwd changes, uploads only. */
  private guestSendParams(params: Record<string, unknown>): Record<string, unknown> {
    const attachments = params.attachments as MediaAttachmentInput[] | undefined;
    if (attachments?.some((a) => !a.base64)) {
      throw new RpcFailure(RpcErrorCodes.forbidden, "Guests can attach files by upload only.");
    }
    return {
      ...params,
      cwd: undefined,
      attachments: attachments?.map(({ path: _path, ...rest }) => rest),
    };
  }

  /** `<home>/finetune.db`, opened on first use. */
  private get fineTune(): FineTuneStore {
    if (!this.fineTuneDb) {
      mkdirSync(this.home, { recursive: true });
      this.fineTuneDb = new FineTuneStore(join(this.home, "finetune.db"));
    }
    return this.fineTuneDb;
  }

  private async dispatchRpc(
    ws: ServerWebSocket<ClientState>,
    method: RpcMethodName,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const principal = ws.data.principal;
    const isGuest = principal?.kind === "guest";
    switch (method) {
      // --- Access -------------------------------------------------------------
      case "auth.hello":
        return this.authHello(ws, params);
      case "auth.pair":
        return this.authPair(params, ws.data.remoteAddress);
      case "auth.handoff.create":
        return this.authHandoffCreate(ws);
      case "auth.handoff.browser":
        return this.authHandoffBrowser(ws);
      case "auth.handoff.redeem":
        return this.authHandoffRedeem(params, ws.data.remoteAddress);
      case "pair.begin": {
        const { code, expiresAt } = this.pairing.begin();
        return {
          code,
          expiresAt: new Date(expiresAt).toISOString(),
          addresses: this.pairingAddresses(),
        } satisfies PairingCode;
      }
      case "pair.cancel":
        this.pairing.cancel();
        return { ok: true };
      case "devices.list":
        return this.access.listDevices().map((d) => this.deviceInfo(d));
      case "devices.rename": {
        const device = this.access.renameDevice(params.id as string, params.name as string);
        if (!device) throw new Error("That device isn't paired any more.");
        this.emitDevicesUpdated();
        return this.deviceInfo(device);
      }
      case "devices.revoke": {
        const id = params.id as string;
        if (!this.access.removeDevice(id)) throw new Error("That device isn't paired any more.");
        this.handoff.revokeForDevice(id);
        this.push.prune();
        for (const other of [...this.clients]) {
          if (other.data.principal?.deviceId === id) this.revokeConnection(other, "device_revoked");
        }
        this.emitDevicesUpdated();
        // A linked peer's record: unlink it too.
        this.mesh.onDeviceRevoked(id);
        return { ok: true };
      }
      case "invite.create": {
        const sessionId = params.sessionId as string;
        if (!(await this.engine.store.loadMeta(sessionId))) throw new Error(`Session ${sessionId} not found`);
        const { invite, token } = this.access.addInvite({
          sessionId,
          level: params.level as StoredInvite["level"],
          label: params.label as string | undefined,
          expiresInMinutes: params.expiresInMinutes as number | undefined,
        });
        this.emitInvitesUpdated();
        void this.engine.emitSessionUpdated(invite.sessionId);
        return { invite: this.inviteInfo(invite), token };
      }
      case "invite.list":
        return this.access
          .listInvites(params.sessionId as string | undefined)
          .filter((i) => !this.access.isExpired(i))
          .map((i) => this.inviteInfo(i));
      case "invite.update": {
        const invite = this.access.updateInvite(params.id as string, params.level as StoredInvite["level"]);
        if (!invite) throw new Error("That invite no longer exists.");
        for (const other of this.clients) {
          const p = other.data.principal;
          if (p?.kind === "guest" && p.id === invite.id) {
            p.level = invite.level;
            this.sendEvent(other, { type: "access.changed", principal: { ...p } });
          }
        }
        this.emitInvitesUpdated();
        return this.inviteInfo(invite);
      }
      case "invite.revoke": {
        const id = params.id as string;
        const revokedInvite = this.access.getInvite(id);
        if (!this.access.removeInvite(id)) throw new Error("That invite no longer exists.");
        this.push.prune();
        for (const other of [...this.clients]) {
          const p = other.data.principal;
          if (p?.kind === "guest" && p.id === id) this.revokeConnection(other, "invite_revoked");
        }
        if (revokedInvite) {
          this.dropGuestSchedules(revokedInvite.sessionId, id);
          void this.engine.emitSessionUpdated(revokedInvite.sessionId);
        }
        this.emitInvitesUpdated();
        return { ok: true };
      }

      // --- Messages and schedules -----------------------------------------------
      case "message.sendNow":
        return this.engine.sendMessageNow(params as { sessionId: string; subagentId?: string; messageId: string });
      case "message.edit":
        return this.engine.editMessage(
          params as { sessionId: string; subagentId?: string; messageId: string; text: string },
        );
      case "message.retract":
        return this.engine.retractMessage(params as { sessionId: string; subagentId?: string; messageId: string });
      case "schedule.update":
        return this.engine.updateSchedule(
          params as { sessionId: string; subagentId?: string; itemId: string; text?: string; trigger?: ScheduleTrigger },
        );
      case "schedule.remove":
        return this.engine.removeSchedule(params as { sessionId: string; subagentId?: string; itemId: string });
      case "schedule.move":
        return this.engine.moveSchedule(
          params as { sessionId: string; subagentId?: string; itemId: string; index: number },
        );
      case "schedule.sendNow":
        return this.engine.sendScheduleNow(params as { sessionId: string; subagentId?: string; itemId: string });
      case "schedule.resume":
        return this.engine.resumeSchedule(params.sessionId as string, params.subagentId as string | undefined);

      // --- Sessions -----------------------------------------------------------
      case "session.create": {
        const device = params.device as string | undefined;
        if (device && device !== this.device.id) {
          if (isGuest) throw new RpcFailure(RpcErrorCodes.forbidden, "You only have access to the session you were invited to.");
          return this.mesh.createPeerSession(device, { cwd: params.cwd as string | undefined, title: params.title as string | undefined });
        }
        return this.engine.createSession({ cwd: params.cwd as string | undefined, title: params.title as string | undefined });
      }
      case "session.fork":
        return this.engine.forkSession(params.id as string, { title: params.title as string | undefined });
      case "session.list": {
        const list = (await this.engine.listSessions(params.query as string | undefined)).map((s) =>
          this.isSessionShared(s.id) ? { ...s, shared: true } : s,
        );
        if (isGuest) return list.filter((s) => s.id === principal!.sessionId).map(guestSessionView);
        // Linked devices' sessions (owner only), with namespaced ids and `device` set.
        return params.includePeers ? [...list, ...(await this.mesh.listPeerSessions(params.query as string | undefined))] : list;
      }
      case "session.get": {
        const detail = await this.engine.getSession(params.id as string, { openReplies: params.openReplies as boolean | undefined });
        if (!detail) return detail;
        const shown = params.previews ? previewDetail(detail) : detail;
        return isGuest ? guestSessionView(shown) : shown;
      }
      case "session.delete":
        await this.engine.deleteSession(params.id as string);
        this.reflection.forget(params.id as string);
        await this.remote.onSessionDeleted(params.id as string);
        return { ok: true };
      case "session.resume":
        return this.engine.resumeSession(params.id as string).then((d) => (d && params.previews ? previewDetail(d) : d));
      case "session.subscribe":
        ws.data.subscribedSessions.add(params.id as string);
        return { ok: true };
      case "session.unsubscribe":
        ws.data.subscribedSessions.delete(params.id as string);
        return { ok: true };
      case "session.setCwd":
        return this.engine.setSessionCwd(
          params.sessionId as string,
          (params.cwd as string | null) ?? null,
        );
      case "session.setAdapters":
        return this.engine.setSessionAdapters(
          params.sessionId as string,
          { provider: params.provider as string, id: params.model as string },
          params.adapters as AdapterScales,
        );
      case "session.rename":
        return this.engine.renameSession(params.id as string, params.title as string);
      case "chat.send": {
        // A mention names a file on this machine; a network share or device
        // path never is one, and clients would otherwise look it up.
        const files = params.files as { path: string }[] | undefined;
        if (files?.some((f) => isNonLocalPath(f.path))) {
          throw new Error("Mentioned files must be on this machine.");
        }
        const sendParams = isGuest ? this.guestSendParams(params) : params;
        const { result, done } = await this.engine.submitChat({
          ...(sendParams as unknown as Parameters<SessionEngine["submitChat"]>[0]),
          author: this.authorOf(ws),
        });
        // The turn streams as events; its failure surfaces in turn.finished.
        done.catch(() => {});
        return result;
      }
      case "chat.stop":
        return {
          stopped: this.engine.stopChat(
            params.sessionId as string,
            params.subagentId as string | undefined,
          ),
        };
      case "subagent.close":
        return this.engine.closeSubagent(
          params.sessionId as string,
          params.subagentId as string,
        );
      case "tool.stop":
        return this.engine.stopTool(
          params.sessionId as string,
          params.toolId as string,
        );
      case "tool.background":
        return this.engine.backgroundTool(params.sessionId as string, params.toolId as string);
      case "tool.command": {
        const detail = await this.engine.getSession(params.sessionId as string);
        const tools = detail ? [...detail.tools, ...detail.subagents.flatMap((s) => s.tools)] : [];
        const tool = tools.find((t) => t.id === params.toolId);
        return { command: tool?.command ?? null, ...(params.diff ? { diff: tool?.diff ?? null } : {}) };
      }
      case "section.pin":
        await this.engine.pinSection(params.sessionId as string, params.sectionPath as string);
        return { ok: true };
      case "section.unpin":
        await this.engine.unpinSection(params.sessionId as string, params.sectionPath as string);
        return { ok: true };
      case "section.toggleCheckbox":
        return {
          ok: await this.engine.toggleCheckbox(
            params.sessionId as string,
            params.sectionPath as string,
            params.line as number,
            params.checked as boolean,
          ),
        };
      case "action.runScript":
        return await this.engine.runScriptAction(
          params.sessionId as string,
          params.scriptPath as string,
          {
            args: Array.isArray(params.args) ? (params.args as string[]) : undefined,
            inline: params.inline as boolean | undefined,
            recordNote: params.recordNote as boolean | undefined,
          },
        );
      case "action.recordScriptNote":
        await this.engine.recordScriptNoteAction(
          params.sessionId as string,
          params.scriptPath as string,
          Array.isArray(params.args) ? (params.args as string[]) : [],
          typeof params.exitCode === "number" ? params.exitCode : null,
          params.stderr as string | undefined,
        );
        return { ok: true };
      case "terminal.open": {
        const sessionId = params.sessionId as string;
        // A terminal needs a real folder to start in, so it makes a new session's default one.
        const meta = await this.engine.store.loadMeta(sessionId).then((m) => (m?.cwdPending && !params.cwd ? this.engine.ensureSessionFolder(sessionId) : m));
        const cwd = (params.cwd as string | undefined) || meta?.cwd;
        const opened = await this.engine.shells.openTerminal({
          sessionId,
          shellId: params.shellId as string | undefined,
          cwd,
          onData: (data) => {
            this.broadcastEvent({
              type: "terminal.data",
              sessionId,
              terminalId: opened.terminalId,
              data,
            });
          },
          onExit: (exitCode) => {
            this.broadcastEvent({
              type: "terminal.exit",
              sessionId,
              terminalId: opened.terminalId,
              exitCode,
            });
            void this.engine.emitSessionUpdated(sessionId);
          },
        });
        void this.engine.emitSessionUpdated(sessionId);
        return opened;
      }
      case "terminal.input":
        return {
          ok: this.engine.shells.writeTerminalInput(
            params.terminalId as string,
            params.data as string,
          ),
        };
      case "terminal.resize":
        return { ok: true };
      case "terminal.close":
        return { ok: this.engine.shells.killProcess(params.terminalId as string) };
      case "terminal.run": {
        const sessionId = params.sessionId as string;
        // A terminal needs a real folder to start in, so it makes a new session's default one.
        const meta = await this.engine.store.loadMeta(sessionId).then((m) => (m?.cwdPending && !params.cwd ? this.engine.ensureSessionFolder(sessionId) : m));
        const cwd = (params.cwd as string | undefined) || meta?.cwd;
        return this.engine.shells.runCodeBlockInTerminal({
          sessionId,
          code: params.code as string,
          shell: (params.shell as "bash" | "powershell" | undefined) ?? "bash",
          terminalId: params.terminalId as string | undefined,
          cwd,
          title: params.title as string | undefined,
          onData: (terminalId, data) => {
            this.broadcastEvent({
              type: "terminal.data",
              sessionId,
              terminalId,
              data,
            });
          },
          onExit: (terminalId, exitCode, runId) => {
            this.broadcastEvent({
              type: "terminal.exit",
              sessionId,
              terminalId,
              exitCode,
              runId,
            });
          },
        });
      }
      case "terminal.stop":
        return { ok: this.engine.shells.killProcess(params.terminalId as string) };
      case "models.list":
        // A refresh re-probes every provider on the owner's machine: owner only.
        return this.engine.registry.detect(!isGuest && Boolean(params.refresh));
      case "models.setNickname": {
        const key = nicknameKey(params.provider as string, params.model as string);
        const nickname = cleanNickname(params.nickname as string | null);
        const nicknames = { ...readSettings(this.home).nicknames };
        if (nickname) nicknames[key] = nickname;
        else delete nicknames[key];
        // Save first: a name that can't be kept shouldn't show.
        writeSettings(this.home, { nicknames });
        this.engine.registry.setNicknames(nicknames);
        return { nickname };
      }
      case "models.setBehavior": {
        const key = nicknameKey(params.provider as string, params.model as string);
        const all = { ...readSettings(this.home).modelBehaviors };
        const prev = all[key] ?? {};
        // Stock mode defaults to on, prose to off: only a departure from the default is kept.
        const stock = typeof params.stock === "boolean" ? params.stock : prev.stock !== false;
        const prose = typeof params.prose === "boolean" ? params.prose : prev.prose === true;
        if (!stock || prose) all[key] = { ...(!stock ? { stock: false as const } : {}), ...(prose ? { prose: true as const } : {}) };
        else delete all[key];
        // Save first: a setting that can't be kept shouldn't show.
        writeSettings(this.home, { modelBehaviors: all });
        this.engine.registry.setModelBehaviors(all);
        return { stock, prose };
      }
      case "models.setDefault": {
        const key = nicknameKey(params.provider as string, params.model as string);
        const saved = readSettings(this.home);
        const current = saved.defaultModel ?? null;
        // Turning off a model that isn't the default leaves the default alone.
        const next = params.isDefault ? key : current === key ? null : current;
        // Save first: a default that can't be kept shouldn't show.
        this.engine.setDefaultModel(next, writeSettings(this.home, changedDefaultModel(saved, next)).defaultModelSince);
        return { defaultModel: next };
      }
      case "agentCommands.list":
        return this.engine.registry.agentCommands();
      case "promptSuggestions.watch":
        return {
          suggestion: this.engine.promptSuggestions.watch(
            ws.data.connId,
            params.sessionId as string,
            Boolean(params.watching),
          ),
        };
      case "providers.list": {
        const providers = this.engine.registry.providers;
        if (!providers) return [];
        if (params.refresh) await providers.detectAll();
        return providers.list();
      }
      case "providers.refresh": {
        const providers = this.requireProviders();
        await providers.detect(params.providerId as string);
        return providers.get(params.providerId as string);
      }
      case "providers.install":
        return this.requireProviders().install(params.providerId as string);
      case "providers.cancelInstall":
        return { ok: this.requireProviders().cancelInstall(params.providerId as string) };
      case "providers.authenticate":
        return this.requireProviders().authenticate(params.providerId as string, params.methodId as string);
      case "usage.list": {
        const providers = this.engine.registry.providers;
        if (!providers) return [];
        await providers.ensureDetected();
        return providers.usage.refresh(params.maxAgeMs as number | undefined);
      }
      case "usage.consumeReset":
        return this.requireProviders().usage.consumeReset(
          params.providerId as string,
          params.idempotencyKey as string,
          params.creditId as string | undefined,
        );
      case "reflection.timeline":
        return this.reflection.timeline({ before: params.before as string | undefined, limit: params.limit as number });
      case "reflection.pictures":
        return this.reflection.pictures(params.limit as number);
      case "ask.answer":
      case "ask.dismiss":
      case "ask.list":
        return this.askRpc(method, params, this.answererName(params.sessionId as string, principal?.name));
      case "permission.respond": {
        // A card with a respondent (a Discord-proxy card) is that person's, or the owner's, to answer.
        const waiting = this.engine.registry.permissions.request(params.requestId as string);
        if (waiting && !mayRespond(waiting, { owner: principal?.kind === "owner", id: principal?.id })) {
          throw new Error(`Only ${waiting.respondent?.name ?? "the person who asked"} or the owner can answer this.`);
        }
        return {
          ok: this.engine.registry.permissions.respond(
            params.requestId as string,
            (params.optionId as string | null) ?? null,
          ),
        };
      }
      case "approvals.set": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        const agentId = typeof params.agentId === "string" ? params.agentId : undefined;
        const mode =
          params.mode !== undefined
            ? (params.mode as ApprovalMode | null)
            : typeof params.enabled === "boolean"
              ? params.enabled
                ? "manual"
                : "unrestricted"
              : undefined;
        if (mode === undefined) throw new Error("approvals.set needs mode or enabled");
        if (mode === null && !sessionId && !agentId) throw new Error("The default mode can't be cleared");
        await this.engine.approvals.setMode({ mode, agentId, sessionId });
        return await this.engine.approvals.info(sessionId);
      }
      case "approvals.get":
        return await this.engine.approvals.info(typeof params.sessionId === "string" ? params.sessionId : undefined);
      case "approvals.configure": {
        const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        await this.engine.approvals.configure({
          reviewer: params.reviewer as ReviewerConfig | null | undefined,
          agentId: typeof params.agentId === "string" ? params.agentId : undefined,
          sessionId,
          protectedProcesses: params.protectedProcesses as string[] | undefined,
        });
        return await this.engine.approvals.info(sessionId);
      }
      case "approvals.allowDenied":
        return {
          ok: await this.engine.approvals.allowDenied(params.sessionId as string, params.toolId as string, params.always === true),
        };
      case "memory.undo":
        return this.engine.undoMemoryChange(
          params.sessionId as string,
          params.toolId as string,
          typeof params.subagentId === "string" ? params.subagentId : undefined,
        );
      case "licensing.set": {
        const model = params.model as string | null;
        const provider = typeof params.provider === "string" && params.provider.trim() ? params.provider.trim() : undefined;
        const reasoning = params.reasoning as ReasoningLevel | undefined;
        const licensing =
          model && model.trim().length > 0
            ? {
                ...(provider ? { provider } : {}),
                model: model.trim(),
                ...(reasoning ? { reasoning } : {}),
              }
            : null;
        writeSettings(this.home, { licensing });
        this.engine.registry.setLicensingPref(licensing);
        this.broadcastEvent({ type: "licensing.updated", licensing });
        return { licensing };
      }
      case "macros.list":
        // Guests see the macros of their session only, never an arbitrary folder's.
        return this.engine.listMacros(
          isGuest
            ? { sessionId: principal!.sessionId }
            : { sessionId: params.sessionId as string | undefined, cwd: params.cwd as string | undefined },
        );
      case "files.search": {
        // Only the session's own working folder; a session without one has nothing to offer.
        const meta = await this.engine.store.loadMeta(params.sessionId as string);
        if (!meta) throw new Error("Session not found.");
        const cwd = meta.cwd?.trim();
        // `~` is the user's choice to work in home: as with none, nothing to offer (not a walk of home).
        if (!cwd || cwd === "~") return { files: [] } satisfies FileSearchResult;
        const files = await this.fileSearch.search(
          resolveCwd(cwd),
          params.query as string,
          (params.limit as number | undefined) ?? 20,
        );
        return { files } satisfies FileSearchResult;
      }
      case "files.stat": {
        const transcript = await this.fileTranscript(params.sessionId as string);
        if (!transcript) throw new Error("Session not found.");
        return statTranscriptFiles(transcript, params.paths as string[]);
      }
      case "skills.setEnabled":
        return this.engine.setSkillEnabled({
          skillId: params.skillId as string,
          enabled: Boolean(params.enabled),
          sessionId: params.sessionId as string | undefined,
          cwd: params.cwd as string | undefined,
        });
      case "git.status": {
        const cwd = (params.cwd as string | null | undefined) ?? null;
        return gitStatus(cwd, resolveCwd(cwd));
      }
      case "git.switch": {
        const cwd = (params.cwd as string | null | undefined) ?? null;
        await gitSwitch(resolveCwd(cwd), params.branch as string);
        return gitStatus(cwd, resolveCwd(cwd));
      }
      case "git.createBranch": {
        const cwd = (params.cwd as string | null | undefined) ?? null;
        await gitCreateBranch(resolveCwd(cwd), params.branch as string, params.base as string | null);
        return gitStatus(cwd, resolveCwd(cwd));
      }
      case "git.createWorktree":
        return gitCreateWorktree({
          cwd: resolveCwd(params.cwd as string | null | undefined),
          branch: params.branch as string,
          base: params.base as string | null | undefined,
          path: params.path as string | null | undefined,
        });
      case "git.removeWorktree": {
        const cwd = (params.cwd as string | null | undefined) ?? null;
        await gitRemoveWorktree(resolveCwd(cwd), params.path as string, Boolean(params.force));
        return gitStatus(cwd, resolveCwd(cwd));
      }
      case "compaction.run":
        return this.engine.compactSession(
          params.sessionId as string,
          params.instructions as string | undefined,
        );
      case "context.usage":
        return this.engine.contextUsage(params.sessionId as string);
      case "context.clear":
        return this.engine.clearContext(
          params.sessionId as string,
          params.subagentId as string | undefined,
          params.keep === true,
        );
      case "context.restore":
        return this.engine.restoreContext(
          params.sessionId as string,
          params.clearId as string,
          params.subagentId as string | undefined,
        );
      case "browser.opened":
        await this.engine.handleBrowserOpened(
          params.sessionId as string,
          params.browser as Parameters<SessionEngine["handleBrowserOpened"]>[1],
        );
        return { ok: true };
      case "browser.stateChanged":
        await this.engine.handleBrowserStateChanged(
          params as Parameters<SessionEngine["handleBrowserStateChanged"]>[0],
        );
        return { ok: true };
      case "browser.closed":
        await this.engine.handleBrowserClosed(
          params.sessionId as string,
          params.browserId as string,
        );
        return { ok: true };
      case "browser.commandResult":
      case "tab.commandResult":
        // Only the connection the command was routed to may answer it.
        return {
          ok: this.engine.resolveUiCommand(
            params.requestId as string,
            {
              ok: Boolean(params.ok),
              result: params.result,
              error: typeof params.error === "string" ? params.error : undefined,
            },
            ws.data.connId,
          ),
        };

      // --- Remote access ------------------------------------------------------
      case "remote.status":
        return this.remote.status();
      case "remote.serve.start":
        return this.remote.serveStart();
      case "remote.serve.stop":
        return this.remote.serveStop();
      case "remote.share.start":
        return this.remote.shareStart(params.sessionId as string);
      case "remote.share.stop":
        return this.remote.shareStop();

      // --- Discord -------------------------------------------------------------
      case "web.search": {
        const ws = readSettings(this.home).webSearch;
        const searxngUrl = resolveSearxngUrl(ws?.searxngUrl);
        if (!ws?.shareSearxng || !searxngUrl) {
          throw new RpcFailure(
            RpcErrorCodes.forbidden,
            "This device is not sharing a SearXNG instance over the mesh.",
          );
        }
        const data = await fetchSearxngJson(searxngUrl, String(params.query ?? "").trim(), 25_000);
        return { data };
      }

      case "magicImages.register": {
        const name = String(params.name ?? "").trim();
        const email = String(params.email ?? "").trim();
        await this.engine.magicImages.registerKey(name, email);
        const info: DaemonSettingsInfo = settingsInfo(readSettings(this.home), {
          memoryDir: memoryRoot(this.home),
        });
        this.broadcastEvent({ type: "settings.updated", settings: info });
        return { ok: true, settings: info };
      }

      case "discord.configure": {
        const result = await this.discord.configure(params.token as string);
        this.broadcastEvent({ type: "settings.updated", settings: settingsInfo(readSettings(this.home)) });
        return result;
      }
      case "discord.status":
        return this.discord.statusWithSandbox();
      case "sandbox.grants.list":
        return this.discord.grants();
      case "sandbox.grants.revoke":
        return this.discord.revokeGrant(params.cwd as string, params.host as string, (params.port as number | null) ?? null);
      case "discord.disable": {
        const status = await this.discord.disable();
        this.broadcastEvent({ type: "settings.updated", settings: settingsInfo(readSettings(this.home)) });
        return this.discord.statusWithSandbox(status);
      }
      case "discord.enable": {
        const result = await this.discord.enable();
        this.broadcastEvent({ type: "settings.updated", settings: settingsInfo(readSettings(this.home)) });
        return result;
      }
      case "discord.forget": {
        const status = await this.discord.forget();
        this.broadcastEvent({ type: "settings.updated", settings: settingsInfo(readSettings(this.home)) });
        return this.discord.statusWithSandbox(status);
      }
      case "discord.guestModels.set": {
        const status = this.discord.setGuestModels(params.models as string[]);
        this.broadcastEvent({ type: "settings.updated", settings: settingsInfo(readSettings(this.home)) });
        return this.discord.statusWithSandbox(status);
      }
      case "finetune.list": {
        const statuses = (params.status as FineTuneStatus[] | undefined) ?? ["pending", "accepted", "dropped"];
        const model = typeof params.model === "string" && params.model ? params.model : undefined;
        const db = this.fineTune;
        return { pairs: db.list({ status: statuses, ...(model ? { model } : {}) }).map(pairInfo), ...db.summary() } satisfies FineTuneListResult;
      }
      case "finetune.review": {
        const rec = this.fineTune.review(params.id as string, params.action as "keep" | "drop", {
          ...(typeof params.chosen === "string" ? { chosen: params.chosen } : {}),
          by: principal?.deviceId ? `device:${principal.deviceId}` : "owner",
        });
        await this.discord.fineTuneReviewed(rec);
        return pairInfo(rec);
      }
      case "finetune.export": {
        const model = typeof params.model === "string" && params.model ? params.model : undefined;
        const out = exportJsonl(this.fineTune, {
          ...(model ? { model } : {}),
          includeThinking: params.includeThinking === true,
          dropToolSteps: params.dropToolSteps === true,
        });
        return { ...out, fileName: exportFileName(model) } satisfies FineTuneExportResult;
      }
      case "proseLab.get":
        return this.proseLab.get();
      case "proseLab.save":
        return this.proseLab.save(params.prose as string);
      case "proseLab.run":
        return this.proseLab.run(params as unknown as Parameters<ProseLab["run"]>[0]);
      case "proseLab.preview":
        return this.proseLab.preview(params.sessionId as string, params.turnId as string);
      case "proseLab.discard":
        return this.proseLab.discard(params.sessionIds as string[]);
      case "discord.automations.list":
        return { enabled: this.discordAutomations.enabled, automations: this.discordAutomations.list().map((a) => this.discordAutomations.info(a)) };
      case "discord.automations.pause":
      case "discord.automations.resume": {
        const a = this.discordAutomations.setPaused(params.id as string, method === "discord.automations.pause");
        return this.discordAutomations.info(a);
      }
      case "discord.automations.remove":
        return { removed: await this.discordAutomations.remove(params.id as string) };
      case "discord.automations.setEnabled":
        return { enabled: this.discordAutomations.setEnabled(params.enabled as boolean) };

      // --- Daemon settings -----------------------------------------------------
      case "settings.get":
        return settingsInfo(readSettings(this.home), { memoryDir: memoryRoot(this.home) });
      case "settings.set": {
        // A linked daemon changes settings here on the owner's behalf (`peer.settings.set` there):
        // switches and choices only. Keys and tokens never travel the mesh.
        if (principal?.deviceId && this.access.getDevice(principal.deviceId)?.kind === "daemon") {
          if (!RemoteSettingsPatchSchema.safeParse(params).success) {
            throw new RpcFailure(
              RpcErrorCodes.forbidden,
              `Keys, model servers and "Available to my devices" can only be changed on ${this.device.name} itself.`,
            );
          }
        }
        const patch: {
          availableToDevices?: boolean;
          endpoints?: ReturnType<typeof mergeEndpointKeys>;
          pushIdleMinutes?: number;
          appIcon?: ReturnType<typeof parseAppIcon>;
          memory?: boolean;
          webSearch?: WebSearchSettings;
          magicImages?: MagicImagesSettings;
          voice?: ReturnType<typeof mergeVoice>;
          openSearchResults?: boolean;
          sandboxTools?: ReturnType<typeof parseSandboxTools>;
        } = {};
        if (typeof params.memory === "boolean") patch.memory = params.memory;
        if (typeof params.openSearchResults === "boolean") patch.openSearchResults = params.openSearchResults;
        if (typeof params.availableToDevices === "boolean") patch.availableToDevices = params.availableToDevices;
        if (typeof params.pushIdleMinutes === "number") patch.pushIdleMinutes = params.pushIdleMinutes;
        if (params.appIcon) patch.appIcon = parseAppIcon(params.appIcon);
        if (params.webSearch !== undefined) patch.webSearch = parseWebSearch(params.webSearch) ?? {};
        if (params.sandboxTools !== undefined) {
          patch.sandboxTools = parseSandboxTools({
            ...(readSettings(this.home).sandboxTools ?? {}),
            ...(params.sandboxTools as Record<string, unknown>),
          }) ?? {};
        }
        if (params.magicImages !== undefined) {
          patch.magicImages = mergeMagicImages(
            readSettings(this.home).magicImages,
            params.magicImages as Parameters<typeof mergeMagicImages>[1],
          );
        }
        if (params.voice !== undefined) {
          patch.voice = mergeVoice(readSettings(this.home).voice, params.voice as Parameters<typeof mergeVoice>[1]);
        }
        if (Array.isArray(params.endpoints)) {
          patch.endpoints = mergeEndpointKeys(
            readSettings(this.home).endpoints,
            params.endpoints as Parameters<typeof mergeEndpointKeys>[1],
            LOCAL_OPENAI_SERVERS.map((s) => s.providerId),
          );
        }
        // Save first: a setting that can't be kept shouldn't take effect.
        const saved = writeSettings(this.home, patch);
        if (patch.endpoints) {
          void this.engine.registry.setOpenAICompatEndpoints(saved.endpoints).catch(() => {});
          // An endpoint's autostart may have come or gone.
          void this.tips.refresh();
        }
        // "Available to my devices": serve on the tailnet now (and at every start, see start()).
        // Off stops it; RemoteManager only ever removes the serve handler teacode configured.
        if (patch.availableToDevices === true) void this.remote.serveStart().catch(() => {});
        else if (patch.availableToDevices === false) void this.remote.serveStop().catch(() => {});
        if (patch.sandboxTools?.toolchain === true) this.engine.sandbox.triggerToolchainSetup();
        if (patch.sandboxTools?.python === true) this.engine.sandbox.triggerPythonSetup();
        const info: DaemonSettingsInfo = settingsInfo(saved, { memoryDir: memoryRoot(this.home) });
        this.broadcastEvent({ type: "settings.updated", settings: info });
        return info;
      }

      case "dependencies.status":
        return getDeviceDependenciesInfo({ home: this.home, sandbox: this.engine.sandbox });
      case "dependencies.install": {
        // A linked daemon installs here on the owner's behalf (`peer.dependencies.install` there):
        // the voice downloads only, never a system installer.
        if (principal?.deviceId && this.access.getDevice(principal.deviceId)?.kind === "daemon") {
          if (!RemoteDependencyInstallTargetSchema.safeParse(params.target).success) {
            throw new RpcFailure(RpcErrorCodes.forbidden, `That can only be installed on ${this.device.name} itself.`);
          }
        }
        const res = await installDeviceDependency(
          params.target as Parameters<typeof installDeviceDependency>[0],
          {
            home: this.home,
            sandbox: this.engine.sandbox,
            // A background install (voice) tells the clients as it goes: they look again.
            changed: () => this.broadcastEvent({ type: "settings.updated", settings: settingsInfo(readSettings(this.home), { memoryDir: memoryRoot(this.home) }) }),
          },
        );
        const info: DaemonSettingsInfo = settingsInfo(readSettings(this.home), { memoryDir: memoryRoot(this.home) });
        this.broadcastEvent({ type: "settings.updated", settings: info });
        void this.tips.refresh();
        return res;
      }

      // --- Tips (owner only) ------------------------------------------------------
      case "tips.list":
        this.tips.refreshIfStale();
        return this.tips.list();
      case "tip.accept":
        return this.tips.accept(params.tipId as string);
      case "tip.dismiss":
        return { ok: this.tips.dismiss(params.tipId as string, params.forever === true) };

      // --- teacode Mesh: peers, linking, remote model streaming ----------------
      case "peers.list":
        return this.mesh.list();
      case "peers.discover":
        return this.mesh.discover();
      case "peer.link":
        return this.mesh.link(params as { deviceId?: string; dnsName?: string; code?: string });
      case "peer.unlink":
        return this.mesh.unlink(params.deviceId as string, principal?.deviceId);
      case "peer.settings.get":
        return this.mesh.getPeerSettings(params.deviceId as string);
      case "peer.settings.set":
        return this.mesh.setPeerSettings(params.deviceId as string, params.patch as RemoteSettingsPatch);
      case "peer.dependencies.status":
        return this.mesh.getPeerDependencies(params.deviceId as string);
      case "peer.dependencies.install":
        return this.mesh.installPeerDependency(params.deviceId as string, params.target as RemoteDependencyInstallTarget);
      case "auth.peerLink":
        return this.mesh.acceptLink(params as Parameters<MeshService["acceptLink"]>[0], {
          gateway: ws.data.gateway,
          tailscaleUser: ws.data.tailscaleUser,
          remoteAddress: ws.data.remoteAddress,
        });
      case "model.stream":
        return this.mesh.serveModelStream(
          { connId: ws.data.connId, send: (event) => this.sendEvent(ws, event) },
          params.requestId as string,
          params.request as Parameters<MeshService["serveModelStream"]>[2],
        );
      case "model.stream.cancel":
        return { ok: this.mesh.cancelModelStream(ws.data.connId, params.requestId as string) };

      // teacode Mesh (phase 4): SSH install / upgrade. Returns at once; progress streams as events.
      case "peer.install":
        return (this.peerInstaller ??= new PeerInstaller({
          home: this.home,
          localName: this.device.name,
          localDeviceId: this.device.id,
          emit: (p) => this.broadcastEvent({ type: "peer.install.progress", ...p }),
        })).start(params as { target: string; upgrade?: boolean; sandbox?: boolean });

      // --- MCP servers (mcp/mcp-hub.ts) ------------------------------------------
      case "mcp.list":
        // Connects enabled servers on first look; later changes arrive as mcp.updated.
        return this.engine.mcp.list({
          device: params.device as string | undefined,
          includePeers: params.includePeers as boolean | undefined,
          refresh: params.refresh as boolean | undefined,
          waitMs: params.refresh ? 10_000 : 2_000,
        });
      case "mcp.setEnabled":
        return this.engine.mcp.setEnabled(
          params.serverId as string,
          params.enabled as boolean,
          params.device as string | undefined,
        );
      case "mcp.add":
        return this.engine.mcp.add(params as unknown as McpAddInput);
      case "mcp.remove":
        return this.engine.mcp.remove(params.serverId as string);
      case "mcp.restart":
        return this.engine.mcp.restart(params.serverId as string, params.device as string | undefined);
      case "mcp.call":
        return this.engine.mcp.callLocal(
          params.serverId as string,
          params.tool as string,
          (params.arguments ?? {}) as Record<string, unknown>,
        );

      // --- Web Push -----------------------------------------------------------
      case "push.key":
        return { publicKey: this.push.publicKey() };
      case "push.subscribe":
        this.push.subscribe(principal!, params.subscription as Parameters<PushService["subscribe"]>[1]);
        return { ok: true };
      case "push.unsubscribe":
        return { ok: this.push.unsubscribe(principal!, params.endpoint as string) };
      case "client.presence": {
        const raw = typeof params.sessionId === "string" ? params.sessionId : undefined;
        // A guest only ever shows its own session.
        const sessionId = isGuest && raw !== principal?.sessionId ? undefined : raw;
        ws.data.presence = {
          focused: params.focused === true,
          visible: params.visible === true,
          ...(sessionId ? { sessionId } : {}),
          activeAt: Date.now(),
        };
        return { ok: true };
      }
      case "presence.get":
        return this.presenceInfo();
    }
  }

  /** Every signed-in client's latest presence report, for the push gate. */
  private clientPresence(): ClientPresence[] {
    const out: ClientPresence[] = [];
    for (const ws of this.clients) {
      const p = ws.data.presence;
      if (!p || !ws.data.principal) continue;
      out.push({ ...p, local: ws.data.gateway === "main" && isLoopbackAddress(ws.data.remoteAddress) });
    }
    return out;
  }

  /** `presence.get`: is anyone at this machine? */
  private async presenceInfo(): Promise<PresenceInfo> {
    const system = await this.push.systemIdle();
    const idleMinutes = this.push.idleMinutes();
    const m = machineAttendance(system, this.clientPresence(), idleMinutes * 60_000, Date.now());
    return { unattended: m.unattended, reason: m.reason, idleMs: system?.idleMs ?? null, idleMinutes };
  }

  private peerUnattended(deviceId: string): Promise<boolean | null> {
    return this.mesh.peerUnattended(deviceId);
  }

  private requireProviders() {
    const providers = this.engine.registry.providers;
    if (!providers) throw new Error("Native agent providers are disabled in this daemon");
    return providers;
  }

  async stop(): Promise<void> {
    // Remove what we configured in Tailscale before the listeners go away.
    this.mesh.stop();
    this.tips.stop();
    await this.reflection.stop();
    await this.remote.shutdown().catch(() => {});
    for (const kind of ["serve", "share"] as const) this.releaseListener(kind);
    this.detachPush?.();
    this.detachPush = null;
    this.detachDiscordProxy?.();
    this.detachDiscordProxy = null;
    await this.detachDiscord?.().catch(() => {});
    this.detachDiscord = null;
    this.discordAutomations.close();
    this.fineTuneDb?.close();
    this.fineTuneDb = null;
    this.unsubscribeEngine?.();
    this.unsubscribeEngine = null;
    this.engine.setUiCommandRouter(null);
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const ws of this.clients) {
      if (ws.data.helloTimer) clearTimeout(ws.data.helloTimer);
    }
    if (this.server) {
      this.server.stop(true);
      this.server = null;
    }
    this.clients.clear();
  }
}

/**
 * The peer, for per-address limits. Through Tailscale every request comes
 * from loopback; tailscaled *sets* X-Forwarded-For to the real peer address
 * (whatever the client sent is dropped), so it is trusted on the Tailscale
 * listeners only. On the daemon's own listener it is ignored: anyone can send it.
 */
function peerAddress(req: Request, server: Server<ClientState>, gateway: Gateway): string {
  const direct = server.requestIP(req)?.address ?? "unknown";
  if (gateway === "main") return direct;
  const forwarded = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const prefix = gateway === "serve" ? "tailnet" : "internet";
  return `${prefix}:${forwarded.length > 0 ? forwarded[forwarded.length - 1] : direct}`;
}

function isLoopbackAddress(address: string): boolean {
  return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

function bearerToken(req: Request): string {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : "";
}
