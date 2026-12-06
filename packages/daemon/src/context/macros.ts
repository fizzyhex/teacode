import type { MacroInfo, ModelTransport } from "@teacode/protocol";
import { tuneablesHelpNote } from "./system-prompt.ts";

export type MacroInjectionScope = "once-per-compaction" | "always";

export interface MacroResolveContext {
  sessionId: string;
  subagentId?: string;
  transport?: ModelTransport;
}

export interface MacroDefinition {
  id: string;
  name: string;
  aliases: string[];
  description: string;
  scope: MacroInjectionScope;
  resolve(ctx: MacroResolveContext): string | null | Promise<string | null>;
}

const MACRO_TOKEN_RE = /(^|[\s(["'])\$([A-Za-z][A-Za-z0-9_:-]*)/g;

export class MacroRegistry {
  private readonly definitions = new Map<string, MacroDefinition>();
  private readonly aliasLookup = new Map<string, MacroDefinition>();

  constructor(defs: MacroDefinition[] = DEFAULT_MACROS) {
    for (const def of defs) {
      this.register(def);
    }
  }

  register(def: MacroDefinition): void {
    this.definitions.set(def.id, def);
    this.aliasLookup.set(def.name.toLowerCase(), def);
    for (const alias of def.aliases) {
      this.aliasLookup.set(alias.toLowerCase(), def);
    }
  }

  list(): MacroInfo[] {
    return Array.from(this.definitions.values()).map((d) => ({
      id: d.id,
      name: d.name,
      aliases: d.aliases,
      description: d.description,
      kind: "builtin",
    }));
  }

  find(token: string, extra?: readonly MacroDefinition[]): MacroDefinition | undefined {
    const key = token.toLowerCase();
    const builtIn = this.aliasLookup.get(key);
    if (builtIn) return builtIn;
    if (extra) {
      for (const def of extra) {
        if (def.name.toLowerCase() === key || def.aliases.some((a) => a.toLowerCase() === key)) {
          return def;
        }
      }
    }
    return undefined;
  }

  /**
   * Returns deduplicated recognized macro definitions referenced in `text`
   * via `$name` or `$alias`, in order of first appearance.
   */
  extractMacros(text: string, extra?: readonly MacroDefinition[]): MacroDefinition[] {
    const found: MacroDefinition[] = [];
    const seen = new Set<string>();
    MACRO_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = MACRO_TOKEN_RE.exec(text)) !== null) {
      const token = match[2]!;
      const def = this.find(token, extra);
      if (def && !seen.has(def.id)) {
        seen.add(def.id);
        found.push(def);
      }
    }
    return found;
  }

  /**
   * Strips the leading `$` from recognized macro tokens so the user's prompt
   * reads naturally to the model (e.g. `with interesting $tuneables.` ->
   * `with interesting tuneables.`), leaving unknown `$VARS` untouched.
   */
  stripMacroPrefixes(text: string, extra?: readonly MacroDefinition[]): string {
    return text.replace(MACRO_TOKEN_RE, (full, prefix: string, token: string) => {
      if (!this.find(token, extra)) return full;
      return `${prefix}${token}`;
    });
  }

  /**
   * Resolves context notes for any macros referenced in `text`, skipping
   * `once-per-compaction` macros whose IDs are already in `alreadyInjected`.
   */
  async resolveNotes(
    text: string,
    alreadyInjected: ReadonlySet<string>,
    ctx: MacroResolveContext,
    extra?: readonly MacroDefinition[],
  ): Promise<{ notes: string[]; newlyInjectedIds: string[] }> {
    const macros = this.extractMacros(text, extra);
    const notes: string[] = [];
    const newlyInjectedIds: string[] = [];

    for (const def of macros) {
      if (def.scope === "once-per-compaction" && alreadyInjected.has(def.id)) {
        continue;
      }
      const note = await def.resolve(ctx);
      if (note && note.trim().length > 0) {
        notes.push(note);
        if (def.scope === "once-per-compaction") {
          newlyInjectedIds.push(def.id);
        }
      }
    }

    return { notes, newlyInjectedIds };
  }
}

export const DEFAULT_MACROS: MacroDefinition[] = [
  {
    id: "tuneables",
    name: "tuneables",
    aliases: ["tuneable"],
    description: "Interactive controls",
    scope: "once-per-compaction",
    resolve: (ctx) => tuneablesHelpNote({ agy: ctx.transport === "agy-acp" }),
  },
];
