// A vendor agent's sign-in when the sign-in isn't one environment variable
// srt can mask: Codex takes its ChatGPT tokens over its app-server protocol
// (`account/login/start`, type `chatgptAuthTokens`), and parses the access
// token as a JWT. So the daemon hands Codex a sentinel shaped like the real
// thing (a JWT whose signature is random), and the vendor host's proxy (srt's filterRequest, in the worker,
// outside the sandbox) swaps each for its real value in the headers of
// requests to the vendor's API, over terminated and re-verified TLS only, on
// the API paths the agent needs, and nowhere else. A request that carries one
// of these sentinels anywhere else is refused: the ChatGPT backend serves far
// more than Codex's API (the user's conversations, connectors, cloud tasks).
//
// Sentinels are minted per turn and revoked when it ends (vendor-host.ts).

import { randomBytes, randomUUID } from "node:crypto";
import type { RequestDecision, RequestInfo } from "@anthropic-ai/sandbox-runtime";
import { targetKey } from "./loopback-secrets.ts";

/** Where a vendor's sentinels are put back: an exact host (port 443) and the path prefixes that may carry them. */
export interface VendorSecretTarget {
  host: string;
  port?: number;
  paths: string[];
}

/** The worker's sentinel -> real value table for a vendor's own API credentials. */
export class VendorSecrets {
  private readonly bySentinel = new Map<string, string>();

  set(sentinel: string, value: string | null): void {
    // Short strings could turn up in a header by chance: never a sentinel.
    if (sentinel.length < 32) return;
    if (value === null) this.bySentinel.delete(sentinel);
    else this.bySentinel.set(sentinel, value);
  }

  get size(): number {
    return this.bySentinel.size;
  }

  /** Whether any header holds a live sentinel. */
  carries(headers: Iterable<[string, string]>): boolean {
    if (this.bySentinel.size === 0) return false;
    for (const [, value] of headers) for (const s of this.bySentinel.keys()) if (value.includes(s)) return true;
    return false;
  }

  /** The header edits that put real values back (every live sentinel in every header). */
  substitute(headers: Iterable<[string, string]>): Array<[string, string]> {
    const edits: Array<[string, string]> = [];
    if (this.bySentinel.size === 0) return edits;
    for (const [name, value] of headers) {
      let next = value;
      for (const [s, real] of this.bySentinel) if (next.includes(s)) next = next.split(s).join(real);
      if (next !== value) edits.push([name, next]);
    }
    return edits;
  }

  clear(): void {
    this.bySentinel.clear();
  }
}

/** The path of a request as the proxy will forward it (query dropped). */
function requestPath(request: Request, info?: RequestInfo): string {
  const raw = info?.normalizedRequestTarget ?? info?.requestTarget ?? new URL(request.url).pathname;
  return raw.split("?")[0] ?? "";
}

/**
 * The decision for a request on a vendor host: on a target host over HTTPS
 * and an allowed path, its sentinels are swapped; a request carrying one
 * anywhere else is refused; any other request is left alone (null).
 */
export function vendorSecretDecision(
  secrets: VendorSecrets,
  targets: readonly VendorSecretTarget[],
  request: Request,
  info?: RequestInfo,
): RequestDecision | null {
  const headers = [...request.headers.entries()];
  if (!secrets.carries(headers)) return null;
  const target = info?.target;
  const match = target ? targets.find((t) => targetKey(t.host, t.port ?? 443) === targetKey(target.host, target.port)) : undefined;
  const path = requestPath(request, info);
  const pathOk = match?.paths.some((p) => path === p || path.startsWith(p.endsWith("/") ? p : `${p}/`)) ?? false;
  if (!match || info?.scheme !== "https" || !pathOk || info?.requestTargetIsAmbiguous) {
    return { action: "deny", reason: "teacode: a sign-in held for the vendor's API was sent somewhere else", status: 403 };
  }
  const edits = secrets.substitute(headers);
  return edits.length ? { action: "allow", setHeaders: edits } : { action: "allow" };
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

/**
 * A stand-in for a ChatGPT access token that Codex accepts (it reads the
 * token's claims, never its signature): the claims Codex reads (the account
 * id, which it checks against the workspaces the backend lists, and the
 * plan), nothing else of the user's (no email, no user id), and a random
 * signature, so each one is unique.
 */
export function chatgptAccessSentinel(opts: { accountId: string; planType?: string; expiresAt?: number; now?: number }): string {
  const now = Math.floor((opts.now ?? Date.now()) / 1000);
  const exp = opts.expiresAt ? Math.floor(opts.expiresAt / 1000) : now + 3600;
  const payload = {
    iss: "https://auth.openai.com",
    aud: ["https://api.openai.com/v1"],
    iat: now,
    nbf: now,
    exp,
    jti: randomUUID(),
    "https://api.openai.com/auth": {
      chatgpt_account_id: opts.accountId,
      ...(opts.planType ? { chatgpt_plan_type: opts.planType } : {}),
      chatgpt_user_id: "user-teacode-sandbox",
    },
    "https://api.openai.com/profile": { email: "sandbox@teacode.invalid", email_verified: false },
  };
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.${randomBytes(48).toString("base64url")}`;
}

/** A stand-in for an OpenAI API key. */
export function apiKeySentinel(): string {
  return `sk-teacode-sentinel-${randomBytes(24).toString("hex")}`;
}
