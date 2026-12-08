import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { DeviceRef, McpCallResult, McpServerInfo, McpToolInfo } from "@teacode/protocol";
import { formatMcpIndexNote } from "../context/system-prompt.ts";
import { McpConnection } from "./mcp-client.ts";
import { displayUrl, McpConfigStore, pathKey, type McpAddInput, type McpConfigOptions, type McpServerDef } from "./mcp-config.ts";

/**
 * Servers on linked devices, for the federation phase (teacode Mesh, phase 2).
 *
 * The hub never talks to peers itself. Whoever owns the peer links registers
 * one provider with `McpHub.setPeerProvider`, and calls
 * `McpHub.peersChanged()` whenever a peer's server list, status or tools
 * change (e.g. on its `mcp.updated` event, or when a link comes or goes).
 *
 * - `listRemote()` returns the enabled-or-not servers of every linked device
 *   from the provider's cache (it is called on every `mcp.list` and every
 *   agent `tools/list`, so it must not block or hit the network). Each
 *   `McpServerInfo.device` must name the peer that hosts it; ids are the
 *   peer's own `McpServerInfo.id`.
 * - `callRemote(device, serverId, tool, args)` runs a tool where the server
 *   lives, normally with the peer RPC `mcp.call { serverId, tool, arguments }`.
 * - `setEnabledRemote` / `restartRemote` (optional) back `mcp.setEnabled` and
 *   `mcp.restart` when they name another `device`; without them those fail.
 *
 * Agents get a peer's tools only while the peer reports the server enabled
 * and "ready". Until a provider is registered, `NO_PEERS` is used.
 */
export interface McpPeerProvider {
  listRemote(): McpServerInfo[];
  callRemote(device: string, serverId: string, tool: string, args: Record<string, unknown>): Promise<McpCallResult>;
  setEnabledRemote?(device: string, serverId: string, enabled: boolean): Promise<McpServerInfo>;
  restartRemote?(device: string, serverId: string): Promise<McpServerInfo>;
}

export const NO_PEERS: McpPeerProvider = {
  listRemote: () => [],
  callRemote: async (device) => {
    throw new Error(`Device ${device} is not linked`);
  },
};

/** Exposed tool names start with this; agents' vendors add their own `mcp__teacode__` in front of the rest. */
export const MCP_TOOL_PREFIX = "mcp__";
/**
 * Longest exposed name. Claude and OpenAI cap tool names at 64 characters,
 * and vendor agents see our tools as `mcp__teacode__<server>__<tool>`
 * (14 + 50), which is this name with its own `mcp__` dropped (5 + 50).
 */
export const MAX_EXPOSED_TOOL_NAME = 55;
/** How many projects' `.mcp.json` servers `mcp.list` shows (the most recently used). */
const MAX_KNOWN_PROJECTS = 32;

/** A tool as agents see it. */
export interface ExposedMcpTool {
  /** `mcp__<server>__<tool>`, sanitised and at most MAX_EXPOSED_TOOL_NAME long. */
  name: string;
  serverId: string;
  serverName: string;
  /** Device id hosting the server. */
  device: string;
  /** The tool's own name on its server. */
  tool: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** A server whose tools agents get, as the index and `tc mcp list` show it. */
export interface AgentMcpServer {
  id: string;
  name: string;
  /** Device id hosting the server. */
  device: string;
  /** Only for a server on another device: that device's name. */
  remoteDevice?: string;
  /** What the server says it is; absent when it says nothing. */
  description?: string;
  toolCount: number;
}

export interface McpHubOptions extends McpConfigOptions {
  /** Called with the full server list whenever something changes (becomes `mcp.updated`). */
  onUpdated?: (servers: McpServerInfo[]) => void;
  connectTimeoutMs?: number;
  retryAfterMs?: number;
  /** Coalesce change notifications this long. Default 100 ms. */
  debounceMs?: number;
  /** No servers at all (read nothing, connect nothing). */
  inert?: boolean;
}

/**
 * Under `bun test` an engine's default hub is inert unless a test opts in
 * with TEACODE_MCP_IN_TESTS=1 (after pointing HOME, USERPROFILE, CODEX_HOME
 * and TEACODE_HOME at scratch folders): tests must never read or start the
 * user's real MCP servers.
 */
export function defaultHubInert(): boolean {
  return process.env.NODE_ENV === "test" && process.env.TEACODE_MCP_IN_TESTS !== "1";
}

export interface McpListOptions {
  /** Also show this project's servers (and remember the project). */
  cwd?: string;
  /** Only this device's servers. */
  device?: string;
  /** Include linked devices' servers. Default true. */
  includePeers?: boolean;
  /** Reconnect servers in error. */
  refresh?: boolean;
  /** Wait this long for enabled servers to connect. Default 0: return what is known now. */
  waitMs?: number;
}

/**
 * Every MCP server this daemon knows (its own and, through the peer
 * provider, its linked devices'), merged into one list for `/mcp` and one
 * tool set for agents.
 */
export class McpHub {
  readonly config: McpConfigStore;
  private readonly connections = new Map<string, McpConnection>();
  /** Project folders sessions run in, most recent last. */
  private readonly knownProjects = new Map<string, string>();
  private device: DeviceRef = { id: "local", name: (hostname() || "teacode").slice(0, 64) };
  private peers: McpPeerProvider = NO_PEERS;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** Bumped on every change; `mcp-bash-server` polls it to know when to re-list. */
  version = 1;

  constructor(private readonly opts: McpHubOptions) {
    this.config = new McpConfigStore(opts);
  }

  setDevice(device: DeviceRef): void {
    this.device = { id: device.id, name: device.name };
  }

  get deviceRef(): DeviceRef {
    return this.device;
  }

  /** Register the federation's provider (null: none). */
  setPeerProvider(provider: McpPeerProvider | null): void {
    this.peers = provider ?? NO_PEERS;
    this.changed();
  }

  /** The provider's servers changed. */
  peersChanged(): void {
    this.changed();
  }

  /** Remember a project folder, so its `.mcp.json` servers show up in `mcp.list`. */
  noteProject(cwd: string | undefined): void {
    if (!cwd) return;
    const key = pathKey(cwd);
    this.knownProjects.delete(key);
    this.knownProjects.set(key, cwd);
    while (this.knownProjects.size > MAX_KNOWN_PROJECTS) {
      const oldest = this.knownProjects.keys().next().value;
      if (oldest === undefined) break;
      this.knownProjects.delete(oldest);
    }
  }

  private changed(): void {
    this.version++;
    if (this.closed || !this.opts.onUpdated || this.changeTimer) return;
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      if (this.closed) return;
      try {
        this.opts.onUpdated?.(this.snapshot());
      } catch {
        // A listener's problem.
      }
    }, this.opts.debounceMs ?? 100);
    (this.changeTimer as { unref?: () => void }).unref?.();
  }

  private definitions(cwd?: string): McpServerDef[] {
    if (this.opts.inert) return [];
    if (cwd) return this.config.loadDefinitions([cwd]);
    return this.config.loadDefinitions([...this.knownProjects.values()].reverse());
  }

  /** The connection for a definition, replaced if the definition changed. */
  private connectionFor(def: McpServerDef): McpConnection {
    const existing = this.connections.get(def.id);
    if (existing && JSON.stringify(existing.def) === JSON.stringify(def)) return existing;
    if (existing) void existing.close();
    const conn = new McpConnection(def, {
      onChange: () => this.changed(),
      connectTimeoutMs: this.opts.connectTimeoutMs,
      retryAfterMs: this.opts.retryAfterMs,
    });
    this.connections.set(def.id, conn);
    return conn;
  }

  /** What `mcp.list` shows of a server: no env or header values, no URL credentials. */
  private info(def: McpServerDef, enabled: boolean): McpServerInfo {
    const conn = this.connections.get(def.id);
    const status = !enabled ? "disabled" : (conn?.status === "disabled" ? "idle" : conn?.status) ?? "idle";
    const info: McpServerInfo = {
      id: def.id,
      name: def.name,
      device: { ...this.device },
      source: def.source,
      transport: def.transport,
      enabled,
      status,
      tools: enabled && conn?.status === "ready" ? conn.tools.map((t) => ({ ...t })) : [],
    };
    if (def.projectPath) info.projectPath = def.projectPath;
    if (def.transport === "stdio") {
      info.command = def.command;
      info.args = [...(def.args ?? [])];
      if (def.env && Object.keys(def.env).length) info.envKeys = Object.keys(def.env).sort();
    } else {
      info.url = displayUrl(def.url);
      const keys = [...Object.keys(def.headers ?? {}), ...Object.keys(def.envHeaders ?? {})];
      if (keys.length) info.headerKeys = [...new Set(keys)].sort();
    }
    if (enabled && conn?.error && conn.status === "error") info.error = conn.error;
    if (enabled && conn?.status === "ready" && conn.description) info.description = conn.description;
    return info;
  }

  /** Local servers (global + remembered projects) as they stand, without connecting. */
  private localSnapshot(cwd?: string): McpServerInfo[] {
    const toggles = this.config.loadToggles();
    return this.definitions(cwd).map((def) => this.info(def, this.config.isEnabled(def, toggles)));
  }

  /** Everything, as `mcp.updated` sends it. */
  snapshot(): McpServerInfo[] {
    return [...this.localSnapshot(), ...this.remoteServers()];
  }

  private remoteServers(): McpServerInfo[] {
    try {
      return this.peers.listRemote().filter((s) => s.device.id !== this.device.id);
    } catch {
      return [];
    }
  }

  /** Connect every enabled local server that isn't yet, waiting at most `waitMs`. */
  private async warm(defs: McpServerDef[], waitMs: number, force = false): Promise<void> {
    const toggles = this.config.loadToggles();
    const pending: Promise<void>[] = [];
    for (const def of defs) {
      if (!this.config.isEnabled(def, toggles)) continue;
      pending.push(this.connectionFor(def).ensureReady(force));
    }
    if (pending.length === 0) return;
    const all = Promise.allSettled(pending);
    if (waitMs <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([all, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
    if (timer) clearTimeout(timer);
  }

  async list(opts: McpListOptions = {}): Promise<McpServerInfo[]> {
    this.noteProject(opts.cwd);
    const local = opts.device === undefined || opts.device === this.device.id || opts.device === "local";
    const out: McpServerInfo[] = [];
    if (local) {
      const defs = this.definitions();
      await this.warm(defs, opts.waitMs ?? 0, Boolean(opts.refresh));
      out.push(...this.localSnapshot());
    }
    if (opts.includePeers !== false) {
      for (const s of this.remoteServers()) {
        if (opts.device === undefined || opts.device === s.device.id) out.push(s);
      }
    }
    return out;
  }

  private findLocal(serverId: string): McpServerDef {
    const def = this.definitions().find((d) => d.id === serverId);
    if (!def) throw new Error(`Unknown MCP server: ${serverId}`);
    return def;
  }

  private isLocal(device: string | undefined): boolean {
    return device === undefined || device === this.device.id || device === "local";
  }

  async setEnabled(serverId: string, enabled: boolean, device?: string): Promise<McpServerInfo> {
    if (!this.isLocal(device)) {
      if (!this.peers.setEnabledRemote) throw new Error(`Device ${device} is not linked`);
      const info = await this.peers.setEnabledRemote(device!, serverId, enabled);
      this.changed();
      return info;
    }
    const def = this.findLocal(serverId);
    this.config.setEnabled(def.id, enabled);
    const conn = this.connections.get(def.id);
    if (!enabled && conn) await conn.close("disabled");
    if (enabled) void this.connectionFor(def).ensureReady(true);
    this.changed();
    return this.info(def, enabled);
  }

  async add(input: McpAddInput): Promise<McpServerInfo> {
    if (this.opts.inert) throw new Error("MCP servers are off in this daemon");
    const def = this.config.addTeacodeServer(input);
    const old = this.connections.get(def.id);
    if (old) {
      this.connections.delete(def.id);
      await old.close();
    }
    const enabled = this.config.isEnabled(def);
    if (enabled) void this.connectionFor(def).ensureReady(true);
    this.changed();
    return this.info(def, enabled);
  }

  async remove(serverId: string): Promise<{ ok: boolean }> {
    if (this.opts.inert) throw new Error("MCP servers are off in this daemon");
    if (!serverId.startsWith("teacode:")) {
      throw new Error("Only servers added in teacode can be removed; turn imported ones off instead.");
    }
    const name = serverId.slice("teacode:".length);
    const ok = this.config.removeTeacodeServer(name);
    if (!ok) throw new Error(`Unknown MCP server: ${serverId}`);
    const conn = this.connections.get(serverId);
    this.connections.delete(serverId);
    await conn?.close();
    this.config.forget(serverId);
    this.changed();
    return { ok };
  }

  async restart(serverId: string, device?: string): Promise<McpServerInfo> {
    if (!this.isLocal(device)) {
      if (!this.peers.restartRemote) throw new Error(`Device ${device} is not linked`);
      const info = await this.peers.restartRemote(device!, serverId);
      this.changed();
      return info;
    }
    const def = this.findLocal(serverId);
    const enabled = this.config.isEnabled(def);
    if (enabled) await this.connectionFor(def).restart();
    return this.info(def, enabled);
  }

  /** Run a tool on a server hosted here (agents, and peers via `mcp.call`). Only enabled servers. */
  async callLocal(serverId: string, tool: string, args: Record<string, unknown>, cwd?: string): Promise<McpCallResult> {
    const def = this.definitions(cwd).find((d) => d.id === serverId) ?? this.findLocal(serverId);
    if (!this.config.isEnabled(def)) throw new Error(`MCP server ${def.name} is turned off`);
    return this.connectionFor(def).callTool(tool, args);
  }

  /**
   * The tools agents in this project get: every enabled, connected server's
   * tools here and on linked devices. Waits up to `waitMs` for servers that
   * are still connecting; those that take longer join later (`version` changes).
   */
  async agentTools(cwd?: string, waitMs = 8_000): Promise<ExposedMcpTool[]> {
    this.noteProject(cwd);
    const toggles = this.config.loadToggles();
    const defs = this.definitions(cwd).filter((d) => this.config.isEnabled(d, toggles));
    await this.warm(defs, waitMs);
    const entries: Array<{ serverLabel: string; serverId: string; serverName: string; device: string; tool: McpToolInfo }> = [];
    for (const def of defs) {
      const conn = this.connections.get(def.id);
      if (conn?.status !== "ready") continue;
      for (const tool of conn.tools) {
        entries.push({ serverLabel: def.name, serverId: def.id, serverName: def.name, device: this.device.id, tool });
      }
    }
    for (const s of this.remoteServers()) {
      if (!s.enabled || s.status !== "ready") continue;
      for (const tool of s.tools) {
        entries.push({
          serverLabel: `${s.name}_${s.device.name}`,
          serverId: s.id,
          serverName: s.name,
          device: s.device.id,
          tool,
        });
      }
    }
    const used = new Set<string>(["bash"]);
    return entries.map((e) => {
      const name = exposedToolName(e.serverLabel, e.tool.name, used);
      return {
        name,
        serverId: e.serverId,
        serverName: e.serverName,
        device: e.device,
        tool: e.tool.name,
        ...(e.tool.description ? { description: e.tool.description } : {}),
        inputSchema: e.tool.inputSchema ?? { type: "object", properties: {} },
      };
    });
  }

  /** Find an agent-facing tool by name (with or without the `mcp__` prefix). */
  async findAgentTool(cwd: string | undefined, name: string): Promise<ExposedMcpTool | undefined> {
    const wanted = name.startsWith(MCP_TOOL_PREFIX) ? name : `${MCP_TOOL_PREFIX}${name}`;
    const tools = await this.agentTools(cwd);
    return tools.find((t) => t.name === wanted) ?? tools.find((t) => t.name.toLowerCase() === wanted.toLowerCase());
  }

  /** Run an agent-facing tool wherever its server lives. */
  async callAgentTool(cwd: string | undefined, name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const tool = await this.findAgentTool(cwd, name);
    if (!tool) throw new Error(`Unknown MCP tool: ${name}. \`tc mcp list <server>\` shows a server's tools.`);
    if (tool.device === this.device.id) return this.callLocal(tool.serverId, tool.tool, args, cwd);
    return this.peers.callRemote(tool.device, tool.serverId, tool.tool, args);
  }

  /** The servers whose tools agents get (enabled, connected, with tools), here first and then linked devices'. */
  async agentServers(cwd?: string, waitMs = 8_000): Promise<AgentMcpServer[]> {
    const tools = await this.agentTools(cwd, waitMs);
    const remote = this.remoteServers();
    const out = new Map<string, AgentMcpServer>();
    for (const t of tools) {
      const key = `${t.device}\0${t.serverId}`;
      const known = out.get(key);
      if (known) {
        known.toolCount++;
        continue;
      }
      const local = t.device === this.device.id;
      const peer = local ? undefined : remote.find((s) => s.device.id === t.device && s.id === t.serverId);
      const description = local ? this.connections.get(t.serverId)?.description : peer?.description;
      out.set(key, {
        id: t.serverId,
        name: t.serverName,
        device: t.device,
        ...(local ? {} : { remoteDevice: peer?.device.name ?? t.device }),
        ...(description ? { description } : {}),
        toolCount: 1,
      });
    }
    return [...out.values()];
  }

  /**
   * For teacode's own model loop (vendor agents get the tools through MCP):
   * the servers `tc mcp` reaches, one line each, no tool names (a model
   * should look a server's tools up only when the task calls for it).
   * Null when there are none.
   */
  async indexNote(cwd?: string, waitMs = 5_000): Promise<string | null> {
    return formatMcpIndexNote(await this.agentServers(cwd, waitMs));
  }

  /** Close every connection and stop every server process. */
  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.changeTimer) clearTimeout(this.changeTimer);
    this.changeTimer = null;
    const conns = [...this.connections.values()];
    this.connections.clear();
    await Promise.allSettled(conns.map((c) => c.close()));
  }

  /** Synchronous last resort for process exit. */
  killAll(): void {
    for (const c of this.connections.values()) c.killNow();
    this.connections.clear();
  }
}

function sanitizeSegment(text: string): string {
  const s = text.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "x";
}

/**
 * `mcp__<server>__<tool>` with only `[A-Za-z0-9_-]`, at most
 * MAX_EXPOSED_TOOL_NAME long (long names keep a hash of the original), and
 * unique among `used` (which it adds to).
 */
export function exposedToolName(server: string, tool: string, used: Set<string>): string {
  const s = sanitizeSegment(server);
  const t = sanitizeSegment(tool);
  let name = `${MCP_TOOL_PREFIX}${s}__${t}`;
  if (name.length > MAX_EXPOSED_TOOL_NAME) {
    const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 6);
    const sCut = s.slice(0, 20);
    const room = MAX_EXPOSED_TOOL_NAME - MCP_TOOL_PREFIX.length - sCut.length - 2 - hash.length - 1;
    name = `${MCP_TOOL_PREFIX}${sCut}__${t.slice(0, Math.max(1, room))}_${hash}`;
  }
  let unique = name;
  for (let n = 2; used.has(unique.toLowerCase()); n++) {
    const suffix = `_${n}`;
    unique = `${name.slice(0, MAX_EXPOSED_TOOL_NAME - suffix.length)}${suffix}`;
  }
  used.add(unique.toLowerCase());
  return unique;
}
