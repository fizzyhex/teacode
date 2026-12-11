// Turn-scoped capabilities: the token a session's agent shells carry as
// TEACODE_DISCORD_CAP while one turn runs. It names the session, the turn and
// the person the turn acts for, so /api/discord/* never trusts a body's
// sessionId. Revoked at turn.finished; a shell that outlives its turn keeps a
// token that only says "this turn has ended".

import { randomBytes } from "node:crypto";
import { newGrantState, type GrantState } from "./grants.ts";

/** Whom a turn acts for on Discord. */
export interface Prompter {
  /** Their Author id ("owner", or `discord:<userId>`): who may answer the turn's cards. */
  authorId: string;
  name: string;
  /** The Discord account whose permissions the turn mirrors (the owner's: ownerIds[0]). */
  discordId: string;
  isOwner: boolean;
}

export interface Cap {
  token: string;
  sessionId: string;
  turnId: string;
  prompter: Prompter;
  grants: GrantState;
  /** Aborts at revocation: open cards go away. */
  abort: AbortController;
  /** Aborts when the turn starts acting for someone else: the old prompter's open cards go away. */
  prompterAbort: AbortController;
}

/** What a cap's cards wait under: the turn, and the prompter they were raised for. */
export function cardSignal(cap: Cap): AbortSignal {
  return AbortSignal.any([cap.abort.signal, cap.prompterAbort.signal]);
}

const REVOKED_KEPT = 512;

export type CapLookup = { cap: Cap } | { ended: true } | null;

export class CapRegistry {
  private readonly byToken = new Map<string, Cap>();
  private readonly bySession = new Map<string, Cap>();
  /** Recently revoked tokens, so a late caller hears why. */
  private readonly revoked = new Set<string>();

  mint(sessionId: string, turnId: string, prompter: Prompter): Cap {
    this.revokeSession(sessionId);
    const cap: Cap = {
      token: `tcd_${randomBytes(24).toString("base64url")}`,
      sessionId,
      turnId,
      prompter,
      grants: newGrantState(),
      abort: new AbortController(),
      prompterAbort: new AbortController(),
    };
    this.byToken.set(cap.token, cap);
    this.bySession.set(sessionId, cap);
    return cap;
  }

  /** The session's live cap (what new shells get). */
  current(sessionId: string): Cap | undefined {
    return this.bySession.get(sessionId);
  }

  lookup(token: string): CapLookup {
    if (!token) return null;
    const cap = this.byToken.get(token);
    if (cap) return { cap };
    return this.revoked.has(token) ? { ended: true } : null;
  }

  /**
   * A steer from someone else changes whom the turn acts for: their consent
   * starts over, and the old prompter's open cards are cancelled (a card the
   * old prompter answers must not stand for the new one, nor the reverse).
   */
  setPrompter(sessionId: string, prompter: Prompter): void {
    const cap = this.bySession.get(sessionId);
    if (!cap) return;
    if (cap.prompter.authorId !== prompter.authorId || cap.prompter.discordId !== prompter.discordId) {
      const old = cap.prompterAbort;
      cap.prompterAbort = new AbortController();
      cap.grants.decided.clear();
      cap.grants.pending.clear();
      old.abort();
    }
    cap.prompter = prompter;
  }

  /** Ends the session's cap (when `turnId` is given, only that turn's). */
  revokeSession(sessionId: string, turnId?: string): void {
    const cap = this.bySession.get(sessionId);
    if (!cap || (turnId !== undefined && cap.turnId !== turnId)) return;
    this.bySession.delete(sessionId);
    this.byToken.delete(cap.token);
    this.revoked.add(cap.token);
    if (this.revoked.size > REVOKED_KEPT) this.revoked.delete(this.revoked.values().next().value!);
    cap.abort.abort();
    cap.prompterAbort.abort();
  }

  revokeAll(): void {
    for (const sessionId of [...this.bySession.keys()]) this.revokeSession(sessionId);
  }
}
