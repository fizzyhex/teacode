/**
 * teacode Mesh, daemon side: linked peers, discovery, linking, federated
 * sessions and remote models. The RPC server owns one MeshService and routes
 * the Mesh methods (and every `@<deviceId>/<id>` session call) here.
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  PROTOCOL_VERSION,
  RpcErrorCodes,
  SAFE_ID_RE,
  formatSessionRef,
  type DaemonEvent,
  type DaemonIdentity,
  type DaemonSettingsInfo,
  type DeviceRef,
  type MediaAttachmentInput,
  type ModelInfo,
  type PeerInfo,
  type PeerLinkResult,
  type RemoteSettingsPatch,
  type RemoteDependencyInstallTarget,
  type DeviceDependenciesInfo,
  type RpcMethodName,
  type SessionSummary,
  type WireStreamRequest,
} from "@teacode/protocol";
import type { AccessStore } from "../auth/access-store.ts";
import type { RedeemResult } from "../auth/pairing.ts";
import type { ModelRegistry } from "../models/registry.ts";
import { isNativeAgentTransport } from "../models/registry.ts";
import type { StreamChunk } from "../models/types.ts";
import { findTailscaleCli, TailscaleCli } from "../remote/tailscale.ts";
import { daemonIdentity, isDefaultDeviceName, renameDeviceIdentity, type StoredDeviceIdentity } from "./device-identity.ts";
import {
  defaultProbes,
  discoverPeers,
  parseTailnet,
  type DiscoveredPeer,
  type DiscoveryProbes,
  type Tailnet,
} from "./peer-discovery.ts";
import { PeerLink, PeerRpcError, peerHandshake, type PeerConnector, type PeerLinkStatus } from "./peer-link.ts";
import { PeerMcpProvider } from "./peer-mcp.ts";
import { peerDisplayName, secondaryHostName, tailnetShortName } from "./peer-names.ts";
import { PeerStore, type StoredPeer } from "./peer-store.ts";
import { chunkToWire, fromWireRequest, RemoteModelAdapter, toRemoteRows } from "./remote-models.ts";

/** A Mesh failure with the JSON-RPC error code to answer with. */
export class MeshRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

const GENERIC = -32000;

export interface MeshOptions {
  /** Maps a peer's HTTPS URL to the WebSocket to open (tests: a loopback serve listener plus headers). */
  connector?: PeerConnector;
  /** Replace discovery probes (tests). */
  probes?: Partial<DiscoveryProbes>;
  /** How often the tailnet is re-scanned once discovery has run. Default 5 min; 0: never. */
  discoveryIntervalMs?: number;
  /** Link round-trip check interval. Default 30 s. */
  pingMs?: number;
  /** First reconnect delay. Default 1 s. */
  minBackoffMs?: number;
}

/** What the mesh needs from the daemon. */
export interface MeshHooks {
  home: string;
  device: StoredDeviceIdentity;
  access: AccessStore;
  registry: ModelRegistry;
  /** Scratch space for media of streamed model calls. */
  tmpRoot: string;
  /** The `tailscale` CLI argv; null: not installed; undefined: discover. */
  tailscale: string[] | null | undefined;
  /** This daemon's tailnet URL while served. */
  serveUrl(): string | undefined;
  redeemPairingCode(code: string, remote: string): RedeemResult;
  /** Broadcast to local clients under the usual visibility rules. */
  broadcast(event: DaemonEvent): void;
  /** Whether an AccessStore device has a live connection here. */
  deviceOnline(accessDeviceId: string): boolean;
  /** Remove an AccessStore device and drop its connections (like devices.revoke). */
  revokeDevice(accessDeviceId: string): void;
  /** AccessStore devices changed (emit devices.updated). */
  devicesChanged(): void;
  /** Linked devices' MCP servers changed (the hub's peersChanged). */
  mcpChanged(): void;
  /**
   * This daemon's tailnet URL, serving it first if "Available to my devices"
   * is on; undefined while peers can't reach it.
   */
  ensureServed(): Promise<string | undefined>;
  /** This device took its tailnet name (`device` was renamed in place). */
  selfRenamed?(): void;
}

/** What the SSH installer (or anything else that set up a daemon) hands over to link it. */
export interface LinkedPeerRegistration {
  /** HTTPS base URL the peer is served at on the tailnet. */
  url: string;
  /** Owner-device token the peer accepts from this daemon (ClientKind "daemon"). */
  token: string;
  identity: DaemonIdentity;
  /** The AccessStore device record this daemon made for the peer (see mintPeerToken). */
  accessDeviceId?: string;
  dnsName?: string;
  tsUser?: string;
  /** The ssh alias it was installed through, if the SSH installer set it up. */
  sshAlias?: string;
}

/** Peer events that never make sense here. */
const NOT_RELAYED = new Set<DaemonEvent["type"]>([
  // Answered by requestId on the peer; nothing to route them back with.
  "permission.requested",
  "permission.resolved",
  // Commands for the peer's own desktop client.
  "browser.command",
  "tab.command",
  "model.chunk",
]);

/** Replace every `sessionId` (and, at the top, `id`) equal to `from` with `to`, deeply. */
function rewriteSessionIds<T>(value: T, from: string, to: string, topId = false): T {
  const walk = (v: unknown, top: boolean): unknown => {
    if (Array.isArray(v)) return v.map((x) => walk(x, false));
    if (!v || typeof v !== "object") return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if ((k === "sessionId" || (top && k === "id")) && x === from) out[k] = to;
      else out[k] = walk(x, false);
    }
    return out;
  };
  return walk(value, topId) as T;
}

function sanitizeId(v: string): string {
  return v.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 60) || "node";
}

export class MeshService {
  readonly store: PeerStore;
  readonly remoteAdapter: RemoteModelAdapter;
  /** Linked devices' MCP servers, for `McpHub.setPeerProvider`. */
  readonly mcp: PeerMcpProvider;
  private readonly links = new Map<string, PeerLink>();
  private readonly peerModels = new Map<string, ModelInfo[]>();
  private readonly sessionCache = new Map<string, SessionSummary[]>();
  private discovered: DiscoveredPeer[] = [];
  private discovering: Promise<PeerInfo[]> | null = null;
  private discoveryTimer: ReturnType<typeof setInterval> | null = null;
  private tailnetCache: { at: number; tailnet: Tailnet } | null = null;
  /** Running `model.stream` calls served here, by `<connId>\0<requestId>`. */
  private readonly streams = new Map<string, AbortController>();
  private stopped = false;

  constructor(
    private readonly hooks: MeshHooks,
    private readonly opts: MeshOptions = {},
  ) {
    this.store = new PeerStore(hooks.home);
    for (const p of this.store.list()) if (p.sessions) this.sessionCache.set(p.deviceId, p.sessions);
    this.remoteAdapter = new RemoteModelAdapter((id) => this.links.get(id) ?? null);
    this.mcp = new PeerMcpProvider(
      (id) => {
        const link = this.links.get(id);
        return link?.isOpen && link.identity?.capabilities.includes("mcp") ? link : null;
      },
      () => hooks.mcpChanged(),
      (id) => this.deviceName(id),
    );
  }

  private get self(): StoredDeviceIdentity {
    return this.hooks.device;
  }

  /** Connect to every stored peer we can reach. */
  start(): void {
    this.stopped = false;
    for (const peer of this.store.list()) this.startLink(peer);
    void this.adoptTailnetName().catch(() => {});
  }

  /**
   * A device still called by its OS host name (the default; never renamed)
   * takes its tailnet name instead: "coi-sim", not "XRSimPC".
   */
  async adoptTailnetName(): Promise<boolean> {
    const short = tailnetShortName((await this.tailnet()).self?.dnsName);
    if (this.stopped || !short || !isDefaultDeviceName(this.self.name) || short === this.self.name) return false;
    const renamed = renameDeviceIdentity(this.hooks.home, short);
    this.self.name = renamed.name;
    this.hooks.selfRenamed?.();
    return true;
  }

  stop(): void {
    this.stopped = true;
    if (this.discoveryTimer) clearInterval(this.discoveryTimer);
    this.discoveryTimer = null;
    for (const link of this.links.values()) link.stop();
    this.links.clear();
    for (const ctrl of this.streams.values()) ctrl.abort();
    this.streams.clear();
  }

  linkFor(deviceId: string): PeerLink | null {
    return this.links.get(deviceId) ?? null;
  }

  private emitPeers(): void {
    if (this.stopped) return;
    this.hooks.broadcast({ type: "peers.updated", peers: this.list() });
  }

  // ---------------------------------------------------------------------------
  // Tailnet and discovery
  // ---------------------------------------------------------------------------

  private cli(): TailscaleCli | null {
    const argv = this.hooks.tailscale === undefined ? findTailscaleCli() : this.hooks.tailscale;
    return argv ? new TailscaleCli(argv) : null;
  }

  private async tailnet(maxAgeMs = 60_000): Promise<Tailnet> {
    if (this.tailnetCache && Date.now() - this.tailnetCache.at < maxAgeMs) return this.tailnetCache.tailnet;
    const cli = this.cli();
    let tailnet: Tailnet = { running: false, self: null, peers: [] };
    if (cli) {
      try {
        tailnet = parseTailnet(await cli.statusJson());
      } catch {
        // Tailscale didn't answer: an empty tailnet.
      }
    }
    this.tailnetCache = { at: Date.now(), tailnet };
    return tailnet;
  }

  /** This node's MagicDNS name from the last tailnet read (no new read). */
  selfTailnetName(): string | undefined {
    return this.tailnetCache?.tailnet.self?.dnsName || undefined;
  }

  /** The Tailscale login that owns this node, if Tailscale knows. */
  async selfLogin(): Promise<string | undefined> {
    return (await this.tailnet()).self?.user;
  }

  /** Re-scan the tailnet now. Concurrent calls share one scan. */
  discover(): Promise<PeerInfo[]> {
    this.discovering ??= (async () => {
      try {
        const tailnet = await this.tailnet(0);
        const probes: DiscoveryProbes = { ...defaultProbes, ...this.opts.probes };
        this.discovered = await discoverPeers(tailnet, probes);
        this.adoptDiscoveredUrls();
        this.scheduleDiscovery();
        this.emitPeers();
        return this.list();
      } finally {
        this.discovering = null;
      }
    })();
    return this.discovering;
  }

  /** A linked peer now served at another port gets the new URL. */
  private adoptDiscoveredUrls(): void {
    for (const d of this.discovered) {
      const id = d.identity?.deviceId;
      const peer = id ? this.store.get(id) : undefined;
      if (!peer || !d.url || peer.url === d.url || !peer.token) continue;
      this.store.update(peer.deviceId, { url: d.url, dnsName: d.node.dnsName });
      this.startLink(this.store.get(peer.deviceId)!);
    }
  }

  private scheduleDiscovery(): void {
    const every = this.opts.discoveryIntervalMs ?? 5 * 60_000;
    if (this.discoveryTimer || every <= 0 || this.stopped) return;
    this.discoveryTimer = setInterval(() => void this.discover().catch(() => {}), every);
    (this.discoveryTimer as { unref?: () => void }).unref?.();
  }

  private static compatible(identity: DaemonIdentity): boolean {
    return Boolean(identity.deviceId) && identity.protocol >= 2 && identity.capabilities.includes("mesh");
  }

  /** Linked peers first, then what the last discovery found. */
  list(): PeerInfo[] {
    const selfUser = this.tailnetCache?.tailnet.self?.user;
    const out: PeerInfo[] = [];
    const seenNodes = new Set<string>();
    for (const peer of this.store.list()) {
      const d = this.discovered.find(
        (x) =>
          x.identity?.deviceId === peer.deviceId ||
          (peer.dnsName && x.node.dnsName.toLowerCase() === peer.dnsName.toLowerCase()),
      );
      if (d) seenNodes.add(d.node.nodeId);
      const link = this.links.get(peer.deviceId);
      const inbound = peer.accessDeviceId ? this.hooks.deviceOnline(peer.accessDeviceId) : false;
      const identity = link?.identity;
      const name = this.displayName(peer, d?.node.dnsName);
      const hostName = secondaryHostName(name, identity?.deviceName || peer.name);
      out.push({
        deviceId: peer.deviceId,
        name,
        ...(hostName ? { hostName } : {}),
        os: identity?.os || peer.os,
        tailscale: d
          ? { dnsName: d.node.dnsName, ips: d.node.ips, online: d.node.online, user: d.node.user }
          : peer.dnsName
            ? { dnsName: peer.dnsName, ips: [], online: Boolean(link?.isOpen || inbound), user: peer.tsUser }
            : null,
        teacode: {
          version: identity?.version ?? peer.version ?? "unknown",
          protocol: identity?.protocol ?? peer.protocol ?? PROTOCOL_VERSION,
          capabilities: identity?.capabilities ?? peer.capabilities ?? [],
          url: peer.url,
        },
        ssh: d?.ssh ?? null,
        state: link?.isOpen || inbound ? "linked" : "offline",
        rttMs: link?.isOpen ? link.rttMs : undefined,
        lastSeen: link?.lastSeen ?? peer.lastSeen,
        sameUser: d?.sameUser ?? Boolean(selfUser && peer.tsUser && selfUser.toLowerCase() === peer.tsUser.toLowerCase()),
      });
    }
    for (const d of this.discovered) {
      if (seenNodes.has(d.node.nodeId)) continue;
      const tailscale = { dnsName: d.node.dnsName, ips: d.node.ips, online: d.node.online, user: d.node.user };
      if (d.identity && d.identity.deviceId === this.self.id) continue;
      if (d.identity) {
        const ok = MeshService.compatible(d.identity);
        const name = peerDisplayName({ dnsName: d.node.dnsName, reported: d.identity.deviceName, fallback: d.node.hostName });
        const hostName = secondaryHostName(name, d.identity.deviceName || d.node.hostName);
        out.push({
          deviceId: d.identity.deviceId || `ts-${sanitizeId(d.node.nodeId)}`,
          name,
          ...(hostName ? { hostName } : {}),
          os: d.identity.os || d.node.os,
          tailscale,
          teacode: {
            version: d.identity.version,
            protocol: d.identity.protocol,
            capabilities: d.identity.capabilities,
            url: d.url,
          },
          ssh: d.ssh,
          state: ok ? "linkable" : "incompatible",
          sameUser: d.sameUser,
        });
      } else if (d.ssh?.installable) {
        const name = peerDisplayName({ dnsName: d.node.dnsName, fallback: d.node.hostName });
        const hostName = secondaryHostName(name, d.node.hostName);
        out.push({
          deviceId: `ts-${sanitizeId(d.node.nodeId)}`,
          name,
          ...(hostName ? { hostName } : {}),
          os: d.node.os,
          tailscale,
          teacode: null,
          ssh: d.ssh,
          state: "installable",
          sameUser: d.sameUser,
        });
      }
    }
    return out;
  }

  private info(deviceId: string): PeerInfo | undefined {
    return this.list().find((p) => p.deviceId === deviceId);
  }

  // ---------------------------------------------------------------------------
  // Links
  // ---------------------------------------------------------------------------

  private startLink(peer: StoredPeer): void {
    this.links.get(peer.deviceId)?.stop();
    this.links.delete(peer.deviceId);
    if (this.stopped || !peer.url || !peer.token) return;
    const link = new PeerLink({
      url: peer.url,
      token: peer.token,
      clientName: this.self.name,
      connector: this.opts.connector,
      pingMs: this.opts.pingMs,
      minBackoffMs: this.opts.minBackoffMs,
    });
    this.links.set(peer.deviceId, link);
    link.onStatus((status) => this.onLinkStatus(peer.deviceId, link, status));
    link.onEvent((ev) => this.relay(peer.deviceId, ev));
    link.start();
  }

  private onLinkStatus(deviceId: string, link: PeerLink, status: PeerLinkStatus): void {
    if (this.links.get(deviceId) !== link) return;
    if (status === "open") {
      const id = link.identity;
      this.store.update(deviceId, {
        lastSeen: link.lastSeen,
        ...(id
          ? { name: id.deviceName, os: id.os, version: id.version, protocol: id.protocol, capabilities: id.capabilities }
          : {}),
      });
      void this.refreshPeerModels(deviceId).catch(() => {});
      void this.mcp.refresh(deviceId).catch(() => {});
    } else {
      if (this.peerModels.delete(deviceId)) this.pushModels();
      this.mcp.drop(deviceId);
    }
    this.emitPeers();
  }

  /**
   * Link a peer that was set up some other way, e.g. by the SSH installer after
   * it installed a daemon there with a token for us. Replaces any earlier
   * record for that device and connects now.
   */
  registerLinkedPeer(reg: LinkedPeerRegistration): StoredPeer {
    if (!SAFE_ID_RE.test(reg.identity.deviceId)) throw new MeshRpcError(GENERIC, "That device has an invalid id.");
    if (reg.identity.deviceId === this.self.id) throw new MeshRpcError(GENERIC, "That is this device.");
    const existing = this.store.get(reg.identity.deviceId);
    if (existing?.accessDeviceId && existing.accessDeviceId !== reg.accessDeviceId) {
      this.hooks.revokeDevice(existing.accessDeviceId);
    }
    const sshAlias = reg.sshAlias ?? existing?.sshAlias;
    const dnsName = reg.dnsName ?? hostOf(reg.url);
    if (reg.accessDeviceId) {
      const shown = peerDisplayName({ sshAlias, dnsName, reported: reg.identity.deviceName, fallback: reg.identity.deviceId });
      this.claimAccessDevice(reg.accessDeviceId, reg.identity, shown);
    }
    const peer = this.store.upsert({
      deviceId: reg.identity.deviceId,
      name: reg.identity.deviceName || reg.dnsName || reg.identity.deviceId,
      os: reg.identity.os,
      version: reg.identity.version,
      protocol: reg.identity.protocol,
      capabilities: reg.identity.capabilities,
      url: reg.url,
      token: reg.token,
      dnsName,
      tsUser: reg.tsUser,
      sshAlias,
      accessDeviceId: reg.accessDeviceId,
      linkedAt: new Date().toISOString(),
      sessions: existing?.sessions,
    });
    this.startLink(peer);
    this.emitPeers();
    return peer;
  }

  /**
   * Make `accessDeviceId` the one AccessStore record for that peer: older
   * records for the same device (same peer id, or untagged with its name) are
   * revoked, so re-linking or re-installing never leaves duplicates.
   */
  private claimAccessDevice(accessDeviceId: string, identity: DaemonIdentity, shownName: string): void {
    const name = shownName.slice(0, 64) || "linked device";
    for (const id of this.hooks.access.claimPeerDevice(accessDeviceId, identity.deviceId, name)) {
      // Never a record another linked peer still signs in with.
      const owner = this.store.byAccessDevice(id);
      if (!owner || owner.deviceId === identity.deviceId) this.hooks.revokeDevice(id);
    }
    this.hooks.devicesChanged();
  }

  /**
   * An SSH install finished: link the new daemon with the token it minted for
   * us, then (if this daemon is reachable on the tailnet) link it back to us,
   * so it can reach this device too. Returns a note for the install timeline
   * when it can't.
   */
  async completeInstall(reg: LinkedPeerRegistration): Promise<string | undefined> {
    this.registerLinkedPeer(reg);
    const name = this.deviceName(reg.identity.deviceId);
    const served = await this.hooks.ensureServed().catch(() => undefined);
    if (!served) return `${name} can't see this device until "Available to my devices" is on.`;
    try {
      const identity = await this.handshake(reg.url, { dnsName: reg.dnsName, tsUser: reg.tsUser, name });
      if (identity.deviceId !== reg.identity.deviceId) throw new Error(`${reg.url} is a different teacode.`);
      return undefined;
    } catch (err) {
      return `${name} couldn't link back to this device: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /** An owner-device token for a daemon about to be linked (it signs in here with it). */
  mintPeerToken(name: string): { token: string; deviceId: string } {
    const { device, token } = this.hooks.access.addDevice(name.slice(0, 64) || "linked device", "daemon");
    this.hooks.devicesChanged();
    return { token, deviceId: device.id };
  }

  /** `peer.link`: ask a tailnet device to link with us (its `auth.peerLink`). */
  async link(params: { deviceId?: string; dnsName?: string; code?: string }): Promise<PeerInfo> {
    const linked = params.deviceId ? this.store.get(params.deviceId) : undefined;
    if (linked && this.links.get(linked.deviceId)?.isOpen) return this.info(linked.deviceId)!;
    const d = this.discovered.find(
      (x) =>
        (params.deviceId &&
          (x.identity?.deviceId === params.deviceId || `ts-${sanitizeId(x.node.nodeId)}` === params.deviceId)) ||
        (params.dnsName && x.node.dnsName.toLowerCase() === params.dnsName.toLowerCase()),
    );
    const dnsName = params.dnsName ?? d?.node.dnsName ?? linked?.dnsName;
    const url = d?.url ?? linked?.url ?? (dnsName ? `https://${dnsName}` : undefined);
    if (!url) {
      throw new MeshRpcError(GENERIC, "Couldn't find that device on your tailnet. Look for devices again, then link.");
    }
    const identity = await this.handshake(url, {
      dnsName,
      tsUser: d?.node.user,
      name: peerDisplayName({ sshAlias: linked?.sshAlias, dnsName, reported: d?.identity?.deviceName }),
      code: params.code,
    });
    return this.info(identity.deviceId)!;
  }

  /**
   * Ask the daemon at `url` to link with us (its `auth.peerLink`), giving it a
   * token to reach us with, and link it with the token it answers with.
   */
  private async handshake(
    url: string,
    opts: { dnsName?: string; tsUser?: string; name?: string; code?: string },
  ): Promise<DaemonIdentity> {
    const minted = this.hooks.access.addDevice(opts.name || opts.dnsName || "linked device", "daemon");
    let result: PeerLinkResult;
    try {
      result = await peerHandshake(
        url,
        {
          identity: daemonIdentity(this.self),
          url: this.hooks.serveUrl(),
          reciprocalToken: minted.token,
          ...(opts.code ? { code: opts.code } : {}),
        },
        this.opts.connector,
      );
      if (result.identity.deviceId === this.self.id) throw new MeshRpcError(GENERIC, "That is this device.");
    } catch (err) {
      this.hooks.access.removeDevice(minted.device.id);
      if (err instanceof MeshRpcError) throw err;
      if (err instanceof PeerRpcError) throw new MeshRpcError(err.code, err.message);
      throw new MeshRpcError(GENERIC, err instanceof Error ? err.message : String(err));
    }
    this.registerLinkedPeer({
      url,
      token: result.token,
      identity: result.identity,
      accessDeviceId: minted.device.id,
      dnsName: opts.dnsName,
      tsUser: opts.tsUser,
    });
    await this.links.get(result.identity.deviceId)?.waitOpen(5_000);
    return result.identity;
  }

  /**
   * `auth.peerLink` on this daemon: another daemon asks to link. Only on the
   * tailnet `serve` gateway. Without a code, the Tailscale-User-Login header
   * tailscaled set must be this node's own Tailscale login.
   */
  async acceptLink(
    params: { identity: DaemonIdentity; url?: string; reciprocalToken?: string; code?: string },
    ctx: { gateway: string; tailscaleUser?: string; remoteAddress: string },
  ): Promise<PeerLinkResult> {
    if (ctx.gateway !== "serve") {
      throw new MeshRpcError(RpcErrorCodes.forbidden, "This sign-in is only accepted from your tailnet.");
    }
    const identity = params.identity;
    if (!SAFE_ID_RE.test(identity.deviceId) || identity.deviceId === this.self.id) {
      throw new MeshRpcError(RpcErrorCodes.forbidden, "That device can't be linked.");
    }
    if (params.code) {
      const outcome = this.hooks.redeemPairingCode(params.code, ctx.remoteAddress);
      if (outcome === "rateLimited") {
        throw new MeshRpcError(RpcErrorCodes.rateLimited, "Too many wrong codes. Wait a few minutes, then show a new code.");
      }
      if (outcome !== "ok") {
        throw new MeshRpcError(RpcErrorCodes.forbidden, "That pairing code isn't valid or has expired.");
      }
    } else {
      const own = await this.selfLogin();
      const caller = ctx.tailscaleUser?.trim();
      if (!own || !caller || own.toLowerCase() !== caller.toLowerCase()) {
        throw new MeshRpcError(
          RpcErrorCodes.forbidden,
          "This device belongs to another Tailscale user. Link it with a pairing code shown on it.",
        );
      }
    }
    const existing = this.store.get(identity.deviceId);
    const shown = peerDisplayName({
      sshAlias: existing?.sshAlias,
      url: params.url,
      dnsName: existing?.dnsName,
      reported: identity.deviceName,
      fallback: identity.deviceId,
    });
    const { device, token } = this.hooks.access.addDevice(shown.slice(0, 64) || "linked device", "daemon");
    if (existing?.accessDeviceId) this.hooks.revokeDevice(existing.accessDeviceId);
    this.claimAccessDevice(device.id, identity, shown);
    const peer = this.store.upsert({
      deviceId: identity.deviceId,
      name: identity.deviceName || identity.deviceId,
      os: identity.os,
      version: identity.version,
      protocol: identity.protocol,
      capabilities: identity.capabilities,
      url: params.url,
      token: params.reciprocalToken,
      dnsName: params.url ? hostOf(params.url) : existing?.dnsName,
      tsUser: ctx.tailscaleUser || existing?.tsUser,
      sshAlias: existing?.sshAlias,
      accessDeviceId: device.id,
      linkedAt: new Date().toISOString(),
      sessions: existing?.sessions,
    });
    // Link back (after answering, so the caller has recorded us first).
    setTimeout(() => {
      if (this.store.get(peer.deviceId) === peer) this.startLink(peer);
      this.emitPeers();
    }, 0);
    return { token, deviceId: device.id, identity: daemonIdentity(this.self) };
  }

  /**
   * `peer.unlink`: forget a peer, revoke its device record here and (unless it
   * asked itself) tell it to forget us too.
   */
  async unlink(deviceId: string, callerDeviceId?: string): Promise<{ ok: true }> {
    const peer = this.store.get(deviceId);
    if (!peer) throw new MeshRpcError(GENERIC, "That device isn't linked.");
    const fromPeer = Boolean(callerDeviceId && peer.accessDeviceId === callerDeviceId);
    await this.forget(peer, { notify: !fromPeer, revoke: true });
    return { ok: true };
  }

  /** The owner revoked a device in /devices: if it was a linked peer, unlink it. */
  onDeviceRevoked(accessDeviceId: string): void {
    const peer = this.store.byAccessDevice(accessDeviceId);
    if (peer) void this.forget(peer, { notify: true, revoke: false });
  }

  private async forget(peer: StoredPeer, opts: { notify: boolean; revoke: boolean }): Promise<void> {
    const link = this.links.get(peer.deviceId);
    this.links.delete(peer.deviceId);
    this.store.remove(peer.deviceId);
    this.sessionCache.delete(peer.deviceId);
    if (this.peerModels.delete(peer.deviceId)) this.pushModels();
    this.mcp.drop(peer.deviceId);
    if (opts.notify && link?.isOpen) {
      await link.call("peer.unlink", { deviceId: this.self.id }, 5_000).catch(() => {});
    }
    link?.stop();
    if (opts.revoke && peer.accessDeviceId) this.hooks.revokeDevice(peer.accessDeviceId);
    this.emitPeers();
  }

  // ---------------------------------------------------------------------------
  // Federated sessions
  // ---------------------------------------------------------------------------

  /** What a linked peer is called here: its ssh alias, else its tailnet name, else its own name. */
  private displayName(peer: StoredPeer, discoveredDns?: string): string {
    return peerDisplayName({
      sshAlias: peer.sshAlias,
      dnsName: peer.dnsName ?? discoveredDns,
      url: peer.url,
      reported: this.links.get(peer.deviceId)?.identity?.deviceName || peer.name,
      fallback: peer.deviceId,
    });
  }

  /** A linked device's name for session and model chips, MCP tool names and messages. */
  deviceName(deviceId: string): string {
    const peer = this.store.get(deviceId);
    return peer ? this.displayName(peer) : this.links.get(deviceId)?.identity?.deviceName || deviceId;
  }

  /** A linked device's session as last listed (`@<deviceId>/<id>`), for notification titles. */
  cachedSession(ref: string): SessionSummary | undefined {
    const m = /^@([^/]+)\/(.+)$/.exec(ref);
    return m ? this.sessionCache.get(m[1]!)?.find((s) => s.id === m[2]) : undefined;
  }

  /**
   * Whether anyone is at a linked device (its `presence.get`), for notifying
   * about a session that runs there. Null: unreachable, or too old to say.
   */
  async peerUnattended(deviceId: string): Promise<boolean | null> {
    const link = this.links.get(deviceId);
    if (!link?.isOpen) return null;
    const info = await link.call<{ unattended?: unknown }>("presence.get", {}, 5_000).catch(() => null);
    return typeof info?.unattended === "boolean" ? info.unattended : null;
  }

  private deviceRef(deviceId: string): DeviceRef {
    return { id: deviceId, name: this.deviceName(deviceId) };
  }

  private namespaceSummary(deviceId: string, s: SessionSummary, offline = false): SessionSummary {
    return {
      ...s,
      id: formatSessionRef(deviceId, s.id),
      device: this.deviceRef(deviceId),
      ...(offline ? { offline: true } : {}),
    };
  }

  /** Every linked peer's sessions (namespaced); a peer that's down shows its last list, marked offline. */
  async listPeerSessions(query?: string): Promise<SessionSummary[]> {
    const peers = this.store.list();
    const lists = await Promise.all(
      peers.map(async (peer) => {
        const link = this.links.get(peer.deviceId);
        if (link?.isOpen) {
          try {
            const list = (await link.call<SessionSummary[]>("session.list", query ? { query } : {}, 5_000)).filter(
              (s) => !s.device && SAFE_ID_RE.test(s.id),
            );
            if (!query) {
              this.sessionCache.set(peer.deviceId, list);
              this.store.update(peer.deviceId, { sessions: list });
            }
            return list.map((s) => this.namespaceSummary(peer.deviceId, s));
          } catch {
            // Fall back to the cache below.
          }
        }
        const q = query?.toLowerCase();
        return (this.sessionCache.get(peer.deviceId) ?? [])
          .filter((s) => !q || (s.title ?? "").toLowerCase().includes(q))
          .map((s) => this.namespaceSummary(peer.deviceId, s, true));
      }),
    );
    return lists.flat();
  }

  private openLink(deviceId: string): PeerLink {
    if (!this.store.get(deviceId)) throw new MeshRpcError(GENERIC, "That device isn't linked.");
    const link = this.links.get(deviceId);
    if (!link?.isOpen) throw new MeshRpcError(GENERIC, `${this.deviceRef(deviceId).name} is offline.`);
    return link;
  }

  /** `session.create { device }` on a linked peer. */
  async createPeerSession(deviceId: string, params: { cwd?: string; title?: string }): Promise<SessionSummary> {
    const link = this.openLink(deviceId);
    const created = await link.call<SessionSummary>("session.create", {
      ...(params.cwd ? { cwd: params.cwd } : {}),
      ...(params.title ? { title: params.title } : {}),
    });
    return this.namespaceSummary(deviceId, created);
  }

  /**
   * A linked peer's settings (`peer.settings.get`): its own `settings.get`, which
   * carries secrets only as `has…` flags. Its memory folder is a path over there.
   */
  async getPeerSettings(deviceId: string): Promise<DaemonSettingsInfo> {
    const link = this.openLink(deviceId);
    return this.peerSettingsCall(link, "settings.get", {});
  }

  /**
   * Change a linked peer's settings (`peer.settings.set`). `patch` is already a
   * RemoteSettingsPatch (no keys, tokens, model servers or reachability); the
   * peer checks again, since a linked daemon may change only that much there.
   */
  async setPeerSettings(deviceId: string, patch: RemoteSettingsPatch): Promise<DaemonSettingsInfo> {
    const link = this.openLink(deviceId);
    return this.peerSettingsCall(link, "settings.set", patch as Record<string, unknown>);
  }

  /** A linked peer's optional tools (`peer.dependencies.status`): its own `dependencies.status`. */
  async getPeerDependencies(deviceId: string): Promise<DeviceDependenciesInfo> {
    const link = this.openLink(deviceId);
    return this.peerCall<DeviceDependenciesInfo>(link, "dependencies.status", {});
  }

  /**
   * Install or remove a linked peer's voice downloads (`peer.dependencies.install`).
   * The peer checks the target again: a linked daemon may install only that there.
   */
  async installPeerDependency(
    deviceId: string,
    target: RemoteDependencyInstallTarget,
  ): Promise<{ ok: boolean; output: string; dependencies?: DeviceDependenciesInfo }> {
    const link = this.openLink(deviceId);
    return this.peerCall(link, "dependencies.install", { target }, 60_000);
  }

  private async peerCall<T>(link: PeerLink, method: RpcMethodName, params: Record<string, unknown>, timeoutMs = 15_000): Promise<T> {
    return link.call<T>(method, params, timeoutMs).catch((err: unknown) => {
      if (err instanceof PeerRpcError) throw new MeshRpcError(err.code, err.message);
      throw err;
    });
  }

  private async peerSettingsCall(link: PeerLink, method: "settings.get" | "settings.set", params: Record<string, unknown>): Promise<DaemonSettingsInfo> {
    const info = await link.call<DaemonSettingsInfo>(method, params, 15_000).catch((err: unknown) => {
      if (err instanceof PeerRpcError) throw new MeshRpcError(err.code, err.message);
      throw err;
    });
    // Nothing secret comes back from settingsInfo; a path on that machine means nothing here.
    const { memoryDir: _remotePath, ...rest } = info;
    return rest;
  }

  /** Query a linked peer's opt-in shared SearXNG instance (`web.search`). */
  async callPeerWebSearch(deviceId: string, query: string, limit?: number): Promise<unknown> {
    const link = this.openLink(deviceId);
    const res = await link.call<{ data: unknown }>("web.search", { query, ...(limit ? { limit } : {}) }, 30_000);
    return res?.data;
  }

  /**
   * Proxy a SESSION_REF_PARAMS call to the peer that owns the session, with the
   * plain id there, and map ids in the result back to the namespaced one.
   */
  async callPeerSession(
    method: RpcMethodName,
    params: Record<string, unknown>,
    target: { deviceId: string; sessionId: string; param: "id" | "sessionId" },
  ): Promise<unknown> {
    const link = this.openLink(target.deviceId);
    const forwarded: Record<string, unknown> = { ...params, [target.param]: target.sessionId };
    // A folder on this device means nothing there: the peer uses its session's own.
    if (method === "macros.list" || method === "skills.setEnabled") delete forwarded.cwd;
    if (method === "chat.send" && Array.isArray(forwarded.attachments)) {
      // The peer can't read our disk: inline anything given by path.
      forwarded.attachments = await Promise.all(
        (forwarded.attachments as MediaAttachmentInput[]).map(async (a) => {
          if (a.base64 || !a.path) return a;
          const { path, ...rest } = a;
          return { ...rest, base64: (await readFile(path)).toString("base64") };
        }),
      );
    }
    const timeout = method === "compaction.run" ? 300_000 : 60_000;
    const result = await link.call(method, forwarded, timeout).catch((err: unknown) => {
      if (err instanceof PeerRpcError) throw new MeshRpcError(err.code, err.message);
      throw err;
    });
    if (method === "session.delete") {
      const cached = this.sessionCache.get(target.deviceId);
      if (cached) this.sessionCache.set(target.deviceId, cached.filter((s) => s.id !== target.sessionId));
    }
    const ns = formatSessionRef(target.deviceId, target.sessionId);
    const mapped = rewriteSessionIds(result, target.sessionId, ns, true);
    if (
      mapped &&
      typeof mapped === "object" &&
      !Array.isArray(mapped) &&
      (mapped as { id?: unknown }).id === ns
    ) {
      (mapped as { device?: DeviceRef }).device = this.deviceRef(target.deviceId);
    }
    return mapped;
  }

  /**
   * `/files/<sessionId>/<ref>` of a session on a linked peer, asked of that
   * peer (its transcript names the file, its disk holds it). The peer's answer,
   * refusals included, is passed on as it is; null when the peer can't be reached.
   */
  async fetchPeerFile(
    deviceId: string,
    sessionId: string,
    ref: string,
    method: "GET" | "HEAD",
  ): Promise<Response | null> {
    const link = this.store.get(deviceId) ? this.links.get(deviceId) : undefined;
    if (!link?.isOpen || !SAFE_ID_RE.test(sessionId) || !/^[0-9a-f]{32}$/.test(ref)) return null;
    try {
      return await link.fetchHttp(`/files/${sessionId}/${ref}`, { method, signal: AbortSignal.timeout(300_000) });
    } catch {
      return null;
    }
  }

  /**
   * `/media/<sessionId>/<path>` of a session on a linked peer (a picture sent
   * with a message there), asked of that peer; null when it can't be reached.
   * `path` is URL-encoded already (server/web.ts `peerMediaRequest`).
   */
  async fetchPeerMedia(deviceId: string, sessionId: string, path: string, method: "GET" | "HEAD"): Promise<Response | null> {
    const link = this.store.get(deviceId) ? this.links.get(deviceId) : undefined;
    if (!link?.isOpen || !SAFE_ID_RE.test(sessionId)) return null;
    try {
      return await link.fetchHttp(`/media/${sessionId}/${path}`, { method, signal: AbortSignal.timeout(300_000) });
    } catch {
      return null;
    }
  }

  /** A site's favicon from a linked device's daemon (`GET /favicon/<host>` there); null when it has none or can't be reached. */
  async fetchPeerFavicon(deviceId: string, host: string): Promise<Uint8Array | null> {
    const link = this.store.get(deviceId) ? this.links.get(deviceId) : undefined;
    if (!link?.isOpen) return null;
    try {
      const res = await link.fetchHttp(`/favicon/${encodeURIComponent(host)}`, { method: "GET", signal: AbortSignal.timeout(15_000) });
      if (res.status !== 200) return null;
      const body = new Uint8Array(await res.arrayBuffer());
      return body.length > 0 && body.length <= 512 * 1024 ? body : null;
    } catch {
      return null;
    }
  }

  /** A peer's event, re-emitted here with the namespaced session id. */
  private relay(deviceId: string, ev: DaemonEvent): void {
    if (ev.type === "models.updated") {
      this.setPeerModels(deviceId, ev.models);
      return;
    }
    if (this.mcp.onEvent(deviceId, ev)) return;
    if (NOT_RELAYED.has(ev.type)) return;
    if (ev.type === "session.updated") {
      // Only the peer's own sessions; never ones it relays from elsewhere (us included).
      if (ev.session.device || !SAFE_ID_RE.test(ev.session.id)) return;
      const cached = this.sessionCache.get(deviceId);
      if (cached) {
        const i = cached.findIndex((s) => s.id === ev.session.id);
        if (i >= 0) cached[i] = ev.session;
        else cached.unshift(ev.session);
      }
      this.hooks.broadcast({ ...ev, session: this.namespaceSummary(deviceId, ev.session) });
      return;
    }
    const sessionId = (ev as { sessionId?: unknown }).sessionId;
    if (typeof sessionId !== "string" || !SAFE_ID_RE.test(sessionId)) return;
    if (ev.type === "session.deleted") {
      const cached = this.sessionCache.get(deviceId);
      if (cached) this.sessionCache.set(deviceId, cached.filter((s) => s.id !== sessionId));
    }
    this.hooks.broadcast(rewriteSessionIds(ev, sessionId, formatSessionRef(deviceId, sessionId)));
  }

  // ---------------------------------------------------------------------------
  // Remote models
  // ---------------------------------------------------------------------------

  async refreshPeerModels(deviceId: string): Promise<void> {
    const link = this.links.get(deviceId);
    if (!link?.isOpen) return;
    const models = await link.call<ModelInfo[]>("models.list", {}, 30_000);
    if (this.links.get(deviceId) !== link) return;
    this.setPeerModels(deviceId, models);
  }

  private setPeerModels(deviceId: string, models: ModelInfo[]): void {
    const link = this.links.get(deviceId);
    if (!link?.isOpen) return;
    const caps = link.identity?.capabilities ?? [];
    const rows = toRemoteRows(models, this.deviceRef(deviceId)).filter((m) =>
      m.runsOn === "remote-stream" ? caps.includes("model-stream") : caps.includes("mesh"),
    );
    this.peerModels.set(deviceId, rows);
    this.pushModels();
  }

  private pushModels(): void {
    this.hooks.registry.setRemoteModels([...this.peerModels.values()].flat(), this.remoteAdapter);
  }

  /**
   * `model.stream` served here: run one call of a local model and send its
   * chunks to the calling connection only, ending with `done` or `error`.
   */
  async serveModelStream(
    conn: { connId: string; send(event: DaemonEvent): void },
    requestId: string,
    wire: WireStreamRequest,
  ): Promise<{ accepted: true }> {
    const key = `${conn.connId}\0${requestId}`;
    if (this.streams.has(key)) throw new MeshRpcError(GENERIC, "That request is already running.");
    let models = this.hooks.registry.list();
    if (models.length === 0 || this.hooks.registry.detecting) models = await this.hooks.registry.detect();
    const model = models.find(
      (m) => m.provider === wire.model.provider && m.id === wire.model.id && m.transport !== "remote" && !m.placeholder,
    );
    if (!model) throw new MeshRpcError(GENERIC, `${wire.model.id} isn't available on ${this.self.name}.`);
    if (isNativeAgentTransport(model.transport) || model.transport === "agy-acp") {
      throw new MeshRpcError(GENERIC, `${model.displayName} runs as an agent on ${this.self.name}: open a session there.`);
    }
    const ctrl = new AbortController();
    this.streams.set(key, ctrl);
    const send = (chunk: StreamChunk) => conn.send({ type: "model.chunk", requestId, chunk: chunkToWire(chunk) });
    const mediaDir = join(this.hooks.tmpRoot, "mesh-media", `${sanitizeId(requestId)}-${randomBytes(4).toString("hex")}`);
    void (async () => {
      let cleanup = async () => {};
      let ended = false;
      try {
        const native = await fromWireRequest(wire, mediaDir);
        cleanup = native.cleanup;
        for await (const chunk of this.hooks.registry.stream({
          model,
          systemPrompt: wire.systemPrompt,
          messages: native.messages,
          tools: wire.tools,
          reasoning: wire.reasoning,
          sessionKey: wire.sessionKey ? `mesh:${wire.sessionKey}` : undefined,
          role: wire.role,
          ...(wire.adapters ? { adapters: wire.adapters } : {}),
          wake: "remote",
          signal: ctrl.signal,
        })) {
          if (ctrl.signal.aborted) break;
          send(chunk);
          if (chunk.type === "done" || chunk.type === "error") {
            ended = true;
            break;
          }
        }
        if (!ended) send({ type: "done", stopReason: ctrl.signal.aborted ? "aborted" : undefined });
      } catch (err) {
        if (!ended) send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      } finally {
        this.streams.delete(key);
        await cleanup();
      }
    })();
    return { accepted: true };
  }

  cancelModelStream(connId: string, requestId: string): boolean {
    const ctrl = this.streams.get(`${connId}\0${requestId}`);
    if (!ctrl) return false;
    ctrl.abort();
    return true;
  }

  /** A connection closed: stop whatever it was streaming. */
  connectionClosed(connId: string): void {
    for (const [key, ctrl] of this.streams) if (key.startsWith(`${connId}\0`)) ctrl.abort();
  }
}

function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}
