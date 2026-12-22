/** Codex's counts, taken apart so no token is in two of them. `reasoning` is the part of `output` that was thinking. */
export interface CodexTokens {
  /** Read fresh: neither from the cache nor written to it. */
  input: number;
  cached: number;
  written: number;
  output: number;
  reasoning: number;
}

const KEYS = ["input", "cached", "written", "output", "reasoning"] as const;
const each = (fn: (k: (typeof KEYS)[number]) => number) => Object.fromEntries(KEYS.map((k) => [k, fn(k)])) as unknown as CodexTokens;
const plus = (a: CodexTokens, b: CodexTokens) => each((k) => a[k] + b[k]);
const minus = (a: CodexTokens, b: CodexTokens) => each((k) => Math.max(0, a[k] - b[k]));
const sum = (t: CodexTokens) => t.input + t.cached + t.written + t.output;
export const NO_TOKENS = each(() => 0);

/**
 * A `TokenUsageBreakdown`. Its `totalTokens` is input + output: `inputTokens`
 * holds the cached and cache-written ones, `outputTokens` the reasoning ones.
 */
export function codexTokens(raw: unknown): CodexTokens | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const n = (k: string) => (typeof b[k] === "number" ? Math.max(0, b[k]) : 0);
  if (typeof b.inputTokens !== "number" && typeof b.outputTokens !== "number") return null;
  const cached = n("cachedInputTokens");
  const written = n("cacheWriteInputTokens");
  return { input: Math.max(0, n("inputTokens") - cached - written), cached, written, output: n("outputTokens"), reasoning: n("reasoningOutputTokens") };
}

/**
 * What one turn used, from the thread's `tokenUsage` notifications: `last` is
 * one model call and `total` the whole thread's, so a turn is the total now
 * less the total before it. Repeated notifications change nothing (Codex also
 * repeats a thread's last one as its next turn starts).
 */
export class CodexTurnUsage {
  /** Used in this turn up to `seen`. */
  private counted = NO_TOKENS;
  /** The thread's total at the last notification; before the first, as known from earlier turns. */
  private seen: CodexTokens | undefined;
  /** Calls counted from `last` alone since then. */
  private loose = NO_TOKENS;
  private lastLoose = "";
  private started = false;

  /** `before`: the thread's total so far; undefined when nobody said (a thread resumed from an earlier run). */
  constructor(before?: CodexTokens) {
    this.seen = before;
  }

  /** The thread's total before this turn, told late (a resumed thread says where it left off). False when that was known. */
  startFrom(total: CodexTokens): boolean {
    if (this.started || this.seen) return false;
    this.seen = total;
    return true;
  }

  add(usage: { last?: unknown; total?: unknown }): void {
    const last = codexTokens(usage.last);
    const total = codexTokens(usage.total);
    if (total) {
      // The thread as it was before this call. Another client may have used it since we last heard.
      const beforeCall = last ? minus(total, last) : undefined;
      let from = this.seen;
      if (!from || sum(total) < sum(from)) from = beforeCall ?? (this.started ? NO_TOKENS : total);
      else if (!this.started && beforeCall && sum(beforeCall) > sum(from)) from = beforeCall;
      this.counted = plus(this.counted, minus(total, from));
      this.seen = total;
      this.loose = NO_TOKENS;
      this.lastLoose = "";
    } else if (last) {
      // No total to go by: the same figures again are the same call.
      const key = JSON.stringify(last);
      if (key !== this.lastLoose) this.loose = plus(this.loose, last);
      this.lastLoose = key;
    } else return;
    this.started = true;
  }

  /** Undefined until the turn used something. */
  get spent(): CodexTokens | undefined {
    const all = plus(this.counted, this.loose);
    return sum(all) > 0 ? all : undefined;
  }
}
