import { hostname as osHostname, networkInterfaces } from "node:os";

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

function csvEnv(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Lower-case a host name; wrap bare IPv6 literals in brackets so they compare like URL hosts. */
function normalizeHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.includes(":") && !h.startsWith("[")) return `[${h}]`;
  return h;
}

export function isWildcardHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "[::]" || host === "";
}

export function isLoopbackHost(host: string): boolean {
  const h = normalizeHost(host);
  return h === "localhost" || h === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** This machine's own non-internal interface addresses. */
function interfaceAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const addr of list ?? []) {
      if (addr.internal) continue;
      out.push(addr.family === "IPv6" ? `[${addr.address.split("%")[0]}]` : addr.address);
    }
  }
  return out;
}

/**
 * Which Host and Origin headers the daemon accepts. Host checks stop DNS
 * rebinding; Origin checks stop web pages from driving the daemon with the
 * user's network position. Native clients send no Origin and are allowed.
 */
export class HostPolicy {
  private readonly hosts: Set<string>;
  private readonly origins: Set<string>;
  /**
   * Public names allowed while teacode is served or shared (e.g. the ts.net
   * name and its https origin), keyed by who added them. They allow exactly
   * that origin, never `http://<name>:<daemon port>`.
   */
  private readonly publicNames = new Map<string, { host: string; origin: string }>();

  /**
   * `port`: the daemon's own port; host-derived origins must use it.
   * `gateway`: a loopback listener only Tailscale proxies to: loopback and
   * its public names only, never this machine's name or TEACODE_ALLOWED_HOSTS/ORIGINS.
   */
  constructor(
    bindHostname: string,
    private readonly port?: number,
    opts: { gateway?: boolean } = {},
  ) {
    const hosts = opts.gateway
      ? [...LOOPBACK_HOSTS]
      : [...LOOPBACK_HOSTS, osHostname(), ...csvEnv("TEACODE_ALLOWED_HOSTS")];
    if (isWildcardHost(bindHostname)) {
      // Bound to every interface: its own addresses are what other devices will use.
      hosts.push(...interfaceAddresses());
    } else {
      hosts.push(bindHostname);
    }
    this.hosts = new Set(hosts.map(normalizeHost));
    this.origins = new Set(
      opts.gateway ? [] : csvEnv("TEACODE_ALLOWED_ORIGINS").map((o) => o.replace(/\/+$/, "").toLowerCase()),
    );
  }

  /** `Host` header: `name`, `name:port` or `[v6]:port`. */
  hostAllowed(header: string | null): boolean {
    if (!header) return false;
    const value = header.trim().toLowerCase();
    let host: string;
    if (value.startsWith("[")) {
      const end = value.indexOf("]");
      if (end < 0) return false;
      host = value.slice(0, end + 1);
    } else {
      host = value.split(":")[0]!;
    }
    return this.hosts.has(host) || this.isPublicHost(host);
  }

  /** Accept `host` and exactly `origin` until `removePublic(key)`. */
  addPublic(key: string, host: string, origin: string): void {
    this.publicNames.set(key, {
      host: normalizeHost(host),
      origin: origin.trim().replace(/\/+$/, "").toLowerCase(),
    });
  }

  removePublic(key: string): void {
    this.publicNames.delete(key);
  }

  /** Is `host` (no port) one of the public names currently allowed? */
  isPublicHost(host: string): boolean {
    const h = normalizeHost(host);
    for (const entry of this.publicNames.values()) if (entry.host === h) return true;
    return false;
  }

  /** The bare host of a Host header (no port), lower-case. */
  static headerHost(header: string | null): string {
    const value = (header ?? "").trim().toLowerCase();
    if (value.startsWith("[")) return value.slice(0, value.indexOf("]") + 1);
    return value.split(":")[0]!;
  }

  /**
   * No Origin (native client) is fine. Otherwise it must be listed in
   * TEACODE_ALLOWED_ORIGINS, or be an allowed host over http(s) on the
   * daemon's own port: another local web server (any other port) is not us.
   */
  originAllowed(header: string | null): boolean {
    if (header === null) return true;
    const value = header.trim().replace(/\/+$/, "").toLowerCase();
    if (this.origins.has(value)) return true;
    for (const entry of this.publicNames.values()) if (entry.origin === value) return true;
    try {
      const url = new URL(value);
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
      const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
      if (this.port !== undefined && port !== this.port) return false;
      return this.hosts.has(normalizeHost(url.hostname));
    } catch {
      return false;
    }
  }

  /** Host part for a URL (brackets around IPv6). */
  static urlHost(host: string): string {
    return host.includes(":") ? normalizeHost(host) : host;
  }

  /** Where local agent processes should call back: loopback when bound to every interface. */
  static callbackHost(bindHostname: string): string {
    return isWildcardHost(bindHostname) ? "127.0.0.1" : HostPolicy.urlHost(bindHostname);
  }
}
