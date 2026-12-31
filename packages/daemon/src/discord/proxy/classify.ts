// Sorts one Discord API call into a category (see routes.ts for the table).

import { memberEditPermissions, ROUTES, type Method, type RouteRule } from "./routes.ts";
import type { PermissionName } from "./permissions.ts";

export type Category = "read-here" | "read-elsewhere" | "additive" | "destructive";

export const CATEGORIES: readonly Category[] = ["read-here", "read-elsewhere", "additive", "destructive"];

export interface Classified {
  method: Method;
  /** Normalized, relative to /api/v10. */
  path: string;
  rule: RouteRule | null;
  category: Category;
  params: Record<string, string>;
  channelId?: string;
  guildId?: string;
  perms: PermissionName[];
  /** An unknown call (read or change): the prompter must be an administrator of the guild (no guild: the teacode owner). */
  requireAdmin: boolean;
  ownerOnly: boolean;
  /** The response carries what other people wrote (messages, names, bios). */
  untrusted: boolean;
}

const METHODS = new Set<Method>(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export function parseMethod(raw: string): Method {
  const m = raw.trim().toUpperCase() as Method;
  if (!METHODS.has(m)) throw new Error(`Unknown method ${raw}: use GET, POST, PUT, PATCH or DELETE.`);
  return m;
}

/**
 * `/guilds/1/roles` from `guilds/1/roles`, `/api/v10/guilds/1/roles` or a full
 * discord.com URL. Refuses anything odd. The result is both what is matched
 * against the table and exactly what is sent to Discord, so no encoding may
 * make the two disagree: `%` is refused everywhere except in the emoji segment
 * of a reaction route, where a URL-encoded emoji is legitimate.
 */
export function normalizeRoute(raw: string): string {
  let route = raw.trim();
  const url = /^https?:\/\/[^/]+(\/.*)$/i.exec(route);
  if (url) route = url[1]!;
  if (!route.startsWith("/")) route = `/${route}`;
  route = route.replace(/^\/api(\/v\d+)?(?=\/)/i, "");
  if (/[?#]/.test(route)) throw new Error("Put query parameters in --query k=v, not in the route.");
  if (!/^(\/[A-Za-z0-9@_.%:~-]+)+\/?$/.test(route)) throw new Error(`Not a Discord API route: ${raw}`);
  route = route.replace(/\/$/, "");
  const segments = route.split("/").slice(1);
  segments.forEach((s, i) => {
    if (s === "." || s === "..") throw new Error(`Not a Discord API route: ${raw}`);
    if (!s.includes("%")) return;
    if (!isReactionEmojiSegment(segments, i) || /%2e|%2f|%5c|%25/i.test(s) || !/^(?:[^%]|%[0-9A-Fa-f]{2})+$/.test(s)) {
      throw new Error(`Not a Discord API route: ${raw} (percent-encoding is only accepted in a reaction's emoji)`);
    }
  });
  return route;
}

/** `/channels/:c/messages/:m/reactions/<emoji>[/...]`: segment 5 is the emoji. */
function isReactionEmojiSegment(segments: string[], i: number): boolean {
  return (
    i === 5 &&
    segments[0]?.toLowerCase() === "channels" &&
    segments[2]?.toLowerCase() === "messages" &&
    segments[4]?.toLowerCase() === "reactions"
  );
}

interface Compiled {
  rule: RouteRule;
  regex: RegExp;
  keys: string[];
  /** Literal segments: the more, the more specific (`members/search` before `members/:user`). */
  literals: number;
}

const COMPILED: Compiled[] = ROUTES.map((rule) => {
  const keys: string[] = [];
  const segments = rule.route.split("/").slice(1);
  const src = segments
    .map((s) => {
      if (s.startsWith(":")) {
        keys.push(s.slice(1));
        return "([^/]+)";
      }
      return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  // Case-insensitive, on the very string that is sent: `/CHANNELS/1/Messages` is still a message route.
  return { rule, regex: new RegExp(`^/${src}$`, "i"), keys, literals: segments.filter((s) => !s.startsWith(":")).length };
});

export function matchRoute(method: Method, path: string): { rule: RouteRule; params: Record<string, string> } | null {
  let best: { c: Compiled; m: RegExpExecArray } | null = null;
  for (const c of COMPILED) {
    if (c.rule.method !== method) continue;
    const m = c.regex.exec(path);
    if (m && (!best || c.literals > best.c.literals)) best = { c, m };
  }
  if (!best) return null;
  const params = Object.fromEntries(best.c.keys.map((k, i) => [k, best!.m[i + 1]!]));
  return { rule: best.c.rule, params };
}

const SNOWFLAKE = /^\d{5,25}$/;

/** The channel or guild a route is about, by its leading segments (for unknown routes). */
function targetOf(path: string): { channelId?: string; guildId?: string } {
  const [, rawTop, id] = path.split("/");
  const top = rawTop?.toLowerCase();
  if (!id || !SNOWFLAKE.test(id)) return {};
  if (top === "channels") return { channelId: id };
  if (top === "guilds") return { guildId: id };
  return {};
}

/**
 * The category of a call. `isHere` says whether a channel is this
 * conversation's (bound to the session, or the prompter's own DM with the bot).
 */
export function classify(
  method: Method,
  rawPath: string,
  ctx: { isHere(channelId: string): boolean; body?: Record<string, unknown> },
): Classified {
  const path = normalizeRoute(rawPath);
  const hit = matchRoute(method, path);
  if (!hit) {
    const target = targetOf(path);
    const reads = method === "GET";
    return {
      method,
      path,
      rule: null,
      category: reads ? "read-elsewhere" : "destructive",
      params: {},
      ...target,
      perms: [],
      // An unknown read is as unknown as an unknown change: it could expose anything.
      requireAdmin: true,
      ownerOnly: false,
      untrusted: reads,
    };
  }
  const { rule, params } = hit;
  const channelId = params.channel;
  const guildId = params.guild;
  const here = channelId !== undefined && ctx.isHere(channelId);
  let category: Category;
  if (rule.kind === "read") {
    const scope = rule.scope ?? "elsewhere";
    category = scope === "self" || scope === "structure" || (scope === "channel" && here) ? "read-here" : "read-elsewhere";
  } else if (rule.hereFree && here) {
    category = "read-here";
  } else {
    category = rule.kind;
  }
  let perms = rule.perms ?? [];
  if (rule.method === "PATCH" && rule.route === "/guilds/:guild/members/:user") perms = memberEditPermissions(ctx.body ?? {});
  return {
    method,
    path,
    rule,
    category,
    params,
    ...(channelId ? { channelId } : {}),
    ...(guildId ? { guildId } : {}),
    perms,
    requireAdmin: false,
    ownerOnly: rule.ownerOnly === true,
    untrusted: rule.untrusted ?? (rule.kind === "read" && rule.scope !== "self"),
  };
}

/** What a card's title asks for each category. */
export const CATEGORY_TITLES: Record<Exclude<Category, "read-here">, string> = {
  "read-elsewhere": "Discord: read outside this channel this turn?",
  additive: "Discord: create and change things this turn?",
  destructive: "Discord: delete or remove things this turn?",
};

export const CATEGORY_LABELS: Record<Category, string> = {
  "read-here": "read in this channel",
  "read-elsewhere": "read outside of this channel",
  additive: "create or change",
  destructive: "delete or remove",
};
