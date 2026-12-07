import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonCapability, SessionSummary } from "@teacode/protocol";
import { writePrivateFileAtomic } from "../auth/tokens.ts";

/** A linked teacode daemon, as `<TEACODE_HOME>/peers.json` keeps it. */
export interface StoredPeer {
  /** The peer daemon's device id (its /health identity). */
  deviceId: string;
  name: string;
  os?: string;
  version?: string;
  protocol?: number;
  capabilities?: DaemonCapability[];
  /** HTTPS base URL it is served at on the tailnet. Absent: it links to us, we can't reach it. */
  url?: string;
  /** Owner-device token it minted for us (sign in with ClientKind "daemon"). Secret. */
  token?: string;
  /** Its MagicDNS name, to match it with discovery. */
  dnsName?: string;
  /** The ssh alias it was installed through ("coi-sim"): what it's called here. */
  sshAlias?: string;
  /** Tailscale login it linked from (from the Tailscale-User-Login header), if known. */
  tsUser?: string;
  /** The device record *we* made for it in AccessStore (revocable in /devices). */
  accessDeviceId?: string;
  linkedAt: string;
  /** ISO time it was last reachable. */
  lastSeen?: string;
  /** Its sessions the last time it answered (shown, marked offline, while it's down). */
  sessions?: SessionSummary[];
}

interface PeersFile {
  peers: StoredPeer[];
}

export function peersPath(home: string): string {
  return join(home, "peers.json");
}

/**
 * Linked peers in `<TEACODE_HOME>/peers.json`, written atomically with mode
 * 0600: it holds the tokens this daemon signs in to its peers with.
 */
export class PeerStore {
  private data: PeersFile;

  constructor(readonly home: string) {
    this.data = this.load();
  }

  private load(): PeersFile {
    try {
      const raw = JSON.parse(readFileSync(peersPath(this.home), "utf8")) as Partial<PeersFile>;
      const peers = Array.isArray(raw.peers)
        ? raw.peers.filter((p): p is StoredPeer => Boolean(p && typeof p.deviceId === "string" && p.deviceId))
        : [];
      return { peers };
    } catch {
      return { peers: [] };
    }
  }

  private save(): void {
    writePrivateFileAtomic(peersPath(this.home), `${JSON.stringify(this.data, null, 2)}\n`);
  }

  list(): StoredPeer[] {
    return [...this.data.peers];
  }

  get(deviceId: string): StoredPeer | undefined {
    return this.data.peers.find((p) => p.deviceId === deviceId);
  }

  byAccessDevice(accessDeviceId: string): StoredPeer | undefined {
    return this.data.peers.find((p) => p.accessDeviceId === accessDeviceId);
  }

  /** Add or replace the record for `peer.deviceId`. */
  upsert(peer: StoredPeer): StoredPeer {
    const i = this.data.peers.findIndex((p) => p.deviceId === peer.deviceId);
    if (i >= 0) this.data.peers[i] = peer;
    else this.data.peers.push(peer);
    this.save();
    return peer;
  }

  /** Change some fields; saves only when something changed. */
  update(deviceId: string, patch: Partial<Omit<StoredPeer, "deviceId">>): StoredPeer | undefined {
    const peer = this.get(deviceId);
    if (!peer) return undefined;
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      const key = k as keyof StoredPeer;
      if (JSON.stringify(peer[key]) === JSON.stringify(v)) continue;
      (peer as unknown as Record<string, unknown>)[key] = v;
      changed = true;
    }
    if (changed) this.save();
    return peer;
  }

  remove(deviceId: string): StoredPeer | undefined {
    const peer = this.get(deviceId);
    if (!peer) return undefined;
    this.data.peers = this.data.peers.filter((p) => p.deviceId !== deviceId);
    this.save();
    return peer;
  }
}
