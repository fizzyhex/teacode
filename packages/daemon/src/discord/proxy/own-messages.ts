// The messages teacode itself sent, edited or deleted through the proxy (turns
// and automation runs alike), remembered for a short while. Discord echoes
// those changes back as gateway events; an automation that deletes or edits a
// message, or takes a reaction off it, must not be triggered by its own work
// (discord/automations ignores edit, delete and reaction events on them).

import type { Classified } from "./classify.ts";

/** How long a message stays "ours" after teacode touched it. */
export const OWN_MESSAGE_TTL_MS = 2 * 60_000;
const MAX_KEPT = 2_000;

export class OwnMessages {
  private readonly at = new Map<string, number>();

  constructor(
    private readonly ttlMs = OWN_MESSAGE_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  add(messageId: string): void {
    this.at.delete(messageId);
    this.at.set(messageId, this.now());
    if (this.at.size > MAX_KEPT) this.prune();
  }

  /** Whether teacode touched this message within the last few minutes. */
  has(messageId: string): boolean {
    const t = this.at.get(messageId);
    if (t === undefined) return false;
    if (this.now() - t > this.ttlMs) {
      this.at.delete(messageId);
      return false;
    }
    return true;
  }

  private prune(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, t] of this.at) if (t < cutoff || this.at.size > MAX_KEPT) this.at.delete(id);
  }
}

const SNOWFLAKE = /^\d{5,25}$/;
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/**
 * The message ids a successful call touched: the one its route names (an
 * edit, a delete, a reaction, a pin), a bulk delete's list, and the message a
 * send or a webhook post made.
 */
export function touchedMessages(c: Classified, body: Record<string, unknown>, data: unknown): string[] {
  const out = new Set<string>();
  if (c.params.message) out.add(c.params.message);
  // Routes teacode doesn't know still name their message in the path.
  const inPath = /\/messages\/(\d{5,25})(?:\/|$)/.exec(c.path);
  if (inPath) out.add(inPath[1]!);
  if (Array.isArray(body.messages)) for (const id of body.messages) if (typeof id === "string" && SNOWFLAKE.test(id)) out.add(id);
  const made = obj(data);
  if (c.method !== "GET" && made && typeof made.id === "string" && (/\/messages(\/|$)/.test(c.path) || c.params.webhook !== undefined || "channel_id" in made)) {
    out.add(made.id);
  }
  return [...out];
}
