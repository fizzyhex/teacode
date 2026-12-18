// The application emoji teacode shows in Discord. Discord doesn't recolour
// emoji, so UI glyphs are tinted a theme-neutral grey; provider logos keep
// their brand colours (logos that are one flat `currentColor` get the grey too).
//
// `src` is a path from the repo root. SVGs are tinted and rasterized; any other
// image (the animated bubbles) is uploaded as it is. Embedding lives in
// assets.generated.ts (scripts/gen-emoji-assets.ts regenerates it from here).

import { STANDIN_COLOURS } from "./standins.ts";

export interface EmojiSpec {
  /** What the code asks for: `provider:<name>` or `ui:<name>`. */
  key: string;
  /** Discord emoji name: 2-32 chars of [a-z0-9_], always `tc_`-prefixed. */
  name: string;
  /** Path from the repo root: an SVG, or a ready-made 128x128 image (PNG, GIF or WebP). */
  src: string;
  /** Replaces `currentColor` (SVGs only). */
  tint: string;
  /** Clockwise degrees (arrow up is arrow-down turned half way). */
  rotate?: number;
  /** An animated image: shown as `<a:name:id>`. */
  animated?: boolean;
}

export const EMOJI_PREFIX = "tc_";
export const NEUTRAL_TINT = "#a1a1aa";

const UI = "crates/teacode-ui/assets";

const PROVIDERS = [
  "anthropic", "antigravity", "claude", "cline", "codebuddy", "codex", "copilot", "cursor", "deepseek",
  "devin", "droid", "dsh", "gemini", "google", "goose", "grok", "groq", "hermes", "kilo", "kimi", "kiro",
  "mimo", "mistral", "ollama", "omp", "openai", "opencode", "openrouter", "qoder-cn", "qwen-code", "xai",
] as const;

/** UI key -> [emoji name, asset path without .svg (or a whole image path), rotation]. */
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
  // Thinking: the user's pixel-art bubbles (24x36, 16 frames at 150 ms). bubbles.webp is the
  // original; bubbles-128.gif is it scaled x3 nearest-neighbour, centred in 128x128.
  thinking: ["thinking", "assets/discord/bubbles-128.gif"],
  // Everything else under way: the desktop's corner throbber (crates/teacode-ui/assets/status
  // ring-track at 24% + ring-arc, a turn every 850 ms), as a lossless animated WebP.
  working: ["working", "assets/discord/throbber-128.webp"],
  done: ["done", "icons/checks"],
  personal: ["personal", "icons/user"],
  fork: ["fork", "icons/git-branch"],
  thread: ["thread", "icons/chat-circle"],
  clock: ["clock", "icons/clock"],
  allow: ["allow", "icons/shield-check"],
  deny: ["deny", "icons/x"],
  pause: ["pause", "icons/pause"],
  play: ["play", "icons/play"],
  trash: ["trash", "icons/trash"],
  // Emotes (user, 2026-12-16): Polish forum emoticons from emots.yetihehe.com, named in English,
  // scaled up nearest-neighbour by a whole factor and centred in 128x128. The wide ones
  // (about 2:1) are cut in two halves, `_l` and `_r`, shown side by side (emoteText).
  coffee: ["coffee", "assets/discord/emots/coffee-128.png"],
  shush: ["shush", "assets/discord/emots/shush-128.gif"],
  muscles: ["muscles", "assets/discord/emots/muscles-128.gif"],
  camera_l: ["camera_l", "assets/discord/emots/camera-l-128.gif"],
  camera_r: ["camera_r", "assets/discord/emots/camera-r-128.gif"],
  newspaper_l: ["newspaper_l", "assets/discord/emots/newspaper-l-128.gif"],
  newspaper_r: ["newspaper_r", "assets/discord/emots/newspaper-r-128.gif"],
  gaming_l: ["gaming_l", "assets/discord/emots/gaming-l-128.gif"],
  gaming_r: ["gaming_r", "assets/discord/emots/gaming-r-128.gif"],
  wine_l: ["wine_l", "assets/discord/emots/wine-l-128.gif"],
  wine_r: ["wine_r", "assets/discord/emots/wine-r-128.gif"],
  // Favicon stand-ins (owner, 2026-12-18): a line-boiled circle before each domain of a
  // "viewing:" line, coloured from the site's favicon (emoji/standins.ts). Rebuilt by
  // scripts/gen-favicon-standins.ts from the owner's three frames.
  ...Object.fromEntries(
    STANDIN_COLOURS.map((c): [string, [string, string]] => [`site_${c}`, [`site_${c}`, `assets/discord/standins/standin-${c}-128.webp`]]),
  ),
};

export const EMOJI_CATALOG: readonly EmojiSpec[] = [
  ...Object.entries(GLYPHS).map(([k, [name, icon, rotate]]): EmojiSpec => ({
    key: `ui:${k}`,
    name: `${EMOJI_PREFIX}${name}`,
    src: /\.\w+$/.test(icon) ? icon : `${UI}/${icon}.svg`,
    tint: NEUTRAL_TINT,
    ...(rotate ? { rotate } : {}),
    ...(/\.(gif|webp)$/.test(icon) ? { animated: true } : {}),
  })),
  ...PROVIDERS.map((p): EmojiSpec => ({
    key: `provider:${p}`,
    name: `${EMOJI_PREFIX}p_${p.replace(/-/g, "_")}`,
    src: `${UI}/providers/${p}.svg`,
    tint: NEUTRAL_TINT,
  })),
];
