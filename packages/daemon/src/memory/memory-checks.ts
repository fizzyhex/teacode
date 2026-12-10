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
