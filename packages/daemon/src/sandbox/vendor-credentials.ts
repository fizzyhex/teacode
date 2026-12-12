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

// --- Codex -------------------------------------------------------------------

/** Codex's sign-in, as a sandboxed Codex is given it (through sentinels: vendor-secrets.ts). */
export type CodexCredential =
  | { kind: "chatgpt"; accessToken: string; accountId: string; planType?: string; expiresAt?: number }
  | { kind: "apiKey"; apiKey: string };

export type CodexCredentialResult = { ok: true; credential: CodexCredential } | { ok: false; reason: string };

/** Where Codex keeps its sign-in (CODEX_HOME, else ~/.codex). */
export function codexAuthFile(env: Record<string, string | undefined> = process.env): string {
  return join(env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
}

/** A JWT's claims (unverified: only to read its expiry and plan), or null. */
export function jwtClaims(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const claims = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as unknown;
    return claims && typeof claims === "object" ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface CodexAuthFile {
  auth_mode?: unknown;
  OPENAI_API_KEY?: unknown;
  tokens?: { access_token?: unknown; account_id?: unknown; id_token?: unknown } | null;
}

/** What Codex's own sign-in file holds now, or why there is nothing usable. */
export function readCodexAuthFile(path: string): CodexCredentialResult {
  if (!existsSync(path)) {
    return { ok: false, reason: "Codex isn't signed in on this computer with a sign-in file teacode can read (run `codex login`)" };
  }
  let parsed: CodexAuthFile;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as CodexAuthFile;
  } catch (err) {
    return { ok: false, reason: `Codex's sign-in file couldn't be read (${err instanceof Error ? err.message : String(err)})` };
  }
  const access = parsed.tokens?.access_token;
  if (typeof access === "string" && access) {
    const claims = jwtClaims(access);
    const auth = (claims?.["https://api.openai.com/auth"] ?? {}) as { chatgpt_account_id?: unknown; chatgpt_plan_type?: unknown };
    const accountId = typeof parsed.tokens?.account_id === "string" && parsed.tokens.account_id ? parsed.tokens.account_id : auth.chatgpt_account_id;
    if (typeof accountId !== "string" || !accountId) return { ok: false, reason: "Codex's sign-in file holds no ChatGPT account id" };
    const exp = typeof claims?.exp === "number" ? claims.exp * 1000 : undefined;
    return {
      ok: true,
      credential: {
        kind: "chatgpt",
        accessToken: access,
        accountId,
        ...(typeof auth.chatgpt_plan_type === "string" ? { planType: auth.chatgpt_plan_type } : {}),
        ...(exp ? { expiresAt: exp } : {}),
      },
    };
  }
  if (typeof parsed.OPENAI_API_KEY === "string" && parsed.OPENAI_API_KEY) return { ok: true, credential: { kind: "apiKey", apiKey: parsed.OPENAI_API_KEY } };
  return { ok: false, reason: "Codex's sign-in file holds no token or API key" };
}

export interface CodexSecretOptions {
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** Asks the user's own Codex (outside the sandbox) to renew its sign-in, so Codex rotates its refresh token, not teacode. */
  renew?: () => Promise<void>;
  /** Renew even when the token isn't near its expiry (the API refused it). */
  force?: boolean;
}

/**
 * The sign-in a sandboxed Codex works with: CODEX_API_KEY, else the user's
 * Codex sign-in file (ChatGPT tokens, renewed through Codex itself near their
 * expiry, or the API key it holds). Never Codex's refresh token: that stays in
 * the user's file, used by the user's Codex alone.
 */
export async function codexSecret(opts: CodexSecretOptions = {}): Promise<CodexCredentialResult> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  if (env.CODEX_API_KEY) return { ok: true, credential: { kind: "apiKey", apiKey: env.CODEX_API_KEY } };
  const file = codexAuthFile(env);
  let read = readCodexAuthFile(file);
  const stale = (r: CodexCredentialResult) =>
    r.ok && r.credential.kind === "chatgpt" && (opts.force || (r.credential.expiresAt !== undefined && r.credential.expiresAt - now() < REFRESH_MARGIN_MS));
  if (stale(read) && opts.renew) {
    await opts.renew().catch(() => {});
    read = readCodexAuthFile(file);
  }
  if (read.ok && read.credential.kind === "chatgpt" && read.credential.expiresAt !== undefined && read.credential.expiresAt <= now()) {
    return { ok: false, reason: "Codex's sign-in on this computer has expired: run `codex` once to renew it" };
  }
  if (!read.ok && env.OPENAI_API_KEY) return { ok: true, credential: { kind: "apiKey", apiKey: env.OPENAI_API_KEY } };
  return read;
}
