import { z } from "zod";

// ---------------------------------------------------------------------------
// Tips: small decisions left for the user, shown one at a time as a card over
// the composer. teacode's own detectors raise some (a local model server
// nothing starts at sign-in); agents leave others with `tc tip` instead of
// acting on their own. A tip's action runs only when the owner accepts it, and
// the card shows exactly what will run. Tips are UI only: never part of any
// model's context.
// ---------------------------------------------------------------------------

export const TIP_LIMITS = {
  title: 80,
  why: 200,
  label: 32,
  command: 2000,
  key: 120,
  /** Output kept from a run (its tail). */
  output: 4000,
  /** Open agent tips per session. */
  perSession: 5,
} as const;

/** "Not now" puts a tip off for this long. */
export const TIP_SNOOZE_MS = 3 * 24 * 60 * 60 * 1000;

/** What accepting a tip runs. `command` is exactly what is shown and run. */
export const TipActionSchema = z.object({
  /** The button, e.g. "Start at sign-in". */
  label: z.string().trim().min(1).max(TIP_LIMITS.label),
  /** The command, as the card shows it. */
  command: z.string().min(1).max(TIP_LIMITS.command),
});
export type TipAction = z.infer<typeof TipActionSchema>;

export const TipStateSchema = z.enum([
  /** Waiting for the user. */
  "open",
  /** Accepted; the command is running. */
  "running",
  /** The command ran and succeeded (the card shows it briefly, then it's gone). */
  "done",
  /** The command failed; the card shows why until closed. */
  "failed",
  /** Closed with "Not now" or "Don't show again" (kept for `tc tip --status`, never listed). */
  "dismissed",
]);
export type TipState = z.infer<typeof TipStateSchema>;

export const TipResultSchema = z.object({
  ok: z.boolean(),
  exitCode: z.number().int().nullable(),
  /** The tail of what it printed. */
  output: z.string(),
  finishedAt: z.string(),
});
export type TipResult = z.infer<typeof TipResultSchema>;

export const TipInfoSchema = z.object({
  id: z.string(),
  /** What "Don't show again" remembers; the same key never shows twice at once. */
  key: z.string(),
  /** "teacode": a built-in detector. "agent": `tc tip`. */
  source: z.enum(["teacode", "agent"]),
  title: z.string(),
  why: z.string().optional(),
  action: TipActionSchema.optional(),
  /** The session the tip belongs to (agent tips). Absent: this device, every session. */
  sessionId: z.string().optional(),
  /** The agent that left it, for display ("Claude"). */
  agent: z.string().optional(),
  state: TipStateSchema,
  result: TipResultSchema.optional(),
  /** "Don't show again" (only on dismissed tips). */
  muted: z.boolean().optional(),
  createdAt: z.string(),
});
export type TipInfo = z.infer<typeof TipInfoSchema>;

export { pickTip } from "./tip-pick.ts";
