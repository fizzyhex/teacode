import type { ProviderUsage, UsageResetOutcome, UsageWindow } from "@teacode/protocol";

/**
 * Account usage per provider, as its own CLI reports it (no model turn is
 * spent). The parsers turn each vendor's answer into one shape; `UsageTracker`
 * keeps the last answer and decides when to ask again.
 */

/** What a provider reported; the tracker adds the id and the time. */
export type UsageReading = Omit<ProviderUsage, "providerId" | "checkedAt">;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj).filter((o): o is Obj => o !== undefined) : []);
const percent = (n: number): number => Math.max(0, Math.min(100, Math.round(n * 10) / 10));

/** An ISO time from an ISO string or unix seconds; the epoch means "not started". */
function isoTime(v: unknown): string | undefined {
  const ms = typeof v === "number" ? v * 1000 : typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
}

/** "max" → "Max"; "self_serve_business" → "Self serve business". */
function planName(v: unknown): string | undefined {
  const s = str(v)?.replace(/_/g, " ");
  return s && s !== "unknown" ? s[0]!.toUpperCase() + s.slice(1) : undefined;
}

/** Claude Code's `get_usage` control response. */
export function claudeUsage(res: Obj): UsageReading | null {
  const limits = obj(res.rate_limits);
  if (res.rate_limits_available !== true || !limits) return null;
  const windows: UsageWindow[] = [];
  const add = (id: string, label: string, raw: unknown) => {
    const w = obj(raw);
    const used = num(w?.utilization_precise) ?? num(w?.utilization);
    if (w && used !== undefined) windows.push({ id, label, usedPercent: percent(used), resetsAt: isoTime(w.resets_at) });
  };
  add("five_hour", "5-hour", limits.five_hour);
  add("seven_day", "Weekly", limits.seven_day);
  add("seven_day_opus", "Weekly · Opus", limits.seven_day_opus);
  add("seven_day_sonnet", "Weekly · Sonnet", limits.seven_day_sonnet);
  for (const m of list(limits.model_scoped)) {
    const name = str(m.display_name);
    const label = `Weekly · ${name}`;
    if (name && !windows.some((w) => w.label === label)) add(`model:${name}`, label, m);
  }
  const facts: ProviderUsage["facts"] = [];
  // Only worth a line when more than one surface shares the week.
  const surfaces = list(obj(limits.seven_day_breakdown)?.rows).filter((r) => (num(r.percent_of_limit) ?? 0) > 0);
  if (surfaces.length > 1) {
    for (const r of surfaces) facts.push({ label: `${str(r.display_name) ?? str(r.key)} this week`, value: `${Math.round(num(r.percent_of_limit)!)}%` });
  }
  const extra = obj(limits.extra_usage);
  if (extra?.is_enabled === true) {
    const used = num(extra.utilization);
    facts.push({ label: "Extra usage", value: used === undefined ? "On" : `${Math.round(used)}% of its limit` });
  }
  return { plan: planName(res.subscription_type), windows, facts };
}

function codexWindowLabel(mins: number | undefined, key: string): string {
  if (!mins) return key === "primary" ? "Current" : "Longer term";
  if (Math.abs(mins - 300) <= 1) return "5-hour";
  if (Math.abs(mins - 10_080) <= 1) return "Weekly";
  if (mins >= 40_000 && mins <= 45_000) return "Monthly";
  return mins >= 1440 ? `${Math.round(mins / 1440)}-day` : `${Math.max(1, Math.round(mins / 60))}-hour`;
}

/** Codex's `account/rateLimits/read` response. */
export function codexUsage(res: Obj): UsageReading | null {
  const main = obj(res.rateLimits);
  if (!main) return null;
  const buckets = Object.entries(obj(res.rateLimitsByLimitId) ?? {})
    .map(([id, b]) => [id, obj(b)] as const)
    .filter((e): e is readonly [string, Obj] => e[1] !== undefined);
  const all: ReadonlyArray<readonly [string, Obj]> = buckets.length > 0 ? buckets : [[str(main.limitId) ?? "codex", main]];
  const windows: UsageWindow[] = [];
  for (const [id, bucket] of all) {
    // The account's main limit needs no heading; a model's own limit is named.
    const group = id === (str(main.limitId) ?? "codex") ? undefined : (str(bucket.limitName) ?? id);
    for (const key of ["primary", "secondary"]) {
      const w = obj(bucket[key]);
      const used = num(w?.usedPercent);
      if (!w || used === undefined) continue;
      windows.push({ id: `${id}:${key}`, label: codexWindowLabel(num(w.windowDurationMins), key), group, usedPercent: percent(used), resetsAt: isoTime(w.resetsAt) });
    }
  }
  const facts: ProviderUsage["facts"] = [];
  const credits = obj(main.credits);
  if (credits?.unlimited === true) facts.push({ label: "Credits", value: "Unlimited" });
  else if (credits?.hasCredits === true && str(credits.balance)) facts.push({ label: "Credits", value: str(credits.balance)! });
  const summary = obj(res.rateLimitResetCredits);
  const resets = summary
    ? {
        available: Math.max(0, Math.trunc(Number(summary.availableCount) || 0)),
        credits: list(summary.credits)
          .filter((c) => c.status === "available" && str(c.id))
          .map((c) => ({ id: str(c.id)!, title: str(c.title), description: str(c.description), expiresAt: isoTime(c.expiresAt) }))
          // The one that runs out first is the one to use first.
          .sort((a, b) => (a.expiresAt ?? "9").localeCompare(b.expiresAt ?? "9")),
      }
    : undefined;
  return { plan: planName(main.planType), windows, facts, resets };
}

/** `agy usage --json`: model groups, each with its own windows. */
export function agyUsage(res: Obj): UsageReading | null {
  const groups = list(obj(obj(res.command)?.data)?.groups);
  const windows: UsageWindow[] = [];
  for (const g of groups) {
    for (const b of list(g.buckets)) {
      const left = num(b.remaining_fraction);
      if (left === undefined) continue;
      const kind = str(b.window);
      const label = kind === "weekly" ? "Weekly" : kind === "5h" ? "5-hour" : (kind ?? str(b.name) ?? "Limit");
      windows.push({
        id: str(b.id) ?? `${str(g.name)}:${label}`,
        label,
        group: groups.length > 1 ? str(g.name)?.replace(/ Models$/, " models") : undefined,
        usedPercent: percent((1 - left) * 100),
        resetsAt: isoTime(b.reset_time),
      });
    }
  }
  return windows.length > 0 ? { windows, facts: [] } : null;
}

export interface UsageSource {
  /** Null: this account has no usage limits to show (an API key, signed out). */
  read: () => Promise<UsageReading | null>;
  consumeReset?: (idempotencyKey: string, creditId?: string) => Promise<UsageResetOutcome>;
}

/** A turn's end asks again at most this often. */
const MIN_INTERVAL_MS = 60_000;

/** The last usage each provider reported, and when to ask again. */
export class UsageTracker {
  private readonly last = new Map<string, ProviderUsage>();
  private readonly triedAt = new Map<string, number>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    /** The source for `id`, or null while that provider can't be asked. */
    private readonly source: (id: string) => UsageSource | null,
    private readonly ids: readonly string[],
    private readonly changed: (usage: ProviderUsage[]) => void,
    private readonly minIntervalMs = MIN_INTERVAL_MS,
  ) {}

  list(): ProviderUsage[] {
    return this.ids.flatMap((id) => this.last.get(id) ?? []);
  }

  /** Asks every provider whose answer is older than `maxAgeMs`. */
  async refresh(maxAgeMs = 0): Promise<ProviderUsage[]> {
    const due = this.ids.filter((id) => Date.now() - (this.triedAt.get(id) ?? -Infinity) >= maxAgeMs);
    await Promise.all(due.map((id) => this.ask(id)));
    return this.list();
  }

  /** A turn on `id` ended: its usage moved. Bursts of turns share one question. */
  touch(id: string): void {
    if (!this.ids.includes(id) || this.timers.has(id)) return;
    const wait = Math.max(0, (this.triedAt.get(id) ?? -Infinity) + this.minIntervalMs - Date.now());
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void this.ask(id);
    }, wait);
    timer.unref?.();
    this.timers.set(id, timer);
  }

  async consumeReset(id: string, idempotencyKey: string, creditId?: string): Promise<{ outcome: UsageResetOutcome; usage: ProviderUsage[] }> {
    const source = this.source(id);
    if (!source?.consumeReset) throw new Error("This provider has no usage resets to use.");
    const outcome = await source.consumeReset(idempotencyKey, creditId);
    // An answer asked for before the reset would bring the old numbers back.
    await this.running.get(id);
    await this.ask(id);
    return { outcome, usage: this.list() };
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  private ask(id: string): Promise<void> {
    const running = this.running.get(id);
    if (running) return running;
    const source = this.source(id);
    if (!source) return Promise.resolve();
    this.triedAt.set(id, Date.now());
    const p = source
      .read()
      .then(
        (reading) => {
          if (reading) this.last.set(id, { providerId: id, checkedAt: new Date().toISOString(), ...reading });
          else this.last.delete(id);
        },
        // Offline or a slow CLI: the last answer stays, with the time it's from.
        () => {},
      )
      .finally(() => {
        this.running.delete(id);
        this.changed(this.list());
      });
    this.running.set(id, p);
    return p;
  }
}
