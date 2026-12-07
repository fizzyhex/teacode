import type { MacroInfo, ModelTransport } from "@teacode/protocol";
import { licensingMacroNote, tuneablesHelpNote } from "./system-prompt.ts";

export type MacroInjectionScope = "once-per-compaction" | "always";
export type MacroStripMode = "prefix" | "token";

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
  /**
   * How recognized `$name` tokens are cleaned from the prompt text before sending to the model:
   * - `"prefix"` (default): strips only the leading `$` (`$tuneables` -> `tuneables`).
   * - `"token"`: strips the entire `$name` tag cleanly (`Create SVG. $licensing` -> `Create SVG.`).
   */
  stripMode?: MacroStripMode;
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
   * Cleans recognized macro tokens from the user's prompt before sending to the model:
   * - `stripMode === "token"` removes the entire `$token` (collapsing extra surrounding spaces)
   * - default (`"prefix"`) strips only the leading `$` so inline prose reads naturally
   * Unknown `$VARS` are always left untouched.
   */
  stripMacroPrefixes(text: string, extra?: readonly MacroDefinition[]): string {
    let hadTokenRemoval = false;
    const replaced = text.replace(MACRO_TOKEN_RE, (full, prefix: string, token: string) => {
      const def = this.find(token, extra);
      if (!def) return full;
      if (def.stripMode === "token") {
        hadTokenRemoval = true;
        // Preserve opening punctuation like `(` or `[` if present, otherwise drop leading whitespace too
        return /^[\s]*$/.test(prefix) ? "" : prefix;
      }
      return `${prefix}${token}`;
    });
    if (!hadTokenRemoval) return replaced;
    return replaced
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]+([,.;:!?)\]])/g, "$1")
      .replace(/\n[ \t]+/g, "\n")
      .trim();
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
  {
    id: "licensing",
    name: "licensing",
    aliases: ["license"],
    description: "Delegate IP & licensing decisions to the Licensing agent",
    scope: "always",
    stripMode: "token",
    resolve: () => licensingMacroNote(),
  },
];
