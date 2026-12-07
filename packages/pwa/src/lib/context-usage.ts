// Pure helpers for the context ring and /compact (state/context.ts and tests).
import type { ContextUsage } from "./protocol.ts";

/** `/compact`, `/compact focus on X` → the instructions (empty for none); anything else → null. */
export function parseCompactCommand(text: string): string | null {
  const m = /^\s*\/compact(?:\s+([\s\S]*))?$/i.exec(text);
  return m ? (m[1] ?? "").trim() : null;
}

/**
 * Ring colour step: quiet, then amber from 75% (sooner when the auto-compact
 * mark is low), red just short of the auto-compact mark (90% without one; as
 * Orca's meter turns red at 90%). Mirrors `context_ring_tone` in the desktop app.
 */
export function ringTone(usage: Pick<ContextUsage, "usedTokens" | "contextWindow" | "autoCompactAt">): "low" | "warn" | "high" {
  const fill = usage.contextWindow > 0 ? usage.usedTokens / usage.contextWindow : 0;
  const redAt = Math.min(0.9, usage.autoCompactAt ? (usage.autoCompactAt / usage.contextWindow) * 0.97 : 0.9);
  const warnAt = Math.min(0.75, redAt - 0.08);
  if (fill >= redAt) return "high";
  if (fill >= warnAt) return "warn";
  return "low";
}

/** 38_400 → "38k"; 1_250_000 → "1.3M"; 950 → "950". */
export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, "")}k`;
  return String(Math.round(n));
}
