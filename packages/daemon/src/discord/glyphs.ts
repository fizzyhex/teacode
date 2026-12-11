// The application emoji the adapter shows, with the unicode each falls back to
// until the set is synced (or when an upload failed).

import { getProviderSpec } from "../providers/catalog.ts";
import { emojiSetFrom, type EmojiSet } from "./emoji/sync.ts";

export const EMPTY_EMOJI: EmojiSet = emojiSetFrom([]);

/** Unicode stand-ins for `ui:` glyphs (thinking and working are both tea, the user's pick). */
export const FALLBACK: Record<string, string> = {
  thinking: "🍵",
  working: "🍵",
  warning: "⚠️",
  allow: "✅",
  deny: "✖️",
  stop: "⏹️",
  details: "📋",
  check: "☑",
  box: "☐",
  back: "◀️",
  next: "▶️",
  play: "▶️",
  pause: "⏸️",
  trash: "🗑️",
  clock: "🕒",
  up: "🔼",
  down: "🔽",
  folder: "📁",
  file: "📄",
  download: "⬇️",
};

/** `ui:<key>` for a bare renderer key (`check`, `details`); keys with a prefix pass through. */
export const catalogKey = (key: string): string => (key.includes(":") ? key : `ui:${key}`);

/** An emoji lookup for renderers: the synced emoji, else undefined (the renderer's own fallback). */
export function emojiLookup(set: () => EmojiSet): (key: string) => string | undefined {
  return (key) => set().get(catalogKey(key));
}

/** The synced emoji as message text, else its unicode stand-in (else ""). */
export function glyph(set: EmojiSet, key: string): string {
  return set.get(catalogKey(key)) ?? FALLBACK[key.replace(/^ui:/, "")] ?? "";
}

/** A button's emoji object: the synced one, else the unicode stand-in. */
export function buttonEmoji(set: EmojiSet, key: string): { id?: string; name: string; animated?: boolean } | undefined {
  const synced = set.object(catalogKey(key));
  if (synced) return synced;
  const name = FALLBACK[key.replace(/^ui:/, "")];
  return name ? { name } : undefined;
}

/** A reaction's route form: `name:id` for an application emoji, else the unicode itself. */
export function reaction(set: EmojiSet, key: string): string {
  const e = set.object(catalogKey(key));
  return e ? `${e.name}:${e.id}` : (FALLBACK[key.replace(/^ui:/, "")] ?? "");
}

/** API providers the native catalog doesn't list, by their logo. */
const API_LOGOS: Record<string, string> = {
  "azure-openai": "openai",
  "openai-codex": "openai",
  "google-vertex": "google",
  "github-copilot": "copilot",
  "codex-app-server": "codex",
};

/** `provider:<logo>` for a provider id (as the PWA picks its logo). */
export function providerKey(providerId: string): string {
  const raw = providerId.trim().toLowerCase();
  const id = raw.startsWith("remote:") ? raw.split(":").slice(2).join(":") || raw : raw;
  return `provider:${getProviderSpec(id)?.logo ?? API_LOGOS[id] ?? id}`;
}

/** The provider's emoji and a space, or "" when it has none synced. */
export function providerGlyph(set: EmojiSet, providerId: string): string {
  const e = set.get(providerKey(providerId));
  return e ? `${e} ` : "";
}
