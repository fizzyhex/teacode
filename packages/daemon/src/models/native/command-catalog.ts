// Vendor agents' slash commands and skills, for the `/` picker in their sessions.
//
// Claude Code lists them in its `initialize` control response and in
// `system/commands_changed` (descriptors with description and argumentHint),
// and by name in `system/init` (`slash_commands`). ACP agents send
// `available_commands_update`. Plugins can export a great many skills, so a
// catalog is bounded the way Orca bounds Claude's: at most MAX_COMMANDS rows,
// the first ALWAYS_KEPT always, the rest only while the serialized catalog
// stays under MAX_CATALOG_BYTES. That keeps per-keystroke picker work small.

import type { AgentCommand } from "@teacode/protocol";

export const MAX_COMMANDS = 1024;
export const ALWAYS_KEPT = 512;
export const MAX_CATALOG_BYTES = 512 * 1024;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 400;
const MAX_HINT = 80;

// Typeable as `/name`: letters, digits and `_ - . :` (plugin skills are `plugin:skill`).
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function oneLine(s: string, max: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A command as a picker row, or null when it can't be typed as `/name`. */
export function normalizeCommand(raw: { name?: unknown; description?: unknown; argumentHint?: unknown }): AgentCommand | null {
  const name = str(raw.name)?.trim().replace(/^\//, "");
  if (!name || name.length > MAX_NAME || !NAME_RE.test(name)) return null;
  const description = oneLine(str(raw.description) ?? "", MAX_DESCRIPTION);
  const hint = oneLine(str(raw.argumentHint) ?? "", MAX_HINT);
  return hint ? { name, description, argumentHint: hint } : { name, description };
}

/**
 * Dedupes by name (first wins) and bounds the catalog: the first ALWAYS_KEPT
 * rows always, then more only while the JSON stays under MAX_CATALOG_BYTES, and
 * never more than MAX_COMMANDS.
 */
export function boundCatalog(rows: Iterable<AgentCommand>): AgentCommand[] {
  const out: AgentCommand[] = [];
  const seen = new Set<string>();
  let bytes = 2;
  for (const row of rows) {
    if (out.length >= MAX_COMMANDS) break;
    const key = row.name.toLowerCase();
    if (seen.has(key)) continue;
    const size = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (out.length >= ALWAYS_KEPT && bytes + size > MAX_CATALOG_BYTES) break;
    seen.add(key);
    bytes += size;
    out.push(row);
  }
  return out;
}

/**
 * Claude Code built-ins left out of teacode's `/` picker, even when Claude
 * doesn't mark them hidden or terminal-only. Each either drives Claude's own
 * terminal UI (settings screens, theme, vim mode, sign-in, IDE and
 * status-line set-up, exit) or is something teacode does itself: /mcp,
 * /compact, /model, /resume, /clear and /context have teacode's own
 * versions, and /agents, /memory, /permissions and /hooks are editors that
 * only open in a terminal. Skills and custom commands are kept: plugin
 * skills (`plugin:skill`) never match, though a user's own command named
 * like one of these is dropped with it (rare; rename it).
 */
export const CLAUDE_COMMAND_DENYLIST: ReadonlySet<string> = new Set([
  // Claude's terminal UI and set-up
  "add-dir",
  "bashes",
  "bug",
  "color",
  "config",
  "doctor",
  "exit",
  "export",
  "feedback",
  "help",
  "ide",
  "install-github-app",
  "keybindings",
  "login",
  "logout",
  "migrate-installer",
  "output-style",
  "plugin",
  "plugins",
  "privacy-settings",
  "quit",
  "release-notes",
  "rewind",
  "settings",
  "status",
  "statusline",
  "terminal-setup",
  "theme",
  "upgrade",
  "vim",
  // Editors that only open in a terminal
  "agents",
  "allowed-tools",
  "hooks",
  "memory",
  "permissions",
  // teacode's own
  "clear",
  "compact",
  "context",
  "continue",
  "mcp",
  "model",
  "resume",
]);

/** Claude Code's command descriptors (`initialize.commands`, `commands_changed.commands`). */
export function claudeCommands(raw: unknown): AgentCommand[] {
  if (!Array.isArray(raw)) return [];
  const rows: AgentCommand[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const row = normalizeCommand({ name: item });
      if (row) rows.push(row);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    // Hidden and terminal-only commands do nothing in a headless session.
    if (r.isHidden === true || r.isTerminalOnly === true || r.userInvocable === false) continue;
    const row = normalizeCommand(r);
    if (row) rows.push(row);
  }
  return boundCatalog(rows.filter((row) => !CLAUDE_COMMAND_DENYLIST.has(row.name.toLowerCase())));
}

/** ACP `available_commands_update.availableCommands` (`{name, description, input?: {hint}}`). */
export function acpCommands(raw: unknown): AgentCommand[] {
  if (!Array.isArray(raw)) return [];
  const rows: AgentCommand[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as { name?: unknown; description?: unknown; input?: { hint?: unknown } | null };
    const row = normalizeCommand({ name: r.name, description: r.description, argumentHint: r.input?.hint });
    if (row) rows.push(row);
  }
  return boundCatalog(rows);
}

/** Per-provider catalogs; listeners hear each provider's new list when it changes. */
export class AgentCommandCatalog {
  private readonly byProvider = new Map<string, AgentCommand[]>();
  private readonly listeners = new Set<(provider: string, commands: AgentCommand[]) => void>();

  onChange(listener: (provider: string, commands: AgentCommand[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Replaces a provider's commands (already bounded). Unchanged lists are not announced. */
  set(provider: string, commands: AgentCommand[]): void {
    const before = this.byProvider.get(provider);
    if (before && JSON.stringify(before) === JSON.stringify(commands)) return;
    this.byProvider.set(provider, commands);
    for (const l of this.listeners) {
      try {
        l(provider, commands);
      } catch {
        // A listener bug must not break the agent.
      }
    }
  }

  get(provider: string): AgentCommand[] {
    return this.byProvider.get(provider) ?? [];
  }

  has(provider: string, name: string): boolean {
    const lower = name.toLowerCase();
    return this.get(provider).some((c) => c.name.toLowerCase() === lower);
  }

  all(): Record<string, AgentCommand[]> {
    return Object.fromEntries(this.byProvider);
  }
}

/** `/name` at the very start of a prompt, if it is one of `catalog`'s commands. */
export function leadingSlashCommand(text: string, known: (name: string) => boolean): string | null {
  const m = /^\/([A-Za-z0-9][A-Za-z0-9_.:-]*)(?=\s|$)/.exec(text.trimStart());
  return m && known(m[1]!) ? m[1]! : null;
}
