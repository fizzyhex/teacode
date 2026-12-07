import type { Server, ServerWebSocket } from "bun";
import { randomUUID } from "node:crypto";
import { hostname as osHostname } from "node:os";
import {
  RpcErrorCodes,
  RpcMethods,
  RpcRequestSchema,
  type AuthHelloResult,
  type Author,
  type ClientCapability,
  type DaemonEvent,
  type DeviceInfo,
  type InviteInfo,
  type MediaAttachmentInput,
  type PairingCode,
  type Principal,
  type RpcMethodName,
  type RpcResponse,
  type ScheduleTrigger,
} from "@teacode/protocol";
import type { SessionEngine, UiCommandEvent, UiCommandRouter } from "../engine/session-engine.ts";
import {
  gitCreateBranch,
  gitCreateWorktree,
  gitRemoveWorktree,
  gitStatus,
  gitSwitch,
} from "../git/git.ts";
import { resolveCwd } from "../storage/paths.ts";
import { AccessStore, type StoredDevice, type StoredInvite } from "../auth/access-store.ts";
import { authorize } from "../auth/authorization.ts";
import { HostPolicy } from "../auth/host-policy.ts";
import { PairingManager } from "../auth/pairing.ts";
import { ownerName } from "../auth/principal.ts";
import { teacodeHome } from "../models/native/common.ts";
import { handleAgentApi } from "./agent-api.ts";

interface ClientState {
  connId: string;
  subscribedSessions: Set<string>;
  /** Null until auth.hello succeeds; nothing but auth.hello/auth.pair is accepted before. */
  principal: Principal | null;
  capabilities: Set<ClientCapability>;
  /** Increases with each successful hello; picks the most recent executor. */
  authSeq: number;
  helloTimer: ReturnType<typeof setTimeout> | null;
  /** Peer address, for per-address pairing limits. */
  remoteAddress: string;
}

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
  /** Most connections allowed to wait for auth.hello at once; more get 503. Default 32. */
  maxUnauthenticated?: number;
}

/** WebSocket close codes the access layer uses. */
export const CloseCodes = {
  unauthenticated: 4401,
  accessRevoked: 4403,
} as const;

/** Events only the owner's own clients receive. */
const OWNER_ONLY_EVENTS = new Set<DaemonEvent["type"]>(["devices.updated", "pair.completed", "invites.updated"]);
/** Events that are only ever sent to one connection, never broadcast. */
const TARGETED_EVENTS = new Set<DaemonEvent["type"]>([
  "browser.command",
  "tab.command",
  "access.revoked",
  "access.changed",
]);
/** Session events guests never see: terminals belong to the owner's machine. */
const OWNER_SESSION_EVENTS = new Set<DaemonEvent["type"]>(["terminal.data", "terminal.exit"]);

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

  constructor(
    private readonly engine: SessionEngine,
    private readonly opts: RpcServerOptions = {},
  ) {
    const now = opts.now ?? Date.now;
    this.access = new AccessStore(opts.home ?? teacodeHome(), now);
    this.pairing = new PairingManager(now);
  }

  /** The random per-process token agents send to `/api/*`. */
  get agentToken(): string {
    return this.access.agentToken;
  }

  start(): { port: number; url: string } {
    const port = this.opts.port ?? Number(process.env.TEACODE_PORT ?? 4789);
    const hostname = this.opts.hostname ?? process.env.TEACODE_HOST ?? "127.0.0.1";

    this.unsubscribeEngine = this.engine.onEvent((event) => {
      this.broadcastEvent(event);
    });
    this.engine.setUiCommandRouter(this);

    const self = this;
    this.server = Bun.serve<ClientState>({
      port,
      hostname,
      async fetch(req, server) {
        return self.handleHttp(req, server);
      },
      websocket: {
        open: (ws) => {
          this.clients.add(ws);
          ws.data.helloTimer = setTimeout(() => {
            if (!ws.data.principal) ws.close(CloseCodes.unauthenticated, "Sign-in timed out");
          }, this.opts.helloTimeoutMs ?? 10_000);
        },
        close: (ws) => this.onClose(ws),
        message: async (ws, message) => {
          const text = typeof message === "string" ? message : new TextDecoder().decode(message);
          await this.handleMessage(ws, text);
        },
      },
    });

    const boundPort = this.server.port ?? port;
    this.bound = { hostname, port: boundPort };
    this.hosts = new HostPolicy(hostname, boundPort);
    this.engine.setDaemonHttpUrl(`http://${HostPolicy.callbackHost(hostname)}:${boundPort}`, this.access.agentToken);
    this.sweepTimer = setInterval(() => this.sweepExpired(), this.opts.sweepIntervalMs ?? 30_000);
    return { port: boundPort, url: `ws://${HostPolicy.urlHost(hostname)}:${boundPort}` };
  }

  // ---------------------------------------------------------------------------
  // HTTP: health, agent callbacks, WebSocket upgrade
  // ---------------------------------------------------------------------------

  private async handleHttp(req: Request, server: Server<ClientState>): Promise<Response | undefined> {
    const url = new URL(req.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "teacode-daemon" });
    }
    const hosts = this.hosts!;
    if (!hosts.hostAllowed(req.headers.get("host")) || !hosts.originAllowed(req.headers.get("origin"))) {
      return new Response("Forbidden", { status: 403 });
    }

    if (url.pathname.startsWith("/api/")) {
      if (!this.access.isCallbackToken(bearerToken(req))) {
        return Response.json({ error: "Missing or invalid daemon token." }, { status: 401 });
      }
      if (req.method !== "POST") {
        return Response.json({ error: "Use POST for this route." }, { status: 405 });
      }
      try {
        const body = (await req.json()) as Record<string, unknown>;
        return await handleAgentApi(this.engine, url.pathname, body);
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
      }
    }

    let waiting = 0;
    for (const ws of this.clients) if (!ws.data.principal) waiting++;
    if (waiting >= (this.opts.maxUnauthenticated ?? 32)) {
      return new Response("Too many connections are waiting to sign in. Try again shortly.", { status: 503 });
    }

    const data: ClientState = {
      connId: randomUUID(),
      subscribedSessions: new Set<string>(),
      principal: null,
      capabilities: new Set(),
      authSeq: 0,
      helloTimer: null,
      remoteAddress: server.requestIP(req)?.address ?? "unknown",
    };
    if (server.upgrade(req, { data })) {
      return undefined;
    }
    return new Response("teacode daemon — connect via WebSocket", { status: 200 });
  }

  private onClose(ws: ServerWebSocket<ClientState>): void {
    this.clients.delete(ws);
    if (ws.data.helloTimer) clearTimeout(ws.data.helloTimer);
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

    const eventSessionId =
      "sessionId" in event ? event.sessionId : "session" in event ? event.session.id : null;

    if (p.kind === "guest") {
      // Only their session; nothing global (providers, models) and no terminals.
      return eventSessionId !== null && eventSessionId === p.sessionId && !OWNER_SESSION_EVENTS.has(event.type);
    }
    // Owner: provider/model events are global; session.updated feeds the sidebar;
    // other session events go to subscribers (or everyone, if not subscribed to any).
    return (
      eventSessionId === null ||
      event.type === "session.updated" ||
      ws.data.subscribedSessions.size === 0 ||
      ws.data.subscribedSessions.has(eventSessionId)
    );
  }

  private broadcastEvent(event: DaemonEvent): void {
    const payload = JSON.stringify({ jsonrpc: "2.0", method: "event", params: event });
    let lapsed = false;
    for (const ws of this.clients) {
      if (!this.eventVisibleTo(event, ws)) continue;
      // Don't wait for the sweep: a guest whose invite ended gets nothing more.
      if (ws.data.principal?.kind === "guest" && !this.inviteStillValid(ws.data.principal.id)) {
        lapsed = true;
        continue;
      }
      ws.send(payload);
    }
    if (lapsed && !this.sweeping) this.sweepExpired();
  }

  private inviteStillValid(inviteId: string): boolean {
    const invite = this.access.getInvite(inviteId);
    return Boolean(invite && !this.access.isExpired(invite));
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
    return HostPolicy.reachableHosts(hostname).map((h) => `ws://${HostPolicy.urlHost(h)}:${port}`);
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

    if (!ws.data.principal && method !== "auth.hello" && method !== "auth.pair") {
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
      this.sendError(ws, req.id, -32602, "Invalid params", paramsParsed.error.flatten());
      return;
    }
    const params = paramsParsed.data as Record<string, unknown>;

    if (!this.refreshGuest(ws)) return;
    const decision = authorize(ws.data.principal, method, params, (requestId) =>
      this.engine.registry.permissions.pending().find((r) => r.requestId === requestId)?.sessionId,
    );
    if (!decision.ok) {
      const code = decision.reason === "unauthenticated" ? RpcErrorCodes.unauthenticated : RpcErrorCodes.forbidden;
      this.sendError(ws, req.id, code, decision.message);
      return;
    }

    try {
      if (ws.data.principal?.kind === "guest" && typeof params.subagentId === "string") {
        await this.requireGuestSubagent(params.sessionId as string, params.subagentId);
      }
      await this.requireAuthorship(ws, method, params, decision.ownItemsOnly);
      const result = await this.dispatchRpc(ws, method, params);
      this.send(ws, { jsonrpc: "2.0", id: req.id, result } satisfies RpcResponse);
    } catch (err: unknown) {
      if (err instanceof RpcFailure) {
        this.sendError(ws, req.id, err.code, err.message);
        if (err.code === RpcErrorCodes.unauthenticated) ws.close(CloseCodes.unauthenticated, "Not signed in");
        return;
      }
      this.sendError(ws, req.id, -32000, err instanceof Error ? err.message : String(err));
    }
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
    return { principal, protocolVersion: 1, host: osHostname() };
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
        for (const other of [...this.clients]) {
          if (other.data.principal?.deviceId === id) this.revokeConnection(other, "device_revoked");
        }
        this.emitDevicesUpdated();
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
        for (const other of [...this.clients]) {
          const p = other.data.principal;
          if (p?.kind === "guest" && p.id === id) this.revokeConnection(other, "invite_revoked");
        }
        if (revokedInvite) this.dropGuestSchedules(revokedInvite.sessionId, id);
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
      case "session.create":
        return this.engine.createSession(params as { cwd?: string; title?: string });
      case "session.list": {
        const list = await this.engine.listSessions(params.query as string | undefined);
        return isGuest ? list.filter((s) => s.id === principal!.sessionId) : list;
      }
      case "session.get":
        return this.engine.getSession(params.id as string);
      case "session.delete":
        await this.engine.deleteSession(params.id as string);
        return { ok: true };
      case "session.resume":
        return this.engine.resumeSession(params.id as string);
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
      case "chat.send": {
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
        const meta = await this.engine.store.loadMeta(sessionId);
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
          },
        });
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
        const meta = await this.engine.store.loadMeta(sessionId);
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
      case "permission.respond":
        return {
          ok: this.engine.registry.permissions.respond(
            params.requestId as string,
            (params.optionId as string | null) ?? null,
          ),
        };
      case "macros.list":
        // Guests see the macros of their session only, never an arbitrary folder's.
        return this.engine.listMacros(
          isGuest
            ? { sessionId: principal!.sessionId }
            : { sessionId: params.sessionId as string | undefined, cwd: params.cwd as string | undefined },
        );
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
    }
  }

  private requireProviders() {
    const providers = this.engine.registry.providers;
    if (!providers) throw new Error("Native agent providers are disabled in this daemon");
    return providers;
  }

  async stop(): Promise<void> {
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

function bearerToken(req: Request): string {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : "";
}
