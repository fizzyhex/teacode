// What daemon-side tools may do for a sandboxed session (S2). The sandbox
// confines the session's commands; these checks confine what the daemon does
// for them outside it: files it reads or opens by path (media attached to the
// model's context, the file viewer, a browser capture's output, Discord
// uploads), and hosts it reaches (the browser, web fetches).

import { realpathSync } from "node:fs";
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
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  return { ok: true, host, port };
}
