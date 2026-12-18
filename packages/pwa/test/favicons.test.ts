import { describe, expect, test } from "bun:test";
import { chipsCaption, siteLabel, siteLetter, siteTileHue, toolSites, viaLabel, wantsBacking, faviconPath, siteTooltip } from "../src/lib/favicons.ts";

describe("favicon chips", () => {
  const sites = [{ host: "www.bbc.co.uk", via: "search" as const }, { host: "tamarcrossings.org.uk" }];

  test("only web_search, web_fetch and browser cards have chips", () => {
    expect(toolSites({ tool: "web_search", sites })).toHaveLength(2);
    expect(toolSites({ tool: "web_fetch", sites })).toHaveLength(2);
    expect(toolSites({ tool: "browser", sites })).toHaveLength(2);
    expect(toolSites({ tool: "bash", sites })).toEqual([]);
    expect(toolSites({ tool: "web_fetch" })).toEqual([]);
  });

  test("captions: a sandboxed search's results are opened for the turn; an owner's are just results", () => {
    expect(chipsCaption({ tool: "web_search", sites })).toBe("Opened for this turn:");
    expect(chipsCaption({ tool: "web_search", sites: [{ host: "a.example" }] })).toBe("Results from:");
    expect(chipsCaption({ tool: "web_fetch", sites })).toBe("Read from:");
    expect(chipsCaption({ tool: "browser", sites })).toBe("Opened:");
  });

  test("how each site was approved", () => {
    expect(viaLabel({ via: "search" })).toBe("opened from search");
    expect(viaLabel({ via: "person", by: "fizzy" })).toBe("approved by fizzy");
    // An older grant, or an answer that didn't say who.
    expect(viaLabel({ via: "person" })).toBe("approved by a person");
    expect(viaLabel({ via: "default" })).toBe("on the default list");
    expect(viaLabel({})).toBeNull();
  });

  test("the chip shows the domain; its tooltip says how the site was approved", () => {
    expect(siteTooltip({ host: "github.com", via: "search" })).toBe("github.com · opened from search");
    expect(siteTooltip({ host: "en.wikipedia.org", via: "default" })).toBe("en.wikipedia.org · on the default list");
    expect(siteTooltip({ host: "www.bbc.co.uk", via: "person", by: "fizzy" })).toBe("bbc.co.uk · approved by fizzy");
    // An owner session has no approval source.
    expect(siteTooltip({ host: "www.python.org" })).toBe("python.org");
  });

  test("labels and letter tiles", () => {
    expect(siteLabel("www.bbc.co.uk")).toBe("bbc.co.uk");
    expect(siteLetter("www.bbc.co.uk")).toBe("B");
    expect(siteLetter("-.example")).toBe("E");
    expect(siteTileHue("bbc.co.uk")).toBe(siteTileHue("www.bbc.co.uk"));
    expect(siteTileHue("a.example")).toBeGreaterThanOrEqual(0);
  });

  test("a linked device's session's icons come from that device, through this daemon", () => {
    expect(faviconPath("github.com", "s1")).toBe("/favicon/github.com");
    expect(faviconPath("github.com")).toBe("/favicon/github.com");
    expect(faviconPath("github.com", "@dev-coi-sim/s1")).toBe(`/favicon/${encodeURIComponent("@dev-coi-sim/github.com")}`);
  });

  test("a light backing only when the daemon asks for one", () => {
    expect(wantsBacking(new Headers({ "X-Teacode-Icon-Backing": "light" }))).toBe(true);
    expect(wantsBacking(new Headers())).toBe(false);
    expect(wantsBacking(new Headers({ "X-Teacode-Icon-Backing": "none" }))).toBe(false);
  });
});
