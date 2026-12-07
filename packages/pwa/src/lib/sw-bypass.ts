// Requests the service worker leaves alone: never cached, never answered from
// a cache. Each of these is per-user, per-token or live (the socket, media,
// linked files, the agents' API, health, the dynamic manifest).

const BYPASS_PREFIXES = ["/media/", "/files/", "/api/"];

export function bypassesServiceWorker(pathname: string, search = ""): boolean {
  return (
    pathname === "/ws" ||
    pathname === "/health" ||
    BYPASS_PREFIXES.some((p) => pathname.startsWith(p)) ||
    (pathname === "/manifest.webmanifest" && search.length > 0)
  );
}
