// The sites a web_search returned, or a web_fetch or browser call opened, as
// favicon chips under the card (lib/favicons.ts). In a sandboxed session each
// chip also says how its site was approved.
import { useEffect, useState } from "preact/hooks";
import { chipsCaption, fetchFavicon, type FaviconLook, MAX_SITE_CHIPS, siteLabel, siteLetter, siteTileHue, toolSites, viaLabel } from "../lib/favicons.ts";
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

function SiteChip({ site, showVia, sessionId }: { site: ToolSite; showVia: boolean; sessionId: string }) {
  const via = viaLabel(site);
  const title = via ? `${site.host} · ${via}` : site.host;
  return (
    <span class={`site-chip${site.via ? ` site-chip-${site.via}` : ""}`} title={title} data-host={site.host}>
      <Favicon host={site.host} sessionId={sessionId} />
      <span class="site-chip-name">{siteLabel(site.host)}</span>
      {showVia && via && <span class="site-chip-via">{via}</span>}
    </span>
  );
}

export function SiteChips({ tool }: { tool: ToolRunInfo }) {
  const sites = toolSites(tool);
  if (sites.length === 0) return null;
  const shown = sites.slice(0, MAX_SITE_CHIPS);
  const more = sites.length - shown.length;
  // A search's chips share one mark (the caption says it); a fetch's single chip spells its own.
  const showVia = tool.tool !== "web_search";
  return (
    <div class="site-chips">
      <span class="site-chips-caption">{chipsCaption(tool)}</span>
      {shown.map((s) => (
        <SiteChip key={s.host} site={s} showVia={showVia} sessionId={tool.sessionId} />
      ))}
      {more > 0 && <span class="site-chip site-chip-more" title={sites.slice(MAX_SITE_CHIPS).map((s) => s.host).join(", ")}>+{more}</span>}
    </div>
  );
}
