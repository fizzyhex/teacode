/**
 * The model loop's backstop against a runaway turn. Agents act freely and the
 * user can stop a turn at any time, so this is not meant to be reached: a long
 * task (hundreds of tool calls) runs to completion. When it is reached anyway,
 * the model gets one last call to tell the user where it got to (see
 * stepLimitNote), so a turn never just ends in silence.
 */
export const DEFAULT_MAX_TURN_STEPS = 1000;

/** Model calls one turn may make: TEACODE_MAX_TURN_STEPS, or the default. */
export function maxTurnSteps(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.TEACODE_MAX_TURN_STEPS);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_TURN_STEPS;
}

/** Shown to the user when the model's last call at the limit said nothing. */
export function stepLimitMarker(steps: number): string {
  return `Stopped: this turn reached its limit of ${steps} steps before the work was done. Send a message to continue.`;
}
