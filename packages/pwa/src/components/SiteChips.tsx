// The sites a web_search returned, or a web_fetch or browser call opened, as
// favicon chips under the card (lib/favicons.ts). In a sandboxed session each
// chip also says how its site was approved.
import { useEffect, useState } from "preact/hooks";
import { chipsCaption, fetchFavicon, MAX_SITE_CHIPS, siteLabel, siteLetter, siteTileHue, toolSites, viaLabel } from "../lib/favicons.ts";
import type { ToolRunInfo, ToolSite } from "../lib/protocol.ts";
import { storedAuth } from "../state/store.ts";

function Favicon({ host }: { host: string }) {
  const token = storedAuth.value?.token ?? "";
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setSrc(null);
    if (token) void fetchFavicon(host, token).then((url) => live && setSrc(url));
    return () => {
      live = false;
    };
  }, [host, token]);
  if (src) return <img class="site-chip-icon" src={src} alt="" width={16} height={16} />;
  return (
    <span class="site-chip-icon site-chip-letter" style={{ background: `hsl(${siteTileHue(host)} 45% 42%)` }} aria-hidden="true">
      {siteLetter(host)}
    </span>
  );
}

function SiteChip({ site, showVia }: { site: ToolSite; showVia: boolean }) {
  const via = viaLabel(site.via);
  const title = via ? `${site.host} · ${via}` : site.host;
  return (
    <span class={`site-chip${site.via ? ` site-chip-${site.via}` : ""}`} title={title} data-host={site.host}>
      <Favicon host={site.host} />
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
        <SiteChip key={s.host} site={s} showVia={showVia} />
      ))}
      {more > 0 && <span class="site-chip site-chip-more" title={sites.slice(MAX_SITE_CHIPS).map((s) => s.host).join(", ")}>+{more}</span>}
    </div>
  );
}
