// Turn-scoped capabilities: the token a session's agent shells carry as
// TEACODE_DISCORD_CAP while one turn runs. It names the session, the turn and
// the person the turn acts for, so /api/discord/* never trusts a body's
// sessionId. Revoked at turn.finished; a shell that outlives its turn keeps a
// token that only says "this turn has ended".

import { randomBytes } from "node:crypto";
import type { Category } from "./classify.ts";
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

/**
 * What an automation run's cap may do (discord/automations): the categories and
 * scope approved on its creation card, instead of per-turn cards. It acts for
 * its creator, whose permissions and teacode access are re-checked at every call.
 */
export interface AutomationGrant {
  id: string;
  name: string;
  guildId: string;
  /** Empty: any channel of the guild. */
  channels: readonly string[];
  dms: boolean;
  categories: readonly Exclude<Category, "read-here">[];
  /** The channel the event happened in: what `here` means to send/react/upload. */
  eventChannelId?: string;
  /** Rendered sends resolve file paths from here. */
  cwd: string;
  /** Why the creator can no longer act for it (the automation is paused), or null. */
  creatorCheck(): Promise<string | null>;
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
  /** Set for an automation run's cap: no cards, only what its creation card approved. */
  automation?: AutomationGrant;
}

/** What a cap's cards wait under: the turn, and the prompter they were raised for. */
export function cardSignal(cap: Cap): AbortSignal {
  return AbortSignal.any([cap.abort.signal, cap.prompterAbort.signal]);
}

const REVOKED_KEPT = 512;

export type CapLookup = { cap: Cap } | { ended: true; automation: boolean } | null;

export class CapRegistry {
  private readonly byToken = new Map<string, Cap>();
  private readonly bySession = new Map<string, Cap>();
  /** Recently revoked tokens (true: an automation run's), so a late caller hears why. */
  private readonly revoked = new Map<string, boolean>();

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
    const automation = this.revoked.get(token);
    return automation === undefined ? null : { ended: true, automation };
  }

  /**
   * An automation run's cap: tied to no turn (and not the session's current
   * cap), revoked by `revokeToken` when the run ends.
   */
  mintRun(sessionId: string, prompter: Prompter, automation: AutomationGrant): Cap {
    const cap: Cap = {
      token: `tca_${randomBytes(24).toString("base64url")}`,
      sessionId,
      turnId: `automation:${automation.id}`,
      prompter,
      grants: newGrantState(),
      abort: new AbortController(),
      prompterAbort: new AbortController(),
      automation,
    };
    this.byToken.set(cap.token, cap);
    return cap;
  }

  /** Ends one automation run's cap. */
  revokeToken(token: string): void {
    const cap = this.byToken.get(token);
    if (!cap || !cap.automation) return;
    this.byToken.delete(token);
    this.remember(token, true);
    cap.abort.abort();
    cap.prompterAbort.abort();
  }

  private remember(token: string, automation: boolean): void {
    this.revoked.set(token, automation);
    if (this.revoked.size > REVOKED_KEPT) this.revoked.delete(this.revoked.keys().next().value!);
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
    this.remember(cap.token, false);
    cap.abort.abort();
    cap.prompterAbort.abort();
  }

  revokeAll(): void {
    for (const sessionId of [...this.bySession.keys()]) this.revokeSession(sessionId);
    for (const cap of [...this.byToken.values()]) if (cap.automation) this.revokeToken(cap.token);
  }
}
