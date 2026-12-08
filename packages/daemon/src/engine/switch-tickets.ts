import { randomBytes } from "node:crypto";
import type { Author, Mention } from "@teacode/protocol";

/**
 * Single-use tickets behind `tc switch <ticket>`.
 *
 * The daemon mints one when a user message names another model somewhere
 * other than its start (that model may be meant to answer, or only talked
 * about), and one when a switch happens, so the new responder can hand back.
 * A ticket names one session and one target (model + effort) and carries the
 * user text it was minted for.
 *
 * A ticket stops working when:
 *  - it is used (a switch happens; the other tickets from the same message go
 *    with it, so one message is handed over at most once, plus hand-backs; a
 *    background switch, which hands nothing over, leaves the others open);
 *  - the agent reads a newer user message in the session (superseded);
 *  - TICKET_TTL_MS passes;
 *  - the daemon restarts (tickets live in memory only).
 */
export const TICKET_TTL_MS = 30 * 60_000;

/** Long enough to guess at no better than chance, short enough to type. */
const TICKET_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const TICKET_LENGTH = 8;

export interface SwitchTicket {
  id: string;
  sessionId: string;
  /** Who answers after the switch. */
  target: Mention;
  /** "Claude Code", for notes and the transcript. */
  targetLabel: string;
  /** The user text being handed over, as the agent read it. */
  originText: string;
  /** Whose message it came from; their access is checked again on use. */
  author: Author;
  /** Tickets minted together (one user message): using one ends the rest. */
  group: string;
  kind: "mention" | "handback";
  createdAt: number;
  expiresAt: number;
  state: "open" | "used" | "void";
}

export type TakeResult = { ok: true; ticket: SwitchTicket } | { ok: false; error: string };

export class SwitchTickets {
  private readonly tickets = new Map<string, SwitchTicket>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = TICKET_TTL_MS,
  ) {}

  newGroup(): string {
    return randomBytes(6).toString("hex");
  }

  mint(opts: Omit<SwitchTicket, "id" | "createdAt" | "expiresAt" | "state">): SwitchTicket {
    this.prune();
    let id = "";
    do id = randomId();
    while (this.tickets.has(id));
    const createdAt = this.now();
    const ticket: SwitchTicket = { ...opts, id, createdAt, expiresAt: createdAt + this.ttlMs, state: "open" };
    this.tickets.set(id, ticket);
    return ticket;
  }

  /** A newer user message was read in the session: every open ticket there ends. */
  supersede(sessionId: string): void {
    for (const t of this.tickets.values()) {
      if (t.sessionId === sessionId && t.state === "open") t.state = "void";
    }
  }

  /**
   * Check a ticket for `sessionId` and use it up. `keepGroup` (a background
   * switch: the model only answers too) leaves the message's other tickets open.
   */
  take(rawId: string, sessionId: string, opts: { keepGroup?: boolean } = {}): TakeResult {
    const id = rawId.trim().toLowerCase();
    const ticket = this.tickets.get(id);
    if (!ticket) return { ok: false, error: `Unknown ticket "${rawId.trim()}".` };
    if (ticket.sessionId !== sessionId) return { ok: false, error: `Ticket ${id} belongs to another session.` };
    if (ticket.state === "used") return { ok: false, error: `Ticket ${id} was already used.` };
    if (ticket.state === "void" || ticket.expiresAt <= this.now()) {
      return { ok: false, error: `Ticket ${id} has expired.` };
    }
    ticket.state = "used";
    if (opts.keepGroup) return { ok: true, ticket };
    for (const t of this.tickets.values()) {
      if (t.group === ticket.group && t.state === "open") t.state = "void";
    }
    return { ok: true, ticket };
  }

  get(id: string): SwitchTicket | undefined {
    return this.tickets.get(id.trim().toLowerCase());
  }

  /**
   * The model a ticket names, for `tc delegate --model <ticket>`: consulting
   * doesn't hand anything over, so a used or superseded ticket still works
   * (until it is pruned), but only in its own session.
   */
  targetFor(rawId: string, sessionId: string): Mention | undefined {
    const ticket = this.get(rawId);
    return ticket && ticket.sessionId === sessionId ? ticket.target : undefined;
  }

  /** Forget tickets long past use, so the map doesn't grow without bound. */
  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, t] of this.tickets) {
      if (t.expiresAt <= cutoff) this.tickets.delete(id);
    }
  }
}

function randomId(): string {
  const bytes = randomBytes(TICKET_LENGTH);
  let out = "";
  for (const b of bytes) out += TICKET_ALPHABET[b % TICKET_ALPHABET.length];
  return out;
}
