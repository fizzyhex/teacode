// The sites a web_search returned, or a web_fetch or browser call opened, as
// favicon chips under the card (lib/favicons.ts). A chip shows the icon and the
// domain only; how a sandboxed session's site was approved is in its tooltip
// (hover), which a tap shows on a touch screen.
import { useEffect, useRef, useState } from "preact/hooks";
import { chipsCaption, fetchFavicon, type FaviconLook, MAX_SITE_CHIPS, siteLabel, siteLetter, siteTileHue, siteTooltip, toolSites } from "../lib/favicons.ts";
import type { ToolRunInfo, ToolSite } from "../lib/protocol.ts";
import { storedAuth } from "../state/store.ts";

function Favicon({ host, sessionId }: { host: string; sessionId: string }) {
  const token = storedAuth.value?.token ?? "";
  const [look, setLook] = useState<FaviconLook | null>(null);
  useEffect(() => {
    let live = true;
    setLook(null);
    if (token) void fetchFavicon(host, token, sessionId).then((got) => live && setLook(got));
    return () => {
      live = false;
    };
  }, [host, token, sessionId]);
  if (look) {
    const icon = <img class="site-chip-icon" src={look.url} alt="" width={16} height={16} />;
    // A dark icon on a transparent background would vanish on the chip: a light square behind it.
    return look.backing ? <span class="site-chip-backing">{icon}</span> : icon;
  }
  return (
    <span class="site-chip-icon site-chip-letter" style={{ background: `hsl(${siteTileHue(host)} 45% 42%)` }} aria-hidden="true">
      {siteLetter(host)}
    </span>
  );
}

/** How long a tapped chip's tooltip stays up on a touch screen. */
const TAP_TIP_MS = 3000;

function SiteChip({ site, sessionId, onTap }: { site: ToolSite; sessionId: string; onTap: (host: string) => void }) {
  const tip = siteTooltip(site);
  const onPointerUp = (e: PointerEvent) => {
    // A mouse on a screen that hovers has the native tooltip already.
    if (e.pointerType === "mouse" && !window.matchMedia?.("(hover: none)").matches) return;
    onTap(site.host);
  };
  return (
    <span
      class={`site-chip${site.via ? ` site-chip-${site.via}` : ""}`}
      title={tip}
      aria-label={tip}
      role="img"
      data-host={site.host}
      onPointerUp={onPointerUp}
    >
      <Favicon host={site.host} sessionId={sessionId} />
      <span class="site-chip-name" aria-hidden="true">
        {siteLabel(site.host)}
      </span>
    </span>
  );
}

export function SiteChips({ tool }: { tool: ToolRunInfo }) {
  // Touch screens have no hover: a tap shows the chip's tooltip under the row for a
  // moment (in the card, which clips anything that floats out of it); a second tap hides it.
  const [tapped, setTapped] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const sites = toolSites(tool);
  if (sites.length === 0) return null;
  const shown = sites.slice(0, MAX_SITE_CHIPS);
  const more = sites.length - shown.length;
  const onTap = (host: string) => {
    if (timer.current) clearTimeout(timer.current);
    const next = tapped === host ? null : host;
    setTapped(next);
    if (next) timer.current = setTimeout(() => setTapped(null), TAP_TIP_MS);
  };
  const tappedSite = tapped ? shown.find((s) => s.host === tapped) : undefined;
  return (
    <div class="site-chips">
      <span class="site-chips-caption">{chipsCaption(tool)}</span>
      {shown.map((s) => (
        <SiteChip key={s.host} site={s} sessionId={tool.sessionId} onTap={onTap} />
      ))}
      {more > 0 && <span class="site-chip site-chip-more" title={sites.slice(MAX_SITE_CHIPS).map((s) => s.host).join(", ")}>+{more}</span>}
      {tappedSite && (
        <span class="site-chips-tip" role="status">
          {siteTooltip(tappedSite)}
        </span>
      )}
    </div>
  );
}
