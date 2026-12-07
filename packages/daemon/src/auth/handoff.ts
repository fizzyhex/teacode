import { newToken, tokensEqual } from "./tokens.ts";

export const HANDOFF_TTL_MS = 10 * 60_000;
export const HANDOFF_MAX_FAILURES = 5;
export const HANDOFF_GLOBAL_MAX_FAILURES = 20;
export const HANDOFF_FAILURE_WINDOW_MS = 10 * 60_000;
const MAX_ACTIVE_HANDOFFS = 16;

export interface ActiveHandoff {
  token: string;
  deviceId?: string;
  deviceName?: string;
  expiresAt: number;
}

export type HandoffRedeemResult =
  | { status: "ok"; deviceId?: string; deviceName?: string }
  | { status: "invalid" }
  | { status: "rateLimited" };

/**
 * Short-lived, single-use tokens that transfer an already-paired browser session
 * into an installed PWA (notably iOS Home Screen web apps, which do not share
 * localStorage with Safari).
 */
export class HandoffManager {
  private readonly active: ActiveHandoff[] = [];
  private readonly failuresByRemote = new Map<string, number[]>();
  private globalFailures: number[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  private pruneExpired(): void {
    const now = this.now();
    for (let i = this.active.length - 1; i >= 0; i--) {
      if (this.active[i]!.expiresAt <= now) {
        this.active.splice(i, 1);
      }
    }
  }

  private recent(times: number[]): number[] {
    const cutoff = this.now() - HANDOFF_FAILURE_WINDOW_MS;
    return times.filter((t) => t > cutoff);
  }

  isRateLimited(remote: string): boolean {
    const mine = this.recent(this.failuresByRemote.get(remote) ?? []);
    if (mine.length === 0) this.failuresByRemote.delete(remote);
    else this.failuresByRemote.set(remote, mine);
    return mine.length >= HANDOFF_MAX_FAILURES;
  }

  /** Mint a one-time handoff token. Replaces any prior pending token for the same device. */
  create(opts: { deviceId?: string; deviceName?: string } = {}): { token: string; expiresAt: number } {
    this.pruneExpired();
    if (opts.deviceId) {
      this.revokeForDevice(opts.deviceId);
    }
    while (this.active.length >= MAX_ACTIVE_HANDOFFS) {
      this.active.shift();
    }
    const token = newToken();
    const expiresAt = this.now() + HANDOFF_TTL_MS;
    this.active.push({
      token,
      deviceId: opts.deviceId,
      deviceName: opts.deviceName,
      expiresAt,
    });
    return { token, expiresAt };
  }

  /** Check whether a token is currently active (without consuming it). */
  isActive(candidate: string): boolean {
    this.pruneExpired();
    if (!candidate || this.active.length === 0) return false;
    for (const entry of this.active) {
      if (tokensEqual(candidate, entry.token)) return true;
    }
    return false;
  }

  /** Drop any pending handoff tokens for a revoked device. */
  revokeForDevice(deviceId: string): void {
    for (let i = this.active.length - 1; i >= 0; i--) {
      if (this.active[i]!.deviceId === deviceId) {
        this.active.splice(i, 1);
      }
    }
  }

  /** Redeem a one-time handoff token. Consumes it on success. */
  redeem(input: string, remote = "unknown"): HandoffRedeemResult {
    this.pruneExpired();
    if (this.active.length === 0) return { status: "invalid" };
    if (this.isRateLimited(remote)) return { status: "rateLimited" };

    const candidate = input.trim();
    if (candidate.length >= 16) {
      for (let i = 0; i < this.active.length; i++) {
        const entry = this.active[i]!;
        if (tokensEqual(candidate, entry.token)) {
          this.active.splice(i, 1);
          this.failuresByRemote.delete(remote);
          return { status: "ok", deviceId: entry.deviceId, deviceName: entry.deviceName };
        }
      }
    }

    const at = this.now();
    this.failuresByRemote.set(remote, [...(this.failuresByRemote.get(remote) ?? []), at]);
    this.globalFailures = [...this.recent(this.globalFailures), at];
    if (this.globalFailures.length >= HANDOFF_GLOBAL_MAX_FAILURES) {
      this.active.length = 0;
    }
    return { status: "invalid" };
  }
}
