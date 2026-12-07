/**
 * teacode Mesh: MCP servers on linked devices, for the hub (`McpHub.setPeerProvider`).
 *
 * Each linked peer's own servers are cached here: fetched with `mcp.list
 * { includePeers: false }` when its link opens, and replaced from its
 * `mcp.updated` events (filtered to the servers it hosts, so nothing it relays
 * from its own peers, us included, comes back). Calls, toggles and restarts
 * go over the link to the device that hosts the server.
 */
import type { DaemonEvent, McpCallResult, McpServerInfo } from "@teacode/protocol";
import type { McpPeerProvider } from "../mcp/mcp-hub.ts";
import type { PeerLink } from "./peer-link.ts";

/** Long enough for a slow tool; the agent's own call has its own limit. */
const CALL_TIMEOUT_MS = 300_000;
const RPC_TIMEOUT_MS = 30_000;

export class PeerMcpProvider implements McpPeerProvider {
  private readonly servers = new Map<string, McpServerInfo[]>();

  constructor(
    /** The open link to a peer that supports MCP, else null. */
    private readonly linkFor: (deviceId: string) => PeerLink | null,
    /** The hub's peersChanged(). */
    private readonly changed: () => void,
    /**
     * What the device is called here (its ssh alias or tailnet name): servers
     * carry it as `device.name`, and agents see it in tool names
     * (`mcp__blender_coi-sim__…`). Default: the name the peer gave.
     */
    private readonly nameFor: (deviceId: string) => string | undefined = () => undefined,
  ) {}

  /** `info` with the device named as it is here. */
  private named(deviceId: string, info: McpServerInfo): McpServerInfo {
    const name = this.nameFor(deviceId);
    return name && info.device && info.device.name !== name ? { ...info, device: { ...info.device, name } } : info;
  }

  listRemote(): McpServerInfo[] {
    return [...this.servers.values()].flat();
  }

  /** A peer's link opened: fetch its servers. */
  async refresh(deviceId: string): Promise<void> {
    const link = this.linkFor(deviceId);
    if (!link) return;
    const list = await link.call<McpServerInfo[]>("mcp.list", { includePeers: false }, RPC_TIMEOUT_MS);
    if (this.linkFor(deviceId) !== link) return;
    this.set(deviceId, list);
  }

  /** A peer event; true if it was MCP's. */
  onEvent(deviceId: string, ev: DaemonEvent): boolean {
    if (ev.type !== "mcp.updated") return false;
    if (this.linkFor(deviceId)) this.set(deviceId, ev.servers);
    return true;
  }

  /** A peer's link closed or it was unlinked. */
  drop(deviceId: string): void {
    if (this.servers.delete(deviceId)) this.changed();
  }

  private set(deviceId: string, list: McpServerInfo[]): void {
    const own = (Array.isArray(list) ? list : []).filter((s) => s?.device?.id === deviceId).map((s) => this.named(deviceId, s));
    const before = this.servers.get(deviceId);
    // Unchanged lists don't notify: two linked hubs would otherwise echo `mcp.updated` forever.
    if (before && JSON.stringify(before) === JSON.stringify(own)) return;
    this.servers.set(deviceId, own);
    this.changed();
  }

  private replace(deviceId: string, raw: McpServerInfo): McpServerInfo {
    const info = raw?.device ? this.named(deviceId, raw) : raw;
    const list = this.servers.get(deviceId);
    if (list && info?.device?.id === deviceId) {
      this.set(deviceId, list.map((s) => (s.id === info.id ? info : s)));
    }
    return info;
  }

  private link(deviceId: string): PeerLink {
    const link = this.linkFor(deviceId);
    if (!link) throw new Error(`Device ${deviceId} is not linked or is offline`);
    return link;
  }

  private call<T>(deviceId: string, method: "mcp.call" | "mcp.setEnabled" | "mcp.restart", params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    return this.link(deviceId).call<T>(method, params, timeoutMs);
  }

  callRemote(device: string, serverId: string, tool: string, args: Record<string, unknown>): Promise<McpCallResult> {
    return this.call(device, "mcp.call", { serverId, tool, arguments: args }, CALL_TIMEOUT_MS);
  }

  async setEnabledRemote(device: string, serverId: string, enabled: boolean): Promise<McpServerInfo> {
    return this.replace(device, await this.call(device, "mcp.setEnabled", { serverId, enabled }, RPC_TIMEOUT_MS));
  }

  async restartRemote(device: string, serverId: string): Promise<McpServerInfo> {
    return this.replace(device, await this.call(device, "mcp.restart", { serverId }, RPC_TIMEOUT_MS));
  }
}
