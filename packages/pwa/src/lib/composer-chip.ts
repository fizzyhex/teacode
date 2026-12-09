// The composer's one settings chip (approval mode + model) and its sheet.
// Mirrors crates/teacode-ui/src/app/composer_menu.rs.
import type { ModelInfo } from "./protocol.ts";
import { providerLabel } from "./providers.ts";

/** Model families by id or name, first match wins ("claude-opus-5-5" -> Claude). */
const FAMILIES: ReadonlyArray<[RegExp, string]> = [
  [/claude|opus|sonnet|haiku/i, "Claude"],
  [/gpt|codex|^o\d/i, "GPT"],
  [/gemini/i, "Gemini"],
  [/gemma/i, "Gemma"],
  [/qwen|qwq/i, "Qwen"],
  [/llama/i, "Llama"],
  [/deepseek/i, "DeepSeek"],
  [/mistral|devstral|codestral|magistral/i, "Mistral"],
  [/grok/i, "Grok"],
  [/kimi/i, "Kimi"],
  [/glm/i, "GLM"],
  [/phi-?\d/i, "Phi"],
];

/** Vendor agents whose own models are one family, whatever the row says ("default", "opus"). */
const AGENT_FAMILIES: Readonly<Record<string, string>> = {
  "claude-code": "Claude",
  anthropic: "Claude",
  codex: "GPT",
  "openai-codex": "GPT",
  openai: "GPT",
  gemini: "Gemini",
  "qwen-code": "Qwen",
  kimi: "Kimi",
};

/**
 * The sheet's title: the model's family ("Claude", "GPT", "Qwen"), else its
 * provider's name ("OpenCode").
 */
export function modelFamily(m: Pick<ModelInfo, "id" | "displayName" | "provider">): string {
  const named = `${m.id} ${m.displayName}`;
  for (const [re, family] of FAMILIES) if (re.test(named)) return family;
  return AGENT_FAMILIES[m.provider.toLowerCase()] ?? providerLabel(m.provider);
}

export interface ComposerRowState {
  /** Focus is in the composer box (or just left it: the caller debounces). */
  focused: boolean;
  /** Text, a pill or an attachment is staged. */
  hasDraft: boolean;
  /** The next message goes somewhere other than the session's agent. */
  modelPicked: boolean;
  /** The settings sheet, the model list or the + menu is open. */
  menuOpen: boolean;
}

/**
 * Whether the composer's row shows the model name and the folder. At rest
 * (unfocused and empty) it folds to +, the mode icon, the ring and send; a
 * draft or a picked model keeps it open, so nothing the next send depends on
 * is out of sight.
 */
export function composerRowOpen(s: ComposerRowState): boolean {
  return s.focused || s.hasDraft || s.modelPicked || s.menuOpen;
}

/** The visual viewport grew by at least a keyboard's height without changing width (not a rotation). */
export function keyboardWentDown(before: { w: number; h: number }, after: { w: number; h: number }): boolean {
  return Math.abs(after.w - before.w) < 1 && after.h - before.h > 120;
}
