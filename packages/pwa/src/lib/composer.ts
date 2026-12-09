// Pure helpers for the composer: `@` mentions (agents, models, reasoning tiers,
// and files), `$` macros, `/` slash commands, and the model a message goes to.
// They mirror the desktop composer (crates/teacode-ui/src/input.rs, util.rs,
// app.rs, app/commands.rs) so the daemon reads a phone message like a desktop one.

import type { FileRef, Mention, ModelInfo } from "./protocol.ts";
import { providerLabel } from "./providers.ts";

export type ReasoningLevel = NonNullable<Mention["reasoning"]>;

export interface ActiveQuery {
  /** Where the trigger character (`@`, `$`, or `/`) sits. */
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

/**
 * Mention query detector that also supports multi-word model/tier searches like
 * `@sonnet low` or `@claude sonnet high` without reopening the picker when typing
 * normal prose after an already-accepted `@Agent ` mention.
 * Mirrors `active_mention_query_for_models` in `crates/teacode-ui/src/input.rs`.
 */
export function activeMentionQueryForModels(
  text: string,
  cursor: number,
  models: ModelInfo[],
  activeAtStart: number | null = null,
): ActiveQuery | null {
  const clamped = Math.min(cursor, text.length);
  const before = text.slice(0, clamped);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before[at - 1]!)) return null;
  const query = before.slice(at + 1);
  if (!/^[\p{L}\p{N}._\-:/ ]*$/u.test(query)) return null;
  if (!query.includes(" ")) {
    return { start: at, end: clamped, query };
  }
  if (query.startsWith(" ") || query.includes("  ")) return null;
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 3) return null;

  const firstWord = words[0]!.toLowerCase();
  const firstIsExactAlias = usableModels(models).some(
    (m) => m.agentAlias.toLowerCase() === firstWord,
  );
  if (firstIsExactAlias && activeAtStart !== at) return null;

  if (searchPickerEntries(models, query.trim(), true).length === 0) return null;
  return { start: at, end: clamped, query };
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

/**
 * The `/command` being typed at the very start of the composer, if any.
 * Mirrors `active_slash_query` in `crates/teacode-ui/src/input.rs`.
 */
export function activeSlashQuery(text: string, cursor: number): ActiveQuery | null {
  const clamped = Math.min(cursor, text.length);
  if (clamped === 0 || !text.startsWith("/")) return null;
  const query = text.slice(1, clamped);
  if (!/^[A-Za-z0-9_-]*$/.test(query)) return null;
  return { start: 0, end: clamped, query };
}

/** Strip `/query` (and a single following space if present) from the composer. */
export function stripSlashQuery(
  text: string,
  start: number,
  end: number,
): { text: string; cursor: number } {
  const stripEnd = text[end] === " " ? end + 1 : end;
  const next = text.slice(0, start) + text.slice(stripEnd);
  return { text: next, cursor: start };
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

// ---------------------------------------------------------------------------
// Slash commands (mirrors crates/teacode-ui/src/app/commands.rs)
// ---------------------------------------------------------------------------

export type SlashCommandAction = "devices" | "mcp" | "approvals" | "schedule" | "compact" | "clear";
export type SlashCommandIcon = "laptop" | "stack" | "shield-check" | "clock" | "arrows-in-simple" | "eraser";

export interface SlashCommand {
  name: string;
  /** Its optional argument, shown after the name (`[keep]`). */
  hint?: string;
  /** The words it takes: a list (one of them), "text" (anything), none by default. */
  args?: readonly string[] | "text";
  description: string;
  /** What the card above the composer says (falls back to `description`). */
  detail?: string;
  icon: SlashCommandIcon;
  ownerOnly: boolean;
  requiresChat?: boolean;
  /** Needs drive access to the session (owners always have it). */
  requiresDrive?: boolean;
  /**
   * Acts on the session, so choosing it from the menu only types it into the
   * composer and Enter runs it. The rest (a sheet, a popover) run the moment
   * they're chosen. The single place this is decided.
   */
  runsOnSend: boolean;
  action: SlashCommandAction;
}

/**
 * Client-side slash commands available in the PWA composer.
 * Mirrors `SLASH_COMMANDS` in `crates/teacode-ui/src/app/commands.rs`
 * (minus `/ts-serve` and `/ts-share`, which the desktop owns).
 */
export const SLASH_COMMANDS: readonly SlashCommand[] = [
  {
    name: "devices",
    description: "Manage mesh and paired devices",
    icon: "laptop",
    ownerOnly: true,
    runsOnSend: false,
    action: "devices",
  },
  {
    name: "mcp",
    description: "Toggle MCP servers across devices",
    icon: "stack",
    ownerOnly: true,
    runsOnSend: false,
    action: "mcp",
  },
  {
    name: "approvals",
    description: "Choose how agents' actions are approved",
    detail: "Unrestricted, Auto review or Manual approvals, for this session or as the default, and who reviews.",
    icon: "shield-check",
    ownerOnly: true,
    runsOnSend: false,
    action: "approvals",
  },
  {
    name: "schedule",
    hint: "[message]",
    args: "text",
    description: "Schedule the current draft for later",
    detail: "Schedule the current draft for later. Whatever follows /schedule is the message.",
    icon: "clock",
    ownerOnly: false,
    requiresChat: true,
    runsOnSend: false,
    action: "schedule",
  },
  {
    name: "compact",
    hint: "[instructions]",
    args: "text",
    description: "Summarise the context to free up space",
    detail: "Summarise the context to free up space. Instructions steer the summary, e.g. /compact keep the API decisions.",
    icon: "arrows-in-simple",
    ownerOnly: false,
    requiresDrive: true,
    runsOnSend: true,
    action: "compact",
  },
  {
    name: "clear",
    hint: "[keep]",
    args: ["keep", "--keep"],
    description: "Start the conversation fresh; keep leaves the transcript visible",
    detail:
      "Start the conversation fresh: the transcript is archived (Undo is available). keep: clear the model's context but leave the transcript.",
    icon: "eraser",
    ownerOnly: false,
    requiresDrive: true,
    runsOnSend: true,
    action: "clear",
  },
];

/** The card's description. */
export function commandInfo(cmd: Pick<SlashCommand, "description" | "detail">): string {
  return cmd.detail || cmd.description;
}

/** Whether the principal may use `cmd`. */
export function slashAvailable(
  cmd: Pick<SlashCommand, "ownerOnly" | "requiresChat" | "requiresDrive">,
  isOwner: boolean,
  canChat: boolean,
  canDrive: boolean,
): boolean {
  if (cmd.ownerOnly && !isOwner) return false;
  if (cmd.requiresChat && !canChat) return false;
  if (cmd.requiresDrive && !canDrive) return false;
  return true;
}

/** A composer draft that starts with one of teacode's commands. */
export interface SlashInput {
  command: SlashCommand;
  /** What follows the name, trimmed. */
  args: string;
  /** Whether `args` is something the command takes; if not, Enter sends the draft as text. */
  valid: boolean;
}

/**
 * `/clear keep` → { command: clear, args: "keep" }. The name must be the whole
 * first word. Mirrors `parse_slash_input` in the desktop app.
 */
export function parseSlashInput(text: string, commands: readonly SlashCommand[] = SLASH_COMMANDS): SlashInput | null {
  const m = /^\s*\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!m) return null;
  const name = m[1]!.toLowerCase();
  const command = commands.find((c) => c.name === name);
  if (!command) return null;
  const args = (m[2] ?? "").trim();
  const valid =
    args === "" || command.args === "text" || (Array.isArray(command.args) && command.args.includes(args.toLowerCase()));
  return { command, args, valid };
}

/**
 * What Enter (Send) runs: the draft as one of teacode's commands the principal
 * may use, with arguments it takes. Anything else is sent as a message.
 */
export function runnableSlash(
  text: string,
  isOwner: boolean,
  canChat: boolean,
  canDrive: boolean,
  commands: readonly SlashCommand[] = SLASH_COMMANDS,
): SlashInput | null {
  const input = parseSlashInput(text, commands);
  return input && input.valid && slashAvailable(input.command, isOwner, canChat, canDrive) ? input : null;
}

/**
 * Enter in the open menu on a session command typed out in full (`/clear`):
 * the second Enter would only repeat it, so this one runs it.
 */
export function enterRunsTypedSlash(text: string, command: Pick<SlashCommand, "name" | "runsOnSend">): boolean {
  return command.runsOnSend && text.trim().toLowerCase() === `/${command.name}`;
}

/**
 * The draft after picking `command` from the menu while `[start, end)` of
 * `text` was the typed `/query`; `typedOut` is true when the pick only typed
 * the command (the caret goes after it) and false when it runs on the spot
 * (the `/query` just goes). Mirrors the desktop choose path.
 */
export function pickedSlashEdit(
  text: string,
  start: number,
  end: number,
  command: Pick<SlashCommand, "name" | "runsOnSend">,
): { text: string; cursor: number; typedOut: boolean } {
  const stripEnd = text[end] === " " ? end + 1 : end;
  const insert = command.runsOnSend ? `/${command.name} ` : "";
  return {
    text: text.slice(0, start) + insert + text.slice(stripEnd),
    cursor: start + insert.length,
    typedOut: command.runsOnSend,
  };
}

/**
 * Filters slash commands by `query` and principal permissions.
 * Prefix matches on `name` sort ahead of substring matches on `name` or `description`.
 * Mirrors `filter_slash_commands` in `crates/teacode-ui/src/app/commands.rs`.
 */
export function filterSlashCommands<
  T extends Pick<SlashCommand, "name" | "description" | "ownerOnly" | "requiresChat" | "requiresDrive"> = SlashCommand,
>(
  query: string,
  isOwner: boolean,
  canChat: boolean,
  commands: readonly T[] = SLASH_COMMANDS as unknown as readonly T[],
  canDrive: boolean = isOwner,
): T[] {
  const q = query.trim().toLowerCase();
  const scored: Array<[number, number, T]> = [];
  commands.forEach((cmd, ix) => {
    if (cmd.ownerOnly && !isOwner) return;
    if (cmd.requiresChat && !canChat) return;
    if (cmd.requiresDrive && !canDrive) return;
    if (!q) {
      scored.push([0, ix, cmd]);
      return;
    }
    const name = cmd.name.toLowerCase();
    const desc = cmd.description.toLowerCase();
    let rank: number;
    if (name.startsWith(q)) rank = 0;
    else if (name.includes(q)) rank = 1;
    else if (desc.includes(q)) rank = 2;
    else return;
    scored.push([rank, ix, cmd]);
  });
  scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return scored.map((s) => s[2]);
}

// ---------------------------------------------------------------------------
// Models, providers, and reasoning picker entries
// ---------------------------------------------------------------------------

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

/** Formats a token count like desktop `format_tokens` (`200000` -> `"200K"`, `1000000` -> `"1M"`). */
export function formatContextWindow(n: number): string {
  if (n >= 1_000_000) {
    const v = n / 1_000_000;
    return Number.isInteger(v) ? `${v}M` : `${v.toFixed(1)}M`;
  }
  if (n >= 1_000) {
    return `${Math.floor(n / 1_000)}K`;
  }
  return String(n);
}

/** Groups usable models by device (local first, then each linked peer). */
export function groupModelsByDevice(
  models: ModelInfo[],
  localName: string,
): Array<{ deviceId: string | null; deviceName: string; isLocal: boolean; items: ModelInfo[] }> {
  const groups: Array<{ deviceId: string | null; deviceName: string; isLocal: boolean; items: ModelInfo[] }> = [];
  for (const m of usableModels(models)) {
    const devId = m.device?.id ?? null;
    const existing = groups.find((g) => g.deviceId === devId);
    if (existing) {
      existing.items.push(m);
    } else {
      groups.push({
        deviceId: devId,
        deviceName: m.device?.name ?? localName,
        isLocal: devId === null,
        items: [m],
      });
    }
  }
  groups.sort((a, b) => Number(b.isLocal) - Number(a.isLocal));
  return groups;
}

/** Groups usable models by provider id, preserving first-seen provider order. */
export function groupModelsByProvider(
  models: ModelInfo[],
): Array<{ provider: string; items: ModelInfo[] }> {
  const groups: Array<{ provider: string; items: ModelInfo[] }> = [];
  for (const m of usableModels(models)) {
    const key = m.provider.toLowerCase();
    const existing = groups.find((g) => g.provider.toLowerCase() === key);
    if (existing) existing.items.push(m);
    else groups.push({ provider: m.provider, items: [m] });
  }
  return groups;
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
    const nick = m.nickname?.toLowerCase() ?? "";
    let score: number;
    if (alias.startsWith(q) || (nick && nick.startsWith(q))) score = 0;
    else if (name.startsWith(q) || id.startsWith(q)) score = 1;
    else if (name.includes(q) || id.includes(q) || alias.includes(q) || nick.includes(q) || m.provider.toLowerCase().includes(q)) score = 2;
    else return;
    scored.push([score, i, m]);
  });
  scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return scored.map((s) => s[2]);
}

export interface PickerEntry {
  model: ModelInfo;
  /** `ReasoningLevel` for a reasoning-variant row, `null` for the base model row. */
  reasoning: ReasoningLevel | null;
}

/** Parses a reasoning tier token (exact, or prefix when `allowPrefix` is true). */
export function matchReasoningToken(token: string, allowPrefix: boolean): ReasoningLevel[] {
  const t = token.trim().toLowerCase();
  if (!t) return [];
  const exact: Record<string, ReasoningLevel> = {
    none: "none",
    off: "none",
    low: "low",
    lo: "low",
    med: "medium",
    medium: "medium",
    high: "high",
    hi: "high",
    xhigh: "xhigh",
    xh: "xhigh",
    max: "xhigh",
  };
  if (exact[t]) return [exact[t]!];
  if (!allowPrefix) return [];

  const candidates: Array<[ReasoningLevel, string[]]> = [
    ["none", ["off", "none"]],
    ["low", ["low"]],
    ["medium", ["medium", "med"]],
    ["high", ["high"]],
    ["xhigh", ["xhigh", "max"]],
  ];
  return candidates.filter(([, aliases]) => aliases.some((a) => a.startsWith(t))).map(([lvl]) => lvl);
}

/**
 * Builds `@` autofill entries for `query`, mirroring `search_picker_entries`
 * in `crates/teacode-ui/src/util.rs`:
 * - Empty query (or `!expandVariants`): 1 base row per matching model.
 * - Model + reasoning filter (e.g. `sonnet low`, `sonnet-h`): direct variant rows.
 * - Model query only (e.g. `sonnet`): base model row followed by compact variant
 *   sub-rows for each supported reasoning level.
 */
export function searchPickerEntries(
  models: ModelInfo[],
  query: string,
  expandVariants: boolean,
): PickerEntry[] {
  const usable = usableModels(models);
  const trimmed = query.trim();
  if (!trimmed || !expandVariants) {
    return searchModels(usable, trimmed).map((model) => ({ model, reasoning: null }));
  }

  const rawTokens = trimmed.split(/[\s\-:/]+/).filter(Boolean);
  let modelTokens: string[] = [];
  let tierFilter: ReasoningLevel[] = [];

  if (rawTokens.length >= 2) {
    const last = rawTokens[rawTokens.length - 1]!;
    const matched = matchReasoningToken(last, true);
    if (matched.length > 0) {
      modelTokens = rawTokens.slice(0, -1);
      tierFilter = matched;
    } else {
      modelTokens = rawTokens;
    }
  } else if (rawTokens.length === 1) {
    const exact = matchReasoningToken(rawTokens[0]!, false);
    if (exact.length > 0) {
      tierFilter = exact;
    } else {
      modelTokens = rawTokens;
    }
  }

  let matchingModels: ModelInfo[];
  if (modelTokens.length === 0) {
    matchingModels = usable;
  } else if (modelTokens.length === 1) {
    matchingModels = searchModels(usable, modelTokens[0]!);
  } else {
    const toks = modelTokens.map((t) => t.toLowerCase());
    const first = toks[0]!;
    const scored: Array<[number, number, ModelInfo]> = [];
    usable.forEach((m, i) => {
      const alias = m.agentAlias.toLowerCase();
      const name = m.displayName.toLowerCase();
      const id = m.id.toLowerCase();
      const hay = `${alias} ${name} ${id} ${m.provider.toLowerCase()} ${m.nickname?.toLowerCase() ?? ""}`;
      if (!toks.every((t) => hay.includes(t))) return;
      const score = alias.startsWith(first)
        ? 0
        : name.startsWith(first) || id.startsWith(first)
          ? 1
          : 2;
      scored.push([score, i, m]);
    });
    scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    matchingModels = scored.map((s) => s[2]);
  }

  const out: PickerEntry[] = [];
  if (tierFilter.length > 0) {
    for (const model of matchingModels) {
      for (const lvl of reasoningLevels(model)) {
        if (tierFilter.includes(lvl)) {
          out.push({ model, reasoning: lvl });
        }
      }
    }
    return out;
  }

  for (const model of matchingModels) {
    out.push({ model, reasoning: null });
    const levels = reasoningLevels(model);
    if (levels.length >= 2) {
      for (const lvl of levels) {
        out.push({ model, reasoning: lvl });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// One row per agent: vendor agents (Claude Code, OpenCode, Codex, ...) can list
// dozens of models each; the pickers show one row per agent per device, with
// its models a step below. Same rule as the desktop picker.
// ---------------------------------------------------------------------------

const AGENT_TRANSPORTS = new Set(["acp", "claude-code", "codex-app-server", "agy-acp"]);

/** A vendor agent's model (local, or one that runs in a session on a linked device). */
export function isAgentModel(m: ModelInfo): boolean {
  return m.runsOn === "remote-session" || AGENT_TRANSPORTS.has(m.transport);
}

/** `<deviceId or "local">|<provider>` for agent models, `null` for plain API models. */
export function agentGroupKey(m: ModelInfo): string | null {
  return isAgentModel(m) ? `${m.device?.id ?? "local"}|${m.provider}` : null;
}

/** "OpenCode · coi-sim" on a linked device, "Claude Code" here. */
export function agentGroupLabel(m: ModelInfo): string {
  const agent = providerLabel(m.provider);
  return m.device ? `${agent} · ${m.device.name}` : agent;
}

/** What picking the agent row itself picks: its "default" model, else its first. */
export function agentDefaultModel(models: ModelInfo[]): ModelInfo | undefined {
  return models.find((m) => m.id === "default") ?? models[0];
}

export interface AgentGroup {
  key: string;
  label: string;
  alias: string;
  /** Distinct models in the group, in list order. */
  models: ModelInfo[];
  expanded: boolean;
}

export type AgentRow<T> =
  | { kind: "item"; item: T; /** Inside an expanded group. */ child: boolean; groupKey: string | null }
  | { kind: "group"; group: AgentGroup };

/**
 * Folds the agent models in `items` into one row per agent per device. A group
 * with two or more distinct models becomes one group row where its first member
 * was, followed by its members when `isExpanded(key)`; a lone model stays a plain
 * row. With `autoExpandSingle`, a result holding exactly one group opens it
 * unless `isExpanded` says otherwise (`undefined` = no preference).
 */
export function groupAgentRows<T>(
  items: T[],
  modelOf: (item: T) => ModelInfo,
  isExpanded: (key: string) => boolean | undefined,
  autoExpandSingle = false,
): AgentRow<T>[] {
  const members = new Map<string, { models: ModelInfo[]; items: T[] }>();
  for (const item of items) {
    const m = modelOf(item);
    const key = agentGroupKey(m);
    if (!key) continue;
    const g = members.get(key) ?? { models: [], items: [] };
    if (!g.models.includes(m)) g.models.push(m);
    g.items.push(item);
    members.set(key, g);
  }
  const grouped = [...members].filter(([, g]) => g.models.length >= 2);
  const autoKey = autoExpandSingle && grouped.length === 1 ? grouped[0]![0] : null;
  const folded = new Set(grouped.map(([k]) => k));

  const out: AgentRow<T>[] = [];
  const emitted = new Set<string>();
  for (const item of items) {
    const m = modelOf(item);
    const key = agentGroupKey(m);
    if (!key || !folded.has(key)) {
      out.push({ kind: "item", item, child: false, groupKey: null });
      continue;
    }
    if (emitted.has(key)) continue;
    emitted.add(key);
    const g = members.get(key)!;
    const expanded = isExpanded(key) ?? key === autoKey;
    out.push({
      kind: "group",
      group: { key, label: agentGroupLabel(m), alias: m.agentAlias, models: g.models, expanded },
    });
    if (expanded) {
      for (const child of g.items) out.push({ kind: "item", item: child, child: true, groupKey: key });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Mention tokens & overrides
// ---------------------------------------------------------------------------

export function baseAlias(alias: string): string {
  const idx = alias.indexOf(" #");
  return idx >= 0 ? alias.slice(0, idx) : alias;
}

/** `@alias` (and `@alias #2`) tokens for known aliases, in text order. */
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
    const matched = byLength.find((a) => {
      if (!lower.startsWith(a.toLowerCase(), i + 1)) return false;
      const next = text[i + 1 + a.length];
      return next === undefined || !/[\p{L}\p{N}._-]/u.test(next);
    });
    if (!matched) continue;
    let end = i + 1 + matched.length;
    let label = matched;
    const after = text.slice(end);
    const hashMatch = /^ #(\d+)/.exec(after);
    if (hashMatch) {
      end += hashMatch[0].length;
      label = `${matched} #${hashMatch[1]}`;
    }
    out.push({ start: i, end, alias: label });
  }
  return out;
}

/**
 * The mentions a message starts with: `@a @b #2, text`, each optionally followed
 * by a comma or colon. Mirrors the daemon's routing (`splitMentions` in
 * session-engine.ts): these answer, the first one first; a mention after any
 * other text is only named, so it doesn't change the target.
 */
export function leadingMentionTokens(
  text: string,
  aliases: string[],
): Array<{ start: number; end: number; alias: string }> {
  const out: Array<{ start: number; end: number; alias: string }> = [];
  let pos = 0;
  for (const t of mentionTokens(text, aliases)) {
    if (!/^\s*$/.test(text.slice(pos, t.start))) break;
    const tail = /^[,:]?(?=\s|$)/.exec(text.slice(t.end));
    if (!tail) break;
    out.push(t);
    pos = t.end + tail[0].length;
  }
  return out;
}

/**
 * Label to insert for a new `@` mention of `agentAlias` at `[start, end)`:
 * returns `agentAlias` when it's the first mention of that alias in `text`,
 * or `agentAlias #2`, `agentAlias #3`, etc. when earlier mentions exist.
 */
export function nextMentionLabel(
  text: string,
  start: number,
  end: number,
  models: ModelInfo[],
  agentAlias: string,
): string {
  const aliases = uniqueAliases(usableModels(models));
  const target = agentAlias.toLowerCase();
  const existingCount = mentionTokens(text, aliases).filter(
    (t) => !(t.start < end && start < t.end) && baseAlias(t.alias).toLowerCase() === target,
  ).length;
  return existingCount === 0 ? agentAlias : `${agentAlias} #${existingCount + 1}`;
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
  return models.find((x) => x.agentAlias.toLowerCase() === baseAlias(m.agent).toLowerCase() && !x.placeholder) ?? null;
}

/** Per-alias (or `alias #2`) model + reasoning choices made in the `@` picker or model sheet. */
export type MentionOverrides = Record<string, Mention>;

/**
 * The mentions to send for `text`: one per unique `@alias` (or `@alias #N`) token,
 * with the model & reasoning picked for it (or that alias's first model).
 */
export function mentionsFromText(text: string, models: ModelInfo[], overrides: MentionOverrides): Mention[] {
  return mentionsForTokens(mentionTokens(text, uniqueAliases(usableModels(models))), models, overrides);
}

/**
 * Like {@link mentionsFromText}, but only the mentions the message starts with:
 * those decide who answers (the daemon's `splitMentions`); an `@agent` further
 * in is only talked about.
 */
export function leadingMentionsFromText(text: string, models: ModelInfo[], overrides: MentionOverrides): Mention[] {
  const tokens = leadingMentionTokens(text, uniqueAliases(usableModels(models)));
  return mentionsForTokens(tokens, models, overrides);
}

function mentionsForTokens(
  tokens: Array<{ alias: string }>,
  models: ModelInfo[],
  overrides: MentionOverrides,
): Mention[] {
  const usable = usableModels(models);
  const out: Mention[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    const key = t.alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const baseKey = baseAlias(t.alias).toLowerCase();
    const picked = overrides[key] ?? (baseKey !== key ? overrides[baseKey] : undefined);
    if (picked) {
      out.push(picked);
      continue;
    }
    const model = usable.find((m) => m.agentAlias.toLowerCase() === baseKey);
    out.push(model ? mentionFor(model) : { agent: baseAlias(t.alias) });
  }
  return out;
}
