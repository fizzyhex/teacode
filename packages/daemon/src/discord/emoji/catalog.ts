// The application emoji teacode shows in Discord. Discord doesn't recolour
// emoji, so UI glyphs are tinted a theme-neutral grey; provider logos keep
// their brand colours (logos that are one flat `currentColor` get the grey too).
//
// `src` is a path under crates/teacode-ui/assets. Embedding lives in
// assets.generated.ts (scripts/gen-emoji-assets.ts regenerates it from here).

export interface EmojiSpec {
  /** What the code asks for: `provider:<name>` or `ui:<name>`. */
  key: string;
  /** Discord emoji name: 2-32 chars of [a-z0-9_], always `tc_`-prefixed. */
  name: string;
  /** SVG path relative to crates/teacode-ui/assets. */
  src: string;
  /** Replaces `currentColor`. */
  tint: string;
  /** Clockwise degrees (arrow up is arrow-down turned half way). */
  rotate?: number;
}

export const EMOJI_PREFIX = "tc_";
export const NEUTRAL_TINT = "#a1a1aa";

const PROVIDERS = [
  "anthropic", "antigravity", "claude", "cline", "codebuddy", "codex", "copilot", "cursor", "deepseek",
  "devin", "droid", "dsh", "gemini", "google", "goose", "grok", "groq", "hermes", "kilo", "kimi", "kiro",
  "mimo", "mistral", "ollama", "omp", "openai", "opencode", "openrouter", "qoder-cn", "qwen-code", "xai",
] as const;

/** UI key -> [emoji name, asset path without .svg, rotation]. */
const GLYPHS: Record<string, [name: string, icon: string, rotate?: number]> = {
  details: ["details", "icons/list-checks"],
  stop: ["stop", "icons/stop-fill"],
  check: ["check", "icons/check"],
  box: ["box", "icons/stop"],
  folder: ["folder", "icons/folder"],
  file: ["file", "icons/file"],
  up: ["up", "icons/arrow-down", 180],
  down: ["down", "icons/arrow-down"],
  back: ["back", "icons/arrow-left"],
  download: ["download", "icons/download-simple"],
  warning: ["warning", "icons/warning"],
  working: ["working", "brew/cup"],
  done: ["done", "icons/checks"],
  personal: ["personal", "icons/laptop"],
  fork: ["fork", "icons/git-branch"],
  thread: ["thread", "icons/chat-circle"],
  clock: ["clock", "icons/clock"],
  allow: ["allow", "icons/shield-check"],
  deny: ["deny", "icons/x"],
};

export const EMOJI_CATALOG: readonly EmojiSpec[] = [
  ...Object.entries(GLYPHS).map(([k, [name, icon, rotate]]): EmojiSpec => ({
    key: `ui:${k}`,
    name: `${EMOJI_PREFIX}${name}`,
    src: `${icon}.svg`,
    tint: NEUTRAL_TINT,
    ...(rotate ? { rotate } : {}),
  })),
  ...PROVIDERS.map((p): EmojiSpec => ({
    key: `provider:${p}`,
    name: `${EMOJI_PREFIX}p_${p.replace(/-/g, "_")}`,
    src: `providers/${p}.svg`,
    tint: NEUTRAL_TINT,
  })),
];
