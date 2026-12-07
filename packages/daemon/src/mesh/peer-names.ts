/**
 * What a linked device is called here. People know their machines by the
 * names they type: the ssh alias they installed it through, or its tailnet
 * name ("coi-sim" in coi-sim.tail1234.ts.net). The name a daemon reports for
 * itself is often just the OS host name ("XRSimPC"), so it's kept as
 * secondary info only.
 */

/** Longest display name: it also ends up in MCP tool names (`mcp__<server>_<device>__<tool>`). */
const MAX_NAME = 32;

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

function clean(name: string | undefined): string | undefined {
  const n = name?.trim().slice(0, MAX_NAME);
  return n || undefined;
}

/** The first label of a MagicDNS name ("coi-sim.tail1234.ts.net" -> "coi-sim"); nothing for an IP. */
export function tailnetShortName(dnsName: string | undefined): string | undefined {
  const d = dnsName?.trim().replace(/\.$/, "");
  if (!d || IPV4.test(d) || d.includes(":")) return undefined;
  return clean(d.split(".")[0]);
}

/**
 * The host part of an ssh target ("coi-sim", "me@coi-sim" -> "coi-sim");
 * a DNS name gives its first label, an IP nothing.
 */
export function sshTargetName(target: string | undefined): string | undefined {
  const host = target?.trim().split("@").pop();
  if (!host || IPV4.test(host) || host.includes(":")) return undefined;
  return clean(host.split(".")[0]);
}

/** Its host name from a URL ("https://coi-sim.tail1234.ts.net:8443" -> "coi-sim.tail1234.ts.net"). */
function urlHost(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname || undefined;
  } catch {
    return undefined;
  }
}

/** The name a linked or discovered device is shown by: ssh alias, else tailnet name, else its own. */
export function peerDisplayName(p: {
  sshAlias?: string;
  dnsName?: string;
  url?: string;
  /** The name the device reports for itself. */
  reported?: string;
  fallback?: string;
}): string {
  return (
    clean(p.sshAlias) ??
    tailnetShortName(p.dnsName) ??
    tailnetShortName(urlHost(p.url)) ??
    clean(p.reported) ??
    clean(p.fallback) ??
    "device"
  );
}

/** `reported` when it says something `display` doesn't (case aside), for "coi-sim · XRSimPC". */
export function secondaryHostName(display: string, reported: string | undefined): string | undefined {
  const r = reported?.trim();
  return r && r.toLowerCase() !== display.toLowerCase() ? r.slice(0, 64) : undefined;
}
