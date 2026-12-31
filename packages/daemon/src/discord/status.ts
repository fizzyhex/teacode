// Review state in Discord: what a session bound to a channel waits on, as small
// status messages there.
//  - Approvals (`permission.requested`): a card with the request's options as
//    buttons. A Discord-proxy card is its prompter's to answer, and pings them
//    (an unseen card stalls the turn); any other card pings the owner when the
//    owner can see the channel. Gone once answered.
//  - Asks (`ask.created`): the questions with their options as buttons (a
//    string select past 5, or for several answers) and a free-text "Other"
//    through a form. Gone once answered or dismissed.
//  - Background tasks: one widget per session listing the backgrounded shells
//    and running subagents, each with a stop button; edited at most every 2 s,
//    gone when nothing is left.
// Each card is recorded (role `status`, with its subject in `ref`), so a restart
// can delete the ones whose subject is gone.

import {
  ButtonStyle,
  ComponentType,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  Routes,
  TextInputStyle,
  type APIButtonComponent,
  type APIInteraction,
  type APIMessageComponentInteraction,
  type APIMessageTopLevelComponent,
  type APIModalSubmitInteraction,
} from "discord-api-types/v10";
import type { AskInfo, AskQuestion, DaemonEvent, PermissionOption, PermissionRequest } from "@teacode/protocol";
import type { SessionEngine } from "../engine/session-engine.ts";
import type { NetworkAnswer, NetworkAsk, NetworkDecision } from "../sandbox/types.ts";
import { mayRespond } from "../models/native/permissions.ts";
import { DISCORD_AUTHOR_PREFIX, displayName, type DiscordAccess } from "./access.ts";
import type { EmojiSet } from "./emoji/sync.ts";
import { buttonEmoji } from "./glyphs.ts";
import { describe } from "./presence.ts";
import { actionRow, clipLabel, LIMITS, textDisplay } from "./render/components.ts";
import { escapeText } from "./render/inline.ts";
import { IS_COMPONENTS_V2, SUPPRESS_NOTIFICATIONS } from "./render/markdown-v2.ts";
import { fence } from "./render/split.ts";
import { channelOutlet, type InteractionOutlet, type Outlet } from "./outlet.ts";
import type { DiscordRest } from "./rest.ts";
import type { DiscordStore } from "./store.ts";

/** The background widget is edited at most this often. */
export const WIDGET_THROTTLE_MS = 2_000;
const MAX_WIDGET_LINES = 8;
const MAX_CALL_CHARS = 1_500;
/** "Other" in an ask's string select. */
const OTHER_VALUE = "__other";
const OWNER_SEEN_TTL_MS = 10 * 60_000;

export interface StatusHost {
  readonly rest: DiscordRest;
  readonly store: DiscordStore;
  readonly access: DiscordAccess;
  engine(): SessionEngine | null;
  emoji(): EmojiSet;
  ownerIds(): readonly string[];
  /** Where a session's cards go (its trigger's channel, else its bound scope); null: not bound to Discord. */
  channelOf(sessionId: string): string | null;
  /** The Discord user whose message the session's turn answers now, if any. */
  prompterOf(sessionId: string): string | null;
  /** The message a session's card replies to (its turn's trigger), when it's in the card's channel. */
  replyTargetOf?(sessionId: string): string | null;
  /** Where the bot isn't: the running turn's interaction, whose follow-ups the cards go out as. */
  answerOnlyOf?(sessionId: string): InteractionOutlet | null;
  /** Whether the session has a turn running now (network cards asked during a turn go with it). */
  isTurnRunning?(sessionId: string): boolean;
  track<T>(p: Promise<T>): Promise<T>;
  log(msg: string): void;
  throttleMs?: number;
}

interface Card {
  sessionId: string;
  channelId: string;
  /** What posted it (and edits and removes it). */
  out: Outlet;
  /** Resolves to the posted message's id (null: posting failed). */
  posted: Promise<string | null>;
  gone?: boolean;
}

interface AskCard extends Card {
  ask: AskInfo;
  /** Answers so far, by question index (several questions are answered one by one). */
  answers: Map<number, string[]>;
  /** A multi-select's picks waiting on its "Other" form. */
  held: Map<number, string[]>;
}

interface NetworkCard extends Card {
  ask: NetworkAsk;
  /** Asked while a turn ran: the card goes when the turn does. */
  inTurn: boolean;
  resolve: (decision: NetworkDecision) => void;
}

interface Task {
  kind: "shell" | "subagent";
  id: string;
  title: string;
  /** The short key its stop button carries. */
  key: string;
}

interface Widget {
  sessionId: string;
  channelId: string;
  out: Outlet;
  tasks: Map<string, Task>;
  messageId?: string;
  lastEdit: number;
  timer?: ReturnType<typeof setTimeout>;
  chain: Promise<void>;
}

const PERM = "tc:p:";
const ASK = "tc:a:";
const ASK_FORM = "tc:ao:";
const STOP = "tc:b:";
const NET = "tc:n:";

/** A short humanised call: the command as code, a Discord call as its sentence, else the path. */
export function humanCall(req: Pick<PermissionRequest, "kind" | "command" | "path" | "diff" | "reviewReason">): string {
  const lines: string[] = [];
  const clip = (s: string) => (s.length > MAX_CALL_CHARS ? `${s.slice(0, MAX_CALL_CHARS - 1)}…` : s);
  if (req.kind?.startsWith("discord:") && req.command) {
    const [first, ...rest] = req.command.split("\n");
    lines.push(escapeText(clip(first ?? "")));
    const why = rest.join(" ").trim().replace(/^\((.*)\)$/, "$1");
    if (why) lines.push(`-# ${escapeText(why)}`);
  } else if (req.command) {
    lines.push(fence(req.kind === "execute" ? "sh" : "", clip(req.command)));
  } else if (req.path) {
    lines.push(`\`${clip(req.path).replace(/`/g, "ˋ")}\``);
  }
  if (req.reviewReason) lines.push(`-# ${escapeText(clip(req.reviewReason))}`);
  return lines.join("\n");
}

const isAllow = (o: PermissionOption) => o.kind === "allow_once" || o.kind === "allow_always";

function optionLabel(o: PermissionOption, all: PermissionOption[]): string {
  const name = o.name.trim();
  if (name && name.length <= 24) return name;
  switch (o.kind) {
    case "allow_once":
      return all.some((x) => x.kind === "allow_always") ? "Once" : "Allow";
    case "allow_always":
      return "Always";
    case "reject_once":
      return "Deny";
    case "reject_always":
      return "Never";
  }
}

/** The last two parts of a folder path, for a card. */
export function shortFolder(cwd: string): string {
  const parts = cwd.replace(/\\/g, "/").split("/").filter(Boolean);
  const tail = parts.slice(-2).join("/");
  return (parts.length > 2 ? `…/${tail}` : tail || cwd).replace(/`/g, "");
}

export class StatusCards {
  private readonly perms = new Map<string, Card>();
  private readonly asks = new Map<string, AskCard>();
  private readonly widgets = new Map<string, Widget>();
  /** Network cards by their short key (the button ids carry it). */
  private readonly nets = new Map<string, NetworkCard>();
  /** Tool titles while they run, so a backgrounded one can be named. */
  private readonly tools = new Map<string, string>();
  /** Stop-button keys -> what they stop. */
  private readonly stopKeys = new Map<string, { sessionId: string; kind: Task["kind"]; id: string }>();
  private nextKey = 0;
  /** Whether the owner can see a channel, for a while. */
  private readonly ownerSeen = new Map<string, { here: boolean; at: number }>();
  private stopped = false;

  constructor(private readonly host: StatusHost) {}

  stop(): void {
    this.stopped = true;
    for (const w of this.widgets.values()) clearTimeout(w.timer);
    for (const key of [...this.nets.keys()]) this.closeNetwork(key, "deny");
  }

  // --- engine events ---------------------------------------------------------------

  onEvent(e: DaemonEvent): void {
    if (this.stopped) return;
    switch (e.type) {
      case "permission.requested":
        return this.openPermission(e.request);
      case "permission.resolved":
        return this.close(this.perms, e.requestId);
      case "ask.created":
        return this.openAsk(e.ask);
      case "ask.answered":
        return this.close(this.asks, e.ask.id);
      case "ask.updated":
        if (e.ask.status !== "pending") this.close(this.asks, e.ask.id);
        return;
      case "tool.started":
        this.tools.set(`${e.sessionId}:${e.tool.id}`, e.tool.command?.split(/\r?\n/)[0]?.trim() || e.tool.title);
        return;
      case "tool.backgrounded": {
        const title = this.tools.get(`${e.sessionId}:${e.toolId}`) ?? "A command";
        return this.addTask(e.sessionId, "shell", e.toolId, title);
      }
      case "tool.finished":
        this.tools.delete(`${e.sessionId}:${e.tool.id}`);
        return this.removeTask(e.sessionId, `shell:${e.tool.id}`);
      case "subagent.spawned":
        return this.addTask(e.sessionId, "subagent", e.subagentId, e.title?.trim() || e.displayName || e.model);
      case "subagent.finished":
        return this.removeTask(e.sessionId, `subagent:${e.subagentId}`);
      case "turn.finished":
        if (!e.subagentId) this.turnEnded(e.sessionId);
        return;
      case "session.deleted": {
        for (const [k, w] of this.widgets) if (w.sessionId === e.sessionId) this.widgets.delete(k);
        for (const [k, c] of this.nets) if (c.sessionId === e.sessionId) this.closeNetwork(k, "deny");
        return;
      }
      default:
        return;
    }
  }

  // --- posting ---------------------------------------------------------------------

  /** Where a session's cards go now: its turn's interaction where the bot isn't, else its channel. */
  private placeOf(sessionId: string): { channelId: string; out: Outlet } | null {
    const answerOnly = this.host.answerOnlyOf?.(sessionId);
    if (answerOnly) return { channelId: answerOnly.channelId, out: answerOnly };
    const channelId = this.host.channelOf(sessionId);
    return channelId ? { channelId, out: channelOutlet(this.host.rest, channelId) } : null;
  }

  /** Who a card pings: a respondent's Discord id, else the owner when they can see the channel. */
  private async pingFor(
    place: { channelId: string; out: Outlet },
    respondent: PermissionRequest["respondent"] | undefined,
    fallback: string | null,
  ): Promise<string | null> {
    const channelId = place.channelId;
    const owner = this.host.ownerIds()[0] ?? null;
    if (respondent) {
      if (respondent.id.startsWith(DISCORD_AUTHOR_PREFIX)) return respondent.id.slice(DISCORD_AUTHOR_PREFIX.length);
      if (respondent.id === "owner") return owner;
    }
    if (fallback) return fallback;
    // Where the bot isn't, it can't look: no ping.
    if (!place.out.botPresent) return null;
    return owner && (await this.ownerCanSee(channelId, owner)) ? owner : null;
  }

  /** The owner is in the channel's server (or it's their DM). Remembered for a while. */
  private async ownerCanSee(channelId: string, ownerId: string): Promise<boolean> {
    const seen = this.ownerSeen.get(channelId);
    if (seen && Date.now() - seen.at < OWNER_SEEN_TTL_MS) return seen.here;
    let here = false;
    try {
      const channel = (await this.host.rest.channel(channelId)) as { guild_id?: string; recipients?: { id: string }[] };
      if (channel.guild_id) {
        await this.host.rest.rest.get(Routes.guildMember(channel.guild_id, ownerId));
        here = true;
      } else here = (channel.recipients ?? []).some((u) => u.id === ownerId);
    } catch {
      here = false;
    }
    this.ownerSeen.set(channelId, { here, at: Date.now() });
    return here;
  }

  private post(out: Outlet, components: APIMessageTopLevelComponent[], ping: string | null): Promise<string> {
    return out.send(
      {
        flags: ping ? IS_COMPONENTS_V2 : IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS,
        components,
        allowed_mentions: ping ? { parse: [], users: [ping] } : { parse: [] },
      },
      [],
      { aside: true, needsInput: true },
    );
  }

  /** Recorded for the cleanup after a restart: only what the bot can reach in a channel then. */
  private record(card: Card, messageId: string, ref: string): void {
    const channelId = card.out.channelOf(messageId);
    if (!channelId) return;
    this.host.store.recordMessage({
      messageId,
      channelId,
      sessionId: card.sessionId,
      role: "status",
      turnId: null,
      userId: null,
      ref,
    });
  }

  private close<C extends Card>(cards: Map<string, C>, id: string): void {
    const card = cards.get(id);
    if (!card) return;
    cards.delete(id);
    card.gone = true;
    void this.host.track(
      card.posted.then(async (messageId) => {
        if (messageId) await this.remove(card.out, messageId);
      }),
    );
  }

  private async remove(out: Outlet, messageId: string): Promise<void> {
    this.host.store.forgetMessage(messageId);
    await out.remove(messageId).catch((err: unknown) => this.host.log(`discord: removing a card failed: ${describe(err)}`));
  }

  // --- approvals ---------------------------------------------------------------------

  private openPermission(req: PermissionRequest): void {
    const place = this.placeOf(req.sessionId);
    if (!place || this.perms.has(req.requestId)) return;
    const card: Card = { sessionId: req.sessionId, ...place, posted: Promise.resolve(null) };
    card.posted = this.host.track(
      (async () => {
        const ping = await this.pingFor(place, req.respondent, null);
        const id = await this.post(place.out, this.permissionCard(req, ping), ping);
        this.record(card, id, `perm:${req.requestId}`);
        if (card.gone) await this.remove(place.out, id);
        return id;
      })().catch((err: unknown) => {
        this.host.log(`discord: approval card failed: ${describe(err)}`);
        return null;
      }),
    );
    this.perms.set(req.requestId, card);
  }

  private permissionCard(req: PermissionRequest, ping: string | null): APIMessageTopLevelComponent[] {
    const set = this.host.emoji();
    const head = `${ping ? `<@${ping}> ` : ""}**${escapeText(req.title)}**`;
    const call = humanCall(req);
    const buttons: APIButtonComponent[] = req.options.slice(0, LIMITS.rowButtons).map((o, i) => {
      const emoji = buttonEmoji(set, isAllow(o) ? "allow" : "deny");
      return {
        type: ComponentType.Button,
        style: isAllow(o) ? ButtonStyle.Primary : ButtonStyle.Secondary,
        label: clipLabel(optionLabel(o, req.options)),
        custom_id: `${PERM}${req.requestId}:${i}`,
        ...(emoji ? { emoji } : {}),
      };
    });
    return [textDisplay(call ? `${head}\n${call}` : head), actionRow(buttons)];
  }

  // --- asks ----------------------------------------------------------------------------

  private openAsk(ask: AskInfo): void {
    if (ask.status !== "pending" || this.asks.has(ask.id)) return;
    const place = this.placeOf(ask.sessionId);
    if (!place) return;
    const card: AskCard = { sessionId: ask.sessionId, ...place, posted: Promise.resolve(null), ask, answers: new Map(), held: new Map() };
    card.posted = this.host.track(
      (async () => {
        const ping = ask.background ? null : await this.pingFor(place, undefined, this.host.prompterOf(ask.sessionId));
        const id = await this.post(place.out, this.askCard(card, ping), ping);
        this.record(card, id, `ask:${ask.id}`);
        if (card.gone) await this.remove(place.out, id);
        return id;
      })().catch((err: unknown) => {
        this.host.log(`discord: ask card failed: ${describe(err)}`);
        return null;
      }),
    );
    this.asks.set(ask.id, card);
  }

  private askCard(card: AskCard, ping: string | null): APIMessageTopLevelComponent[] {
    const out: APIMessageTopLevelComponent[] = [];
    card.ask.questions.forEach((q, qi) => {
      const lead = qi === 0 && ping ? `<@${ping}> ` : "";
      const head = `${lead}**${escapeText(q.header)}**: ${escapeText(q.question)}`;
      const chosen = card.answers.get(qi);
      if (chosen) {
        out.push(textDisplay(`${head}\n-# ${escapeText(chosen.join(", "))}`));
        return;
      }
      out.push(textDisplay(head));
      out.push(this.askRow(card.ask.id, q, qi));
    });
    return out;
  }

  private askRow(askId: string, q: AskQuestion, qi: number): APIMessageTopLevelComponent {
    const count = q.options.length + 1;
    if (q.multiSelect || count > LIMITS.rowButtons) {
      return {
        type: ComponentType.ActionRow,
        components: [
          {
            type: ComponentType.StringSelect,
            custom_id: `${ASK}${askId}:${qi}:s`,
            placeholder: q.multiSelect ? "Pick any" : "Pick one",
            min_values: 1,
            max_values: q.multiSelect ? count : 1,
            options: [
              ...q.options.map((o) => ({
                label: o.label.slice(0, 100),
                value: o.label.slice(0, 100),
                ...(o.description ? { description: o.description.slice(0, 100) } : {}),
              })),
              { label: "Other…", value: OTHER_VALUE },
            ],
          },
        ],
      };
    }
    return actionRow([
      ...q.options.map(
        (o, oi): APIButtonComponent => ({
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          label: clipLabel(o.label),
          custom_id: `${ASK}${askId}:${qi}:${oi}`,
        }),
      ),
      { type: ComponentType.Button, style: ButtonStyle.Secondary, label: "Other…", custom_id: `${ASK}${askId}:${qi}:o` },
    ]);
  }

  // --- network asks -------------------------------------------------------------------

  /**
   * A sandboxed session's command asked for a host nobody decided on: a card in its
   * channel (replying to the turn's trigger, pinging whoever asked), answered by the
   * prompter, a friend in the session or an owner. Not bound to Discord: denied.
   */
  askNetwork(ask: NetworkAsk): Promise<NetworkDecision> {
    const place = this.placeOf(ask.sessionId);
    if (!place || this.stopped) return Promise.resolve({ answer: "deny" });
    return new Promise<NetworkDecision>((resolve) => {
      const key = String(++this.nextKey);
      const card: NetworkCard = {
        sessionId: ask.sessionId,
        ...place,
        posted: Promise.resolve(null),
        ask,
        inTurn: this.host.isTurnRunning?.(ask.sessionId) ?? false,
        resolve,
      };
      card.posted = this.host.track(
        (async () => {
          const ping = await this.pingFor(place, undefined, this.host.prompterOf(ask.sessionId));
          const replyTo = this.host.replyTargetOf?.(ask.sessionId) ?? null;
          const id = await place.out.send(
            {
              flags: ping ? IS_COMPONENTS_V2 : IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS,
              components: this.networkCard(key, card, ping),
              allowed_mentions: ping ? { parse: [], users: [ping] } : { parse: [] },
              ...(replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {}),
            },
            [],
            { aside: true, needsInput: true },
          );
          this.record(card, id, `net:${key}`);
          if (card.gone) await this.remove(place.out, id);
          return id;
        })().catch((err: unknown) => {
          this.host.log(`discord: network card failed: ${describe(err)}`);
          // Nobody can answer a card that never appeared.
          this.closeNetwork(key, "deny");
          return null;
        }),
      );
      this.nets.set(key, card);
    });
  }

  private networkCard(key: string, card: NetworkCard, ping: string | null): APIMessageTopLevelComponent[] {
    const set = this.host.emoji();
    const { host, port } = card.ask;
    const where = (port === 443 || port === 80 ? host : `${host}:${port}`).replace(/`/g, "");
    const allow = buttonEmoji(set, "allow");
    const deny = buttonEmoji(set, "deny");
    const button = (id: string, label: string, style: ButtonStyle, emoji?: { id?: string; name: string; animated?: boolean }): APIButtonComponent =>
      ({
        type: ComponentType.Button,
        style,
        label,
        custom_id: `${NET}${key}:${id}`,
        ...(emoji ? { emoji } : {}),
      }) as APIButtonComponent;
    const head = `${ping ? `<@${ping}> ` : ""}-# network\n**\`${where}\`** wants to connect`;
    return [
      textDisplay(`${head}\n-# saved as a preference for \`${shortFolder(card.ask.cwd)}\``),
      actionRow([
        button("f", "Allow for this folder", ButtonStyle.Primary, allow),
        button("t", "Just this turn", ButtonStyle.Secondary),
        button("d", "Deny", ButtonStyle.Secondary, deny),
      ]),
    ];
  }

  /** A turn ended: the cards its asks left unanswered go (the core denies those asks). */
  private turnEnded(sessionId: string): void {
    if (this.host.isTurnRunning?.(sessionId)) return;
    for (const [key, c] of this.nets) if (c.sessionId === sessionId && c.inTurn) this.closeNetwork(key, "deny");
  }

  private closeNetwork(key: string, answer: NetworkAnswer, by?: string): void {
    const card = this.nets.get(key);
    if (!card) return;
    this.nets.delete(key);
    card.gone = true;
    card.resolve(by ? { answer, by } : { answer });
    void this.host.track(
      card.posted.then(async (messageId) => {
        if (messageId) await this.remove(card.out, messageId);
      }),
    );
  }

  private async onNetwork(i: APIMessageComponentInteraction, userId: string, name: string): Promise<void> {
    const [key, which] = i.data.custom_id.slice(NET.length).split(":");
    const card = key ? this.nets.get(key) : undefined;
    if (!card || !key) return void (await this.ephemeral(i, "-# That's already been answered."));
    // The person who asked, any friend in the session (friends can grant whatever) and an owner.
    const allowed = this.host.access.isOwner(userId) || this.level(i, userId, card.sessionId) !== null;
    if (!allowed) return void (await this.ephemeral(i, "-# Only the person who asked, a friend in this session or the owner can answer this."));
    const answer: NetworkAnswer | null = which === "f" ? "folder" : which === "t" ? "turn" : which === "d" ? "deny" : null;
    if (!answer) return void (await this.ephemeral(i, "-# That option is gone."));
    await this.ack(i, card.out);
    // Who answered goes with the grant: the site's chip says "approved by <name>".
    this.closeNetwork(key, answer, answer === "deny" ? undefined : name);
    if (answer === "folder") {
      await card.out
        .send(
          {
            content: `-# allowed \`${card.ask.host.replace(/`/g, "")}\` for this folder.`,
            flags: SUPPRESS_NOTIFICATIONS,
            allowed_mentions: { parse: [] },
          },
          [],
          { aside: true },
        )
        .catch((err: unknown) => this.host.log(`discord: network note failed: ${describe(err)}`));
    }
  }

  // --- background tasks -------------------------------------------------------------------

  private addTask(sessionId: string, kind: Task["kind"], id: string, title: string): void {
    let w = this.widgets.get(sessionId);
    if (!w) {
      const place = this.placeOf(sessionId);
      if (!place) return;
      w = { sessionId, ...place, tasks: new Map(), lastEdit: 0, chain: Promise.resolve() };
      this.widgets.set(sessionId, w);
    }
    const key = String(++this.nextKey);
    this.stopKeys.set(key, { sessionId, kind, id });
    w.tasks.set(`${kind}:${id}`, { kind, id, title, key });
    this.schedule(w);
  }

  private removeTask(sessionId: string, taskKey: string): void {
    const w = this.widgets.get(sessionId);
    const task = w?.tasks.get(taskKey);
    if (!w || !task) return;
    w.tasks.delete(taskKey);
    this.stopKeys.delete(task.key);
    if (w.tasks.size === 0) {
      clearTimeout(w.timer);
      w.timer = undefined;
      this.flush(w);
    } else this.schedule(w);
  }

  private schedule(w: Widget): void {
    if (w.timer) return;
    const wait = Math.max(0, w.lastEdit + (this.host.throttleMs ?? WIDGET_THROTTLE_MS) - Date.now());
    w.timer = setTimeout(() => {
      w.timer = undefined;
      this.flush(w);
    }, wait);
    (w.timer as { unref?: () => void }).unref?.();
  }

  private flush(w: Widget): void {
    const run = async () => {
      if (w.tasks.size === 0) {
        if (this.widgets.get(w.sessionId) === w) this.widgets.delete(w.sessionId);
        if (w.messageId) await this.remove(w.out, w.messageId);
        w.messageId = undefined;
        return;
      }
      const components = this.widgetCard(w);
      w.lastEdit = Date.now();
      if (w.messageId) {
        await w.out.edit(w.messageId, { components });
        return;
      }
      const id = await w.out.send({ flags: IS_COMPONENTS_V2 | SUPPRESS_NOTIFICATIONS, components, allowed_mentions: { parse: [] } }, [], { aside: true });
      w.messageId = id;
      const channelId = w.out.channelOf(id);
      if (!channelId) return;
      this.host.store.recordMessage({
        messageId: id,
        channelId,
        sessionId: w.sessionId,
        role: "status",
        turnId: null,
        userId: null,
        ref: "bg",
      });
    };
    w.chain = this.host.track(w.chain.then(run).catch((err: unknown) => this.host.log(`discord: background widget failed: ${describe(err)}`)));
  }

  private widgetCard(w: Widget): APIMessageTopLevelComponent[] {
    const set = this.host.emoji();
    const stop = buttonEmoji(set, "stop");
    // Still running: the working spinner, when it's synced (no unicode stand-in here: 🍵 says nothing).
    const working = set.get("ui:working");
    const spin = working ? `${working} ` : "";
    const tasks = [...w.tasks.values()];
    const out: APIMessageTopLevelComponent[] = tasks.slice(0, MAX_WIDGET_LINES).map((t) => {
      const title = t.title.length > 90 ? `${t.title.slice(0, 89)}…` : t.title;
      const line = t.kind === "shell" ? `-# ${spin}\`${title.replace(/`/g, "ˋ")}\`` : `-# ${spin}${escapeText(title)}`;
      return {
        type: ComponentType.Section,
        components: [textDisplay(line)],
        accessory: {
          type: ComponentType.Button,
          style: ButtonStyle.Secondary,
          custom_id: `${STOP}${t.key}`,
          ...(stop ? { emoji: stop } : { label: "Stop" }),
        },
      };
    });
    if (tasks.length > MAX_WIDGET_LINES) out.push(textDisplay(`-# +${tasks.length - MAX_WIDGET_LINES} more`));
    return out;
  }

  // --- startup -------------------------------------------------------------------------------

  /** Delete the cards whose request, ask or widget is gone; pick the rest back up. */
  async cleanup(): Promise<void> {
    const engine = this.host.engine();
    for (const row of this.host.store.statusCards()) {
      const ref = row.ref ?? "";
      const keep = (cards: Map<string, Card>, id: string) => {
        cards.set(id, { sessionId: row.sessionId, channelId: row.channelId, out: channelOutlet(this.host.rest, row.channelId), posted: Promise.resolve(row.messageId) });
      };
      if (ref.startsWith("perm:")) {
        const id = ref.slice(5);
        if (engine?.registry.permissions.request(id) && !this.perms.has(id)) {
          keep(this.perms, id);
          continue;
        }
      } else if (ref.startsWith("ask:")) {
        const id = ref.slice(4);
        const ask = engine ? await engine.asks.get(row.sessionId, id).catch(() => null) : null;
        if (ask?.status === "pending" && !this.asks.has(id)) {
          this.asks.set(id, {
            sessionId: row.sessionId,
            channelId: row.channelId,
            out: channelOutlet(this.host.rest, row.channelId),
            posted: Promise.resolve(row.messageId),
            ask,
            answers: new Map(),
            held: new Map(),
          });
          continue;
        }
      }
      await this.remove(channelOutlet(this.host.rest, row.channelId), row.messageId);
    }
  }

  // --- presses ----------------------------------------------------------------------------------

  handles(i: APIInteraction): boolean {
    if (i.type === InteractionType.MessageComponent) {
      const id = i.data.custom_id;
      return id.startsWith(PERM) || id.startsWith(ASK) || id.startsWith(STOP) || id.startsWith(NET);
    }
    return i.type === InteractionType.ModalSubmit && i.data.custom_id.startsWith(ASK_FORM);
  }

  async handle(i: APIInteraction): Promise<void> {
    const user = i.member?.user ?? i.user;
    if (!user) return;
    try {
      if (i.type === InteractionType.ModalSubmit) return await this.onAskForm(i, user.id, displayName(user, i.member));
      if (i.type !== InteractionType.MessageComponent) return;
      const id = i.data.custom_id;
      if (id.startsWith(PERM)) return await this.onPermission(i, user.id);
      if (id.startsWith(ASK)) return await this.onAsk(i, user.id, displayName(user, i.member));
      if (id.startsWith(STOP)) return await this.onStop(i, user.id);
      if (id.startsWith(NET)) return await this.onNetwork(i, user.id, displayName(user, i.member));
    } catch (err) {
      this.host.log(`discord: card press failed: ${describe(err)}`);
      const m = describe(err).replace(/\s+/g, " ").trim();
      await this.ephemeral(i, `-# ${m.length > 200 ? `${m.slice(0, 199)}…` : m || "That didn't work."}`).catch(() => {});
    }
  }

  private respond(i: APIInteraction, body: unknown): Promise<unknown> {
    return this.host.rest.interactionReply(i.id, i.token, body);
  }

  private ephemeral(i: APIInteraction, content: string): Promise<unknown> {
    return this.respond(i, {
      type: InteractionResponseType.ChannelMessageWithSource,
      data: { content, flags: MessageFlags.Ephemeral, allowed_mentions: { parse: [] } },
    });
  }

  /** Take the press; where the bot isn't, it also carries the turn's next messages (`out`: where the card is). */
  private async ack(i: APIInteraction, out: Outlet | undefined): Promise<void> {
    await this.respond(i, { type: InteractionResponseType.DeferredMessageUpdate });
    await this.renew(i, out);
  }

  private async renew(i: APIInteraction, out: Outlet | undefined): Promise<void> {
    const messageId = (i as { message?: { id?: string } }).message?.id;
    if (!out?.renew || !messageId) return;
    await out.renew(i.token, messageId).catch((err: unknown) => this.host.log(`discord: carrying on from a press failed: ${describe(err)}`));
  }

  /** The user's level in a session, with this interaction's roles. */
  private level(i: APIInteraction, userId: string, sessionId: string) {
    return this.host.access.levelIn(userId, sessionId, { guildId: i.guild_id ?? null, roles: i.member?.roles ?? [] });
  }

  private async onPermission(i: APIMessageComponentInteraction, userId: string): Promise<void> {
    const [requestId, index] = i.data.custom_id.slice(PERM.length).split(":");
    const broker = this.host.engine()?.registry.permissions;
    const req = requestId ? broker?.request(requestId) : undefined;
    if (!broker || !req) {
      if (requestId) this.close(this.perms, requestId);
      return void (await this.ephemeral(i, "-# That's already been answered."));
    }
    const owner = this.host.access.isOwner(userId);
    const id = `${DISCORD_AUTHOR_PREFIX}${userId}`;
    // The card's respondent and the owner may answer it, and so may any friend in the session
    // ("friends can grant whatever"); anyone else may not. An automation's card is the owner's
    // alone: what it approves runs outside the sandbox.
    const ownerOnly = req.kind === "discord:automation";
    const allowed =
      owner || (!ownerOnly && ((req.respondent ? mayRespond(req, { owner, id }) : false) || this.level(i, userId, req.sessionId) !== null));
    if (!allowed) {
      if (ownerOnly) return void (await this.ephemeral(i, "-# Only the owner can approve an automation: it runs outside the sandbox."));
      const who = req.respondent?.name ?? "a friend in this session";
      return void (await this.ephemeral(i, `-# Only ${escapeText(who)} or the owner can answer this.`));
    }
    const option = req.options[Number(index)];
    if (!option) return void (await this.ephemeral(i, "-# That option is gone."));
    await this.ack(i, this.perms.get(req.requestId)?.out);
    broker.respond(req.requestId, option.optionId);
  }

  private askOf(askId: string): AskCard | null {
    return this.asks.get(askId) ?? null;
  }

  private async onAsk(i: APIMessageComponentInteraction, userId: string, name: string): Promise<void> {
    const [askId, qs, which] = i.data.custom_id.slice(ASK.length).split(":");
    const card = askId ? this.askOf(askId) : null;
    const qi = Number(qs);
    const q = card?.ask.questions[qi];
    if (!card || !q || !askId) return void (await this.ephemeral(i, "-# That question's been answered."));
    const level = this.level(i, userId, card.sessionId);
    if (!level) return void (await this.ephemeral(i, "-# You don't have access to this session."));

    if (which === "o") return void (await this.openOtherForm(i, askId, qi, q));
    let picked: string[];
    if (which === "s") {
      const values = (i.data as { values?: string[] }).values ?? [];
      picked = values.filter((v) => v !== OTHER_VALUE);
      if (values.includes(OTHER_VALUE)) {
        card.held.set(qi, picked);
        return void (await this.openOtherForm(i, askId, qi, q));
      }
    } else {
      const option = q.options[Number(which)];
      if (!option) return void (await this.ephemeral(i, "-# That option is gone."));
      picked = [option.label];
    }
    await this.take(i, card, qi, picked, name);
  }

  private openOtherForm(i: APIInteraction, askId: string, qi: number, q: AskQuestion): Promise<unknown> {
    return this.respond(i, {
      type: InteractionResponseType.Modal,
      data: {
        custom_id: `${ASK_FORM}${askId}:${qi}`,
        title: clipLabel(q.header).slice(0, 45),
        components: [
          {
            type: ComponentType.Label,
            label: "Your answer",
            ...(q.question.length <= 100 ? { description: q.question } : {}),
            component: { type: ComponentType.TextInput, custom_id: "other", style: TextInputStyle.Paragraph, required: true, max_length: 4000 },
          },
        ],
      },
    });
  }

  private async onAskForm(i: APIModalSubmitInteraction, userId: string, name: string): Promise<void> {
    const [askId, qs] = i.data.custom_id.slice(ASK_FORM.length).split(":");
    const card = askId ? this.askOf(askId) : null;
    const qi = Number(qs);
    if (!card || !card.ask.questions[qi]) return void (await this.ephemeral(i, "-# That question's been answered."));
    if (!this.level(i, userId, card.sessionId)) {
      return void (await this.ephemeral(i, "-# You don't have access to this session."));
    }
    let text = "";
    for (const c of i.data.components) {
      const inner = (c.type === ComponentType.Label ? [c.component] : c.type === ComponentType.ActionRow ? c.components : []) as {
        custom_id: string;
        value?: string;
      }[];
      for (const x of inner) if (x.custom_id === "other" && typeof x.value === "string") text = x.value.trim();
    }
    if (!text) return void (await this.ephemeral(i, "-# Nothing written."));
    const held = card.held.get(qi) ?? [];
    card.held.delete(qi);
    await this.take(i, card, qi, [...held, text], name);
  }

  /** One question answered: the card shows it; with every question answered, the ask is. */
  private async take(i: APIInteraction, card: AskCard, qi: number, values: string[], name: string): Promise<void> {
    card.answers.set(qi, values);
    const questions = card.ask.questions;
    if (card.answers.size < questions.length) {
      await this.respond(i, { type: InteractionResponseType.UpdateMessage, data: { components: this.askCard(card, null) } });
      await this.renew(i, card.out);
      return;
    }
    const engine = this.host.engine();
    if (!engine) return;
    const answers: Record<string, string[]> = {};
    questions.forEach((q, n) => (answers[q.question] = card.answers.get(n) ?? []));
    try {
      await engine.asks.answer({ sessionId: card.sessionId, askId: card.ask.id, answers, by: name });
    } catch (err) {
      card.answers.delete(qi);
      throw err;
    }
    await this.ack(i, card.out).catch(() => {});
  }

  private async onStop(i: APIMessageComponentInteraction, userId: string): Promise<void> {
    const target = this.stopKeys.get(i.data.custom_id.slice(STOP.length));
    if (!target) return void (await this.ephemeral(i, "-# That's already done."));
    if (!this.level(i, userId, target.sessionId)) {
      return void (await this.ephemeral(i, "-# You don't have access to this session."));
    }
    const engine = this.host.engine();
    if (!engine) return;
    await this.ack(i, this.widgets.get(target.sessionId)?.out);
    if (target.kind === "shell") engine.stopTool(target.sessionId, target.id);
    else await engine.closeSubagent(target.sessionId, target.id);
  }
}

