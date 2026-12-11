/**
 * The Discord proxy: how agents reach the Discord API (`tc discord`, or a
 * script POSTing to `$TEACODE_DAEMON_HTTP/api/discord/*` with
 * `Authorization: Bearer $TEACODE_DISCORD_CAP`).
 *
 * The rule the user set: if the person who prompted the turn, and the bot, both
 * have a permission, teacode can use it. So every call is
 *  1. tied to one turn by its capability token (caps.ts): the session, the
 *     turn and the prompter come from the token, never from the request body;
 *  2. classified (classify.ts, routes.ts) as read-here, read-elsewhere,
 *     additive or destructive;
 *  3. checked against the prompter's and the bot's effective permissions in
 *     the target channel or guild (permissions.ts);
 *  4. for anything but read-here, consented to once per turn and category on
 *     a card only the prompter or the owner can answer (grants.ts);
 *  5. answered with what other people wrote marked `<untrusted source="discord">`.
 *
 * Be honest about what this is. For the owner's sessions it is a guardrail
 * against mistakes and prompt injection, not a sandbox: the agent has a shell
 * on the host and could read the bot token from the daemon's settings. What the
 * proxy does guarantee is that the bot token never enters a shell's
 * environment, that a turn's token stops working when the turn ends, and that
 * one session's token can't act as another session. Guests' sessions get the
 * same checks with the guest as the prompter.
 */

import type { RawFile } from "@discordjs/rest";
import {
  ComponentType,
  PermissionFlagsBits,
  type APIChannel,
  type APIGuildMember,
  type APIMessage,
  type APIMessageTopLevelComponent,
  type APIRole,
  type APIUser,
} from "discord-api-types/v10";
import { extname } from "node:path";
import { readFile } from "node:fs/promises";
import type { Author, DaemonEvent } from "@teacode/protocol";
import type { SessionEngine } from "../../engine/session-engine.ts";
import { mayRespond } from "../../models/native/permissions.ts";
import { renderAnswer } from "../answer.ts";
import { DISCORD_AUTHOR_PREFIX } from "../access.ts";
import { svgToWebp } from "../raster.ts";
import { textDisplay } from "../render/components.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../render/markdown-v2.ts";
import type { UploadFile } from "../rest.ts";
import type { DiscordProxyContext } from "../service.ts";
import { CapRegistry, type Cap, type Prompter } from "./caps.ts";
import { CATEGORY_LABELS, classify, parseMethod, type Classified } from "./classify.ts";
import {
  describeChannel,
  describeMessage,
  describeRole,
  describeUser,
  parseMessageLink,
  plainName,
  untrusted,
} from "./format.ts";
import { ensureGrant } from "./grants.ts";
import {
  has,
  humanPermission,
  isDm,
  isThread,
  missing,
  notablePermissions,
  PermissionResolver,
  type PermissionName,
} from "./permissions.ts";
import type { DescribeContext } from "./routes.ts";

export { CapRegistry } from "./caps.ts";

/** Longest one request waits on a card before answering "pending" (the CLI asks again). */
export const DEFAULT_WAIT_MS = 25_000;
/** How long a request's hold on its shell outlasts it: the gap before the CLI's next poll. */
export const DISCORD_HOLD_GRACE_MS = 5_000;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const SNOWFLAKE = /^\d{5,25}$/;

export const DISCORD_TIP =
  "Discord access: run `tc discord --help`. Anything that creates, changes, deletes or reads outside this channel asks the user once per turn.";

export interface DiscordProxyOptions {
  engine: SessionEngine;
  /** The running bot, or null. */
  context: () => DiscordProxyContext | null;
  /** Never uploaded from (the daemon's home). */
  denyRoots: string[];
  log?: (msg: string) => void;
}

type Json = Record<string, unknown>;

/** What a proxy call came to. */
type CallResult =
  | { kind: "ok"; status: number; data: unknown; classified: Classified }
  | { kind: "pending"; text: string }
  | { kind: "error"; status: number; error: string };

class ProxyError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const reply = (status: number, body: Json) => Response.json(body, { status });

export class DiscordProxy {
  readonly caps = new CapRegistry();
  /** The latest author who wrote into each session (the next turn acts for them). */
  private readonly lastAuthor = new Map<string, Author>();
  private resolver: { rest: unknown; resolver: PermissionResolver } | null = null;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: DiscordProxyOptions) {
    this.log = opts.log ?? (() => {});
  }

  /** Follows the engine (caps at turn start and end), gives agent shells their cap, adds the context note. Returns detach. */
  attach(): () => void {
    const { engine } = this.opts;
    const off = engine.onEvent((e) => this.onEngineEvent(e));
    engine.shells.setAgentEnvProvider((sessionId) => {
      const cap = this.caps.current(sessionId);
      return cap ? { TEACODE_DISCORD_CAP: cap.token } : {};
    });
    engine.setContextNoteProvider((c) => this.contextNote(c.sessionId, c.author));
    return () => {
      off();
      engine.shells.setAgentEnvProvider(null);
      engine.setContextNoteProvider(null);
      this.caps.revokeAll();
    };
  }

  // --- caps -------------------------------------------------------------------

  private onEngineEvent(e: DaemonEvent): void {
    switch (e.type) {
      case "user.message": {
        if (e.subagentId || !e.message.author || e.message.noFollowUp) return;
        this.lastAuthor.set(e.sessionId, e.message.author);
        // A steer: the running turn now acts for whoever steered it.
        if (e.message.steered && this.caps.current(e.sessionId)) {
          const prompter = this.prompterOf(e.message.author);
          if (prompter) this.caps.setPrompter(e.sessionId, prompter);
          else this.caps.revokeSession(e.sessionId);
        }
        return;
      }
      case "turn.started": {
        // Subagents use their parent turn's cap.
        if (e.subagentId) return;
        this.caps.revokeSession(e.sessionId);
        if (!this.opts.context()) return;
        const author = this.lastAuthor.get(e.sessionId) ?? ({ id: "owner", kind: "owner", name: "Owner" } as Author);
        const prompter = this.prompterOf(author);
        if (prompter) this.caps.mint(e.sessionId, e.turnId, prompter);
        return;
      }
      case "turn.finished":
        if (!e.subagentId) this.caps.revokeSession(e.sessionId, e.turnId);
        return;
      case "session.deleted":
        this.caps.revokeSession(e.sessionId);
        this.lastAuthor.delete(e.sessionId);
        return;
      default:
        return;
    }
  }

  /** Whom a message's author acts as on Discord; null for someone with no Discord identity (a PWA guest). */
  private prompterOf(author: Author): Prompter | null {
    const ctx = this.opts.context();
    if (!ctx) return null;
    if (author.via === "discord" && author.discordId) {
      return {
        authorId: author.id,
        name: author.name,
        discordId: author.discordId,
        isOwner: author.kind === "owner" || ctx.access.isOwner(author.discordId),
      };
    }
    if (author.kind === "owner") {
      const ownerId = ctx.ownerIds[0];
      return ownerId ? { authorId: "owner", name: author.name || "Owner", discordId: ownerId, isOwner: true } : null;
    }
    return null;
  }

  /** The session a token belongs to (to hold its shell in the foreground), or undefined. */
  sessionOf(token: string): string | undefined {
    const found = this.caps.lookup(token);
    return found && "cap" in found ? found.cap.sessionId : undefined;
  }

  /**
   * Answer a card for a Discord user (the Discord-rendered card's buttons):
   * only the card's respondent or the owner may. Returns false when the card is gone.
   */
  respondAsDiscordUser(requestId: string, optionId: string | null, discordUserId: string): boolean {
    const broker = this.opts.engine.registry.permissions;
    const request = broker.request(requestId);
    if (!request) return false;
    const ctx = this.opts.context();
    const owner = Boolean(ctx?.access.isOwner(discordUserId));
    if (!mayRespond(request, { owner, id: `${DISCORD_AUTHOR_PREFIX}${discordUserId}` })) {
      throw new Error(`Only ${request.respondent?.name ?? "the person who asked"} or the owner can answer this.`);
    }
    return broker.respond(requestId, optionId);
  }

  // --- context note -------------------------------------------------------------

  /** A short note on where a Discord message came from and what its author can do there, plus the tip. */
  private async contextNote(sessionId: string, author: Author): Promise<{ note?: string; tip?: string } | null> {
    if (author.via !== "discord" || !author.discordId) return null;
    const ctx = this.opts.context();
    if (!ctx) return null;
    const who = `from ${plainName(author.name, "someone")} (${author.discordId})`;
    const scope = ctx.store.scopesOf(sessionId)[0];
    let where = "Discord";
    let can = "";
    if (scope?.kind === "dm") where = "Discord DM";
    else if (scope) {
      const resolver = this.permissionResolver(ctx);
      const within = <T>(p: Promise<T>) =>
        Promise.race([p, new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000))]).catch(() => null);
      const channel = await within(resolver.channel(scope.scopeId));
      const guildId = scope.guildId ?? channel?.guild_id;
      const guild = guildId ? await within(resolver.guild(guildId)) : null;
      where = `Discord #${plainName(channel?.name, "channel")} (${scope.scopeId})${guildId ? ` in ${plainName(guild?.name, "server")} (${guildId})` : ""}`;
      if (guildId) {
        const perms = await within(this.bothPermissions(ctx, author.discordId, { guildId, channelId: scope.scopeId }));
        if (perms !== null) can = ` · ${notablePermissions(perms.prompter & perms.bot)}`;
      }
    }
    return { note: `${where} · ${who}${can}`, tip: DISCORD_TIP };
  }

  // --- HTTP -------------------------------------------------------------------

  /** `/api/discord/<verb>`, authorized by the bearer cap alone. */
  async handle(token: string, pathname: string, body: Json): Promise<Response> {
    const found = this.caps.lookup(token);
    if (!found) return reply(401, { error: "Missing or invalid Discord capability. Use $TEACODE_DISCORD_CAP from your shell's environment." });
    if ("ended" in found) {
      return reply(401, {
        error: "This turn has ended, and its Discord access ended with it. A background job can't use Discord after its turn; do it in a turn.",
      });
    }
    const cap = found.cap;
    const ctx = this.opts.context();
    if (!ctx) return reply(503, { error: "Discord isn't running on this daemon." });
    const waitMs = Math.min(DEFAULT_WAIT_MS, Math.max(0, Number(body.waitMs ?? DEFAULT_WAIT_MS) || 0));
    const verb = pathname.slice("/api/discord/".length);
    try {
      switch (verb) {
        case "api":
          return await this.verbApi(cap, ctx, body, waitMs);
        case "resolve":
          return await this.verbResolve(cap, ctx, String(body.target ?? ""), waitMs);
        case "send":
          return await this.verbSend(cap, ctx, body, waitMs);
        case "edit":
          return await this.verbEdit(cap, ctx, body, waitMs);
        case "react":
          return await this.verbReact(cap, ctx, body, waitMs);
        case "upload":
          return await this.verbUpload(cap, ctx, body, waitMs);
        default:
          return reply(404, { error: `Unknown Discord verb: ${verb}. See tc discord --help.` });
      }
    } catch (err) {
      if (err instanceof ProxyError) return reply(err.status, { error: err.message });
      if (err instanceof PendingSignal) return reply(202, { pending: true, text: err.message });
      throw err;
    }
  }

  // --- the one path every call takes ---------------------------------------------------

  private permissionResolver(ctx: DiscordProxyContext): PermissionResolver {
    if (this.resolver?.rest !== ctx.rest) {
      this.resolver = { rest: ctx.rest, resolver: new PermissionResolver({ get: (route) => ctx.rest.rest.get(route) }) };
    }
    return this.resolver.resolver;
  }

  private async bothPermissions(
    ctx: DiscordProxyContext,
    userId: string,
    where: { guildId: string; channelId?: string },
  ): Promise<{ prompter: bigint; bot: bigint }> {
    const resolver = this.permissionResolver(ctx);
    const [prompter, bot] = await Promise.all([resolver.permissions(userId, where), resolver.permissions(ctx.botUserId, where)]);
    return { prompter, bot };
  }

  /** The conversation's own channels: those bound to the session. */
  private hereChannels(ctx: DiscordProxyContext, cap: Cap): string[] {
    return ctx.store.scopesOf(cap.sessionId).map((s) => s.scopeId);
  }

  private async channelOrNull(ctx: DiscordProxyContext, id: string) {
    return this.permissionResolver(ctx).channel(id).catch(() => null);
  }

  /** Classify, check permissions, get consent, then make the call. */
  private async call(
    cap: Cap,
    ctx: DiscordProxyContext,
    req: { method: string; route: string; query?: URLSearchParams; body?: unknown; files?: UploadFile[]; reason?: string },
    waitMs: number,
  ): Promise<CallResult> {
    let method;
    try {
      method = parseMethod(req.method);
    } catch (err) {
      return { kind: "error", status: 400, error: (err as Error).message };
    }
    const bodyObj = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? (req.body as Json) : {};
    const here = new Set(this.hereChannels(ctx, cap));
    let classified: Classified;
    try {
      // A DM between the bot and the prompter is theirs: it counts as here.
      const probe = classify(method, req.route, { isHere: () => false, body: bodyObj });
      if (probe.channelId && !here.has(probe.channelId)) {
        const ch = await this.channelOrNull(ctx, probe.channelId);
        if (ch && isDm(ch.type) && ch.recipients?.some((u) => u.id === cap.prompter.discordId)) here.add(ch.id);
      }
      classified = classify(method, req.route, { isHere: (id) => here.has(id), body: bodyObj });
    } catch (err) {
      return { kind: "error", status: 400, error: (err as Error).message };
    }

    const refused = await this.checkPermissions(cap, ctx, classified);
    if (refused) return { kind: "error", status: 403, error: refused };

    const state = cap.grants;
    const needsCard =
      classified.category !== "read-here" && !state.decided.has(classified.category) && !state.pending.has(classified.category);
    const human = needsCard ? await this.humanise(ctx, classified, bodyObj) : "";
    const outcome = await ensureGrant({
      broker: this.opts.engine.registry.permissions,
      state,
      category: classified.category,
      human,
      sessionId: cap.sessionId,
      respondent: { id: cap.prompter.authorId, name: cap.prompter.name },
      signal: cap.abort.signal,
      waitMs,
    });
    if (cap.abort.signal.aborted) return { kind: "error", status: 401, error: "This turn has ended, and its Discord access ended with it." };
    if (outcome === "pending") {
      return {
        kind: "pending",
        text: `Waiting for ${cap.prompter.name} to allow Discord actions (${CATEGORY_LABELS[classified.category]}) for this turn.`,
      };
    }
    if (outcome === "denied") {
      return {
        kind: "error",
        status: 403,
        error: `${cap.prompter.name} denied Discord actions that ${CATEGORY_LABELS[classified.category]} for this turn. Don't retry them this turn; say what you would have done instead.`,
      };
    }

    const files: RawFile[] | undefined = req.files?.map((f, i) => ({
      key: `files[${i}]`,
      name: f.name,
      data: Buffer.from(f.data),
      ...(f.contentType ? { contentType: f.contentType } : {}),
    }));
    let body = req.body;
    if (files && files.length > 0 && !("attachments" in bodyObj)) {
      body = { ...bodyObj, attachments: req.files!.map((f, i) => ({ id: i, filename: f.name })) };
    }
    try {
      const data = await ctx.rest.rest.request({
        fullRoute: classified.path as `/${string}`,
        method: method as never,
        ...(method === "GET" || body === undefined ? {} : { body }),
        ...(req.query && [...req.query.keys()].length > 0 ? { query: req.query } : {}),
        ...(files && files.length > 0 ? { files } : {}),
        ...(req.reason ? { reason: req.reason } : {}),
      });
      return { kind: "ok", status: 200, data: data ?? null, classified };
    } catch (err) {
      const e = err as { status?: number; message?: string; rawError?: { errors?: unknown } };
      const detail = e.rawError?.errors ? ` ${JSON.stringify(e.rawError.errors).slice(0, 600)}` : "";
      return { kind: "error", status: e.status && e.status >= 400 && e.status < 600 ? e.status : 502, error: `Discord ${e.status ?? "error"}: ${e.message ?? String(err)}${detail}` };
    }
  }

  /** Why the prompter (or the bot) can't make this call, or null when they can. */
  private async checkPermissions(cap: Cap, ctx: DiscordProxyContext, c: Classified): Promise<string | null> {
    const p = cap.prompter;
    if (c.ownerOnly && !p.isOwner) return "Only the teacode owner's turns can change the bot itself.";
    let guildId = c.guildId;
    let perms: PermissionName[] = c.perms;
    if (c.channelId) {
      const ch = await this.channelOrNull(ctx, c.channelId);
      if (!ch) {
        // Not visible to the bot: let Discord say so, unless this needs checks we can't make.
        return c.perms.length > 0 || c.requireAdmin ? `teacode can't see channel ${c.channelId}.` : null;
      }
      if (isDm(ch.type)) {
        const theirs = ch.recipients?.some((u) => u.id === p.discordId);
        return theirs || p.isOwner ? null : `That's a DM with someone else; ${p.name} can't act in it.`;
      }
      guildId = ch.guild_id ?? guildId;
      // Threads have their own send permission.
      if (isThread(ch.type)) perms = perms.map((n) => (n === "SendMessages" ? "SendMessagesInThreads" : n));
    }
    if (c.requireAdmin) {
      if (!guildId) return p.isOwner ? null : "teacode doesn't know this call; outside a server only the owner's turns can make it.";
      const mine = await this.permissionResolver(ctx).permissions(p.discordId, { guildId }).catch(() => 0n);
      return mine & PermissionFlagsBits.Administrator
        ? null
        : `teacode doesn't know this call, so it needs ${p.name} to be an administrator of the server.`;
    }
    if (!guildId || perms.length === 0) return null;
    let both: { prompter: bigint; bot: bigint };
    try {
      both = await this.bothPermissions(ctx, p.discordId, { guildId, ...(c.channelId ? { channelId: c.channelId } : {}) });
    } catch (err) {
      return `Couldn't check permissions: ${err instanceof Error ? err.message : String(err)}`;
    }
    const where = c.channelId ? `in <#${c.channelId}>` : "in that server";
    if (!has(both.prompter, perms)) {
      const lack = missing(both.prompter, perms);
      return both.prompter === 0n
        ? `${p.name} isn't a member of that server (or can't see that channel).`
        : `${p.name} doesn't have ${lack.map(humanPermission).join(", ")} ${where}, so teacode can't do it for them.`;
    }
    if (!has(both.bot, perms)) {
      return `The teacode bot doesn't have ${missing(both.bot, perms).map(humanPermission).join(", ")} ${where}.`;
    }
    return null;
  }

  /** "Create role “Rosewater” in Catppuccin": names from Discord, ids where it doesn't know them. */
  private async humanise(ctx: DiscordProxyContext, c: Classified, body: Json): Promise<string> {
    const resolver = this.permissionResolver(ctx);
    const channel = c.channelId ? await resolver.channel(c.channelId).catch(() => null) : null;
    const guildId = c.guildId ?? channel?.guild_id;
    const guild = guildId ? await resolver.guild(guildId).catch(() => null) : null;
    const roles = guildId && /:role/.test(c.rule?.route ?? "") ? await resolver.roles(guildId).catch(() => [] as APIRole[]) : [];
    const d: DescribeContext = {
      params: c.params,
      body,
      guild: guild ? plainName(guild.name, `server ${guildId}`) : guildId ? `server ${guildId}` : "the server",
      channel: channel ? (isDm(channel.type) ? "a DM" : `#${plainName(channel.name, c.channelId!)}`) : `channel ${c.channelId}`,
      role: (id) => {
        const r = roles.find((x) => x.id === id);
        return r ? `role “${plainName(r.name, id ?? "")}”` : `role ${id}`;
      },
    };
    if (c.rule) return c.rule.what(d);
    return `${c.method} ${c.path} (a call teacode doesn't know)`;
  }

  /** The call's result, or a thrown error/pending the handler answers with. */
  private async must(
    cap: Cap,
    ctx: DiscordProxyContext,
    req: Parameters<DiscordProxy["call"]>[2],
    waitMs: number,
  ): Promise<{ data: unknown; classified: Classified }> {
    const res = await this.call(cap, ctx, req, waitMs);
    if (res.kind === "ok") return res;
    if (res.kind === "pending") throw new PendingSignal(res.text);
    throw new ProxyError(res.status, res.error);
  }

  // --- verbs -------------------------------------------------------------------

  private async verbApi(cap: Cap, ctx: DiscordProxyContext, body: Json, waitMs: number): Promise<Response> {
    const query = new URLSearchParams();
    if (Array.isArray(body.query)) {
      for (const pair of body.query) if (Array.isArray(pair) && pair.length === 2) query.append(String(pair[0]), String(pair[1]));
    } else if (body.query && typeof body.query === "object") {
      for (const [k, v] of Object.entries(body.query as Json)) query.append(k, String(v));
    }
    const files = decodeFiles(body.files);
    const res = await this.call(
      cap,
      ctx,
      {
        method: String(body.method ?? ""),
        route: String(body.route ?? ""),
        query,
        body: body.body,
        files,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      },
      waitMs,
    );
    if (res.kind === "pending") return reply(202, { pending: true, text: res.text });
    if (res.kind === "error") return reply(res.status, { error: res.error });
    const json = JSON.stringify(res.data);
    const text = res.data === null ? "OK (no content)" : res.classified.untrusted ? untrusted(json) : json;
    return reply(200, {
      ok: true,
      category: res.classified.category,
      data: res.data,
      text,
      ...(res.classified.untrusted ? { _untrusted: true } : {}),
    });
  }

  /** "here", a channel id, `<#id>` or a channel link -> a channel id. */
  private channelArg(ctx: DiscordProxyContext, cap: Cap, raw: unknown): string {
    const s = String(raw ?? "").trim();
    if (!s || s === "here") {
      const here = this.hereChannels(ctx, cap)[0];
      if (!here) throw new ProxyError(400, "This session isn't bound to a Discord channel: name one (a channel id, <#id> or link).");
      return here;
    }
    const mention = /^<#(\d+)>$/.exec(s);
    if (mention) return mention[1]!;
    const link = parseMessageLink(s);
    if (link) return link.channelId;
    if (SNOWFLAKE.test(s)) return s;
    throw new ProxyError(400, `Not a channel: ${s}. Use here, a channel id, <#id> or a link.`);
  }

  /** A message link, or a bare id in this conversation's channel. */
  private messageArg(ctx: DiscordProxyContext, cap: Cap, raw: unknown): { channelId: string; messageId: string; guildId?: string | null } {
    const s = String(raw ?? "").trim();
    const link = parseMessageLink(s);
    if (link?.messageId) return { channelId: link.channelId, messageId: link.messageId, guildId: link.guildId };
    if (SNOWFLAKE.test(s)) return { channelId: this.channelArg(ctx, cap, "here"), messageId: s };
    throw new ProxyError(400, `Not a message: ${s}. Use a message link (Copy Message Link), or an id in this channel.`);
  }

  private async verbResolve(cap: Cap, ctx: DiscordProxyContext, target: string, waitMs: number): Promise<Response> {
    const t = target.trim();
    if (!t) throw new ProxyError(400, "Usage: tc discord resolve <message link | <@id> | <#id> | <@&id>>");
    const link = parseMessageLink(t);
    if (link?.messageId) {
      const { data } = await this.must(cap, ctx, { method: "GET", route: `/channels/${link.channelId}/messages/${link.messageId}` }, waitMs);
      const ch = await this.channelOrNull(ctx, link.channelId);
      const name = ch ? (isDm(ch.type) ? "a DM" : `#${plainName(ch.name, link.channelId)}`) : `channel ${link.channelId}`;
      return reply(200, { ok: true, _untrusted: true, data, text: describeMessage(data as APIMessage, { channel: `${name} (${link.channelId})`, guildId: link.guildId }) });
    }
    const channelMatch = /^<#(\d+)>$/.exec(t) ?? (link ? [t, link.channelId] : null);
    if (channelMatch) {
      const { data } = await this.must(cap, ctx, { method: "GET", route: `/channels/${channelMatch[1]}` }, waitMs);
      const ch = data as APIChannel & { guild_id?: string };
      const guild = ch.guild_id ? await this.permissionResolver(ctx).guild(ch.guild_id).catch(() => null) : null;
      return reply(200, { ok: true, _untrusted: true, data, text: describeChannel(ch, guild ? `${plainName(guild.name, ch.guild_id!)} (${ch.guild_id})` : ch.guild_id) });
    }
    const hereGuild = async () => {
      const id = this.hereChannels(ctx, cap)[0];
      const ch = id ? await this.channelOrNull(ctx, id) : null;
      return ch?.guild_id ?? ctx.store.scopesOf(cap.sessionId)[0]?.guildId ?? null;
    };
    const role = /^<@&(\d+)>$/.exec(t);
    if (role) {
      const guildId = await hereGuild();
      if (!guildId) throw new ProxyError(400, "Roles belong to a server, and this session isn't in one.");
      const { data } = await this.must(cap, ctx, { method: "GET", route: `/guilds/${guildId}/roles` }, waitMs);
      const r = (data as APIRole[]).find((x) => x.id === role[1]);
      if (!r) throw new ProxyError(404, `No role ${role[1]} in this server.`);
      const guild = await this.permissionResolver(ctx).guild(guildId).catch(() => null);
      return reply(200, { ok: true, _untrusted: true, data: r, text: describeRole(r, `${plainName(guild?.name, guildId)} (${guildId})`) });
    }
    const userMatch = /^<@!?(\d+)>$/.exec(t) ?? (SNOWFLAKE.test(t) ? [t, t] : null);
    if (userMatch) {
      const guildId = await hereGuild();
      if (guildId) {
        const res = await this.call(cap, ctx, { method: "GET", route: `/guilds/${guildId}/members/${userMatch[1]}` }, waitMs);
        if (res.kind === "pending") throw new PendingSignal(res.text);
        if (res.kind === "ok") {
          const m = res.data as APIGuildMember;
          const roles = await this.permissionResolver(ctx).roles(guildId).catch(() => [] as APIRole[]);
          const roleName = (id: string) => `@${roles.find((x) => x.id === id)?.name ?? id}`;
          return reply(200, { ok: true, _untrusted: true, data: m, text: describeUser(m.user!, m, roleName) });
        }
        if (res.status !== 404 && res.status !== 400) throw new ProxyError(res.status, res.error);
      }
      const { data } = await this.must(cap, ctx, { method: "GET", route: `/users/${userMatch[1]}` }, waitMs);
      return reply(200, { ok: true, _untrusted: true, data, text: describeUser(data as APIUser) });
    }
    throw new ProxyError(400, `Can't resolve ${t}: use a message link, <@id>, <#id> or <@&id>.`);
  }

  private async verbSend(cap: Cap, ctx: DiscordProxyContext, body: Json, waitMs: number): Promise<Response> {
    const channelId = this.channelArg(ctx, cap, body.channel);
    const markdown = String(body.markdown ?? "").trim();
    if (!markdown) throw new ProxyError(400, "Nothing to send.");
    const notify = body.notify === true;
    const replyTo = body.replyTo ? this.messageArg(ctx, cap, body.replyTo).messageId : undefined;
    const prepared = await this.renderMessages(markdown, await this.sessionCwd(cap.sessionId));
    const ids: string[] = [];
    for (const m of prepared) {
      const first = ids.length === 0;
      const payload = {
        flags: first && notify ? IS_COMPONENTS_V2 : IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS,
        components: m.components,
        allowed_mentions: first && notify ? { parse: ["users"], replied_user: true } : { parse: [], replied_user: false },
        ...(first && replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
      };
      const { data } = await this.must(cap, ctx, { method: "POST", route: `/channels/${channelId}/messages`, body: payload, files: m.files }, waitMs);
      ids.push((data as APIMessage).id);
    }
    const guildId = (await this.channelOrNull(ctx, channelId))?.guild_id;
    return reply(200, {
      ok: true,
      ids,
      text: `Sent ${ids.length === 1 ? "1 message" : `${ids.length} messages`} to <#${channelId}>${notify ? "" : " (silently)"}: ${ids.map((id) => `https://discord.com/channels/${guildId ?? "@me"}/${channelId}/${id}`).join(" ")}`,
    });
  }

  private async verbEdit(cap: Cap, ctx: DiscordProxyContext, body: Json, waitMs: number): Promise<Response> {
    const target = this.messageArg(ctx, cap, body.message);
    const markdown = String(body.markdown ?? "").trim();
    if (!markdown) throw new ProxyError(400, "Nothing to edit to.");
    // Who wrote it is all this checks; the content isn't returned.
    const existing = (await ctx.rest.rest.get(`/channels/${target.channelId}/messages/${target.messageId}`).catch(() => null)) as APIMessage | null;
    if (!existing) throw new ProxyError(404, `teacode can't see message ${target.messageId}.`);
    if (existing.author.id !== ctx.botUserId) {
      throw new ProxyError(403, "Only teacode's own messages can be edited; that one was written by someone else.");
    }
    const prepared = await this.renderMessages(markdown, await this.sessionCwd(cap.sessionId));
    if (prepared.length !== 1) {
      throw new ProxyError(400, `That's ${prepared.length} messages' worth; an edit has to fit in one. Shorten it, or send a new message.`);
    }
    const m = prepared[0]!;
    await this.must(
      cap,
      ctx,
      {
        method: "PATCH",
        route: `/channels/${target.channelId}/messages/${target.messageId}`,
        body: { flags: IS_COMPONENTS_V2, components: m.components, allowed_mentions: { parse: [] }, ...(m.files.length ? {} : { attachments: [] }) },
        files: m.files,
      },
      waitMs,
    );
    return reply(200, { ok: true, text: `Edited ${target.messageId}.` });
  }

  private async verbReact(cap: Cap, ctx: DiscordProxyContext, body: Json, waitMs: number): Promise<Response> {
    const target = this.messageArg(ctx, cap, body.message);
    const raw = String(body.emoji ?? "").trim();
    if (!raw) throw new ProxyError(400, "Which emoji?");
    const custom = /^<a?:(\w+):(\d+)>$/.exec(raw);
    const emoji = custom ? `${custom[1]}:${custom[2]}` : raw;
    await this.must(
      cap,
      ctx,
      { method: "PUT", route: `/channels/${target.channelId}/messages/${target.messageId}/reactions/${encodeURIComponent(emoji)}/@me` },
      waitMs,
    );
    return reply(200, { ok: true, text: `Reacted ${raw} to ${target.messageId}.` });
  }

  private async verbUpload(cap: Cap, ctx: DiscordProxyContext, body: Json, waitMs: number): Promise<Response> {
    const channelId = this.channelArg(ctx, cap, body.channel);
    const files = decodeFiles(body.file ? [body.file] : []);
    if (!files || files.length === 0) throw new ProxyError(400, "No file to upload.");
    const notify = body.notify === true;
    const caption = typeof body.caption === "string" ? body.caption.trim().slice(0, 2000) : "";
    const { data } = await this.must(
      cap,
      ctx,
      {
        method: "POST",
        route: `/channels/${channelId}/messages`,
        body: {
          ...(caption ? { content: caption } : {}),
          ...(notify ? {} : { flags: SUPPRESS_NOTIFICATIONS }),
          allowed_mentions: { parse: notify ? ["users"] : [] },
        },
        files,
      },
      waitMs,
    );
    return reply(200, { ok: true, text: `Uploaded ${files[0]!.name} to <#${channelId}>: ${(data as APIMessage).id}` });
  }

  private async sessionCwd(sessionId: string): Promise<string | undefined> {
    return (await this.opts.engine.store.loadMeta(sessionId).catch(() => null))?.cwd ?? undefined;
  }

  /** Teacode markdown as Components V2 messages with their uploads (the same renderer answers use). */
  private async renderMessages(markdown: string, cwd: string | undefined): Promise<{ components: APIMessageTopLevelComponent[]; files: UploadFile[] }[]> {
    const rendered = renderAnswer(markdown, { cwd, denyRoots: this.opts.denyRoots });
    const out: { components: APIMessageTopLevelComponent[]; files: UploadFile[] }[] = [];
    for (const m of rendered.messages) {
      let components = m.components;
      const files: UploadFile[] = [];
      for (const a of m.attachments) {
        const abs = rendered.files.get(a.name);
        const data = abs ? await readFile(abs).catch(() => null) : null;
        if (data) files.push({ name: a.name, data: new Uint8Array(data), contentType: IMAGE_TYPES[extname(a.name).toLowerCase()] });
        else components = withoutAttachment(components, a.name, "");
      }
      for (const job of m.rasterJobs) {
        const data = job.kind === "svg" ? await svgToWebp(job.source).catch(() => null) : null;
        if (data) files.push({ name: job.name, data, contentType: "image/webp" });
        else components = withoutAttachment(components, job.name, job.kind === "svg" ? job.fallback : "```mermaid\n" + job.source + "\n```");
      }
      if (components.length > 0 || files.length > 0) out.push({ components, files });
    }
    const last = out[out.length - 1];
    if (rendered.overflow && last) {
      last.files.push({ name: "message.md", data: new TextEncoder().encode(rendered.overflow.markdown), contentType: "text/markdown" });
    }
    return out;
  }
}

/** A card is on screen and the call waited its turn: the caller polls again. */
class PendingSignal extends Error {}

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function decodeFiles(raw: unknown): UploadFile[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.slice(0, 10).map((f) => {
    const o = (f ?? {}) as Json;
    const name = String(o.name ?? "file").replace(/[\\/]+/g, "_").slice(0, 100) || "file";
    const data = Buffer.from(String(o.base64 ?? ""), "base64");
    if (data.byteLength > MAX_UPLOAD_BYTES) throw new ProxyError(413, `${name} is over ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
    return { name, data: new Uint8Array(data), ...(typeof o.contentType === "string" ? { contentType: o.contentType } : {}) };
  });
}

/** Drop `attachment://<name>` from galleries and thumbnails; an emptied gallery becomes `fallback` text. */
function withoutAttachment(components: APIMessageTopLevelComponent[], name: string, fallback: string): APIMessageTopLevelComponent[] {
  const url = `attachment://${name}`;
  const out: APIMessageTopLevelComponent[] = [];
  for (const c of components) {
    if (c.type === ComponentType.MediaGallery && c.items.some((i) => i.media.url === url)) {
      const items = c.items.filter((i) => i.media.url !== url);
      if (items.length > 0) out.push({ ...c, items });
      else if (fallback) out.push(textDisplay(fallback.slice(0, 3900)));
      continue;
    }
    if (c.type === ComponentType.Section && c.accessory.type === ComponentType.Thumbnail && c.accessory.media.url === url) {
      out.push(...c.components);
      continue;
    }
    out.push(c);
  }
  return out;
}
