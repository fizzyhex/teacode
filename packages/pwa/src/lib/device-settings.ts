// The Devices sheet's settings, for this device or a linked one: the mesh
// visual's layout (the device being configured in the centre) and the small
// rules the rows follow. Kept free of the DOM so tests can check them.

import type { DaemonSettingsInfo, PeerInfo } from "./protocol.ts";

export interface MeshSelf {
  id: string;
  name: string;
  os?: string;
}

export interface MeshNode {
  id: string;
  name: string;
  os?: string;
  /** This device (the one the app talks to). */
  self: boolean;
  /** The device being configured: drawn in the centre. */
  centre: boolean;
  /** Its settings can be opened from here: this device, or a linked one that is online. */
  selectable: boolean;
  /** Position as a fraction of the visual's width and height. */
  x: number;
  y: number;
  peer?: PeerInfo;
}

export interface MeshEdge {
  from: string;
  to: string;
  peer: PeerInfo;
}

/** Orbit radii as fractions of the visual (420 x 152 in the PWA, 464 x 144 on desktop). */
const RX = 0.352;
const RY = 0.342;
const MAX_ORBIT = 6;

/** A linked device that answers: the only kind whose settings can be read and changed from here. */
export function canConfigure(peer: PeerInfo): boolean {
  return peer.state === "linked";
}

/**
 * The Devices sheet opened from a device's pill (owner, 2026-12-18): that
 * device goes in the centre of the mesh, and when it's a linked device that's
 * online its settings show below, over the mesh. This device, or none: the
 * sheet as usual. A device not (yet) in the list is centred once it is.
 */
export function pillTarget(peers: readonly PeerInfo[], deviceId: string | null, selfId: string | null): { centre: string | null; configure: boolean } {
  if (!deviceId || deviceId === selfId) return { centre: null, configure: false };
  const peer = peers.find((p) => p.deviceId === deviceId);
  if (!peer) return { centre: null, configure: false };
  return { centre: peer.deviceId, configure: canConfigure(peer) };
}

/**
 * The mesh visual with `selected` (a peer's deviceId; null: this device) in the
 * centre and every other device on the orbit, in a stable order so a node
 * slides from slot to slot when the centre changes. Lines are the links this
 * device has, so they move with it.
 */
export function meshLayout(
  self: MeshSelf,
  peers: PeerInfo[],
  selected: string | null,
): { nodes: MeshNode[]; edges: MeshEdge[] } {
  const shownPeers = peers.slice(0, MAX_ORBIT);
  const picked = selected ? peers.find((p) => p.deviceId === selected) : undefined;
  if (picked && !shownPeers.includes(picked)) shownPeers[shownPeers.length - 1] = picked;
  const centreId = picked ? picked.deviceId : self.id;

  const all: Omit<MeshNode, "x" | "y" | "centre">[] = [
    { id: self.id, name: self.name, os: self.os, self: true, selectable: true },
    ...shownPeers.map((p) => ({ id: p.deviceId, name: p.name, os: p.os, self: false, selectable: canConfigure(p), peer: p })),
  ];
  const orbit = all.filter((n) => n.id !== centreId);
  const count = orbit.length;
  const nodes: MeshNode[] = all.map((n) => {
    if (n.id === centreId) return { ...n, centre: true, x: 0.5, y: 0.5 };
    const i = orbit.indexOf(n);
    const angle = -Math.PI / 2 + (i / Math.max(count, 1)) * Math.PI * 2 + (count === 2 ? 0.45 : 0.25);
    return { ...n, centre: false, x: 0.5 + RX * Math.cos(angle), y: 0.5 + RY * Math.sin(angle) };
  });
  // Linked devices (online or not) have a line to this device; the rest of the tailnet floats.
  const edges = shownPeers
    .filter((p) => p.state === "linked" || p.state === "offline")
    .map((p) => ({ from: self.id, to: p.deviceId, peer: p }));
  return { nodes, edges };
}

/** Web search's SearXNG details matter for these backends only. */
export function usesSearxng(backend: string | undefined): boolean {
  const b = backend ?? "auto";
  return b === "auto" || b === "searxng";
}

export const WEB_SEARCH_BACKENDS: ReadonlyArray<{ value: "auto" | "searxng" | "donsetch" | "none"; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "searxng", label: "SearXNG" },
  { value: "donsetch", label: "donsetch" },
  { value: "none", label: "Off" },
];

/** A short line under Web search, for the backend chosen. */
export function webSearchLine(backend: string | undefined): string {
  switch (backend ?? "auto") {
    case "searxng":
      return "Agents search through SearXNG.";
    case "donsetch":
      return "Agents search with donsetch.";
    case "none":
      return "Agents can't search the web.";
    default:
      return "SearXNG when it's set up, else donsetch.";
  }
}

export const MAGIC_LICENCES: ReadonlyArray<{ value: "any" | "commercial" | "cc0"; label: string }> = [
  { value: "any", label: "Any open licence" },
  { value: "commercial", label: "Commercial use OK" },
  { value: "cc0", label: "No credit needed" },
];

/** Where the SearXNG a device uses comes from: its own URL, or a linked device's shared one. */
export function searxngSources(
  configuring: { id: string; name: string; self: boolean },
  self: MeshSelf,
  peers: PeerInfo[],
  current: string | undefined,
): { value: string; label: string }[] {
  const out: { value: string; label: string }[] = [
    { value: "", label: configuring.self ? "This device's URL" : `${configuring.name}'s own URL` },
  ];
  if (configuring.self) {
    for (const p of peers) if (p.state === "linked") out.push({ value: p.deviceId, label: `${p.name}'s SearXNG` });
  } else {
    // Over the mesh, the one link known for sure is the one to this device.
    out.push({ value: self.id, label: `${self.name}'s SearXNG` });
  }
  if (current && !out.some((o) => o.value === current)) {
    const name = current === self.id ? self.name : (peers.find((p) => p.deviceId === current)?.name ?? current);
    out.push({ value: current, label: `${name}'s SearXNG` });
  }
  return out;
}

/** The Openverse key's state, in a line. */
export function magicKeyLine(magic: DaemonSettingsInfo["magicImages"]): string {
  if (!magic?.hasKey) return "No key: 10 searches a day.";
  return magic.verified ? "Openverse key active." : "Key waiting for its email confirmation: 10 searches a day until then.";
}

/** What a linked device's own settings keep to itself, said where it applies. */
export function onlyOnDevice(name: string): string {
  return `Change on ${name} itself.`;
}
