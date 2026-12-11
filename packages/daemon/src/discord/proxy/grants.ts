// Per-turn consent for Discord calls. The first call in a category raises one
// card for the turn; the answer holds for every later call in that category
// until the turn ends (the grants live on its capability, see caps.ts).
//
// This is a deliberate exception to "agents act freely": approvals stay off
// for everything else in teacode, but these calls act on other people. So it
// uses PermissionBroker.confirm(), which always shows the card, never
// decide(), which allows at once while approvals are off.

import type { PermissionOption } from "@teacode/protocol";
import type { PermissionBroker } from "../../models/native/permissions.ts";
import { CATEGORY_LABELS, CATEGORY_TITLES, type Category } from "./classify.ts";

export const DISCORD_PROVIDER_ID = "discord";

export const GRANT_OPTIONS: PermissionOption[] = [
  { optionId: "allow", name: "Allow for this turn", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

export interface GrantState {
  /** Answered cards: true allowed, false denied (a denial also holds for the turn, so the agent can't ask again and again). */
  decided: Map<Category, boolean>;
  /** Cards on screen, by category: a second call in the category waits on the same card. */
  pending: Map<Category, Promise<boolean>>;
}

export const newGrantState = (): GrantState => ({ decided: new Map(), pending: new Map() });

export type GrantOutcome = "allowed" | "denied" | "pending";

/**
 * Whether a call in `category` may go ahead: at once for read-here and
 * decided categories; otherwise shows (or joins) the turn's card and waits
 * up to `waitMs` for the answer, then reports "pending" so the caller polls.
 */
export async function ensureGrant(opts: {
  broker: PermissionBroker;
  state: GrantState;
  category: Category;
  /** The call that raised it, humanised: "Create role “Rosewater” in Catppuccin". */
  human: string;
  sessionId: string;
  respondent?: { id: string; name: string };
  /** Aborts when the turn ends or acts for someone else: the card goes away unanswered. */
  signal: AbortSignal;
  waitMs: number;
}): Promise<GrantOutcome> {
  if (opts.category === "read-here") return "allowed";
  const decided = opts.state.decided.get(opts.category);
  if (decided !== undefined) return decided ? "allowed" : "denied";
  let card = opts.state.pending.get(opts.category);
  if (!card) {
    const category = opts.category;
    card = opts.broker
      .confirm(
        {
          sessionId: opts.sessionId,
          providerId: DISCORD_PROVIDER_ID,
          title: CATEGORY_TITLES[category],
          kind: `discord:${category}`,
          command: `${opts.human}\n(${CATEGORY_LABELS[category]}; asked once for this turn)`,
          ...(opts.respondent ? { respondent: opts.respondent } : {}),
        },
        undefined,
        opts.signal,
        { options: GRANT_OPTIONS },
      )
      .then(({ allowed }) => {
        // A card cancelled by the turn ending decides nothing: the cap is gone anyway.
        if (!opts.signal.aborted) opts.state.decided.set(category, allowed);
        return allowed;
      })
      .finally(() => {
        // Only its own entry: after a prompter change a newer card may hold the slot.
        if (opts.state.pending.get(category) === card) opts.state.pending.delete(category);
      });
    opts.state.pending.set(category, card);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = await Promise.race([
    card.then((allowed): GrantOutcome => (allowed ? "allowed" : "denied")),
    new Promise<GrantOutcome>((resolve) => {
      timer = setTimeout(() => resolve("pending"), Math.max(0, opts.waitMs));
    }),
  ]);
  clearTimeout(timer);
  return waited;
}
