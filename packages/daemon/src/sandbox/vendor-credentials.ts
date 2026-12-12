// The sign-ins vendor agents use when they run inside a session's sandbox.
// The daemon (outside the sandbox) reads the real secret and hands it to the
// vendor host worker only; the agent sees a sentinel in its environment and
// srt's proxy puts the real value back in requests to the vendor's API host
// (see vendor-host.ts). Nothing here ever lands in the sandbox.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A secret for one environment variable, and when it stops working (ms since epoch), if it does. */
export interface VendorSecret {
  name: string;
  value: string;
  expiresAt?: number;
}

export type VendorSecretResult = { ok: true; secret: VendorSecret } | { ok: false; reason: string };

/** Re-read this long before a token expires (a turn that starts then may run for a while). */
export const REFRESH_MARGIN_MS = 10 * 60_000;

/** Where Claude Code keeps its sign-in on Windows and Linux (macOS: the Keychain). */
export function claudeCredentialsFile(env: Record<string, string | undefined> = process.env): string {
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json");
}

interface ClaudeOauthFile {
  claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown };
}

/** The token Claude Code's own sign-in file holds now, or why there is none. */
export function readClaudeCredentialsFile(path: string): VendorSecretResult {
  if (!existsSync(path)) return { ok: false, reason: "Claude Code isn't signed in on this computer (no sign-in file)" };
  let parsed: ClaudeOauthFile;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as ClaudeOauthFile;
  } catch (err) {
    return { ok: false, reason: `Claude Code's sign-in file couldn't be read (${err instanceof Error ? err.message : String(err)})` };
  }
  const token = parsed.claudeAiOauth?.accessToken;
  if (typeof token !== "string" || !token) return { ok: false, reason: "Claude Code's sign-in file holds no access token" };
  const expiresAt = typeof parsed.claudeAiOauth?.expiresAt === "number" ? parsed.claudeAiOauth.expiresAt : undefined;
  return { ok: true, secret: { name: "CLAUDE_CODE_OAUTH_TOKEN", value: token, ...(expiresAt ? { expiresAt } : {}) } };
}

export interface ClaudeSecretOptions {
  env?: Record<string, string | undefined>;
  now?: () => number;
  /**
   * Asks Claude Code itself (outside the sandbox) to renew its sign-in, so the
   * user's own login rotates its refresh token, not teacode. Resolves when done.
   */
  renew?: () => Promise<void>;
}

/**
 * The secret a sandboxed Claude Code authenticates with, by the precedence
 * Claude Code itself uses: an API key, a long-lived OAuth token
 * (`claude setup-token`), else the subscription sign-in in its credentials
 * file, renewed through Claude Code when it is about to expire.
 */
export async function claudeSecret(opts: ClaudeSecretOptions = {}): Promise<VendorSecretResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  if (env.ANTHROPIC_API_KEY) return { ok: true, secret: { name: "ANTHROPIC_API_KEY", value: env.ANTHROPIC_API_KEY } };
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return { ok: true, secret: { name: "CLAUDE_CODE_OAUTH_TOKEN", value: env.CLAUDE_CODE_OAUTH_TOKEN } };
  const file = claudeCredentialsFile(env);
  let read = readClaudeCredentialsFile(file);
  const stale = (r: VendorSecretResult) => r.ok && r.secret.expiresAt !== undefined && r.secret.expiresAt - now() < REFRESH_MARGIN_MS;
  if (stale(read) && opts.renew) {
    await opts.renew().catch(() => {});
    read = readClaudeCredentialsFile(file);
  }
  if (read.ok && read.secret.expiresAt !== undefined && read.secret.expiresAt <= now()) {
    return { ok: false, reason: "Claude Code's sign-in on this computer has expired: run `claude` once to renew it" };
  }
  return read;
}
