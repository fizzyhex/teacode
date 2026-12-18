// Favicon chips beside web_search, web_fetch and browser cards (owner,
// 2026-12-18). The daemon fetches each icon from the site itself and serves it
// at `GET /favicon/<host>` (the CSP allows images from 'self', blob: and data:
// only, and a third-party favicon service would learn every site agents open);
// it comes as a blob URL here. A missing icon is a letter tile. An icon that is
// mostly dark on a transparent background (the daemon says so with
// `X-Teacode-Icon-Backing: light`) sits on a small light square.

import type { ToolRunInfo, ToolSite } from "./protocol.ts";
import { resolveDaemonEndpoints } from "./routing.ts";

/** Chips shown before the rest become "+N". */
export const MAX_SITE_CHIPS = 8;

const WEB_TOOLS = new Set(["web_search", "web_fetch", "browser"]);

/** The chips a card shows: its sites, for the web tools only. */
export function toolSites(tool: Pick<ToolRunInfo, "tool" | "sites">): ToolSite[] {
  return WEB_TOOLS.has(tool.tool) ? (tool.sites ?? []) : [];
}

/** How a host reads on its chip: without `www.`. */
export function siteLabel(host: string): string {
  return host.replace(/^www\./, "");
}

/** The letter on a site's tile when it has no icon. */
export function siteLetter(host: string): string {
  const label = siteLabel(host);
  return (label.match(/[a-z0-9]/i)?.[0] ?? "?").toUpperCase();
}

/** A tile colour for a host, stable per host (hue from its name). */
export function siteTileHue(host: string): number {
  let h = 0;
  for (const ch of siteLabel(host)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

/** How a sandboxed session's site was approved, as its chip's tooltip says it ("approved by fizzy" when the name is known). */
export function viaLabel(site: Pick<ToolSite, "via" | "by">): string | null {
  switch (site.via) {
    case "search":
      return "opened from search";
    case "person":
      return site.by?.trim() ? `approved by ${site.by.trim()}` : "approved by a person";
    case "default":
      return "on the default list";
    default:
      return null;
  }
}

/**
 * A chip's tooltip (the chip itself shows only the icon and the domain): the
 * domain, and in a sandboxed session how it was approved, e.g.
 * "github.com · opened from search". An owner session's is just the domain.
 */
export function siteTooltip(site: Pick<ToolSite, "host" | "via" | "by">): string {
  const via = viaLabel(site);
  return via ? `${siteLabel(site.host)} · ${via}` : siteLabel(site.host);
}

/** The line before a card's chips. */
export function chipsCaption(tool: Pick<ToolRunInfo, "tool" | "sites">): string {
  const sites = toolSites(tool);
  if (tool.tool === "web_search") return sites.some((s) => s.via === "search") ? "Opened for this turn:" : "Results from:";
  return tool.tool === "browser" ? "Opened:" : "Read from:";
}

/** A site's icon as a chip shows it. */
export interface FaviconLook {
  url: string;
  /** Put a light square behind it (a dark icon on a transparent background). */
  backing: boolean;
}

/** Whether the daemon's response asks for a light square behind the icon. */
export function wantsBacking(headers: Pick<Headers, "get">): boolean {
  return headers.get("X-Teacode-Icon-Backing")?.trim().toLowerCase() === "light";
}

/**
 * Where a card's site's icon comes from: this daemon's `/favicon/<host>`, or
 * for a linked device's session (`@<device>/<id>`) `/favicon/@<device>/<host>`,
 * which this daemon gets from that device over the mesh link.
 */
export function faviconPath(host: string, sessionId?: string): string {
  const device = /^@([^/]+)\//.exec(sessionId ?? "")?.[1];
  return `/favicon/${encodeURIComponent(device ? `@${device}/${host}` : host)}`;
}

const cache = new Map<string, FaviconLook | null>();
const inflight = new Map<string, Promise<FaviconLook | null>>();

/** The icon's blob URL and look, or null when the daemon has none. Cached for the page's life. */
export function fetchFavicon(host: string, token: string, sessionId?: string): Promise<FaviconLook | null> {
  const path = faviconPath(host, sessionId);
  if (cache.has(path)) return Promise.resolve(cache.get(path)!);
  const pending = inflight.get(path);
  if (pending) return pending;
  const p = (async () => {
    try {
      const { httpBase } = resolveDaemonEndpoints();
      const res = await fetch(`${httpBase}${path}`, { headers: { Authorization: `Bearer ${token}` } });
      const look = res.ok ? { url: URL.createObjectURL(await res.blob()), backing: wantsBacking(res.headers) } : null;
      cache.set(path, look);
      return look;
    } catch {
      return null;
    } finally {
      inflight.delete(path);
    }
  })();
  inflight.set(path, p);
  return p;
}
