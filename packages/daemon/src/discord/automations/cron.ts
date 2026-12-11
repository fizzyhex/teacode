// A small 5-field cron (minute hour day-of-month month day-of-week), in the
// daemon's local time. Lists, ranges, steps and names (jan, mon) work, plus
// @hourly, @daily, @weekly, @monthly and @yearly. When both day fields are
// restricted, either may match (as in Vixie cron).

export interface CronSpec {
  source: string;
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  /** `*` in day-of-month / day-of-week (decides how the two combine). */
  anyDay: boolean;
  anyWeekday: boolean;
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface Field {
  name: string;
  min: number;
  max: number;
  names?: string[];
  /** The first name's number (months start at 1). */
  nameBase?: number;
}

const FIELDS: Field[] = [
  { name: "minute", min: 0, max: 59 },
  { name: "hour", min: 0, max: 23 },
  { name: "day of month", min: 1, max: 31 },
  { name: "month", min: 1, max: 12, names: MONTHS, nameBase: 1 },
  // 7 is Sunday too.
  { name: "day of week", min: 0, max: 7, names: WEEKDAYS, nameBase: 0 },
];

function value(raw: string, f: Field): number {
  const lower = raw.toLowerCase();
  const named = f.names?.indexOf(lower) ?? -1;
  if (named >= 0) return named + (f.nameBase ?? 0);
  if (!/^\d+$/.test(raw)) throw new Error(`Bad ${f.name} in cron: ${raw}`);
  const n = Number.parseInt(raw, 10);
  if (n < f.min || n > f.max) throw new Error(`The ${f.name} ${n} is outside ${f.min}-${f.max}`);
  return n;
}

function field(raw: string, f: Field): Set<number> {
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    if (!part) throw new Error(`Empty list item in the cron ${f.name}`);
    const [range, stepRaw, extra] = part.split("/");
    if (extra !== undefined) throw new Error(`Bad step in cron: ${part}`);
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw) || Number.parseInt(stepRaw, 10) < 1) throw new Error(`Bad step in cron: ${part}`);
      step = Number.parseInt(stepRaw, 10);
    }
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = f.min;
      hi = f.max;
    } else if (range!.includes("-")) {
      const [a, b] = range!.split("-");
      lo = value(a ?? "", f);
      hi = value(b ?? "", f);
      if (hi < lo) throw new Error(`Backwards range in cron: ${part}`);
    } else {
      lo = value(range!, f);
      // `5/15`: from 5 to the end, every 15.
      hi = stepRaw !== undefined ? f.max : lo;
    }
    for (let n = lo; n <= hi; n += step) out.add(n);
  }
  return out;
}

export function parseCron(expr: string): CronSpec {
  const source = expr.trim().replace(/\s+/g, " ");
  const expanded = MACROS[source.toLowerCase()] ?? source;
  const parts = expanded.split(" ");
  if (parts.length !== 5) throw new Error(`A cron has 5 fields (minute hour day month weekday), not ${parts.length}: "${expr}"`);
  const [minutes, hours, days, months, weekdays] = parts.map((p, i) => field(p, FIELDS[i]!));
  if (weekdays!.has(7)) {
    weekdays!.delete(7);
    weekdays!.add(0);
  }
  return {
    source,
    minutes: minutes!,
    hours: hours!,
    days: days!,
    months: months!,
    weekdays: weekdays!,
    anyDay: parts[2] === "*",
    anyWeekday: parts[4] === "*",
  };
}

function dayMatches(spec: CronSpec, d: Date): boolean {
  const dom = spec.days.has(d.getDate());
  const dow = spec.weekdays.has(d.getDay());
  if (spec.anyDay && spec.anyWeekday) return true;
  if (spec.anyDay) return dow;
  if (spec.anyWeekday) return dom;
  return dom || dow;
}

/** Searching further than this finds nothing (`0 0 31 2 *`). */
const MAX_STEPS = 50_000;

/** The first time strictly after `after` (ms) the spec fires, or null if it never does. */
export function nextCronTime(spec: CronSpec, after: number): number | null {
  const d = new Date(after);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < MAX_STEPS; i++) {
    if (!spec.months.has(d.getMonth() + 1)) {
      d.setMonth(d.getMonth() + 1, 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(spec, d)) {
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
      continue;
    }
    if (!spec.hours.has(d.getHours())) {
      d.setHours(d.getHours() + 1, 0, 0, 0);
      continue;
    }
    if (!spec.minutes.has(d.getMinutes())) {
      d.setMinutes(d.getMinutes() + 1, 0, 0);
      continue;
    }
    return d.getTime();
  }
  return null;
}

/** "every 5 minutes", or the expression itself: what a card and a list say. */
export function describeCron(spec: CronSpec): string {
  const m = /^\*\/(\d+) \* \* \* \*$/.exec(spec.source);
  if (m) return `every ${m[1]} minutes`;
  if (spec.source === "* * * * *") return "every minute";
  const macro = Object.entries(MACROS).find(([k]) => k === spec.source.toLowerCase());
  if (macro) return macro[0].slice(1);
  return `cron ${spec.source}`;
}
