// Device pills (`@device:"<deviceId>"`, shown as `@coi-sim`): the @ picker's
// Devices section, pill labels and the facts a device pill's menu needs.
// The desktop twin is crates/teacode-ui/src/app/device_pills.rs.
// A device mention never picks who answers; the daemon tells the agent about
// the device the first time it is named in a context window.

import { deviceLabel, formatDeviceHandle } from "@teacode/protocol/mentions";
import { formatRelativeTime } from "./format.ts";
import type { DaemonIdentity, PeerInfo } from "./protocol.ts";

/** One device as the picker offers it. */
export interface DeviceHit {
  id: string;
  name: string;
  hostName?: string;
  os?: string;
  online: boolean;
  thisDevice: boolean;
  /** "This device", "Linked · 42 ms", "Offline · 3h ago", "Tailnet · SSH". */
  detail: string;
}

/** This device as pills need it (from the daemon's identity). */
export interface ThisDevice {
  id: string;
  name: string;
  os?: string;
}

export function thisDeviceOf(identity: DaemonIdentity | null, fallbackName: string): ThisDevice | null {
  return identity?.deviceId ? { id: identity.deviceId, name: identity.deviceName || fallbackName, os: identity.os } : null;
}

/** Whether a peer answers now: linked ones by their link, the rest by Tailscale. */
export function peerOnline(p: PeerInfo): boolean {
  if (p.state === "linked") return true;
  if (p.state === "offline") return false;
  return p.tailscale?.online ?? false;
}

/** How to reach a peer's shell: its ssh alias, else the ssh host, else its tailnet name. */
export function sshCommand(p: Pick<PeerInfo, "ssh" | "tailscale">): string | null {
  const host = p.ssh?.alias || p.ssh?.host || p.tailscale?.dnsName;
  return host ? `ssh ${host}` : null;
}

export function peerDetail(p: PeerInfo, now = Date.now()): string {
  switch (p.state) {
    case "linked":
      return p.rttMs != null ? `Linked · ${Math.round(p.rttMs)} ms` : "Linked";
    case "offline": {
      const seen = p.lastSeen ? formatRelativeTime(p.lastSeen, now) : "";
      return seen ? `Offline · ${seen}` : "Offline";
    }
    case "linkable":
      return "Tailnet · teacode";
    case "incompatible":
      return "Tailnet · update needed";
    case "installable":
      return "Tailnet · SSH";
    default:
      return "Tailnet";
  }
}

const rank = (p: PeerInfo) => (p.state === "linked" ? 0 : p.state === "offline" ? 1 : 2);

/** The picker's Devices: this device, linked peers, then other tailnet devices, filtered by name or host name. */
export function deviceHits(self: ThisDevice | null, peers: readonly PeerInfo[], query: string, now = Date.now()): DeviceHit[] {
  const q = query.trim().toLowerCase();
  const out: DeviceHit[] = [];
  if (self) out.push({ id: self.id, name: self.name, os: self.os, online: true, thisDevice: true, detail: "This device" });
  const others = peers.filter((p) => p.deviceId !== self?.id).sort((a, b) => rank(a) - rank(b));
  for (const p of others) {
    out.push({
      id: p.deviceId,
      name: p.name,
      ...(p.hostName ? { hostName: p.hostName } : {}),
      ...(p.os ? { os: p.os } : {}),
      online: peerOnline(p),
      thisDevice: false,
      detail: peerDetail(p, now),
    });
  }
  return q ? out.filter((h) => h.name.toLowerCase().includes(q) || (h.hostName?.toLowerCase().includes(q) ?? false)) : out;
}

/** Pill labels for device handles: this device and every peer by name, else the id. */
export function deviceLookup(self: ThisDevice | null, peers: readonly PeerInfo[]): (deviceId: string) => string {
  const named = [...(self ? [{ deviceId: self.id, name: self.name }] : []), ...peers.map((p) => ({ deviceId: p.deviceId, name: p.name }))];
  return (id) => deviceLabel(named, id);
}

/** The handle and label a Devices row inserts. */
export function devicePill(hit: Pick<DeviceHit, "id" | "name">): { handle: string; label: string } {
  return { handle: formatDeviceHandle(hit.id), label: hit.name };
}

/** A device pill's tooltip: `coi-sim · Linked · 42 ms`. */
export function deviceTip(self: ThisDevice | null, peers: readonly PeerInfo[], deviceId: string, now = Date.now()): string {
  if (self?.id === deviceId) return `${self.name} · This device`;
  const p = peers.find((x) => x.deviceId === deviceId);
  return p ? `${p.name} · ${peerDetail(p, now)}` : "Unknown device";
}

/** What a device pill's menu offers: its name, and the ssh command when there is one (never for this device). */
export function deviceMenuFacts(
  self: ThisDevice | null,
  peers: readonly PeerInfo[],
  deviceId: string,
): { deviceId: string; name: string; ssh: string | null } {
  if (self?.id === deviceId) return { deviceId, name: self.name, ssh: null };
  const p = peers.find((x) => x.deviceId === deviceId);
  return { deviceId, name: p?.name ?? deviceId, ssh: p ? sshCommand(p) : null };
}
