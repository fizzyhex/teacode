import { z } from "zod";

// ---------------------------------------------------------------------------
// Tips: small decisions left for the user, shown quietly in the transcript.
// Only teacode's own detectors raise them (a local model server nothing starts
// at sign-in, an update): one at a time, as the latest item of an idle session
// on this device. Agents can't leave tips. A tip's action runs only when the
// owner accepts it, and the tip shows exactly what will run. Tips are UI only,
// overlaid from tips.json: never in a session's log or any model's context.
// ---------------------------------------------------------------------------

export const TIP_LIMITS = {
  label: 32,
  command: 2000,
  /** Output kept from a run (its tail). */
  output: 4000,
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
  /** The command ran and succeeded: shown as a one-line note for a moment, then gone. */
  "done",
  /** The command failed; the tip shows why until closed. */
  "failed",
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
  title: z.string(),
  why: z.string().optional(),
  action: TipActionSchema.optional(),
  state: TipStateSchema,
  result: TipResultSchema.optional(),
  createdAt: z.string(),
});
export type TipInfo = z.infer<typeof TipInfoSchema>;

export { deviceTip } from "./tip-pick.ts";
