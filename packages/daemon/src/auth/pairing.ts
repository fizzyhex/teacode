import { randomInt } from "node:crypto";
import { HostPolicy } from "./host-policy.ts";
import { tokensEqual } from "./tokens.ts";

/** Crockford base32 without I, L, O, U. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 8;
export const PAIRING_TTL_MS = 5 * 60_000;
/** Wrong codes one address may try against the showing code before it's refused. */
export const PAIRING_MAX_FAILURES = 5;
/** Wrong codes from everyone together before the showing code is cancelled. */
export const PAIRING_GLOBAL_MAX_FAILURES = 20;
export const PAIRING_FAILURE_WINDOW_MS = 10 * 60_000;

export type RedeemResult = "ok" | "invalid" | "rateLimited";

/** Normalize user input: drop dashes and spaces, upper-case, map look-alikes. */
export function normalizePairingCode(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
}

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/**
 * One active pairing code at a time, short-lived and single use.
 *
 * Wrong guesses only count while a code is showing (there is nothing to guess
 * otherwise), and a new `begin` starts with a clean slate, so nobody can lock
 * pairing out ahead of time. Each address gets PAIRING_MAX_FAILURES tries; if
 * everyone together reaches PAIRING_GLOBAL_MAX_FAILURES, the code is cancelled.
 */
export class PairingManager {
  private active: { code: string; expiresAt: number } | null = null;
  private readonly failuresByRemote = new Map<string, number[]>();
  private globalFailures: number[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  begin(): { code: string; expiresAt: number } {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
    this.active = { code, expiresAt: this.now() + PAIRING_TTL_MS };
    this.failuresByRemote.clear();
    this.globalFailures = [];
    return { code: formatPairingCode(code), expiresAt: this.active.expiresAt };
  }

  cancel(): void {
    this.active = null;
  }

  private recent(times: number[]): number[] {
    const cutoff = this.now() - PAIRING_FAILURE_WINDOW_MS;
    return times.filter((t) => t > cutoff);
  }

  isRateLimited(remote: string): boolean {
    const mine = this.recent(this.failuresByRemote.get(remote) ?? []);
    if (mine.length === 0) this.failuresByRemote.delete(remote);
    else this.failuresByRemote.set(remote, mine);
    return mine.length >= PAIRING_MAX_FAILURES;
  }

  redeem(input: string, remote = "unknown"): RedeemResult {
    if (this.active && this.active.expiresAt <= this.now()) this.active = null;
    if (!this.active) return "invalid";
    if (this.isRateLimited(remote)) return "rateLimited";

    const candidate = normalizePairingCode(input);
    if (candidate.length === CODE_LENGTH && tokensEqual(candidate, this.active.code)) {
      this.active = null;
      this.failuresByRemote.clear();
      this.globalFailures = [];
      return "ok";
    }

    const at = this.now();
    this.failuresByRemote.set(remote, [...(this.failuresByRemote.get(remote) ?? []), at]);
    this.globalFailures = [...this.recent(this.globalFailures), at];
    if (this.globalFailures.length >= PAIRING_GLOBAL_MAX_FAILURES) this.active = null;
    return "invalid";
  }
}

/**
 * Where another device can pair, best first (PairingCode.addresses). LAN
 * addresses are never offered: while teacode is served on the tailnet that is
 * the HTTPS URL; otherwise the address this machine itself uses (loopback when
 * bound to every interface).
 */
export function pairingAddresses(opts: { servedUrl?: string; bindHostname: string; port: number }): string[] {
  if (opts.servedUrl) return [opts.servedUrl];
  return [`ws://${HostPolicy.callbackHost(opts.bindHostname)}:${opts.port}`];
}
