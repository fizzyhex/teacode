// How a link target reads, mirroring packages/pwa/src/lib/markdown.ts (web / file / dead).
// The special chip targets (reply, prompt, script, tab) come straight from the PWA's chips.ts.

import { fileLinkPath } from "@teacode/protocol/file-links";
import { parseLineRange } from "@teacode/protocol/file-viewer";

export { classifyLinkTarget, findColors, findTargetClose, parseColor, type Rgba, type SpecialLink } from "@teacode/protocol/chips";
export { fileLinkPath };

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export function isSafeUrl(raw: string): boolean {
  const t = raw.trim();
  if (!t) return false;
  if (t.startsWith("#")) return true;
  try {
    return SAFE_PROTOCOLS.has(new URL(t).protocol.toLowerCase());
  } catch {
    return false;
  }
}

const SCHEMELESS_HOST = /^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?::\d+)?(?:[/?#]|$)/;

export function looksLikeFileTarget(raw: string): boolean {
  let t = raw.trim();
  if (t.startsWith("<") && t.endsWith(">")) t = t.slice(1, -1).trim();
  if (/^file:/i.test(t) || /^[A-Za-z]:[\\/]/.test(t) || /^(?:[\\/]|\.{1,2}[\\/]|~(?:[\\/]|$))/.test(t)) return true;
  const bare = t.replace(/#L\d+(?:-L?\d+)?$/i, "").replace(/[?#].*$/, "");
  const segments = bare.split(/[\\/]/);
  return segments.length > 1 && /\.[A-Za-z0-9]{1,8}$/.test(segments[segments.length - 1]!);
}

/** Where a web link goes (a bare host gets `https://`), or null when it isn't one. */
export function webLinkHref(raw: string): string | null {
  const t = raw.trim();
  if (isSafeUrl(t)) return t;
  if (SCHEMELESS_HOST.test(t) && !looksLikeFileTarget(t) && isSafeUrl(`https://${t}`)) return `https://${t}`;
  return null;
}

export type LinkKind = "web" | "file" | "dead";

export interface ResolvedLink {
  kind: LinkKind;
  /** http(s)/mailto URL for web links. */
  url?: string;
  /** Normalised local path for file links. */
  path?: string;
  /** `12-40` for a `#L12-L40` file link. */
  range?: string;
}

export function resolveLink(href: string): ResolvedLink {
  const url = webLinkHref(href);
  if (url) return { kind: "web", url };
  const path = looksLikeFileTarget(href) ? fileLinkPath(href) : null;
  if (!path) return { kind: "dead" };
  const r = parseLineRange(/#(L\d+(?:-L?\d+)?)$/i.exec(href)?.[1] ?? "");
  return { kind: "file", path, ...(r ? { range: `${r[0]}-${r[1]}` } : {}) };
}

/** The target as a web URL Discord accepts on a link button or masked link (http/https only). */
export const httpUrl = (r: ResolvedLink): string | undefined => (r.url && /^https?:/i.test(r.url) ? r.url : undefined);

export function isWebImage(src: string): boolean {
  return /^https?:\/\//i.test(src.trim()) && isSafeUrl(src);
}
