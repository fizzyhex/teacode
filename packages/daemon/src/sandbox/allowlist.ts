// Hosts a sandboxed session reaches without asking anyone. Patterns as srt
// reads them: `*.example.com` is any subdomain of example.com but not
// example.com itself, so a site is listed both ways. Short-link domains are
// here too: a redirect is a new request, checked against the list again, so a
// short link that leads off the list still asks.

const GROUPS = {
  // Python packages (pip and uv), the shared env's extras. Not GitHub, where uv
  // fetches Python builds: the shared Python is set up by the daemon outside
  // the sandbox, and sandboxed uv never downloads one.
  packages: ["pypi.org", "files.pythonhosted.org", "registry.npmjs.org"],
  // Search engines (user, 2026-12-16), with their short links.
  search: [
    "google.com",
    "www.google.com",
    "g.co",
    "goo.gl",
    "bing.com",
    "*.bing.com",
    "duckduckgo.com",
    "*.duckduckgo.com",
    "search.brave.com",
    "api.search.brave.com",
    "search.yahoo.com",
    "ecosia.org",
    "www.ecosia.org",
    "startpage.com",
    "www.startpage.com",
    "kagi.com",
  ],
  // Wikipedia and Wikimedia Commons (upload.wikimedia.org holds the files), with w.wiki short links.
  wikipedia: ["wikipedia.org", "*.wikipedia.org", "wikimedia.org", "*.wikimedia.org", "w.wiki"],
  // YouTube: pages, short links, thumbnails, avatars and the video streams themselves.
  youtube: [
    "youtube.com",
    "*.youtube.com",
    "youtu.be",
    "yt.be",
    "youtube-nocookie.com",
    "*.youtube-nocookie.com",
    "youtubei.googleapis.com",
    "ytimg.com",
    "*.ytimg.com",
    "ggpht.com",
    "*.ggpht.com",
    "googlevideo.com",
    "*.googlevideo.com",
  ],
  // Vimeo: pages, the player and its CDN.
  vimeo: ["vimeo.com", "*.vimeo.com", "vimeocdn.com", "*.vimeocdn.com"],
  // Twitter / X: pages (twitter.com redirects to x.com), media (pbs. and video.twimg.com) and t.co short links.
  twitter: ["twitter.com", "*.twitter.com", "x.com", "*.x.com", "twimg.com", "*.twimg.com", "t.co"],
  // GIFs: Tenor (pages, media. and its API on googleapis), Klipy (pages, static. and api.), ezgif (its tools and file servers) and Giphy (media*., i., api.; gph.is short links).
  gifs: ["tenor.com", "*.tenor.com", "tenor.googleapis.com", "klipy.com", "*.klipy.com", "ezgif.com", "*.ezgif.com", "giphy.com", "*.giphy.com", "gph.is"],
  // Discord's CDN: attachments (cdn.discordapp.com) and its media and image proxies (*.discordapp.net).
  discordCdn: ["cdn.discordapp.com", "discordapp.net", "*.discordapp.net"],
} as const;

export const DEFAULT_NETWORK_ALLOWLIST: readonly string[] = Object.values(GROUPS).flat();

/** What's open, in a line, for the agent's sandbox note. */
export const DEFAULT_NETWORK_SUMMARY =
  "PyPI and npm, search engines (Google, Bing, DuckDuckGo, Brave, Yahoo, Ecosia, Startpage, Kagi), Wikipedia and Wikimedia Commons, YouTube, Vimeo, Twitter/X, GIF sites (Tenor, Klipy, ezgif, Giphy) and Discord's CDN";

/** Whether `host` is on the default allowlist, matched the way srt matches it. */
export function onDefaultAllowlist(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return DEFAULT_NETWORK_ALLOWLIST.some((p) => (p.startsWith("*.") ? h.endsWith(p.slice(1)) : h === p));
}
