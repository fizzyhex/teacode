/**
 * teacode Mesh discovery: which devices on the user's tailnet run teacode,
 * and which could get it over SSH.
 *
 *  - `tailscale status --json` gives the tailnet: Self, the User map and the
 *    Peer map (DNSName, HostName, OS, Online, UserID, TailscaleIPs).
 *  - Every online peer gets a short `GET https://<dns>[:port]/health` on the
 *    ports `/ts-serve` uses; a teacode answer is its identity.
 *  - Peers without teacode get a quick TCP:22 probe and are matched to
 *    `~/.ssh/config` Host aliases by HostName or IP; a match with port 22 open
 *    is "installable".
 */
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { HealthResponseSchema, type DaemonIdentity, type PeerSsh } from "@teacode/protocol";
import { SERVE_PORTS } from "../remote/remote-manager.ts";

/** One node of the tailnet as `tailscale status --json` describes it. */
export interface TailnetNode {
  /** Stable node id (`ID`), e.g. "nAbC123CNTRL". */
  nodeId: string;
  hostName: string;
  /** MagicDNS name without the trailing dot. */
  dnsName: string;
  os?: string;
  online: boolean;
  userId?: string;
  /** Login of the node's owner (User[UserID].LoginName). */
  user?: string;
  ips: string[];
}

export interface Tailnet {
  running: boolean;
  self: TailnetNode | null;
  peers: TailnetNode[];
}

interface RawNode {
  ID?: string | number;
  HostName?: string;
  DNSName?: string;
  OS?: string;
  Online?: boolean;
  UserID?: string | number;
  TailscaleIPs?: string[] | null;
}

interface RawStatus {
  BackendState?: string;
  Self?: RawNode | null;
  Peer?: Record<string, RawNode> | null;
  User?: Record<string, { ID?: number | string; LoginName?: string }> | null;
}

/**
 * The tailnet part of `tailscale status --json`: Self (with its owner's login),
 * and every Peer with its owner's login. Unparseable output is an empty tailnet.
 */
export function parseTailnet(raw: string): Tailnet {
  let json: RawStatus;
  try {
    json = JSON.parse(raw) as RawStatus;
  } catch {
    return { running: false, self: null, peers: [] };
  }
  const users = json.User ?? {};
  const loginOf = (id: string | number | undefined): string | undefined =>
    id === undefined ? undefined : users[String(id)]?.LoginName || undefined;
  const node = (n: RawNode, selfNode: boolean): TailnetNode => ({
    nodeId: String(n.ID ?? ""),
    hostName: n.HostName ?? "",
    dnsName: (n.DNSName ?? "").replace(/\.$/, ""),
    os: n.OS || undefined,
    // Self has no Online field; it is online by definition while running.
    online: selfNode ? true : Boolean(n.Online),
    userId: n.UserID === undefined ? undefined : String(n.UserID),
    user: loginOf(n.UserID),
    ips: Array.isArray(n.TailscaleIPs) ? n.TailscaleIPs : [],
  });
  return {
    running: json.BackendState === "Running",
    self: json.Self ? node(json.Self, true) : null,
    peers: Object.values(json.Peer ?? {})
      .map((p) => node(p, false))
      .filter((p) => p.dnsName || p.hostName),
  };
}

// ---------------------------------------------------------------------------
// ~/.ssh/config
// ---------------------------------------------------------------------------

export interface SshHostAlias {
  alias: string;
  /** HostName, when the block sets one. */
  hostName?: string;
}

/** `Host` aliases (no wildcard patterns) and their `HostName`, from an ssh_config text. */
export function parseSshConfig(text: string): SshHostAlias[] {
  const out: SshHostAlias[] = [];
  let current: SshHostAlias[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\S+?)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (key === "host") {
      current = value
        .split(/\s+/)
        .map((v) => v.replace(/^"|"$/g, ""))
        .filter((v) => v && !/[*?!]/.test(v))
        .map((alias) => ({ alias }));
      out.push(...current);
    } else if (key === "match") {
      current = [];
    } else if (key === "hostname") {
      for (const h of current) h.hostName ??= value.replace(/^"|"$/g, "");
    }
  }
  return out;
}

/** The ssh alias that names `node`: by HostName (DNS name, short name or IP), or by the alias itself. */
export function matchSshAlias(node: TailnetNode, aliases: readonly SshHostAlias[]): SshHostAlias | undefined {
  const names = new Set(
    [node.dnsName, node.dnsName.split(".")[0], node.hostName, ...node.ips]
      .filter((v): v is string => Boolean(v))
      .map((v) => v.toLowerCase()),
  );
  return (
    aliases.find((a) => a.hostName && names.has(a.hostName.toLowerCase())) ??
    aliases.find((a) => !a.hostName && names.has(a.alias.toLowerCase()))
  );
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

export interface DiscoveryProbes {
  /** `GET <baseUrl>/health`; null when nothing (or no teacode) answers in time. */
  health(baseUrl: string, timeoutMs: number): Promise<DaemonIdentity | null>;
  /** Whether a TCP port accepts a connection in time. */
  tcp(host: string, port: number, timeoutMs: number): Promise<boolean>;
  /** The text of ~/.ssh/config, or null. */
  sshConfig(): string | null;
}

async function probeHealth(baseUrl: string, timeoutMs: number): Promise<DaemonIdentity | null> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
    if (!res.ok) return null;
    const parsed = HealthResponseSchema.safeParse(await res.json());
    if (!parsed.success) return null;
    const h = parsed.data;
    if (!h.teacode || !h.deviceId || !h.version || !h.protocol) {
      // An older teacode: no identity block. Reported as incompatible by the caller.
      return {
        teacode: true,
        version: h.version ?? "unknown",
        protocol: h.protocol ?? 1,
        deviceId: "",
        deviceName: h.deviceName ?? "",
        os: h.os ?? "",
        capabilities: [],
      };
    }
    return {
      teacode: true,
      version: h.version,
      protocol: h.protocol,
      deviceId: h.deviceId,
      deviceName: h.deviceName ?? "",
      os: h.os ?? "",
      arch: h.arch,
      capabilities: h.capabilities ?? [],
    };
  } catch {
    return null;
  }
}

function probeTcp(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export const defaultProbes: DiscoveryProbes = {
  health: probeHealth,
  tcp: probeTcp,
  sshConfig() {
    try {
      return readFileSync(join(homedir(), ".ssh", "config"), "utf8");
    } catch {
      return null;
    }
  },
};

/** The URLs a peer's teacode may be served at, in the order `/ts-serve` picks ports. */
export function servedUrls(dnsName: string): string[] {
  return SERVE_PORTS.map((p) => (p === 443 ? `https://${dnsName}` : `https://${dnsName}:${p}`));
}

/** What discovery learned about one tailnet peer. */
export interface DiscoveredPeer {
  node: TailnetNode;
  /** The teacode answering on it, if any (deviceId "" for a pre-Mesh teacode). */
  identity: DaemonIdentity | null;
  /** Where that teacode is served. */
  url?: string;
  ssh: PeerSsh | null;
  /** Owned by the same Tailscale user as this node. */
  sameUser: boolean;
}

export interface DiscoverOptions {
  healthTimeoutMs?: number;
  tcpTimeoutMs?: number;
}

/** Probe every online peer of `tailnet`. Offline peers are returned unprobed. */
export async function discoverPeers(
  tailnet: Tailnet,
  probes: DiscoveryProbes,
  opts: DiscoverOptions = {},
): Promise<DiscoveredPeer[]> {
  const healthTimeout = opts.healthTimeoutMs ?? 1_500;
  const tcpTimeout = opts.tcpTimeoutMs ?? 800;
  const aliases = parseSshConfig(probes.sshConfig() ?? "");
  const selfUser = tailnet.self?.userId;
  return Promise.all(
    tailnet.peers.map(async (node): Promise<DiscoveredPeer> => {
      const sameUser = Boolean(selfUser && node.userId && node.userId === selfUser);
      const alias = matchSshAlias(node, aliases);
      if (!node.online || !node.dnsName) {
        return {
          node,
          identity: null,
          ssh: alias ? { alias: alias.alias, host: alias.alias, installable: false } : null,
          sameUser,
        };
      }
      // Every port /ts-serve may use, at once; the first in port order that answers wins.
      const urls = servedUrls(node.dnsName);
      const answers = await Promise.all(urls.map((u) => probes.health(u, healthTimeout)));
      const hit = answers.findIndex((a) => a !== null);
      if (hit >= 0) {
        return { node, identity: answers[hit]!, url: urls[hit], ssh: alias ? { alias: alias.alias, host: alias.alias, installable: true } : null, sameUser };
      }
      const host = node.ips.find((ip) => !ip.includes(":")) ?? node.ips[0] ?? node.dnsName;
      const open = await probes.tcp(host, 22, tcpTimeout);
      const ssh: PeerSsh | null = alias
        ? { alias: alias.alias, host: alias.alias, installable: open }
        : open
          ? { host: node.dnsName, installable: false }
          : null;
      return { node, identity: null, ssh, sameUser };
    }),
  );
}
