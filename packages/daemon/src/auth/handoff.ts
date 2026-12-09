import { newToken, tokensEqual } from "./tokens.ts";

export const HANDOFF_TTL_MS = 10 * 60_000;
/** A browser handoff (installed app -> its own browser) is opened straight away. */
export const BROWSER_HANDOFF_TTL_MS = 5 * 60_000;
export const HANDOFF_MAX_FAILURES = 5;
export const HANDOFF_GLOBAL_MAX_FAILURES = 20;
export const HANDOFF_FAILURE_WINDOW_MS = 10 * 60_000;
const MAX_ACTIVE_HANDOFFS = 16;

/**
 * "install": a browser tab's session moves into an installed app (the device's
 * token is rotated into it). "browser": an installed app opens itself in the
 * browser, which gets a second token for the same device so the app keeps working.
 */
export type HandoffPurpose = "install" | "browser";

export interface ActiveHandoff {
  token: string;
  purpose: HandoffPurpose;
  deviceId?: string;
  deviceName?: string;
  expiresAt: number;
}

export type HandoffRedeemResult =
  | { status: "ok"; purpose: HandoffPurpose; deviceId?: string; deviceName?: string }
  | { status: "invalid" }
  | { status: "rateLimited" };

/**
 * Short-lived, single-use tokens that carry an already-paired session between
 * the browser and an installed PWA (iOS Home Screen web apps don't share
 * localStorage with Safari), either way round: see HandoffPurpose.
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

  /** Mint a one-time handoff token. Replaces any prior pending token for the same device and purpose. */
  create(
    opts: { deviceId?: string; deviceName?: string; purpose?: HandoffPurpose } = {},
  ): { token: string; expiresAt: number } {
    this.pruneExpired();
    const purpose = opts.purpose ?? "install";
    if (opts.deviceId) {
      for (let i = this.active.length - 1; i >= 0; i--) {
        const entry = this.active[i]!;
        if (entry.deviceId === opts.deviceId && entry.purpose === purpose) this.active.splice(i, 1);
      }
    }
    while (this.active.length >= MAX_ACTIVE_HANDOFFS) {
      this.active.shift();
    }
    const token = newToken();
    const expiresAt = this.now() + (purpose === "browser" ? BROWSER_HANDOFF_TTL_MS : HANDOFF_TTL_MS);
    this.active.push({
      token,
      purpose,
      deviceId: opts.deviceId,
      deviceName: opts.deviceName,
      expiresAt,
    });
    return { token, expiresAt };
  }

  /**
   * Whether an install token is currently active (without consuming it), for
   * the manifest and page links. A browser token is never reflected into a page.
   */
  isActive(candidate: string): boolean {
    this.pruneExpired();
    if (!candidate || this.active.length === 0) return false;
    for (const entry of this.active) {
      if (entry.purpose === "install" && tokensEqual(candidate, entry.token)) return true;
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
          return { status: "ok", purpose: entry.purpose, deviceId: entry.deviceId, deviceName: entry.deviceName };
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
