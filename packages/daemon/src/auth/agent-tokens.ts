import { hashToken, newToken } from "./tokens.ts";

/**
 * Per-session agent tokens: what an agent's shell sends to `/api/*` as
 * TEACODE_DAEMON_TOKEN. Each is bound to one session, so a command can act
 * for its own session (and that session's subagents) only. A token minted for
 * a sandboxed shell is flagged: it keeps the sandbox's limits even if the
 * session's sandbox is turned off while the command still runs.
 *
 * In memory only: a daemon restart ends every agent's commands anyway (and
 * kills sandboxed ones). Revoked when the session is deleted. Never valid on
 * the WebSocket RPC, /media or /files: AccessStore doesn't know them.
 */
export interface AgentTokenBinding {
  sessionId: string;
  sandboxed: boolean;
}

export class AgentTokens {
  /** sha256(token) -> binding (the map is keyed on a digest, so lookups leak nothing useful by timing). */
  private readonly byHash = new Map<string, AgentTokenBinding>();
  /** sessionId -> its tokens, by flag. */
  private readonly bySession = new Map<string, { plain?: string; sandboxed?: string }>();

  /** The session's token (one per session and flag, stable while the daemon runs). */
  issue(sessionId: string, opts: { sandboxed: boolean }): string {
    let entry = this.bySession.get(sessionId);
    if (!entry) this.bySession.set(sessionId, (entry = {}));
    const key = opts.sandboxed ? "sandboxed" : "plain";
    const existing = entry[key];
    if (existing) return existing;
    const token = `tcs_${newToken()}`;
    entry[key] = token;
    this.byHash.set(hashToken(token), { sessionId, sandboxed: opts.sandboxed });
    return token;
  }

  /** Who a presented token belongs to, or null. */
  resolve(token: string): AgentTokenBinding | null {
    if (!token || !token.startsWith("tcs_")) return null;
    return this.byHash.get(hashToken(token)) ?? null;
  }

  /** The session is gone: its tokens stop working. */
  revoke(sessionId: string): void {
    const entry = this.bySession.get(sessionId);
    if (!entry) return;
    this.bySession.delete(sessionId);
    for (const token of [entry.plain, entry.sandboxed]) if (token) this.byHash.delete(hashToken(token));
  }
}
