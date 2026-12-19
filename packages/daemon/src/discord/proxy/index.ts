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
 *
 * Automation runs (discord/automations) carry a cap of their own: it acts for
 * the automation's creator, raises no cards, and allows only the categories and
 * the server/channels its creation card approved (see automationRefusal).
 */

import type { RawFile } from "@discordjs/rest";
import { CLIP_MAX_CHARS } from "../voice/worker/clip.ts";
import {
  ChannelType,
  PermissionFlagsBits,
  type APIChannel,
  type APIGuildMember,
  type APIMessage,
  type APIMessageTopLevelComponent,
  type APIRole,
  type APIUser,
} from "discord-api-types/v10";
import type { Author, DaemonEvent } from "@teacode/protocol";
import type { SessionEngine } from "../../engine/session-engine.ts";
import { mayRespond } from "../../models/native/permissions.ts";
import { prepareRendered, renderAnswer } from "../answer.ts";
import { DISCORD_AUTHOR_PREFIX } from "../access.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "../render/markdown-v2.ts";
import { asPlain, isV2, messageBody } from "../render/plain.ts";
import type { UploadFile } from "../rest.ts";
import type { DiscordProxyContext } from "../service.ts";
import { CapRegistry, cardSignal, type Cap, type Prompter } from "./caps.ts";
import {
  bodyPermissions,
  grantedBits,
  hierarchyTargets,
  referencedChannel,
  withoutWebhookTokens,
  withUserMentionsOnly,
  type HierarchyTargets,
} from "./checks.ts";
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
import { OwnMessages, touchedMessages } from "./own-messages.ts";
import {
  has,
  highestPosition,
  humanPermission,
  isDm,
  isThread,
  missing,
  notablePermissions,
  permissionNames,
  PermissionResolver,
  type ChannelInfo,
  type PermissionName,
  type Standing,
} from "./permissions.ts";
import type { DescribeContext, Method } from "./routes.ts";

export { CapRegistry } from "./caps.ts";
export type { AutomationGrant, Cap, Prompter } from "./caps.ts";

/** Longest one request waits on a card before answering "pending" (the CLI asks again). */
export const DEFAULT_WAIT_MS = 25_000;
/** How long a request's hold on its shell outlasts it: the gap before the CLI's next poll. */
export const DISCORD_HOLD_GRACE_MS = 5_000;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const SNOWFLAKE = /^\d{5,25}$/;

export const DISCORD_TIP =
  "Discord access: run `tc discord --help`. Anything that creates, changes, deletes or reads outside this channel asks the user once per turn.";

/** `tc discord automation …` (discord/automations), reached through the proxy so it is authorized by the turn's cap. */
export interface AutomationAgentApi {
  handleAgent(cap: Cap, ctx: DiscordProxyContext, sub: string, body: Record<string, unknown>, waitMs: number): Promise<Response>;
}

export interface DiscordProxyOptions {
  engine: SessionEngine;
  /** The running bot, or null. */
  context: () => DiscordProxyContext | null;
  /** The automations, once built (they need the proxy too). */
  automations?: () => AutomationAgentApi | null;
  /** Never uploaded from (the daemon's home). */
  denyRoots: string[];
  log?: (msg: string) => void;
}

type Json = Record<string, unknown>;

const asJson = (v: unknown): Json => (v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});

interface ProxyRequest {
  method: string;
  route: string;
  query?: URLSearchParams;
  body?: unknown;
  files?: UploadFile[];
  reason?: string;
}

/** A refusal, or what to adjust on the way out. */
type Verdict = { refused: string } | { defuseMentions: boolean };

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
  /** Each session's running main turn, so a cap minted after an await isn't minted for a finished turn. */
  private readonly runningTurn = new Map<string, string>();
  private resolver: { rest: unknown; resolver: PermissionResolver } | null = null;
  private readonly log: (msg: string) => void;
  /** Messages teacode sent, edited or deleted through here lately: their gateway echoes trigger no automation. */
  readonly ownMessages = new OwnMessages();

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
          const prompter = this.prompterOf(e.message.author, e.sessionId);
          if (prompter) this.caps.setPrompter(e.sessionId, prompter);
          else this.caps.revokeSession(e.sessionId);
        }
        return;
      }
      case "turn.started": {
        // Subagents use their parent turn's cap.
        if (e.subagentId) return;
        this.caps.revokeSession(e.sessionId);
        this.runningTurn.set(e.sessionId, e.turnId);
        void this.mintFor(e.sessionId, e.turnId).catch((err) => this.log(`discord proxy: no cap for ${e.sessionId}: ${String(err)}`));
        return;
      }
      case "turn.finished":
        if (!e.subagentId) {
          this.caps.revokeSession(e.sessionId, e.turnId);
          if (this.runningTurn.get(e.sessionId) === e.turnId) this.runningTurn.delete(e.sessionId);
        }
        return;
      case "session.deleted":
        this.caps.revokeSession(e.sessionId);
        this.lastAuthor.delete(e.sessionId);
        this.runningTurn.delete(e.sessionId);
        return;
      default:
        return;
    }
  }

  /**
   * A turn's cap, for whoever wrote the message it answers: the latest author
   * seen, or after a restart the last user entry in the session's log. No
   * known author, no cap: a turn never acts as the owner by default.
   */
  private async mintFor(sessionId: string, turnId: string): Promise<void> {
    if (!this.opts.context()) return;
    const author = this.lastAuthor.get(sessionId) ?? (await this.authorFromLog(sessionId));
    // The turn may have ended (or another begun) while the log was read.
    if (this.runningTurn.get(sessionId) !== turnId || this.caps.current(sessionId)) return;
    if (!author) {
      this.log(`discord proxy: no known author for ${sessionId}'s turn; no Discord access`);
      return;
    }
    const prompter = this.prompterOf(author, sessionId);
    if (prompter) this.caps.mint(sessionId, turnId, prompter);
  }

  /** The author of the session's last user message that starts or steers turns (null: none, or none recorded). */
  private async authorFromLog(sessionId: string): Promise<Author | null> {
    const entries = await this.opts.engine.store.readLog(sessionId).catch(() => []);
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]!;
      if (e.type !== "user" || e.noFollowUp) continue;
      return e.author ?? null;
    }
    return null;
  }

  /**
   * Whom a message's author acts as on Discord; null for someone with no
   * Discord identity (a PWA guest), or a Discord guest who can no longer chat
   * in the session (access revoked since they wrote).
   */
  private prompterOf(author: Author, sessionId: string): Prompter | null {
    const ctx = this.opts.context();
    if (!ctx) return null;
    if (author.via === "discord" && author.discordId) {
      const isOwner = ctx.access.isOwner(author.discordId);
      if (!isOwner && !ctx.access.canChat(author.id, sessionId)) return null;
      return { authorId: isOwner ? "owner" : author.id, name: author.name, discordId: author.discordId, isOwner };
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
    // A server (or group DM) where only the user installed teacode: the bot isn't there to read or post.
    const place = scope ?? ctx.store.personalOf(sessionId);
    if (place && ctx.store.scopeBotAbsent(place)) {
      const there = place.guildId ? `a server (${place.guildId}), channel ${place.scopeId}` : `a group DM (${place.scopeId})`;
      return {
        note: `Discord, in ${there} · ${who} · teacode's bot isn't in this ${place.guildId ? "server" : "conversation"}: your answer goes back as the reply to their command, and tc discord can't read or post there`,
        tip: DISCORD_TIP,
      };
    }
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
    if ("ended" in found && found.automation) {
      return reply(401, { error: "This automation run has ended, and its Discord access ended with it." });
    }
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
      if (verb.startsWith("automation/")) {
        // A running automation can't make or change automations (nor approve its own growth).
        if (cap.automation) return reply(403, { error: "Automations can't manage automations." });
        const automations = this.opts.automations?.();
        if (!automations) return reply(503, { error: "Automations aren't available on this daemon." });
        return await automations.handleAgent(cap, ctx, verb.slice("automation/".length), body, waitMs);
      }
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
        case "voice-clip":
          return await this.verbVoiceClip(cap, ctx, body);
        default:
          return reply(404, { error: `Unknown Discord verb: ${verb}. See tc discord --help.` });
      }
    } catch (err) {
      if (err instanceof ProxyError) return reply(err.status, { error: err.message });
      if (err instanceof PendingSignal) return reply(202, { pending: true, text: err.message });
      throw err;
    }
  }

  /**
   * `tc voice clip`: words in the agent's current voice, as an Ogg Opus file
   * with what a voice message's attachment needs. Any turn a person prompted
   * (the owner, or a friend) may make one; it posts nothing, so no card.
   */
  private async verbVoiceClip(cap: Cap, ctx: DiscordProxyContext, body: Json): Promise<Response> {
    if (cap.automation) return reply(403, { error: "Automations can't make voice clips." });
    if (!ctx.voiceClip) return reply(503, { error: "Voice isn't available on this daemon." });
    const text = String(body.text ?? "").trim();
    if (!text) return reply(400, { error: "Give the words to say." });
    if (text.length > CLIP_MAX_CHARS) return reply(400, { error: `That's ${text.length} characters: a clip takes at most ${CLIP_MAX_CHARS}.` });
    try {
      const clip = await ctx.voiceClip(text);
      return reply(200, {
        ok: true,
        ogg: Buffer.from(clip.ogg).toString("base64"),
        durationSecs: clip.durationSecs,
        waveform: clip.waveform,
        channelId: this.hereTarget(ctx, cap) ?? null,
      });
    } catch (err) {
      return reply(502, { error: `The clip couldn't be made: ${err instanceof Error ? err.message : String(err)}` });
    }
  }

  // --- the one path every call takes ---------------------------------------------------

  /** Discord permissions behind a short cache (the automations check their creators' with it too). */
  permissionResolver(ctx: DiscordProxyContext): PermissionResolver {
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

  /**
   * The conversation's own channels: the channels, threads and DMs bound to the
   * session (a fork or a thread's session is bound like any other), and the
   * channel of a personal session, for its own user (or the owner: nobody
   * else can prompt it). When there are several, the one its latest message
   * came from comes first: that is what `here` names. An automation run has
   * none (everything it does is judged against its grant); `here` in its
   * sends means the channel its event happened in (see hereTarget).
   */
  private hereChannels(ctx: DiscordProxyContext, cap: Cap): string[] {
    if (cap.automation) return [];
    const ids = ctx.store.scopesOf(cap.sessionId).map((s) => s.scopeId);
    for (const p of ctx.store.personalsOf(cap.sessionId)) {
      if ((p.userId === cap.prompter.discordId || cap.prompter.isOwner) && !ids.includes(p.scopeId)) ids.push(p.scopeId);
    }
    const latest = ids.length > 1 ? ctx.store.lastTriggerChannel(cap.sessionId) : null;
    return latest && ids.includes(latest) ? [latest, ...ids.filter((id) => id !== latest)] : ids;
  }

  /** What `here` names in a verb: the session's channel, or an automation event's. */
  private hereTarget(ctx: DiscordProxyContext, cap: Cap): string | undefined {
    if (cap.automation) return cap.automation.eventChannelId ?? cap.automation.channels[0];
    return this.hereChannels(ctx, cap)[0];
  }

  private async channelOrNull(ctx: DiscordProxyContext, id: string) {
    return this.permissionResolver(ctx).channel(id).catch(() => null);
  }

  /** The call's category and scope ("here" is one of the session's own channels (hereChannels), or the prompter's own DM with the bot). */
  private async classifyFor(cap: Cap, ctx: DiscordProxyContext, method: Method, route: string, bodyObj: Json): Promise<Classified> {
    const here = new Set(this.hereChannels(ctx, cap));
    const probe = classify(method, route, { isHere: () => false, body: bodyObj });
    if (cap.automation) return probe;
    if (probe.channelId && !here.has(probe.channelId)) {
      const ch = await this.channelOrNull(ctx, probe.channelId);
      if (ch && isDm(ch.type) && ch.recipients?.some((u) => u.id === cap.prompter.discordId)) here.add(ch.id);
    }
    return classify(method, route, { isHere: (id) => here.has(id), body: bodyObj });
  }

  /** Classify, check permissions, get consent, check again, then make the call. */
  private async call(cap: Cap, ctx: DiscordProxyContext, req: ProxyRequest, waitMs: number): Promise<CallResult> {
    let method: Method;
    try {
      method = parseMethod(req.method);
    } catch (err) {
      return { kind: "error", status: 400, error: (err as Error).message };
    }
    const bodyObj = asJson(req.body);
    let classified: Classified;
    try {
      classified = await this.classifyFor(cap, ctx, method, req.route, bodyObj);
    } catch (err) {
      return { kind: "error", status: 400, error: (err as Error).message };
    }

    // The card is answered by whoever the turn acts for when it's raised; a steer by someone else cancels it.
    const prompter = cap.prompter;
    if (cap.automation) {
      const why = await this.automationRefusal(cap.automation, ctx, classified, bodyObj);
      if (why) return { kind: "error", status: 403, error: why };
    }
    const first = await this.checkPermissions(cap, ctx, classified, req);
    if ("refused" in first) return { kind: "error", status: 403, error: first.refused };

    const state = cap.grants;
    const needsCard =
      !cap.automation &&
      classified.category !== "read-here" &&
      !state.decided.has(classified.category) &&
      !state.pending.has(classified.category);
    const human = needsCard ? await this.humanise(ctx, classified, bodyObj) : "";
    // An automation's categories were approved on its creation card (checked above): no card now.
    const outcome = cap.automation ? "allowed" : await ensureGrant({
      broker: this.opts.engine.registry.permissions,
      state,
      category: classified.category,
      human,
      sessionId: cap.sessionId,
      respondent: { id: prompter.authorId, name: prompter.name },
      signal: cardSignal(cap),
      waitMs,
    });
    if (cap.abort.signal.aborted) {
      const ended = cap.automation ? "This automation run has ended" : "This turn has ended";
      return { kind: "error", status: 401, error: `${ended}, and its Discord access ended with it.` };
    }
    if (cap.prompter !== prompter) {
      return {
        kind: "error",
        status: 409,
        error: `This turn now acts for ${cap.prompter.name}, so ${prompter.name}'s Discord consent no longer holds. Ask again if it's still wanted.`,
      };
    }
    if (outcome === "pending") {
      return {
        kind: "pending",
        text: `Waiting for ${prompter.name} to allow Discord actions (${CATEGORY_LABELS[classified.category]}) for this turn.`,
      };
    }
    if (outcome === "denied") {
      return {
        kind: "error",
        status: 403,
        error: `${prompter.name} denied Discord actions that ${CATEGORY_LABELS[classified.category]} for this turn. Don't retry them this turn; say what you would have done instead.`,
      };
    }
    // Permissions can change while a card waits (a role taken away, a guest's access revoked): check again.
    const verdict = classified.category === "read-here" || cap.automation ? first : await this.checkPermissions(cap, ctx, classified, req);
    if ("refused" in verdict) return { kind: "error", status: 403, error: verdict.refused };

    const files: RawFile[] | undefined = req.files?.map((f, i) => ({
      key: `files[${i}]`,
      name: f.name,
      data: Buffer.from(f.data),
      ...(f.contentType ? { contentType: f.contentType } : {}),
    }));
    let body = req.body;
    if (verdict.defuseMentions && asJson(body) === body) body = withUserMentionsOnly(classified, body as Json);
    if (files && files.length > 0 && !("attachments" in bodyObj)) {
      body = { ...asJson(body), attachments: req.files!.map((f, i) => ({ id: i, filename: f.name })) };
    }
    let data: unknown;
    try {
      data = await ctx.rest.rest.request({
        fullRoute: classified.path as `/${string}`,
        method: method as never,
        ...(method === "GET" || body === undefined ? {} : { body }),
        ...(req.query && [...req.query.keys()].length > 0 ? { query: req.query } : {}),
        ...(files && files.length > 0 ? { files } : {}),
        ...(req.reason ? { reason: req.reason } : {}),
      });
    } catch (err) {
      const e = err as { status?: number; message?: string; rawError?: { errors?: unknown } };
      const detail = e.rawError?.errors ? ` ${JSON.stringify(e.rawError.errors).slice(0, 600)}` : "";
      return { kind: "error", status: e.status && e.status >= 400 && e.status < 600 ? e.status : 502, error: `Discord ${e.status ?? "error"}: ${e.message ?? String(err)}${detail}` };
    }
    for (const id of touchedMessages(classified, bodyObj, data)) this.ownMessages.add(id);
    await this.recordTurnFiles(cap, ctx, classified, data).catch((err: unknown) => this.log(`discord proxy: recording files failed: ${String(err)}`));
    data = await this.visibleOnly(ctx, prompter, classified, data ?? null);
    // Never a webhook's token, the owner's turns and automations included: posting goes through `tc discord send`.
    if (/\/webhooks(\/|$)/i.test(classified.path)) data = withoutWebhookTokens(data);
    return { kind: "ok", status: 200, data, classified };
  }

  /**
   * Files a turn posted itself (`tc discord send` / `upload`, or a raw message
   * call): kept by session and turn, so Share → /paste of that turn's answer
   * carries them. An edit replaces a message's files; a delete drops them.
   */
  private async recordTurnFiles(cap: Cap, ctx: DiscordProxyContext, c: Classified, data: unknown): Promise<void> {
    if (cap.automation) return;
    const own = /^\/channels\/([^/]+)\/messages(?:\/([^/]+))?$/.exec(c.path);
    if (!own) return;
    if (c.method === "DELETE" && own[2]) return void ctx.store.dropTurnFiles(own[2]);
    if (c.method !== "POST" && c.method !== "PATCH") return;
    const m = asJson(data) as Partial<APIMessage>;
    if (typeof m.id !== "string" || !Array.isArray(m.attachments)) return;
    if (m.author && m.author.id !== ctx.botUserId) return;
    if (c.method === "PATCH") ctx.store.dropTurnFiles(m.id);
    if (m.attachments.length === 0) return;
    const channelId = m.channel_id ?? own[1]!;
    const guildId = (await this.channelOrNull(ctx, channelId))?.guild_id ?? null;
    for (const a of m.attachments) {
      if (!a?.id || !a.url || !a.filename) continue;
      ctx.store.addTurnFile({
        sessionId: cap.sessionId,
        turnId: cap.turnId,
        channelId,
        guildId,
        messageId: m.id,
        attachmentId: a.id,
        filename: a.filename,
        url: a.url,
        size: a.size ?? 0,
        contentType: a.content_type ?? null,
      });
    }
  }

  /**
   * Why an automation run may not make this call: its creator lost access,
   * the category wasn't approved, or the target is outside the server (and
   * channels) approved. Everything else is checkPermissions' job, as for a turn.
   */
  private async automationRefusal(a: NonNullable<Cap["automation"]>, ctx: DiscordProxyContext, c: Classified, body: Json): Promise<string | null> {
    const lost = await a.creatorCheck();
    if (lost) return `${lost} The automation is paused.`;
    if (c.category !== "read-here" && !a.categories.includes(c.category)) {
      return `Automation “${a.name}” wasn't approved to ${CATEGORY_LABELS[c.category]} on Discord. Update it from a turn (tc discord automation update) to ask for more.`;
    }
    const outside = `That's outside what automation “${a.name}” was approved for`;
    let guildId = c.guildId;
    let channelId = c.channelId;
    if (c.params.webhook !== undefined) {
      const hook = await this.webhookScope(ctx, c.params.webhook, c.params.token);
      if (!hook?.guildId) return `${outside}: teacode can't tell which server webhook ${c.params.webhook} belongs to.`;
      guildId = hook.guildId;
      channelId = hook.channelId;
    }
    if (c.params.code !== undefined) {
      const invite = await this.inviteScope(ctx, c.params.code);
      if (!invite?.guildId) return `${outside}: teacode can't tell which server invite ${c.params.code} is for.`;
      guildId = invite.guildId;
      channelId = invite.channelId;
    }
    const inChannels = async (id: string): Promise<boolean> => {
      if (a.channels.length === 0 || a.channels.includes(id)) return true;
      const ch = await this.channelOrNull(ctx, id);
      return Boolean(ch && isThread(ch.type) && ch.parent_id && a.channels.includes(ch.parent_id));
    };
    // What a forward (or a reply into another channel) carries must come from its scope, wherever it goes (a DM too).
    const source = referencedChannel({ ...c, ...(channelId ? { channelId } : {}) }, body);
    if (source && source !== channelId) {
      const from = await this.channelOrNull(ctx, source);
      if (!from) return `teacode can't see channel ${source}.`;
      if (isDm(from.type) || from.guild_id !== a.guildId || !(await inChannels(source))) return `${outside}: it can't share from <#${source}>.`;
    }
    if (channelId) {
      const ch = await this.channelOrNull(ctx, channelId);
      if (!ch) return `teacode can't see channel ${channelId}.`;
      if (isDm(ch.type)) return a.dms ? null : `${outside}: it may not send DMs.`;
      guildId = ch.guild_id ?? guildId;
      if (guildId === a.guildId && !(await inChannels(channelId))) return `${outside}: <#${channelId}> isn't one of its channels.`;
    }
    if (!guildId) {
      if (c.method === "POST" && c.rule?.route === "/users/@me/channels") return a.dms ? null : `${outside}: it may not send DMs.`;
      // teacode's own profile, or someone's public one.
      return c.method === "GET" && c.rule ? null : `${outside}: it works in one server only.`;
    }
    if (guildId !== a.guildId) return `${outside}: it works in server ${a.guildId} only.`;
    return null;
  }

  /**
   * Why the prompter (or the bot) can't make this call, or what to adjust
   * when they can. Every call scoped to a server needs the prompter to be a
   * member of it, and to see the channel when one is involved; webhooks and
   * invites are resolved to their channel first.
   */
  private async checkPermissions(cap: Cap, ctx: DiscordProxyContext, c: Classified, req: ProxyRequest): Promise<Verdict> {
    const p = cap.prompter;
    const no = (refused: string): Verdict => ({ refused });
    const ok: Verdict = { defuseMentions: false };
    if (c.ownerOnly && !p.isOwner) {
      return no(c.rule?.kind === "read" ? "Only the teacode owner's turns can read that." : "Only the teacode owner's turns can change the bot itself.");
    }
    const body = asJson(req.body);
    const resolver = this.permissionResolver(ctx);
    let guildId = c.guildId;
    let channelId = c.channelId;
    let perms: PermissionName[] = [...c.perms];

    // Webhooks and invites name no server: find where they are before anything else.
    if (c.params.webhook !== undefined) {
      // Posting with a webhook's token is the owner's; anyone else needs Manage Webhooks where it posts.
      if (c.params.token !== undefined && p.isOwner) return ok;
      const hook = await this.webhookScope(ctx, c.params.webhook, c.params.token);
      if (!hook?.guildId) {
        return p.isOwner && c.params.token === undefined
          ? ok
          : no(`teacode can't tell which server webhook ${c.params.webhook} belongs to, so only the teacode owner's turns can use it.`);
      }
      guildId = hook.guildId;
      channelId = hook.channelId;
    }
    if (c.params.code !== undefined) {
      const invite = await this.inviteScope(ctx, c.params.code);
      if (!invite?.guildId) {
        return p.isOwner ? ok : no(`teacode can't tell which server invite ${c.params.code} is for, so only the teacode owner's turns can use it.`);
      }
      guildId = invite.guildId;
      channelId = invite.channelId;
    }

    // A forward (or a reply into another channel) carries that channel's content: they must be able to read it there.
    const source = referencedChannel({ ...c, ...(channelId ? { channelId } : {}) }, body);
    if (source) {
      const why = await this.readableBy(ctx, p, source);
      if (why) return no(why);
    }

    let channel: ChannelInfo | null = null;
    if (channelId) {
      channel = await this.channelOrNull(ctx, channelId);
      if (!channel) return no(`teacode can't see channel ${channelId}.`);
      if (isDm(channel.type)) {
        const theirs = channel.recipients?.some((u) => u.id === p.discordId);
        return theirs || p.isOwner ? ok : no(`That's a DM with someone else; ${p.name} can't act in it.`);
      }
      guildId = channel.guild_id ?? guildId;
      if (!guildId) return no(`teacode can't tell which server channel ${channelId} is in.`);
      // Threads have their own send permission.
      if (isThread(channel.type)) perms = perms.map((n) => (n === "SendMessages" ? "SendMessagesInThreads" : n));
    }
    if (c.requireAdmin) {
      if (!guildId) return p.isOwner ? ok : no("teacode doesn't know this call; outside a server only the owner's turns can make it.");
      const mine = await resolver.permissions(p.discordId, { guildId }).catch(() => 0n);
      return mine & PermissionFlagsBits.Administrator
        ? ok
        : no(`teacode doesn't know this call, so it needs ${p.name} to be an administrator of the server.`);
    }
    if (!guildId) return ok;

    if (channelId && !perms.includes("ViewChannel")) perms.unshift("ViewChannel");
    for (const n of bodyPermissions(c, body, (req.files?.length ?? 0) > 0)) if (!perms.includes(n)) perms.push(n);

    let mine: Standing | null;
    let bots: Standing | null;
    let permsChannel: ChannelInfo | null = channel;
    try {
      [mine, bots] = await Promise.all([resolver.standing(p.discordId, guildId), resolver.standing(ctx.botUserId, guildId)]);
      if (channel && isThread(channel.type) && channel.parent_id) permsChannel = await resolver.channel(channel.parent_id);
    } catch (err) {
      return no(`Couldn't check permissions: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!mine) return no(`${p.name} isn't a member of that server, so teacode can't act there for them.`);
    if (!bots) return no("The teacode bot isn't a member of that server.");
    const prompterPerms = permsChannel ? mine.inChannel(permsChannel) : mine.timedOut(mine.base);
    const botPerms = permsChannel ? bots.inChannel(permsChannel) : bots.timedOut(bots.base);
    if (channelId && !(prompterPerms & PermissionFlagsBits.ViewChannel)) return no(`${p.name} can't see that channel.`);

    // Deleting an invite takes Manage Channels where it points, or Manage Server.
    if (c.rule?.method === "DELETE" && c.rule.route === "/invites/:code") {
      const manageGuild = (s: Standing) => (s.timedOut(s.base) & PermissionFlagsBits.ManageGuild) !== 0n;
      if (manageGuild(mine) && manageGuild(bots)) perms = perms.filter((n) => n !== "ManageChannels");
    }

    const where = channelId ? `in <#${channelId}>` : "in that server";
    if (!has(prompterPerms, perms)) {
      return no(`${p.name} doesn't have ${missing(prompterPerms, perms).map(humanPermission).join(", ")} ${where}, so teacode can't do it for them.`);
    }
    if (!has(botPerms, perms)) return no(`The teacode bot doesn't have ${missing(botPerms, perms).map(humanPermission).join(", ")} ${where}.`);

    // Grant only what you have (the server owner and administrators have everything).
    const granted = grantedBits(c, body);
    if (granted) {
      const have = granted.where === "channel" && permsChannel ? mine.inChannel(permsChannel) : mine.base;
      const extra = granted.bits & ~have;
      if (extra) return no(`${p.name} can't grant permissions they don't have themselves: ${permissionNames(extra).map(humanPermission).join(", ")}.`);
    }

    const ranked = hierarchyTargets(c, body, req.body);
    if (ranked) {
      const why = await this.outranks(ctx, p, mine, guildId, ranked);
      if (why) return no(why);
    }

    // @everyone, @here and role pings need Mention Everyone; otherwise only users can be pinged.
    const mention: PermissionName[] = ["MentionEveryone"];
    return { defuseMentions: !has(prompterPerms, mention) || !has(botPerms, mention) };
  }

  /** Discord's role hierarchy: the prompter acts only on roles and members strictly below their highest role (the server owner on all). */
  private async outranks(ctx: DiscordProxyContext, p: Prompter, mine: Standing, guildId: string, t: HierarchyTargets): Promise<string | null> {
    if (mine.owner) return null;
    const resolver = this.permissionResolver(ctx);
    const roleBelow = (id: string): string | null => {
      const at = mine.roles.find((r) => r.id === id)?.position;
      return at !== undefined && at >= mine.highest ? `Role ${id} isn't below ${p.name}'s highest role, so teacode can't change it for them.` : null;
    };
    for (const id of t.roles) {
      const why = roleBelow(id);
      if (why) return why;
    }
    if (t.positions.some((n) => n >= mine.highest)) return `${p.name} can't move a role to or above their own highest role.`;
    for (const user of t.members) {
      if (user === p.discordId) continue;
      if (user === mine.ownerId) return `${p.name} can't act on the server's owner.`;
      const member = await resolver.member(guildId, user).catch(() => null);
      if (!member) continue;
      if (highestPosition(mine.roles, member.roles, guildId) >= mine.highest) {
        return `User ${user}'s highest role isn't below ${p.name}'s, so teacode can't act on them for ${p.name}.`;
      }
    }
    if (t.memberRoles) {
      const current = (await resolver.member(guildId, t.memberRoles.user).catch(() => null))?.roles ?? [];
      const next = new Set(t.memberRoles.roles);
      const changed = [...t.memberRoles.roles.filter((r) => !current.includes(r)), ...current.filter((r) => !next.has(r))];
      for (const id of changed) {
        const why = roleBelow(id);
        if (why) return why;
      }
    }
    return null;
  }

  /** Why the prompter (and the bot) can't read a channel's messages, or null. */
  private async readableBy(ctx: DiscordProxyContext, p: Prompter, channelId: string): Promise<string | null> {
    const ch = await this.channelOrNull(ctx, channelId);
    if (!ch) return `teacode can't see channel ${channelId}.`;
    if (isDm(ch.type)) {
      return ch.recipients?.some((u) => u.id === p.discordId) || p.isOwner ? null : `That's a DM with someone else; ${p.name} can't share from it.`;
    }
    if (!ch.guild_id) return `teacode can't tell which server channel ${channelId} is in.`;
    const need: PermissionName[] = ["ViewChannel", "ReadMessageHistory"];
    const both = await this.bothPermissions(ctx, p.discordId, { guildId: ch.guild_id, channelId }).catch(() => null);
    if (!both || !has(both.prompter, need)) return `${p.name} can't read <#${channelId}>, so teacode can't share from it for them.`;
    if (!has(both.bot, need)) return `The teacode bot can't read <#${channelId}>.`;
    return null;
  }

  /** A webhook's server and channel, asked of Discord (with its token when given: that read needs no permission). */
  private async webhookScope(ctx: DiscordProxyContext, id: string, token?: string): Promise<{ guildId?: string; channelId?: string } | null> {
    if (!SNOWFLAKE.test(id)) return null;
    const route = (token ? `/webhooks/${id}/${token}` : `/webhooks/${id}`) as `/${string}`;
    const hook = (await ctx.rest.rest.get(route).catch(() => null)) as { guild_id?: string | null; channel_id?: string | null } | null;
    return hook ? { ...(hook.guild_id ? { guildId: hook.guild_id } : {}), ...(hook.channel_id ? { channelId: hook.channel_id } : {}) } : null;
  }

  /** An invite's server and channel, asked of Discord. */
  private async inviteScope(ctx: DiscordProxyContext, code: string): Promise<{ guildId?: string; channelId?: string } | null> {
    const invite = (await ctx.rest.rest.get(`/invites/${code}`).catch(() => null)) as {
      guild?: { id?: string } | null;
      channel?: { id?: string } | null;
    } | null;
    if (!invite) return null;
    return { ...(invite.guild?.id ? { guildId: invite.guild.id } : {}), ...(invite.channel?.id ? { channelId: invite.channel.id } : {}) };
  }

  /**
   * A server's channel and active-thread lists, cut to what the prompter can
   * see (Discord answers with the bot's view). Roles stay whole: every member sees them.
   */
  private async visibleOnly(ctx: DiscordProxyContext, p: Prompter, c: Classified, data: unknown): Promise<unknown> {
    const route = c.method === "GET" ? c.rule?.route : undefined;
    if (!c.guildId || (route !== "/guilds/:guild/channels" && route !== "/guilds/:guild/threads/active")) return data;
    const mine = await this.permissionResolver(ctx).standing(p.discordId, c.guildId).catch(() => null);
    if (!mine) return route === "/guilds/:guild/channels" ? [] : { threads: [], members: [] };
    const listed = new Map<string, ChannelInfo>();
    if (Array.isArray(data)) for (const ch of data as ChannelInfo[]) listed.set(ch.id, ch);
    const sees = async (ch: ChannelInfo): Promise<boolean> => {
      let perms: bigint;
      if (isThread(ch.type)) {
        const parent = ch.parent_id ? (listed.get(ch.parent_id) ?? (await this.channelOrNull(ctx, ch.parent_id))) : null;
        if (!parent) return false;
        perms = mine.inChannel(parent);
        // A private thread's members aren't known here: only those who manage threads see it listed.
        if (ch.type === ChannelType.PrivateThread && !(perms & PermissionFlagsBits.ManageThreads)) return false;
      } else {
        perms = mine.inChannel(ch);
      }
      return (perms & PermissionFlagsBits.ViewChannel) !== 0n;
    };
    const keep = async (list: ChannelInfo[]) => {
      const out: ChannelInfo[] = [];
      for (const ch of list) if (await sees(ch)) out.push(ch);
      return out;
    };
    if (Array.isArray(data)) return keep(data as ChannelInfo[]);
    const active = asJson(data) as { threads?: ChannelInfo[]; members?: { id?: string }[] };
    const threads = await keep(Array.isArray(active.threads) ? active.threads : []);
    const ids = new Set(threads.map((t) => t.id));
    return { ...active, threads, members: (Array.isArray(active.members) ? active.members : []).filter((m) => m.id && ids.has(m.id)) };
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
    req: ProxyRequest,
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
      const here = this.hereTarget(ctx, cap);
      if (!here) {
        throw new ProxyError(
          400,
          cap.automation
            ? "This event happened in no channel: name one (a channel id, <#id> or link)."
            : "This session isn't bound to a Discord channel: name one (a channel id, <#id> or link).",
        );
      }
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
      if (cap.automation) return cap.automation.guildId;
      const id = this.hereChannels(ctx, cap)[0];
      const ch = id ? await this.channelOrNull(ctx, id) : null;
      return ch?.guild_id ?? (ctx.store.scopesOf(cap.sessionId)[0] ?? ctx.store.personalOf(cap.sessionId))?.guildId ?? null;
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
    const prepared = await this.renderMessages(markdown, await this.capCwd(cap), await this.capAllowRoots(cap));
    const ids: string[] = [];
    for (const m of prepared) {
      const first = ids.length === 0;
      const payload = {
        ...messageBody(m.components, first && notify ? 0 : SUPPRESS_NOTIFICATIONS),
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
    const route = `/channels/${target.channelId}/messages/${target.messageId}`;
    // The prompter's permissions first: whether the message exists, or who wrote it, is only said to someone who can see the channel.
    let pre: Classified;
    try {
      pre = await this.classifyFor(cap, ctx, "PATCH", route, {});
    } catch (err) {
      throw new ProxyError(400, (err as Error).message);
    }
    const verdict = await this.checkPermissions(cap, ctx, pre, { method: "PATCH", route });
    if ("refused" in verdict) throw new ProxyError(403, verdict.refused);
    // Who wrote it is all this checks; the content isn't returned. Missing or someone else's: the same answer.
    const existing = (await ctx.rest.rest.get(route as `/${string}`).catch(() => null)) as APIMessage | null;
    if (!existing || existing.author.id !== ctx.botUserId) {
      throw new ProxyError(403, `Only teacode's own messages can be edited; ${target.messageId} isn't one.`);
    }
    const prepared = await this.renderMessages(markdown, await this.capCwd(cap), await this.capAllowRoots(cap));
    if (prepared.length !== 1) {
      throw new ProxyError(400, `That's ${prepared.length} messages' worth; an edit has to fit in one. Shorten it, or send a new message.`);
    }
    const m = prepared[0]!;
    // The V2 flag can't come off a message, nor can a standard one take V2's layouts: the edit keeps the format.
    let format: Record<string, unknown>;
    if (isV2(existing.flags)) format = { flags: IS_COMPONENTS_V2, components: m.components };
    else {
      const plain = asPlain(m.components);
      if (!plain || m.files.length) {
        throw new ProxyError(400, `${target.messageId} is a plain message: it can't take pictures, diagrams or separators. Send a new message instead.`);
      }
      format = { content: plain.content, components: plain.components };
    }
    await this.must(
      cap,
      ctx,
      {
        method: "PATCH",
        route: `/channels/${target.channelId}/messages/${target.messageId}`,
        body: { ...format, allowed_mentions: { parse: [] }, ...(m.files.length ? {} : { attachments: [] }) },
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

  /** Where a send's file paths resolve: the session's folder, or an automation's own. */
  private async capCwd(cap: Cap): Promise<string | undefined> {
    if (cap.automation) return cap.automation.cwd;
    return (await this.opts.engine.store.loadMeta(cap.sessionId).catch(() => null))?.cwd ?? undefined;
  }

  /** A sandboxed session's folders, where its pictures may upload from (undefined: not sandboxed, or an automation's). */
  private async capAllowRoots(cap: Cap): Promise<string[] | undefined> {
    if (cap.automation) return undefined;
    return (await this.opts.engine.sandboxRoots(cap.sessionId)) ?? undefined;
  }

  /** Teacode markdown as Components V2 messages with their uploads (the same renderer answers use). */
  private async renderMessages(
    markdown: string,
    cwd: string | undefined,
    allowRoots?: readonly string[],
  ): Promise<{ components: APIMessageTopLevelComponent[]; files: UploadFile[] }[]> {
    const rendered = renderAnswer(markdown, { cwd, denyRoots: this.opts.denyRoots, ...(allowRoots ? { allowRoots } : {}) });
    // Pictures, rasterized SVGs and attached files go up as an answer's do.
    const out = (await prepareRendered(rendered, this.log)).filter((m) => m.components.length > 0 || m.files.length > 0);
    const last = out[out.length - 1];
    if (rendered.overflow && last) {
      last.files.push({ name: "message.md", data: new TextEncoder().encode(rendered.overflow.markdown), contentType: "text/markdown" });
    }
    return out;
  }
}

/** A card is on screen and the call waited its turn: the caller polls again. */
class PendingSignal extends Error {}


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

