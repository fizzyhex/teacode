// The sites a turn's web fetches and browser opened (owner, 2026-12-18): "viewing:
// bbc.co.uk, … +3" on the progress line while it runs, then "Sites viewed" in the
// Details view its answer's button opens (the answer itself doesn't list them).
// Discord can't show favicons inline, so each domain has an animated stand-in
// circle before it (`ui:site_<colour>`, emoji/standins.ts), coloured from the
// favicon the daemon fetched (grey until it's known).

import type { ToolRunInfo } from "@teacode/protocol";
import type { StandinColour } from "./emoji/standins.ts";
import type { EmojiSet } from "./emoji/sync.ts";
import { escapeText } from "./render/inline.ts";

/** Domains named before the rest become "+N". */
export const VIEWING_MAX = 3;
/** Shown when the stand-ins aren't uploaded (yet). */
const FALLBACK = "🌐";

/** The tools whose sites a turn is viewing (a search only lists them). */
const VIEWING_TOOLS = new Set(["web_fetch", "browser"]);

/** The hosts a finished tool card opened, for the viewing line. */
export function viewedHosts(tool: Pick<ToolRunInfo, "tool" | "sites" | "status">): string[] {
  if (!VIEWING_TOOLS.has(tool.tool) || tool.status !== "completed") return [];
  return (tool.sites ?? []).map((s) => s.host);
}

/** How a host reads: without `www.`. */
export function displayDomain(host: string): string {
  return host.replace(/^www\./, "");
}

/**
 * `viewing: <a:tc_site_red:…> bbc.co.uk, <a:tc_site_blue:…> tamarcrossings.org.uk +3`,
 * or "" when nothing was opened. Hosts that read the same once `www.` is gone count once.
 */
export function viewingLine(emoji: EmojiSet, hosts: readonly string[], colour: (host: string) => StandinColour, max = VIEWING_MAX): string {
  const all = siteLines(emoji, hosts, colour);
  if (all.length === 0) return "";
  const more = all.length - Math.min(max, all.length);
  return `viewing: ${all.slice(0, max).join(", ")}${more > 0 ? ` +${more}` : ""}`;
}

/** Each site once (`www.` gone), in order, as `<stand-in> domain`: the Details view's "Sites viewed". */
export function siteLines(emoji: EmojiSet, hosts: readonly string[], colour: (host: string) => StandinColour): string[] {
  const seen = new Map<string, string>();
  for (const h of hosts) {
    const d = displayDomain(h);
    if (!seen.has(d)) seen.set(d, h);
  }
  return [...seen].map(([d, h]) => `${emoji.get(`ui:site_${colour(h)}`) ?? FALLBACK} ${escapeText(d)}`);
}
