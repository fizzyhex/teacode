// What daemon-side tools may do for a sandboxed session (S2). The sandbox
// confines the session's commands; these checks confine what the daemon does
// for them outside it: files it reads or opens by path (media attached to the
// model's context, the file viewer, a browser capture's output, Discord
// uploads), and hosts it reaches (the browser, web fetches).

import { lookup as dnsLookup } from "node:dns/promises";
import { realpathSync } from "node:fs";
import { isIP } from "node:net";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { grantFolderKey } from "./grants-store.ts";

/**
 * A path's real location: symlinks and junctions resolved. A path that doesn't
 * exist yet (an output file) resolves through its nearest existing parent.
 */
export function realPathLoose(path: string): string {
  const abs = resolve(path);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

function inside(child: string, parent: string): boolean {
  const c = grantFolderKey(child);
  const p = grantFolderKey(parent);
  if (c === p) return true;
  const prefix = p.endsWith(sep) || p.endsWith("/") ? p : p + (process.platform === "win32" ? "\\" : "/");
  return c.startsWith(prefix);
}

/** Whether `path` (resolved for real) lies in one of `roots` (each resolved for real too). */
export function pathInRoots(path: string, roots: readonly string[]): boolean {
  if (!isAbsolute(path)) return false;
  const real = realPathLoose(path);
  return roots.some((r) => inside(real, realPathLoose(r)));
}

/** The refusal for a path outside a sandboxed session's folders, or null when it's inside. */
export function sandboxPathRefusal(path: string, roots: readonly string[], what = "That file"): string | null {
  if (pathInRoots(path, roots)) return null;
  return `${what} (${path}) is outside this sandboxed session's folders, so teacode won't open it for you. Work in ${roots[0] ?? "the session's folder"} (copy the file there if you can read it).`;
}

/** Hosts a sandboxed session's daemon-side tools never reach, whatever anyone approves: this machine itself. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "::1" ||
    h === "0.0.0.0" ||
    h === "::" ||
    /^127\.\d+\.\d+\.\d+$/.test(h) ||
    /^::ffff:127\./.test(h)
  );
}

// --- addresses a sandboxed session's daemon-side fetches never reach ---------------------

/** An IP literal's bytes (4 or 16), or null when `text` isn't one. IPv6 may carry a dotted IPv4 tail. */
export function ipBytes(text: string): number[] | null {
  const h = text.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const kind = isIP(h);
  if (kind === 4) return h.split(".").map(Number);
  if (kind !== 6) return null;
  let head = h;
  const tail: number[] = [];
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (dotted) {
    const v4 = dotted[1]!.split(".").map(Number);
    tail.push(v4[0]! << 8 | v4[1]!, v4[2]! << 8 | v4[3]!);
    head = h.slice(0, -dotted[1]!.length);
    if (head.endsWith(":") && !head.endsWith("::")) head = head.slice(0, -1);
  }
  const [left, right] = head.includes("::") ? head.split("::") : [head, undefined];
  const parse = (part: string | undefined) => (part ? part.split(":").filter((g) => g !== "").map((g) => parseInt(g, 16)) : []);
  const l = parse(left);
  const r = [...parse(right), ...tail];
  const groups = right === undefined && !head.includes("::") ? [...l, ...tail] : [...l, ...Array(8 - l.length - r.length).fill(0), ...r];
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  return groups.flatMap((g) => [g >> 8, g & 0xff]);
}

function v4Blocked([a, b]: number[]): boolean {
  return (
    a === 0 || // "this network", 0.0.0.0
    a === 10 ||
    a === 127 ||
    (a === 100 && b! >= 64 && b! <= 127) || // CGNAT 100.64/10
    (a === 169 && b === 254) || // link-local
    (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) || // benchmarking 198.18/15
    a! >= 224 // multicast 224/4, reserved 240/4, broadcast
  );
}

/**
 * Whether an IP address is one a sandboxed session may not reach through the
 * daemon: loopback, private (10/8, 172.16/12, 192.168/16), link-local
 * (169.254/16, fe80::/10), CGNAT (100.64/10), unique-local (fc00::/7),
 * unspecified, multicast or reserved, and IPv6 forms that carry such an IPv4
 * address (mapped ::ffff:0:0/96, compatible ::/96, NAT64 64:ff9b::/96, 6to4
 * 2002::/16). Not an IP literal: false (resolve it first).
 */
export function isBlockedAddress(address: string): boolean {
  const b = ipBytes(address);
  if (!b) return false;
  if (b.length === 4) return v4Blocked(b);
  const zeros = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const v4 = b.slice(12);
  if (zeros(0, 10) && b[10] === 0xff && b[11] === 0xff) return v4Blocked(v4); // ::ffff:a.b.c.d
  if (zeros(0, 12)) return true; // ::, ::1 and the deprecated ::a.b.c.d (compatible) form
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zeros(4, 12)) return v4Blocked(v4); // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return v4Blocked(b.slice(2, 6)); // 6to4
  if ((b[0]! & 0xfe) === 0xfc) return true; // fc00::/7
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return true; // fe80::/10
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return true; // fec0::/10 (site-local, deprecated)
  if (b[0] === 0xff) return true; // multicast
  return false;
}

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** How a host name becomes addresses (tests inject one). */
export type HostResolver = (host: string) => Promise<ResolvedAddress[]>;

export const systemResolver: HostResolver = (host) => dnsLookup(host, { all: true, verbatim: true });

export type HostVet = { ok: true; address: string; family: 4 | 6 } | { ok: false; reason: string };

/**
 * Resolve `host` and vet every address it has: one that is this machine or a
 * private network refuses it (a name can't smuggle 127.0.0.1 in). The address
 * returned is the one to connect to (pin it, so a second lookup can't swap it).
 */
export async function vetHost(host: string, resolve: HostResolver = systemResolver): Promise<HostVet> {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  const literal = isIP(h);
  let addrs: ResolvedAddress[];
  if (literal) addrs = [{ address: h, family: literal }];
  else {
    try {
      addrs = await resolve(h);
    } catch (err) {
      return { ok: false, reason: `${host} couldn't be resolved (${err instanceof Error ? err.message : String(err)}).` };
    }
  }
  if (addrs.length === 0) return { ok: false, reason: `${host} has no addresses.` };
  const bad = addrs.find((a) => isBlockedAddress(a.address) || !isIP(a.address));
  if (bad) return { ok: false, reason: `${host} points at ${bad.address}, this computer or a private network: a sandboxed session can't reach it from here.` };
  const first = addrs[0]!;
  return { ok: true, address: first.address, family: isIP(first.address) === 6 ? 6 : 4 };
}

export type UrlVerdict =
  | { ok: true; blank: true }
  | { ok: true; blank?: false; host: string; port: number }
  | { ok: false; reason: string };

/**
 * A URL a sandboxed session's browser or web fetch may load, before the
 * network policy: http(s) to a host other than this machine, or about:blank
 * (browser only). Never file:, chrome:, devtools:, view-source:, data:,
 * javascript: or any other about: page.
 */
export function classifySandboxUrl(raw: string, opts: { allowBlank: boolean }): UrlVerdict {
  const text = raw.trim();
  if (opts.allowBlank && /^about:blank$/i.test(text)) return { ok: true, blank: true };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    // `tc browser new example.com`: the browser adds https:// itself.
    try {
      u = new URL(`https://${text}`);
    } catch {
      return { ok: false, reason: `Not a URL: ${text}` };
    }
    if (!/^[a-z0-9.-]+(:\d+)?([/?#]|$)/i.test(text)) return { ok: false, reason: `Not a URL: ${text}` };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return {
      ok: false,
      reason: `${u.protocol.replace(/:$/, "")}: pages aren't open to a sandboxed session (only http and https${opts.allowBlank ? ", and about:blank" : ""}).`,
    };
  }
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) return { ok: false, reason: `Not a URL: ${text}` };
  if (isLoopbackHost(host)) return { ok: false, reason: `${host} is this computer: a sandboxed session can't reach it from here.` };
  if (isBlockedAddress(host)) return { ok: false, reason: `${host} is this computer or a private network: a sandboxed session can't reach it from here.` };
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  return { ok: true, host, port };
}
