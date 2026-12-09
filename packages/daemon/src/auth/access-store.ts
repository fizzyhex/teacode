import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AccessLevel, ClientKind } from "@teacode/protocol";
import {
  hashToken,
  newId,
  newToken,
  tokenMatchesHash,
  tokensEqual,
  writePrivateFileAtomic,
} from "./tokens.ts";

export interface StoredDevice {
  id: string;
  name: string;
  kind: ClientKind;
  tokenHash: string;
  createdAt: string;
  lastSeenAt?: string;
  /** For a linked teacode daemon (kind "daemon"): its device id, so a re-link replaces this record. */
  peerDeviceId?: string;
  /**
   * More tokens for this same device: an installed app that opened itself in
   * the browser (auth.handoff.browser) left the browser one, and keeps its own.
   * Newest last, at most MAX_EXTRA_DEVICE_TOKENS; a rotation drops them all.
   */
  extraTokenHashes?: string[];
}

/** The browser tabs one device's installed app may have signed in alongside it. */
export const MAX_EXTRA_DEVICE_TOKENS = 2;

export interface StoredInvite {
  id: string;
  sessionId: string;
  level: AccessLevel;
  label?: string;
  tokenHash: string;
  createdAt: string;
  expiresAt?: string;
}

interface AuthFile {
  devices: StoredDevice[];
  invites: StoredInvite[];
}

/** Who a presented token belongs to. */
export type TokenMatch =
  | { kind: "owner"; deviceId?: string }
  | { kind: "guest"; invite: StoredInvite }
  | { kind: "agent" };

/**
 * Tokens and grants on disk under TEACODE_HOME:
 *  - `daemon-token`: the owner token in plaintext, for the local desktop and CLI.
 *  - `auth.json`: paired devices and invites, holding only SHA-256 hashes of their tokens.
 * The agent callback token lives in memory only and changes every daemon start.
 */
export class AccessStore {
  readonly ownerTokenPath: string;
  readonly authPath: string;
  readonly agentToken = newToken();
  private ownerToken: string;
  private loaded: AuthFile;
  /** auth.json's mtime when last read or written, to pick up devices minted by another process. */
  private loadedMtime = 0;

  constructor(
    readonly home: string,
    private readonly now: () => number = Date.now,
  ) {
    this.ownerTokenPath = join(home, "daemon-token");
    this.authPath = join(home, "auth.json");
    this.ownerToken = this.loadOrCreateOwnerToken();
    this.loaded = this.loadAuthFile();
  }

  /**
   * The devices and invites, re-read if auth.json changed underneath us, e.g.
   * a device token minted by `teacode-daemon mint-device` while the daemon runs.
   */
  private get data(): AuthFile {
    if (this.authMtime() !== this.loadedMtime) this.loaded = this.loadAuthFile();
    return this.loaded;
  }

  private authMtime(): number {
    try {
      return statSync(this.authPath).mtimeMs;
    } catch {
      return 0;
    }
  }

  private loadOrCreateOwnerToken(): string {
    if (existsSync(this.ownerTokenPath)) {
      const existing = readFileSync(this.ownerTokenPath, "utf8").trim();
      if (existing.length >= 32) {
        try {
          chmodSync(this.ownerTokenPath, 0o600);
        } catch {
          // Best effort on Windows.
        }
        return existing;
      }
    }
    const token = newToken();
    writePrivateFileAtomic(this.ownerTokenPath, `${token}\n`);
    return token;
  }

  private loadAuthFile(): AuthFile {
    this.loadedMtime = this.authMtime();
    try {
      const raw = JSON.parse(readFileSync(this.authPath, "utf8")) as Partial<AuthFile>;
      return {
        devices: Array.isArray(raw.devices) ? raw.devices : [],
        invites: Array.isArray(raw.invites) ? raw.invites : [],
      };
    } catch {
      return { devices: [], invites: [] };
    }
  }

  private save(): void {
    writePrivateFileAtomic(this.authPath, `${JSON.stringify(this.loaded, null, 2)}\n`);
    this.loadedMtime = this.authMtime();
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  /** Identify a token. Checks every candidate in constant time per comparison. */
  match(token: string): TokenMatch | null {
    if (!token) return null;
    if (tokensEqual(token, this.ownerToken)) return { kind: "owner" };
    if (tokensEqual(token, this.agentToken)) return { kind: "agent" };
    for (const device of this.data.devices) {
      if (tokenMatchesHash(token, device.tokenHash)) return { kind: "owner", deviceId: device.id };
      for (const extra of device.extraTokenHashes ?? []) {
        if (tokenMatchesHash(token, extra)) return { kind: "owner", deviceId: device.id };
      }
    }
    for (const invite of this.data.invites) {
      if (tokenMatchesHash(token, invite.tokenHash)) return { kind: "guest", invite };
    }
    return null;
  }

  /** The owner token, for in-process callers (tests, a bundled desktop). Never log it. */
  getOwnerToken(): string {
    return this.ownerToken;
  }

  /** Owner or agent token, for `/api/*` callbacks. */
  isCallbackToken(token: string): boolean {
    if (!token) return false;
    return tokensEqual(token, this.agentToken) || tokensEqual(token, this.ownerToken);
  }

  // --- Devices ---------------------------------------------------------------

  listDevices(): StoredDevice[] {
    return [...this.data.devices];
  }

  getDevice(id: string): StoredDevice | undefined {
    return this.data.devices.find((d) => d.id === id);
  }

  addDevice(name: string, kind: ClientKind, opts?: { peerDeviceId?: string }): { device: StoredDevice; token: string } {
    const token = newToken();
    const device: StoredDevice = {
      id: newId("dev"),
      name,
      kind,
      tokenHash: hashToken(token),
      createdAt: this.nowIso(),
      ...(opts?.peerDeviceId ? { peerDeviceId: opts.peerDeviceId } : {}),
    };
    this.data.devices.push(device);
    this.save();
    return { device, token };
  }

  renameDevice(id: string, name: string): StoredDevice | null {
    const device = this.getDevice(id);
    if (!device) return null;
    device.name = name;
    this.save();
    return device;
  }

  /**
   * Mark `id` as the one record for the linked daemon `peerDeviceId` (named
   * `name`), and return the other daemon records it supersedes: those for the
   * same peer id, and older untagged ones with the same name. The caller
   * removes them (and drops their connections).
   */
  claimPeerDevice(id: string, peerDeviceId: string, name: string): string[] {
    const device = this.getDevice(id);
    if (device) {
      device.peerDeviceId = peerDeviceId;
      device.name = name;
      this.save();
    }
    return this.data.devices
      .filter(
        (d) =>
          d.id !== id &&
          d.kind === "daemon" &&
          (d.peerDeviceId ? d.peerDeviceId === peerDeviceId : d.name === name),
      )
      .map((d) => d.id);
  }

  /**
   * Give a paired device one more token, leaving the ones it has working (an
   * installed app opening itself in the browser). The oldest extra goes past
   * MAX_EXTRA_DEVICE_TOKENS.
   */
  addDeviceToken(id: string): { device: StoredDevice; token: string } | null {
    const device = this.getDevice(id);
    if (!device) return null;
    const token = newToken();
    device.extraTokenHashes = [...(device.extraTokenHashes ?? []), hashToken(token)].slice(-MAX_EXTRA_DEVICE_TOKENS);
    this.save();
    return { device, token };
  }

  /**
   * Replace a paired device's token in-place (used when transferring a browser
   * session to a PWA). Every other token the device had stops working, so the
   * installed app it replaces and the browser tab that handed over sign out.
   */
  rotateDeviceToken(
    id: string,
    opts?: { name?: string; kind?: ClientKind },
  ): { device: StoredDevice; token: string } | null {
    const device = this.getDevice(id);
    if (!device) return null;
    const token = newToken();
    device.tokenHash = hashToken(token);
    delete device.extraTokenHashes;
    if (opts?.name) device.name = opts.name;
    if (opts?.kind) device.kind = opts.kind;
    device.lastSeenAt = this.nowIso();
    this.save();
    return { device, token };
  }

  touchDevice(id: string): void {
    const device = this.getDevice(id);
    if (!device) return;
    device.lastSeenAt = this.nowIso();
    this.save();
  }

  removeDevice(id: string): boolean {
    const before = this.data.devices.length;
    this.data.devices = this.loaded.devices.filter((d) => d.id !== id);
    if (this.data.devices.length === before) return false;
    this.save();
    return true;
  }

  // --- Invites ---------------------------------------------------------------

  listInvites(sessionId?: string): StoredInvite[] {
    return this.data.invites.filter((i) => !sessionId || i.sessionId === sessionId);
  }

  getInvite(id: string): StoredInvite | undefined {
    return this.data.invites.find((i) => i.id === id);
  }

  isExpired(invite: StoredInvite): boolean {
    return Boolean(invite.expiresAt && Date.parse(invite.expiresAt) <= this.now());
  }

  addInvite(opts: {
    sessionId: string;
    level: AccessLevel;
    label?: string;
    expiresInMinutes?: number;
  }): { invite: StoredInvite; token: string } {
    const token = newToken();
    const invite: StoredInvite = {
      id: newId("inv"),
      sessionId: opts.sessionId,
      level: opts.level,
      label: opts.label?.trim() || undefined,
      tokenHash: hashToken(token),
      createdAt: this.nowIso(),
      expiresAt: opts.expiresInMinutes
        ? new Date(this.now() + opts.expiresInMinutes * 60_000).toISOString()
        : undefined,
    };
    this.data.invites.push(invite);
    this.save();
    return { invite, token };
  }

  updateInvite(id: string, level: AccessLevel): StoredInvite | null {
    const invite = this.getInvite(id);
    if (!invite) return null;
    invite.level = level;
    this.save();
    return invite;
  }

  removeInvite(id: string): boolean {
    const before = this.data.invites.length;
    this.data.invites = this.loaded.invites.filter((i) => i.id !== id);
    if (this.data.invites.length === before) return false;
    this.save();
    return true;
  }

  /** Drop expired invites. Returns the invites removed. */
  removeExpiredInvites(): StoredInvite[] {
    const expired = this.data.invites.filter((i) => this.isExpired(i));
    if (expired.length === 0) return [];
    this.data.invites = this.loaded.invites.filter((i) => !expired.includes(i));
    this.save();
    return expired;
  }
}
