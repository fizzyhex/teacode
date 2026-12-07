// Pure helpers for the composer: `@` mentions (agents and files), `$` macros,
// and the model a message goes to. They mirror the desktop composer
// (crates/teacode-ui/src/input.rs, app.rs, app/files.rs) so the daemon reads
// a phone message exactly like a desktop one.

import type { FileRef, Mention, ModelInfo } from "./protocol.ts";

export type ReasoningLevel = NonNullable<Mention["reasoning"]>;

export interface ActiveQuery {
  /** Where the trigger character (`@` or `$`) sits. */
  start: number;
  /** The caret. */
  end: number;
  query: string;
}

/** The `@query` being typed at `cursor`, if any. */
export function activeMentionQuery(text: string, cursor: number): ActiveQuery | null {
  const before = text.slice(0, cursor);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1]!)) return null;
  const query = before.slice(at + 1);
  if (!/^[\p{L}\p{N}._\-/]*$/u.test(query)) return null;
  return { start: at, end: cursor, query };
}

/** The `$query` being typed at `cursor`, if any. */
export function activeMacroQuery(text: string, cursor: number): ActiveQuery | null {
  const before = text.slice(0, cursor);
  const dollar = before.lastIndexOf("$");
  if (dollar < 0) return null;
  const prev = dollar > 0 ? before[dollar - 1]! : null;
  if (prev !== null && !/[\s(["']/.test(prev)) return null;
  const query = before.slice(dollar + 1);
  if (query && !/^[A-Za-z][A-Za-z0-9_:-]*$/.test(query)) return null;
  return { start: dollar, end: cursor, query };
}

/** Replace `[start, end)` with `token` plus a trailing space; returns the new text and caret. */
export function insertToken(
  text: string,
  start: number,
  end: number,
  token: string,
): { text: string; cursor: number } {
  const after = text.slice(end);
  const insert = after.startsWith(" ") ? token : `${token} `;
  const next = text.slice(0, start) + insert + after;
  return { text: next, cursor: start + insert.length + (after.startsWith(" ") ? 1 : 0) };
}

export function usableModels(models: ModelInfo[]): ModelInfo[] {
  return models.filter((m) => !m.placeholder);
}

/** Unique agent aliases in model order. */
export function uniqueAliases(models: ModelInfo[]): string[] {
  const out: string[] = [];
  for (const m of models) {
    if (!out.some((a) => a.toLowerCase() === m.agentAlias.toLowerCase())) out.push(m.agentAlias);
  }
  return out;
}

/** Models matching `query`, best first (same ranking as the desktop picker). */
export function searchModels(models: ModelInfo[], query: string): ModelInfo[] {
  const q = query.trim().toLowerCase();
  const usable = usableModels(models);
  if (!q) return usable;
  const scored: Array<[number, number, ModelInfo]> = [];
  usable.forEach((m, i) => {
    const alias = m.agentAlias.toLowerCase();
    const name = m.displayName.toLowerCase();
    const id = m.id.toLowerCase();
    let score: number;
    if (alias.startsWith(q)) score = 0;
    else if (name.startsWith(q) || id.startsWith(q)) score = 1;
    else if (name.includes(q) || id.includes(q) || alias.includes(q) || m.provider.toLowerCase().includes(q)) score = 2;
    else return;
    scored.push([score, i, m]);
  });
  scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return scored.map((s) => s[2]);
}

/** `@alias` tokens for known aliases, in text order. */
export function mentionTokens(
  text: string,
  aliases: string[],
): Array<{ start: number; end: number; alias: string }> {
  const out: Array<{ start: number; end: number; alias: string }> = [];
  // Longest first, so `@Gemini Researcher` wins over `@Gemini`.
  const byLength = [...aliases].sort((a, b) => b.length - a.length);
  const lower = text.toLowerCase();
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    if (i > 0 && !/\s/.test(text[i - 1]!)) continue;
    const alias = byLength.find((a) => {
      if (!lower.startsWith(a.toLowerCase(), i + 1)) return false;
      const next = text[i + 1 + a.length];
      return next === undefined || !/[\p{L}\p{N}._-]/u.test(next);
    });
    if (alias) out.push({ start: i, end: i + 1 + alias.length, alias });
  }
  return out;
}

export type TextPart = { text: string; kind: "text" | "agent" | "file" };

/** Split a sent message into plain text and `@agent` / `@file` tokens, for highlighting. */
export function splitMentions(text: string, agentAliases: string[], fileLabels: string[]): TextPart[] {
  const files = new Set(fileLabels.map((l) => l.toLowerCase()));
  const parts: TextPart[] = [];
  let at = 0;
  for (const t of mentionTokens(text, [...agentAliases, ...fileLabels])) {
    if (t.start > at) parts.push({ text: text.slice(at, t.start), kind: "text" });
    parts.push({ text: text.slice(t.start, t.end), kind: files.has(t.alias.toLowerCase()) ? "file" : "agent" });
    at = t.end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), kind: "text" });
  return parts;
}

/** Whether `@label` stands as a whole token in `text` (the daemon's rule, see withFilePaths). */
export function hasFileToken(text: string, label: string): boolean {
  const escaped = `@${label}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|\\s)${escaped}(?=$|[\\s,;:!?).])`).test(text);
}

/** The files still mentioned in `text`. */
export function presentFiles(text: string, files: FileRef[]): FileRef[] {
  return files.filter((f) => hasFileToken(text, f.label));
}

/**
 * The name a file goes by in the composer: its own name, or `parent/name`
 * when another mentioned file already uses that name.
 */
export function fileLabel(relPath: string, absolutePath: string, existing: FileRef[]): string {
  const parts = relPath.split("/").filter(Boolean);
  const name = parts[parts.length - 1] ?? relPath;
  const clash = existing.some((f) => f.label === name && f.path !== absolutePath);
  if (clash && parts.length >= 2) return `${parts[parts.length - 2]}/${name}`;
  return name;
}

export function reasoningLevels(m: ModelInfo): ReasoningLevel[] {
  if (!m.supportsReasoning) return [];
  if (m.supportedReasoningLevels && m.supportedReasoningLevels.length > 0) return m.supportedReasoningLevels;
  return ["none", "low", "medium", "high", "xhigh"];
}

export function clampReasoning(m: ModelInfo, level: ReasoningLevel | undefined): ReasoningLevel {
  if (!m.supportsReasoning) return "none";
  const levels = reasoningLevels(m);
  if (level && levels.includes(level)) return level;
  if (levels.includes(m.defaultReasoning)) return m.defaultReasoning;
  return levels[0] ?? m.defaultReasoning;
}

export function reasoningLabel(level: ReasoningLevel): string {
  return level === "none" ? "off" : level === "medium" ? "med" : level;
}

/** The mention that sends to `model` at `reasoning`. */
export function mentionFor(model: ModelInfo, reasoning?: ReasoningLevel): Mention {
  return {
    agent: model.agentAlias,
    provider: model.provider,
    model: model.id,
    ...(model.supportsReasoning ? { reasoning: clampReasoning(model, reasoning) } : {}),
  };
}

/** The model a mention points at, if it's in the catalogue. */
export function modelForMention(models: ModelInfo[], m: Mention | null | undefined): ModelInfo | null {
  if (!m) return null;
  if (m.model) {
    const id = m.model.toLowerCase();
    const found = models.find((x) => x.id.toLowerCase() === id && (!m.provider || x.provider === m.provider));
    if (found) return found;
  }
  return models.find((x) => x.agentAlias.toLowerCase() === m.agent.toLowerCase() && !x.placeholder) ?? null;
}

/** Per-alias model choices made in the `@` picker or the model sheet. */
export type MentionOverrides = Record<string, Mention>;

/**
 * The mentions to send for `text`: one per `@alias` token, with the model
 * picked for it (or that alias's first model).
 */
export function mentionsFromText(text: string, models: ModelInfo[], overrides: MentionOverrides): Mention[] {
  const usable = usableModels(models);
  const out: Mention[] = [];
  for (const t of mentionTokens(text, uniqueAliases(usable))) {
    if (out.some((m) => m.agent.toLowerCase() === t.alias.toLowerCase())) continue;
    const picked = overrides[t.alias.toLowerCase()];
    if (picked) {
      out.push(picked);
      continue;
    }
    const model = usable.find((m) => m.agentAlias.toLowerCase() === t.alias.toLowerCase());
    out.push(model ? mentionFor(model) : { agent: t.alias });
  }
  return out;
}
