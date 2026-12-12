// Secrets bound for the daemon itself (a sandboxed command's session token,
// the turn's Discord capability) never go into the sandbox. On Windows every
// variable a sandboxed command gets is on srt-win's command line, which any
// other process of the shared srt-sandbox account can read (srt's README,
// "Known limitations"), and on every platform a sandboxed process could hand
// its environment on. So a command gets a sentinel in their place, minted for
// that command alone and revoked when it ends, and srt's proxy (in the
// session's host worker, outside the sandbox) puts the real value back into a
// request's headers on its way to the daemon's own loopback host:port, and to
// nothing else.
//
// Why not srt's own credential masking: its substitution is host-scoped (any
// port of 127.0.0.1), and on plain HTTP, which is how `tc` reaches the daemon,
// it needs `credentials.allowPlaintextInject`, which would also let a vendor
// host's API credential be injected into cleartext requests. A `filterRequest`
// decision is matched on the exact host and port, and sets only what this
// module chose.

import { randomBytes } from "node:crypto";
import type { FilterRequestCallback, RequestDecision, RequestInfo } from "@anthropic-ai/sandbox-runtime";

/** Variables a sandboxed command only ever holds a sentinel of. */
export const LOOPBACK_SECRET_ENV = ["TEACODE_DAEMON_TOKEN", "TEACODE_DISCORD_CAP"] as const;

export const LOOPBACK_SENTINEL_PREFIX = "tcsentinel_";

export function isLoopbackSecretName(name: string): boolean {
  const n = name.toUpperCase();
  return (LOOPBACK_SECRET_ENV as readonly string[]).includes(n);
}

export function isLoopbackSentinel(value: string): boolean {
  return /^tcsentinel_[0-9a-f]{40}$/.test(value);
}

/** A fresh sentinel: the prefix and 160 random bits, nothing a header or shell would mangle. */
export function mintLoopbackSentinel(): string {
  return `${LOOPBACK_SENTINEL_PREFIX}${randomBytes(20).toString("hex")}`;
}

/** `host:port` in one spelling: lower case, IPv6 without brackets. */
export function targetKey(host: string, port: number): string {
  return `${host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "")}:${port}`;
}

/** Parses the policy's `host:port` entries (`[::1]:4789` included); entries without a port are dropped. */
export function targetKeys(targets: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const t of targets) {
    const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(t.trim());
    if (m) out.add(targetKey(m[1]!, Number(m[2])));
  }
  return out;
}

/** The worker's sentinel -> real value table. */
export class LoopbackSecrets {
  private readonly bySentinel = new Map<string, string>();

  set(sentinel: string, value: string | null): void {
    if (!isLoopbackSentinel(sentinel)) return;
    if (value === null) this.bySentinel.delete(sentinel);
    else this.bySentinel.set(sentinel, value);
  }

  get size(): number {
    return this.bySentinel.size;
  }

  /**
   * The header edits that put real values back: for each header holding a
   * live sentinel, its value with every live sentinel replaced. Revoked or
   * unknown sentinels stay as they are (the daemon refuses them).
   */
  substitute(headers: Iterable<[string, string]>): Array<[string, string]> {
    const edits: Array<[string, string]> = [];
    if (this.bySentinel.size === 0) return edits;
    for (const [name, value] of headers) {
      if (!value.includes(LOOPBACK_SENTINEL_PREFIX)) continue;
      const next = value.replace(/tcsentinel_[0-9a-f]{40}/g, (s) => this.bySentinel.get(s) ?? s);
      if (next !== value) edits.push([name, next]);
    }
    return edits;
  }

  clear(): void {
    this.bySentinel.clear();
  }
}

/**
 * srt's `network.filterRequest` for a worker: requests to one of `targets`
 * (exact host and port) get their sentinels swapped for the real values;
 * every other request is allowed unchanged (the domain allowlist and the
 * network asks already decided it may go).
 */
export function loopbackFilter(secrets: LoopbackSecrets, targets: readonly string[]): FilterRequestCallback {
  const keys = targetKeys(targets);
  return async (request: Request, info?: RequestInfo): Promise<RequestDecision> => {
    const target = info?.target;
    if (!target || !keys.has(targetKey(target.host, target.port))) return { action: "allow" };
    const edits = secrets.substitute(request.headers.entries());
    return edits.length ? { action: "allow", setHeaders: edits } : { action: "allow" };
  };
}
