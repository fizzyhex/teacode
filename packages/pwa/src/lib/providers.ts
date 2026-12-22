// Provider metadata (labels, logo asset keys, and brand CSS tokens), mirroring
// `crates/teacode-ui/src/app/providers.rs` and `packages/daemon/src/providers/catalog.ts`.

import type { ModelInfo } from "./protocol.ts";

export interface ProviderMeta {
  /** Human-readable provider label (e.g. "Claude Code", "OpenAI"). */
  label: string;
  /** Filename stem under `/providers/<logo>.svg`, if official artwork exists. */
  logo?: string;
  /** Brand key used in `data-provider-brand="..."` for CSP-safe CSS colour styling. */
  brand: string;
}

const KNOWN_LOGOS = new Set([
  "anthropic",
  "antigravity",
  "claude",
  "cline",
  "codebuddy",
  "codex",
  "copilot",
  "cursor",
  "deepseek",
  "devin",
  "droid",
  "dsh",
  "gemini",
  "google",
  "goose",
  "grok",
  "groq",
  "hermes",
  "kilo",
  "kimi",
  "kiro",
  "mimo",
  "mistral",
  "ollama",
  "omp",
  "openai",
  "opencode",
  "openrouter",
  "qoder-cn",
  "qwen-code",
  "xai",
]);

const CATALOG: Record<string, ProviderMeta> = {
  // Native providers (packages/daemon/src/providers/catalog.ts)
  "claude-code": { label: "Claude Code", logo: "claude", brand: "claude" },
  codex: { label: "Codex", logo: "codex", brand: "codex" },
  gemini: { label: "Gemini CLI", logo: "gemini", brand: "gemini" },
  agy: { label: "Antigravity", logo: "antigravity", brand: "agy" },
  copilot: { label: "GitHub Copilot", logo: "copilot", brand: "copilot" },
  cursor: { label: "Cursor Agent", logo: "cursor", brand: "neutral" },
  opencode: { label: "OpenCode", logo: "opencode", brand: "neutral" },
  goose: { label: "Goose", logo: "goose", brand: "neutral" },
  "qwen-code": { label: "Qwen Code", logo: "qwen-code", brand: "qwen" },
  kimi: { label: "Kimi Code", logo: "kimi", brand: "kimi" },
  droid: { label: "Droid", logo: "droid", brand: "neutral" },
  grok: { label: "Grok", logo: "grok", brand: "neutral" },
  devin: { label: "Devin", logo: "devin", brand: "devin" },
  kiro: { label: "Kiro", logo: "kiro", brand: "kiro" },
  kilo: { label: "Kilo Code", logo: "kilo", brand: "kilo" },
  auggie: { label: "Auggie", brand: "auggie" },
  cline: { label: "Cline", logo: "cline", brand: "neutral" },
  hermes: { label: "Hermes Agent", logo: "hermes", brand: "neutral" },
  codebuddy: { label: "CodeBuddy", logo: "codebuddy", brand: "codebuddy" },
  mimo: { label: "MiMo Code", logo: "mimo", brand: "mimo" },
  "qoder-cn": { label: "Qoder CLI", logo: "qoder-cn", brand: "qoder" },
  omp: { label: "Oh My Pi", logo: "omp", brand: "omp" },
  dsh: { label: "DeepSeek Harness", logo: "dsh", brand: "deepseek" },

  // Direct API providers (crates/teacode-ui/src/app/providers.rs fallback_logo_key / provider_label)
  anthropic: { label: "Anthropic", logo: "anthropic", brand: "anthropic" },
  openai: { label: "OpenAI", logo: "openai", brand: "openai" },
  "azure-openai": { label: "Azure OpenAI", logo: "openai", brand: "openai" },
  "openai-codex": { label: "OpenAI Codex", logo: "openai", brand: "openai" },
  google: { label: "Google", logo: "google", brand: "google" },
  "google-vertex": { label: "Google Vertex", logo: "google", brand: "google" },
  xai: { label: "xAI", logo: "xai", brand: "neutral" },
  deepseek: { label: "DeepSeek", logo: "deepseek", brand: "deepseek" },
  mistral: { label: "Mistral", logo: "mistral", brand: "mimo" },
  openrouter: { label: "OpenRouter", logo: "openrouter", brand: "neutral" },
  groq: { label: "Groq", logo: "groq", brand: "mimo" },
  ollama: { label: "Ollama", logo: "ollama", brand: "ollama" },
  local: { label: "Local", brand: "ollama" },
  "github-copilot": { label: "GitHub Copilot", logo: "copilot", brand: "copilot" },
};

function capitalize(id: string): string {
  if (!id) return "";
  return id.charAt(0).toUpperCase() + id.slice(1);
}

function unwrapProviderKey(providerId: string): string {
  const raw = providerId.trim().toLowerCase();
  const inner = raw.startsWith("remote:") ? (raw.split(":").slice(2).join(":") || raw) : raw;
  if (inner === "codex-app-server") return "codex";
  return inner;
}

/** The models the daemon listed, for the names servers give their sources (`ModelInfo.providerLabel`). */
let modelSource: () => readonly Pick<ModelInfo, "provider" | "providerLabel">[] = () => [];

export function setProviderLabelSource(source: () => readonly Pick<ModelInfo, "provider" | "providerLabel">[]): void {
  modelSource = source;
}

/**
 * Display label for a provider id, matching desktop `provider_label`: the name
 * its server gives it (an owner's endpoint is named in Devices), else the catalog's.
 */
export function providerLabel(providerId: string): string {
  const named = modelSource().find((m) => m.providerLabel && m.provider === providerId)?.providerLabel;
  if (named) return named;
  const key = unwrapProviderKey(providerId);
  return CATALOG[key]?.label ?? capitalize(key);
}

/** Bundled SVG logo path `/providers/<key>.svg`, or `null` when a monogram should be shown. */
export function providerLogoUrl(providerId: string): string | null {
  const key = unwrapProviderKey(providerId);
  // An owner's endpoint named after its maker ("mistral-nano") wears the maker's mark.
  const maker = key.split("-")[0]!;
  const logo = CATALOG[key]?.logo ?? (KNOWN_LOGOS.has(key) ? key : (CATALOG[maker]?.logo ?? maker));
  return logo && KNOWN_LOGOS.has(logo) ? `/providers/${logo}.svg` : null;
}

/** CSS brand key for `data-provider-brand` styling (CSP-safe, no inline styles). */
export function providerBrandKey(providerId: string): string {
  const key = unwrapProviderKey(providerId);
  return CATALOG[key]?.brand ?? "default";
}
