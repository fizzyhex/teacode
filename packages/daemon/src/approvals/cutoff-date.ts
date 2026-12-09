/**
 * The day Claude Code's own (client-side) classifier requests end, as Claude
 * Code announces it (`auto_mode_check_ends`, "ends by January 15, 2027").
 * The one place the date lives (no imports, so any approvals file can use it).
 */
export const CLASSIFIER_CUTOFF_DATE = "2027-01-15";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTHS_LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function parts(date: string): [number, number, number] {
  const [y, m, d] = date.split("-").map(Number);
  return [y ?? 0, (m ?? 1) - 1, d ?? 1];
}

/** "15 Jan 2027", for the UI. */
export function classifierCutoffLabel(date = CLASSIFIER_CUTOFF_DATE): string {
  const [y, m, d] = parts(date);
  return `${d} ${MONTHS[m]} ${y}`;
}

/** "January 15, 2027", as Claude Code words it. */
export function classifierCutoffLongLabel(date = CLASSIFIER_CUTOFF_DATE): string {
  const [y, m, d] = parts(date);
  return `${MONTHS_LONG[m]} ${d}, ${y}`;
}

/** Whether the cutoff has come, on `now` (ms since the epoch: the daemon's clock, or a test's). The day starts at 00:00 UTC. */
export function classifierEnded(now: number, date = CLASSIFIER_CUTOFF_DATE): boolean {
  return now >= Date.parse(`${date}T00:00:00Z`);
}
