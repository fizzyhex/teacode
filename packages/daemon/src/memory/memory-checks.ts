import { MEMORY_TYPES, type MemoryType } from "./memory-store.ts";

/**
 * Deterministic auto-fixes for what an agent saves. Each returns the fixed
 * value and, when it changed something worth saying, a short `fixed:` line
 * for the tool result, so the agent learns the convention without a retry.
 */

const NAME_MAX = 64;

/** `No Commit Trailers.md` -> `no-commit-trailers`; empty when nothing usable is left. */
export function normalizeName(raw: string): string {
  return raw
    .trim()
    .replace(/\.md$/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, NAME_MAX)
    .replace(/-+$/, "");
}

const TYPE_ALIASES: Record<string, MemoryType> = {
  users: "user",
  feedbacks: "feedback",
  projects: "project",
  references: "reference",
  ref: "reference",
  refs: "reference",
  proj: "project",
};

/** A type as given (any case, plural, a short form) as one of the four; null when it isn't one. */
export function normalizeType(raw: string | undefined): MemoryType | null {
  const t = (raw ?? "").trim().toLowerCase();
  if ((MEMORY_TYPES as readonly string[]).includes(t)) return t as MemoryType;
  return TYPE_ALIASES[t] ?? null;
}

/** One line, no wrapping quotes. */
export function normalizeDescription(raw: string): string {
  let d = raw.replace(/\s+/g, " ").trim();
  if (d.length >= 2 && ((d.startsWith('"') && d.endsWith('"')) || (d.startsWith("'") && d.endsWith("'")))) {
    d = d.slice(1, -1).trim();
  }
  return d;
}

/**
 * The body as stored: plain `Why:` / `How to apply:` labels made bold (the
 * format the help asks for), `[[name.md]]` links without the extension.
 */
export function normalizeBody(raw: string, names: ReadonlySet<string>): { body: string; fixes: string[] } {
  const fixes: string[] = [];
  let body = raw.replace(/\r\n/g, "\n").trim();
  const labelled = body.replace(/^([ \t]*)(?:\*\*|__)?(Why|How to apply)(?:\*\*|__)?\s*:(?:\*\*|__)?[ \t]*/gim, (_m, lead: string, label: string) => {
    const canon = label.toLowerCase() === "why" ? "Why" : "How to apply";
    return `${lead}**${canon}:** `;
  });
  if (labelled !== body) body = labelled.replace(/[ \t]+$/gm, "");
  body = body.replace(/\[\[([^\]\n]+?)\]\]/g, (whole, inner: string) => {
    const stem = inner.trim().replace(/\.md$/i, "");
    const fixed = normalizeName(stem);
    if (fixed && fixed !== inner.trim() && (names.has(fixed) || /\.md$/i.test(inner.trim()))) {
      fixes.push(`[[${inner}]] -> [[${fixed}]]`);
      return `[[${fixed}]]`;
    }
    return whole;
  });
  return { body, fixes };
}

// ---------------------------------------------------------------------------
// Hints: things that may need rewriting, said in the tool result. Each is a
// deterministic check; whether it is worth saying was measured live (see
// scripts/memory-eval.ts), and only the ones that helped are switched on.

/**
 * Hint ids, for turning them on and off in evals. stale-path marks a
 * remembered path that is gone (in the index note and `show`); the others
 * are said on a save.
 */
export type MemoryHint = "stale-path" | "near-duplicate" | "missing-path" | "help-first";

/** Text without fenced or inline code (examples are not claims). */
function prose(text: string): string {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function isoDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function addDays(d: Date, n: number): Date {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
}

/**
 * Relative dates ("next Monday", "tomorrow", "in 3 days") with the absolute
 * date each most likely means, counted from `now`. A memory outlives the day
 * it was written, so "next Monday" goes wrong a week later.
 */
export function relativeDates(text: string, now: Date): Array<{ phrase: string; date?: string }> {
  const found: Array<{ phrase: string; date?: string }> = [];
  const seen = new Set<string>();
  const re =
    /\b(today|tonight|tomorrow|yesterday|(?:this|next|last|coming)\s+(?:week|month|year|weekend|sunday|monday|tuesday|wednesday|thursday|friday|saturday)|in\s+(\d+)\s+days?|(\d+)\s+days?\s+ago)\b/gi;
  for (const m of prose(text).matchAll(re)) {
    const phrase = m[1]!;
    const key = phrase.toLowerCase().replace(/\s+/g, " ");
    if (seen.has(key)) continue;
    seen.add(key);
    let date: Date | undefined;
    if (key === "today" || key === "tonight") date = now;
    else if (key === "tomorrow") date = addDays(now, 1);
    else if (key === "yesterday") date = addDays(now, -1);
    else if (m[2]) date = addDays(now, Number(m[2]));
    else if (m[3]) date = addDays(now, -Number(m[3]));
    else {
      const [which, unit] = key.split(" ") as [string, string];
      const wd = WEEKDAYS.indexOf(unit);
      if (wd >= 0) {
        const ahead = (wd - now.getDay() + 7) % 7;
        if (which === "last") date = addDays(now, -(((now.getDay() - wd + 7) % 7) || 7));
        // "next Friday" on a Thursday may be tomorrow or in eight days: no date.
        else if (which === "next") date = ahead === 0 ? addDays(now, 7) : ahead < 7 - ((now.getDay() + 6) % 7) ? undefined : addDays(now, ahead);
        else date = addDays(now, ahead);
      } else if (unit === "week" && which !== "this") {
        // The Monday of that week.
        const monday = addDays(now, -((now.getDay() + 6) % 7));
        date = addDays(monday, which === "last" ? -7 : 7);
      }
    }
    found.push({ phrase, ...(date ? { date: isoDate(date) } : {}) });
  }
  return found;
}

/**
 * Relative dates with the date they mean added: "starts next Monday" ->
 * "starts next Monday (2026-12-14)". Code is left alone, and so is a
 * phrase already followed by a date.
 */
export function dateRelatives(text: string, now: Date): { text: string; fixes: string[] } {
  const fixes: string[] = [];
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]*`)/);
  for (let i = 0; i < parts.length; i += 2) {
    const dates = new Map(
      relativeDates(parts[i]!, now)
        .filter((d) => d.date)
        .map((d) => [d.phrase.toLowerCase().replace(/\s+/g, " "), d.date!]),
    );
    if (dates.size === 0) continue;
    parts[i] = parts[i]!.replace(RELATIVE_DATE, (phrase: string, _a, _b, offset: number, all: string) => {
      const date = dates.get(phrase.toLowerCase().replace(/\s+/g, " "));
      if (!date || /^\s*\(?\d{4}-\d{2}-\d{2}/.test(all.slice(offset + phrase.length))) return phrase;
      fixes.push(`"${phrase}" -> "${phrase} (${date})"`);
      return `${phrase} (${date})`;
    });
  }
  return { text: parts.join(""), fixes };
}

const RELATIVE_DATE =
  /\b(?:today|tonight|tomorrow|yesterday|(?:this|next|last|coming)\s+(?:week|month|year|weekend|sunday|monday|tuesday|wednesday|thursday|friday|saturday)|in\s+(\d+)\s+days?|(\d+)\s+days?\s+ago)\b/gi;

const STOPWORDS = new Set(
  "a an the and or of to in on for with that this is are be use uses using user users when always never not no do don't dont it its by as at from into our my your their them they you i we".split(" "),
);

function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w))
      .map((w) => w.replace(/(?:ing|ed|es|s)$/, "")),
  );
}

/**
 * How much two memories say the same thing, from their names and
 * descriptions: the share of the shorter one's words the other has too.
 */
export function overlap(a: string, b: string): number {
  const wa = words(a);
  const wb = words(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared++;
  return shared < 2 ? 0 : shared / Math.min(wa.size, wb.size);
}

/** At or above this overlap, a new memory probably repeats an existing one. */
export const NEAR_DUPLICATE = 0.6;

/**
 * Local paths a memory names: code spans and bare words with a slash and a
 * file extension, or ending in a slash (`src/auth/session.ts`, `./scripts/`,
 * `C:\\work\\x.md`). URLs, globs and placeholders are left out.
 */
export function mentionedPaths(text: string): string[] {
  const out = new Set<string>();
  const candidates: string[] = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) candidates.push(m[1]!.trim());
  for (const m of text.replace(/`[^`\n]*`/g, " ").matchAll(/(?:^|[\s(])((?:[A-Za-z]:)?[\w.~-]*[\\/][\w.\\/-]*\w)(?=[\s),.;:]|$)/g)) candidates.push(m[1]!);
  for (let c of candidates) {
    c = c.replace(/[),.;:]+$/, "");
    if (/\s/.test(c) || /^[a-z][a-z0-9+.-]*:\/\//i.test(c) || /[*?{}<>$%]/.test(c)) continue;
    if (!/[\\/]/.test(c)) continue;
    const last = c.split(/[\\/]/).filter(Boolean).pop() ?? "";
    if (!/\.[A-Za-z0-9]{1,8}$/.test(last) && !/[\\/]$/.test(c)) continue;
    // `a/b` package names and ratios: a file path has an extension or a trailing slash (checked above).
    out.add(c);
  }
  return [...out];
}
