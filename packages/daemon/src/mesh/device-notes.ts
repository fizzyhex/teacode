/**
 * What the agent is told about a device the user `@`-names
 * (`@device:"<deviceId>"`, see packages/protocol/src/mentions.ts): the first
 * time it is named in a context window, one short note goes with that
 * message. Which device it is, whether it is up, and how to act on it (ssh,
 * its models, its MCP servers) from where the agent runs.
 *
 * Pure: the engine passes in what the mesh knows (see DeviceDirectory).
 */
import type { PeerInfo } from "@teacode/protocol";
import { REMOTE_PROVIDER_PREFIX } from "./remote-models.ts";

/** The device the agent's shell runs on. */
export interface SelfDevice {
  deviceId: string;
  name: string;
  /** `process.platform`. */
  os: string;
  /** `os.release()`, to tell Windows 11 from 10. */
  osRelease?: string;
  /** The OS host name, when it differs from `name`. */
  hostName?: string;
  /** MagicDNS name, when Tailscale runs here. */
  tailnetName?: string;
}

/** What the engine knows about devices, as of now. */
export interface DeviceDirectory {
  self(): SelfDevice;
  /** Linked peers and the tailnet devices discovery found (`peers.list`). */
  peers(): PeerInfo[];
  /** A linked device's models as listed here (remote rows). */
  modelCount(deviceId: string): number;
  /** Names of a linked device's MCP servers reachable here. */
  mcpServers(deviceId: string): string[];
}

/** "Windows 11", "macOS", "Linux": from `process.platform` or Tailscale's OS names. */
export function osName(os: string | undefined, release?: string): string | undefined {
  const o = (os ?? "").trim().toLowerCase();
  if (!o) return undefined;
  if (o === "win32" || o === "windows") {
    const m = /^10\.0\.(\d+)/.exec(release ?? "");
    if (m) return Number(m[1]) >= 22000 ? "Windows 11" : "Windows 10";
    return "Windows";
  }
  if (o === "darwin" || o === "macos") return "macOS";
  if (o === "linux") return "Linux";
  if (o === "ios") return "iOS";
  if (o === "android") return "Android";
  if (o === "freebsd") return "FreeBSD";
  return os;
}

function isWindows(os: string | undefined): boolean {
  const o = (os ?? "").toLowerCase();
  return o === "win32" || o === "windows";
}

/** "just now", "5 minutes ago", "3 hours ago", "2 days ago"; null without a time. */
export function relativeTime(iso: string | undefined, now: number): string | null {
  const t = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(t)) return null;
  const s = Math.max(0, Math.round((now - t) / 1000));
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"} ago`;
  if (s < 60) return "just now";
  if (s < 3600) return unit(Math.round(s / 60), "minute");
  if (s < 86_400) return unit(Math.round(s / 3600), "hour");
  return unit(Math.round(s / 86_400), "day");
}

/**
 * How to ssh in: the user's `~/.ssh/config` alias when one matched, else the
 * host discovery found, else the tailnet name. `known`: discovery saw an ssh
 * alias or an open port 22 (otherwise it's only a guess).
 */
export function sshCommand(peer: Pick<PeerInfo, "ssh" | "tailscale">): { command: string; known: boolean } | null {
  if (peer.ssh?.alias) return { command: `ssh ${peer.ssh.alias}`, known: true };
  if (peer.ssh?.host) return { command: `ssh ${peer.ssh.host}`, known: true };
  if (peer.tailscale?.dnsName) return { command: `ssh ${peer.tailscale.dnsName}`, known: false };
  return null;
}

function sshLine(peer: PeerInfo, lead: string): string | null {
  const ssh = sshCommand(peer);
  if (!ssh) return null;
  const shell = isWindows(peer.os) ? " (a Windows shell is usually cmd: chain commands with `&`)" : "";
  const guess = ssh.known ? "" : ", if it runs an ssh server";
  return `- ${lead}: \`${ssh.command}\`${guess}${shell}.`;
}

function where(peer: PeerInfo): string {
  const bits: string[] = [];
  if (peer.tailscale?.dnsName) bits.push(`tailnet ${peer.tailscale.dnsName}`);
  if (peer.rttMs !== undefined) bits.push(`${Math.round(peer.rttMs)} ms`);
  return bits.length > 0 ? ` (${bits.join(", ")})` : "";
}

function online(peer: PeerInfo): boolean {
  if (peer.state === "linked") return true;
  if (peer.state === "offline") return false;
  return peer.tailscale?.online ?? false;
}

function describe(os: string | undefined, isOnline: boolean): string {
  return [osName(os), isOnline ? "online" : "offline"].filter(Boolean).join(", ");
}

/** The note's lines for one device (`label` is its pill label, without the `@`). */
export function deviceNoteLines(
  dir: Pick<DeviceDirectory, "modelCount" | "mcpServers"> & { self: SelfDevice; peers: readonly PeerInfo[] },
  deviceId: string,
  label: string,
  now: number,
): string[] {
  const at = `@${label}`;
  const self = dir.self;
  if (deviceId === self.deviceId) {
    const os = osName(self.os, self.osRelease);
    const extra = [
      self.hostName && self.hostName.toLowerCase() !== self.name.toLowerCase() ? `host ${self.hostName}` : "",
      self.tailnetName ? `tailnet ${self.tailnetName}` : "",
    ].filter(Boolean);
    return [`${at} is this machine (${os ? `${os}, ` : ""}where your shell runs)${extra.length ? `: ${extra.join(", ")}` : ""}.`];
  }

  const peer = dir.peers.find((p) => p.deviceId === deviceId);
  if (!peer) {
    return [`${at}: unknown device (not this machine, a linked device or a tailnet device teacode knows).`];
  }

  const isOnline = online(peer);
  if (!isOnline) {
    const seen = relativeTime(peer.lastSeen, now);
    const lines = [
      `${at} is offline${seen ? ` (last seen ${seen})` : ""}${peer.teacode && peer.state === "offline" ? ": its models and MCP servers are unavailable until it is back" : ""}.`,
    ];
    const ssh = sshLine(peer, peer.teacode ? "It may still answer over ssh with teacode down" : "Over ssh, once it is up");
    if (ssh) lines.push(ssh);
    lines.push(`- If you need it, ask the user to wake it${peer.teacode ? " or start teacode there" : ""}.`);
    return lines;
  }

  if (peer.state === "linked") {
    const lines = [`${at} is a linked teacode device: ${describe(peer.os, true)}${where(peer)}.`];
    const ssh = sshLine(peer, "Shell");
    if (ssh) lines.push(ssh);
    const models = dir.modelCount(deviceId);
    if (models > 0) {
      lines.push(
        `- Its ${models === 1 ? "model runs" : `${models} models run`} here too: \`tc delegate --model ${REMOTE_PROVIDER_PREFIX}${deviceId}:<provider>/<model> "<prompt>"\`.`,
      );
    }
    const mcp = dir.mcpServers(deviceId);
    if (mcp.length > 0) {
      const names = mcp.length <= 4 ? `: ${mcp.join(", ")}` : ` (${mcp.length})`;
      lines.push(`- Its MCP servers are in \`tc mcp list\`${names}.`);
    }
    return lines;
  }

  if (peer.state === "linkable" || peer.state === "incompatible") {
    const version = peer.teacode?.version && peer.teacode.version !== "unknown" ? ` ${peer.teacode.version}` : "";
    const lines = [
      peer.state === "linkable"
        ? `${at} runs teacode${version} but isn't linked: ${describe(peer.os, true)}${where(peer)}.`
        : `${at} runs a teacode${version} too old or new to link: ${describe(peer.os, true)}${where(peer)}.`,
    ];
    const ssh = sshLine(peer, "Shell");
    if (ssh) lines.push(ssh);
    lines.push(
      peer.state === "linkable"
        ? "- The user can link it from Devices, to use its models and MCP servers here."
        : "- The user can update it from Devices.",
    );
    return lines;
  }

  // installable: on the tailnet, no teacode.
  const lines = [`${at} is a tailnet device without teacode: ${describe(peer.os, true)}${where(peer)}.`];
  const ssh = sshLine(peer, "Shell");
  if (ssh) lines.push(ssh);
  lines.push("- teacode isn't installed there; the user can install it from Devices.");
  return lines;
}

/** One note body for the devices a message names first in this context window; null for none. */
export function deviceNoteBody(
  dir: DeviceDirectory,
  devices: readonly { deviceId: string; label: string }[],
  now: number,
): string | null {
  if (devices.length === 0) return null;
  const snapshot = { self: dir.self(), peers: dir.peers(), modelCount: dir.modelCount, mcpServers: dir.mcpServers };
  return devices.map((d) => deviceNoteLines(snapshot, d.deviceId, d.label, now).join("\n")).join("\n");
}
