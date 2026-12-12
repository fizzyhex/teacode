/**
 * Discord automations: long-lived scripts teacode writes that react to gateway
 * events ("when someone joins, give them role X") or run on a cron schedule.
 *
 * Lifecycle:
 *  1. Made in a turn: `tc discord automation add <script> --on …|--cron …`
 *     (through the proxy, so the turn's cap says who asks). The script is held
 *     in memory and a card goes to the turn's prompter, stating the trigger,
 *     the script and its size, the categories it may use and where. Nothing is
 *     written before they allow it.
 *  2. Allowed: the script is copied to `<home>/discord/automations/<id>/` and
 *     its sha256 recorded. The automation acts for that prompter (its creator)
 *     from then on, with only the approved categories and scope.
 *  3. Each run: the file's hash must still be the approved one, and the
 *     creator must still be in the server with teacode access; otherwise it is
 *     paused with the reason. The run gets a cap of its own (proxy/caps.ts
 *     mintRun): no cards; calls outside the grant are refused; the creator's
 *     current Discord permissions are checked at every call, as for a turn.
 *  4. `update` swaps the script after a fresh card; `pause`, `resume`, `rm`.
 *
 * Be clear about what the hash is: the agent has a shell on this machine and
 * could rewrite the copy, the database or the settings. The hash guards
 * against a script changing silently after approval (an edit, a mistake, a
 * prompt-injected follow-up), not against someone who owns the machine. The
 * proxy's checks are what bind a run to its creator's permissions.
 *
 * Automations run as plain processes on this machine, outside any sandbox. So
 * only the owner may make, update or resume one, from an unsandboxed session,
 * and only the owner may press its card (OWNER_ONLY below). Each run checks its
 * creator is still an owner; one that isn't (or one a friend made before this
 * rule) is paused for good, and can't be resumed.
 *
 * (visibility.ts still bounds what an automation hears to what its creator
 * could read.)
 *
 * Limits: 60 s a run, 2 runs at once per automation and 8 in all, the last 20
 * runs' output kept, paused after 5 failures in a row, paused when it fires
 * more than 30 times in a minute. Edits, deletes and reactions on messages
 * teacode itself just touched (proxy/own-messages.ts) trigger nothing, so an
 * automation can't feed on its own work. The kill switch is
 * `settings.discord.automationsEnabled`; `discord.disable` stops the bot and
 * every run with it. Cron runs missed while the daemon was off (or asleep) are
 * skipped, never replayed, like teacode's own schedules, which come back
 * "missed" rather than firing late.
 */

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { GatewayCloseCodes, PermissionFlagsBits, type APIInteraction } from "discord-api-types/v10";
import type { PermissionOption } from "@teacode/protocol";
import type { SessionEngine } from "../../engine/session-engine.ts";
import { readSettings, writeSettings } from "../../storage/settings.ts";
import { DISCORD_AUTHOR_PREFIX } from "../access.ts";
import type { EmojiSet } from "../emoji/sync.ts";
import { GATEWAY_INTENTS } from "../gateway.ts";
import { describe } from "../presence.ts";
import { SUPPRESS_NOTIFICATIONS } from "../render/markdown-v2.ts";
import type { DiscordProxyContext } from "../service.ts";
import { cardSignal, type AutomationGrant, type Cap, type Prompter } from "../proxy/caps.ts";
import { CATEGORY_LABELS, type Category } from "../proxy/classify.ts";
import { plainName } from "../proxy/format.ts";
import { DISCORD_PROVIDER_ID } from "../proxy/grants.ts";
import type { DiscordProxy } from "../proxy/index.ts";
import { describeCron, nextCronTime, parseCron, type CronSpec } from "./cron.ts";
import { AutomationPanel } from "./panel.ts";
import { runScript, RUN_TIMEOUT_MS } from "./runner.ts";
import { AutomationStore, type Automation, type RunRecord } from "./store.ts";
import {
  compileMatch,
  eventFacts,
  eventName,
  eventOfDispatch,
  EVENTS,
  EVENT_NAMES,
  intentNames,
  PRIVILEGED_INTENTS,
  triggerIntents,
  triggerMatches,
  type EventName,
  type Trigger,
} from "./triggers.ts";
import { canIn, eventNeeds } from "./visibility.ts";

export const MAX_RUNS_PER_AUTOMATION = 2;
export const MAX_RUNS = 8;
export const MAX_FAILURES = 5;
/** A cron run this late (the daemon was busy, or asleep) still runs; later ones are skipped. */
const CRON_GRACE_MS = 90_000;
const MAX_SCRIPT_BYTES = 256 * 1024;
const SCRIPT_EXTENSIONS = new Set([".ts", ".js", ".mjs", ".cjs", ".mts", ".cts", ".tsx", ".jsx"]);
const SEEN_LIMIT = 2_048;
/** A dispatch seen this long ago may happen again (the same reaction, added again). */
export const DEDUP_TTL_MS = 60_000;
/** More runs than this within RATE_WINDOW_MS pause the automation ("runs too often"). */
export const RATE_LIMIT_RUNS = 30;
export const RATE_WINDOW_MS = 60_000;
/** A creator check is reused this long within a run (a script may make many calls). */
const CREATOR_CHECK_TTL_MS = 5_000;

type Json = Record<string, unknown>;
type Grantable = Exclude<Category, "read-here">;

const APPROVE_OPTIONS: PermissionOption[] = [
  { optionId: "allow", name: "Allow", kind: "allow_once" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

/** Why an automation can't be made, changed or resumed here. */
export const OWNER_ONLY =
  "Automations run outside the sandbox, so only the owner can add, change or resume them, from an unsandboxed session.";
/** The pause reason of an automation whose creator isn't (or is no longer) an owner. */
export const NOT_OWNERS = "Automations run outside the sandbox, so only the owner's may run; this one's creator isn't the owner. Remove it.";

const sha256 = (data: NodeJS.ArrayBufferView | string): string => createHash("sha256").update(data).digest("hex");

/** What the running bot lends the automations (and their Discord panel). */
export interface AutomationsHost extends DiscordProxyContext {
  applicationId: string;
  emoji(): EmojiSet;
}

export interface DiscordAutomationsOptions {
  home: string;
  engine: SessionEngine;
  proxy: DiscordProxy;
  /** The daemon's loopback HTTP root (TEACODE_DAEMON_HTTP for scripts). */
  daemonHttp: () => string | undefined;
  /** The intents automations want changed: the bot reconnects if its own differ. */
  refreshIntents: () => void;
  now?: () => number;
  /** Per run (default 60 s). */
  timeoutMs?: number;
  /** Fire cron on a timer (default true; tests call cronTick). */
  cronTimer?: boolean;
  /** At most `runs` runs within `windowMs`; more pause it (default 30 a minute). */
  rateLimit?: { runs: number; windowMs: number };
  /** The panel's slash command defers after this long (tests: shorter). */
  commandDeferMs?: number;
  log?: (msg: string) => void;
}

/** One automation as lists show it (`tc discord automation list`, the RPCs). */
export interface AutomationInfo {
  id: string;
  name: string;
  script: string;
  lines: number;
  /** "when someone joins", "every 5 minutes". */
  trigger: string;
  guildId: string;
  channels: string[];
  dms: boolean;
  categories: Grantable[];
  creator: { name: string; discordId: string };
  state: Automation["state"];
  pausedReason: string | null;
  failures: number;
  runs: number;
  lastRunAt: number | null;
  lastOutcome: RunRecord["outcome"] | null;
  createdAt: number;
}

/** A refusal the agent API turns into its status. */
class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const reply = (status: number, body: Json) => Response.json(body, { status });

/** "read", "change", "delete" (or the category names), comma-separated. */
export function parseCategories(raw: readonly string[] | undefined): Grantable[] {
  const out = new Set<Grantable>();
  for (const word of (raw ?? []).flatMap((r) => r.split(/[,\s]+/)).filter(Boolean)) {
    const w = word.toLowerCase();
    if (w === "all") {
      out.add("read-elsewhere").add("additive").add("destructive");
    } else if (w === "read" || w === "read-elsewhere") out.add("read-elsewhere");
    else if (w === "change" || w === "create" || w === "additive") out.add("additive");
    else if (w === "delete" || w === "remove" || w === "destructive") out.add("destructive");
    else throw new ApiError(400, `--may takes read, change and delete (or all), not ${word}.`);
  }
  if (out.size === 0) out.add("additive");
  return (["read-elsewhere", "additive", "destructive"] as const).filter((c) => out.has(c));
}

/** A channel id from an id, `<#id>` or a channel/message link. */
function channelId(raw: string): string {
  const s = raw.trim();
  const m = /^<#(\d+)>$/.exec(s) ?? /discord(?:app)?\.com\/channels\/(?:\d+|@me)\/(\d+)/.exec(s) ?? /^([A-Za-z0-9]{1,25})$/.exec(s);
  if (!m) throw new ApiError(400, `Not a channel: ${s}. Use a channel id, <#id> or a link.`);
  return m[1]!;
}

function triggerText(t: Trigger): string {
  if (t.kind === "cron") {
    try {
      return describeCron(parseCron(t.cron));
    } catch {
      return `cron ${t.cron}`;
    }
  }
  const where = t.channels.length ? ` in ${t.channels.map((c) => `<#${c}>`).join(", ")}` : "";
  const match = t.match ? ` matching /${t.match}/` : "";
  return `when ${EVENTS[t.event].human}${where}${match}`;
}

interface Approval {
  card: Promise<boolean>;
  result?: boolean;
  /** What allowing did (made or updated it): every later poll gets the same answer. */
  done?: Promise<Response>;
}

interface ActiveRun {
  automationId: string;
  abort: AbortController;
}

export class DiscordAutomations {
  private storeRef: AutomationStore | null = null;
  private host: AutomationsHost | null = null;
  private cache: Automation[] | null = null;
  private readonly regexes = new Map<string, RegExp | null>();
  private readonly crons = new Map<string, CronSpec | null>();
  private readonly nextFire = new Map<string, number>();
  private cronTimer: ReturnType<typeof setTimeout> | undefined;
  /** Dispatch keys seen, and when (forgotten after DEDUP_TTL_MS). */
  private readonly seen = new Map<string, number>();
  /** Each automation's recent run starts, for the rate limit. */
  private readonly recentRuns = new Map<string, number[]>();
  private readonly active = new Map<string, ActiveRun>();
  private readonly runs = new Set<Promise<void>>();
  private readonly approvals = new Map<string, Approval>();
  private readonly log: (msg: string) => void;
  private readonly now: () => number;
  /** `/teacode automations` (panel.ts). */
  private readonly panel: AutomationPanel;

  constructor(private readonly opts: DiscordAutomationsOptions) {
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.panel = new AutomationPanel(this, () => this.host, { deferMs: opts.commandDeferMs, log: this.log });
  }

  handlesInteraction(i: APIInteraction): boolean {
    return this.panel.handles(i);
  }

  handleInteraction(i: APIInteraction): Promise<void> {
    return this.panel.handle(i);
  }

  // --- state ------------------------------------------------------------------

  get dir(): string {
    return join(this.opts.home, "discord", "automations");
  }

  get store(): AutomationStore {
    if (!this.storeRef) {
      mkdirSync(this.dir, { recursive: true });
      this.storeRef = new AutomationStore(join(this.dir, "automations.db"), this.now);
      // Made by a friend before automations became owner-only: never run again.
      for (const a of this.storeRef.list()) {
        if (a.state === "active" && a.creator.authorId !== "owner") this.storeRef.setState(a.id, "paused", NOT_OWNERS);
      }
    }
    return this.storeRef;
  }

  /** Its creator was the owner when it was approved, and (with the bot up) still is. */
  private creatorIsOwner(a: Pick<Automation, "creator">): boolean {
    if (a.creator.authorId !== "owner") return false;
    return this.host ? this.host.access.isOwner(a.creator.discordId) : true;
  }

  /**
   * Why this turn may not make or change automations: only the owner may,
   * in an unsandboxed session (a missing session counts as sandboxed).
   */
  private async mayCreate(cap: Cap, ctx: DiscordProxyContext): Promise<void> {
    if (!cap.prompter.isOwner || cap.prompter.authorId !== "owner" || !ctx.access.isOwner(cap.prompter.discordId)) {
      throw new ApiError(403, OWNER_ONLY);
    }
    const meta = await this.opts.engine.store.loadMeta(cap.sessionId).catch(() => null);
    if (!meta || meta.sandbox?.enabled) throw new ApiError(403, OWNER_ONLY);
  }

  private folder(id: string): string {
    return join(this.dir, id);
  }

  private scriptPath(a: Pick<Automation, "id" | "script">): string {
    return join(this.folder(a.id), a.script);
  }

  private all(): Automation[] {
    return (this.cache ??= this.store.list());
  }

  private changed(): void {
    this.cache = null;
    this.regexes.clear();
    this.crons.clear();
    this.opts.refreshIntents();
    this.cronTick();
  }

  /** The kill switch: `settings.discord.automationsEnabled` (absent: on). */
  get enabled(): boolean {
    return readSettings(this.opts.home).discord?.automationsEnabled !== false;
  }

  /** Turn every automation on or off at once; off also stops what's running. */
  setEnabled(on: boolean): boolean {
    const d = readSettings(this.opts.home).discord;
    if (!d) throw new Error("Discord isn't set up.");
    writeSettings(this.opts.home, { discord: { ...d, automationsEnabled: on } });
    if (!on) this.stopRuns();
    this.cronTick();
    return on;
  }

  /** Close the database (daemon shutdown). */
  close(): void {
    this.stopped();
    this.storeRef?.close();
    this.storeRef = null;
  }

  /** Waits for runs in flight (tests). */
  async idle(): Promise<void> {
    while (this.runs.size > 0) await Promise.allSettled([...this.runs]);
  }

  // --- the bot's lifecycle -----------------------------------------------------

  /** The bot is up: events flow, cron starts from now (nothing missed is replayed). */
  started(host: AutomationsHost): void {
    this.host = host;
    this.nextFire.clear();
    this.cache = null;
    this.cronTick();
  }

  /** The bot stopped (or Discord was disabled): every run ends. */
  stopped(): void {
    this.host = null;
    clearTimeout(this.cronTimer);
    this.cronTimer = undefined;
    this.stopRuns();
  }

  private stopRuns(): void {
    for (const run of this.active.values()) run.abort.abort();
  }

  /** Gateway intents the active automations need (privileged ones Discord refused aside). */
  intents(): number {
    let bits = 0;
    for (const a of this.all()) if (a.state === "active") bits |= triggerIntents(a.trigger);
    return bits & ~this.store.rejectedIntents;
  }

  /**
   * Discord closed the gateway (4014: a privileged intent isn't switched on).
   * The automations that need it pause with the reason (and their creators get
   * a silent DM); returns true when the bot should reconnect without it.
   */
  gatewayClosed(code: number, requested: number): boolean {
    if (code !== GatewayCloseCodes.DisallowedIntents) return false;
    const bad = requested & PRIVILEGED_INTENTS & ~GATEWAY_INTENTS;
    if (!bad) return false;
    this.store.rejectedIntents = this.store.rejectedIntents | bad;
    const names = intentNames(bad).join(" and ");
    const reason = `Discord refused the ${names} intent it needs. Turn it on in the Discord Developer Portal (your app → Bot → Privileged Gateway Intents), then resume it.`;
    for (const a of this.all()) {
      if (a.state === "active" && triggerIntents(a.trigger) & bad) void this.pause(a, reason, true);
    }
    this.log(`discord: Discord refused the ${names} intent; automations that need it are paused`);
    this.cache = null;
    return true;
  }

  // --- events and cron -----------------------------------------------------------

  /** A gateway dispatch: runs every active automation it matches (and its creator may see). */
  onDispatch(p: { t: string; d: unknown }): void {
    const host = this.host;
    if (!host) return;
    const event = eventOfDispatch(p.t);
    if (!event) return;
    const active = this.all().filter((a) => a.state === "active" && a.trigger.kind === "event");
    if (active.length === 0) return;
    const d = (p.d ?? {}) as Record<string, any>;
    const facts = eventFacts(event, d, host.botUserId);
    // Seen even when nothing listens to it: a reaction's removal must forget its adding.
    if (!this.firstSeen(facts.key, facts.opposite)) return;
    const list = active.filter((a) => a.trigger.kind === "event" && a.trigger.event === event);
    if (list.length === 0) return;
    // teacode's own edits, deletes and reaction changes come back as events: never a trigger (no loops).
    if (facts.messageId && this.opts.proxy.ownMessages.has(facts.messageId)) return;
    for (const a of list) {
      if (a.trigger.kind !== "event" || !triggerMatches(a.trigger, a.scope.guildId, facts, this.regex(a))) continue;
      const payload = {
        event,
        dispatch: p.t,
        guildId: facts.guildId,
        channelId: facts.channelId,
        userId: facts.userId,
        data: d,
      };
      const cause = `${event}${facts.userId ? ` by ${facts.userId}` : ""}`;
      // Only the owner's run (run() pauses one that isn't, with the reason).
      if (!this.creatorIsOwner(a)) {
        void this.pause(a, NOT_OWNERS, true);
        continue;
      }
      this.launch(a, cause, payload);
    }
  }

  /** Whether a dispatch key is new (seen keys expire); `opposite` is the key this one ends. */
  private firstSeen(key: string, opposite?: string): boolean {
    const now = this.now();
    if (opposite) this.seen.delete(opposite);
    const at = this.seen.get(key);
    if (at !== undefined && now - at < DEDUP_TTL_MS) return false;
    this.seen.delete(key);
    this.seen.set(key, now);
    for (const [k, t] of this.seen) {
      if (this.seen.size <= SEEN_LIMIT && now - t < DEDUP_TTL_MS) break;
      this.seen.delete(k);
    }
    return true;
  }

  /** Keeps `idle()` waiting on work that may start a run. */
  private track(p: Promise<unknown>): void {
    const tracked: Promise<void> = p
      .then(() => {})
      .catch((err: unknown) => this.log(`discord: automation check failed: ${describe(err)}`))
      .finally(() => this.runs.delete(tracked));
    this.runs.add(tracked);
  }

  private regex(a: Automation): RegExp | null {
    if (a.trigger.kind !== "event" || !a.trigger.match) return null;
    if (!this.regexes.has(a.id)) {
      let re: RegExp | null = null;
      try {
        re = compileMatch(a.trigger.match);
      } catch {
        re = null;
      }
      this.regexes.set(a.id, re);
    }
    return this.regexes.get(a.id) ?? null;
  }

  private cronSpec(a: Automation): CronSpec | null {
    if (a.trigger.kind !== "cron") return null;
    if (!this.crons.has(a.id)) {
      let spec: CronSpec | null = null;
      try {
        spec = parseCron(a.trigger.cron);
      } catch {
        spec = null;
      }
      this.crons.set(a.id, spec);
    }
    return this.crons.get(a.id) ?? null;
  }

  /**
   * Fires what's due. An automation seen for the first time (just made,
   * resumed, or the bot just started) is scheduled from now: runs missed
   * while it wasn't running are skipped, and so is a run found more than
   * CRON_GRACE_MS late (the machine slept).
   */
  cronTick(now = this.now()): void {
    clearTimeout(this.cronTimer);
    this.cronTimer = undefined;
    if (!this.host) return;
    const live = new Set<string>();
    for (const a of this.all()) {
      const spec = a.state === "active" ? this.cronSpec(a) : null;
      if (!spec) continue;
      live.add(a.id);
      const due = this.nextFire.get(a.id);
      if (due !== undefined && now >= due) {
        if (now - due <= CRON_GRACE_MS) this.launch(a, "cron", { event: "cron", cron: spec.source, scheduledAt: new Date(due).toISOString() });
        else this.log(`discord: automation ${a.id} skipped a run missed by ${Math.round((now - due) / 1000)}s`);
      }
      if (due === undefined || now >= due) {
        const next = nextCronTime(spec, now);
        if (next === null) this.nextFire.delete(a.id);
        else this.nextFire.set(a.id, next);
      }
    }
    for (const id of [...this.nextFire.keys()]) if (!live.has(id)) this.nextFire.delete(id);
    if (this.opts.cronTimer === false || this.nextFire.size === 0) return;
    const soonest = Math.min(...this.nextFire.values());
    this.cronTimer = setTimeout(() => this.cronTick(), Math.min(60_000, Math.max(1_000, soonest - now)));
    (this.cronTimer as { unref?: () => void }).unref?.();
  }

  /** When an automation's cron fires next (tests, lists). */
  nextRunAt(id: string): number | undefined {
    return this.nextFire.get(id);
  }

  // --- runs -----------------------------------------------------------------------

  private launch(a: Automation, cause: string, event: Json): void {
    if (!this.host || !this.enabled) return;
    if (this.tooOften(a)) return;
    let mine = 0;
    for (const r of this.active.values()) if (r.automationId === a.id) mine++;
    if (mine >= MAX_RUNS_PER_AUTOMATION || this.active.size >= MAX_RUNS) {
      this.log(`discord: automation ${a.id} skipped ${cause}: too many runs at once`);
      return;
    }
    const key = randomBytes(8).toString("hex");
    const run: ActiveRun = { automationId: a.id, abort: new AbortController() };
    this.active.set(key, run);
    const p = this.run(a, cause, event, run)
      .catch((err: unknown) => this.log(`discord: automation ${a.id} failed to run: ${describe(err)}`))
      .finally(() => {
        this.active.delete(key);
        this.runs.delete(p);
      });
    this.runs.add(p);
  }

  /**
   * Counts this run against the rate limit; over it, the automation is paused
   * (a loop, or an event far busier than it was made for).
   */
  private tooOften(a: Automation): boolean {
    const { runs, windowMs } = this.opts.rateLimit ?? { runs: RATE_LIMIT_RUNS, windowMs: RATE_WINDOW_MS };
    const now = this.now();
    const recent = (this.recentRuns.get(a.id) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= runs) {
      this.recentRuns.delete(a.id);
      const minutes = windowMs === 60_000 ? "a minute" : `${Math.round(windowMs / 1000)} seconds`;
      void this.pause(a, `It runs too often (more than ${runs} times in ${minutes}). Check what triggers it, then resume it.`, true);
      return true;
    }
    recent.push(now);
    this.recentRuns.set(a.id, recent);
    return false;
  }

  /** Who the run acts for: its creator, as they stand now. */
  private prompterOf(host: AutomationsHost, a: Automation): Prompter {
    const isOwner = host.access.isOwner(a.creator.discordId);
    return {
      authorId: isOwner ? "owner" : `${DISCORD_AUTHOR_PREFIX}${a.creator.discordId}`,
      name: a.creator.name,
      discordId: a.creator.discordId,
      isOwner,
    };
  }

  /**
   * Why the creator can no longer act for the automation: they left the
   * server, or (not the owner) no longer have teacode access to chat there.
   * Null also when Discord can't be asked right now (each call is checked anyway).
   */
  private async creatorLost(host: DiscordProxyContext, a: Pick<Automation, "creator" | "scope">): Promise<string | null> {
    const { discordId, name } = a.creator;
    let roles: string[] = [];
    try {
      const member = (await host.rest.rest.get(`/guilds/${a.scope.guildId}/members/${discordId}`)) as { roles?: string[] } | null;
      roles = member?.roles ?? [];
    } catch (err) {
      if ((err as { status?: number }).status === 404) return `${plainName(name, "Its creator")} is no longer in that server.`;
      return null;
    }
    if (host.access.isOwner(discordId)) return null;
    const level = host.store.accessLevel(a.scope.guildId, discordId, roles);
    if (!level || level === "none") return `${plainName(name, "Its creator")} no longer has teacode access there.`;
    return null;
  }

  private async run(a: Automation, cause: string, event: Json, active: ActiveRun): Promise<void> {
    const host = this.host;
    if (!host) return;
    const startedAt = this.now();
    const record = (r: Pick<RunRecord, "outcome" | "exitCode" | "durationMs" | "output">) =>
      this.store.get(a.id) ? this.store.recordRun({ automationId: a.id, startedAt, cause, ...r }) : 0;
    const refuse = async (reason: string) => {
      record({ outcome: "refused", exitCode: null, durationMs: 0, output: reason });
      await this.pause(a, reason, true);
    };

    // It runs unsandboxed as this machine's user: only the owner's.
    if (!this.creatorIsOwner(a)) return refuse(NOT_OWNERS);
    // The approved script, byte for byte (see the note at the top: drift, not a sandbox).
    const path = this.scriptPath(a);
    const bytes = await Bun.file(path).bytes().catch(() => null);
    if (!bytes) return refuse("Its script is gone. Update it with a new one (tc discord automation update).");
    if (sha256(bytes) !== a.sha256) {
      return refuse("Its script changed after it was approved. Update it (tc discord automation update) to approve the new one.");
    }
    const lost = await this.creatorLost(host, a);
    if (lost) return refuse(lost);

    let lostDuring: string | null = null;
    let checked: { at: number; why: Promise<string | null> } | null = null;
    const eventChannelId = typeof event.channelId === "string" ? event.channelId : undefined;
    const grant: AutomationGrant = {
      id: a.id,
      name: a.name,
      guildId: a.scope.guildId,
      channels: a.scope.channels,
      dms: a.scope.dms,
      categories: a.categories,
      ...(eventChannelId ? { eventChannelId } : {}),
      cwd: this.folder(a.id),
      creatorCheck: async () => {
        if (!checked || this.now() - checked.at > CREATOR_CHECK_TTL_MS) checked = { at: this.now(), why: this.creatorLost(host, a) };
        const why = await checked.why;
        if (why && !lostDuring) {
          lostDuring = why;
          await this.pause(a, why, true);
          active.abort.abort();
        }
        return why;
      },
    };
    const cap = this.opts.proxy.caps.mintRun(a.sessionId, this.prompterOf(host, a), grant);
    let result;
    try {
      result = await runScript({
        scriptPath: path,
        cwd: this.folder(a.id),
        event: { automation: { id: a.id, name: a.name }, firedAt: new Date(startedAt).toISOString(), ...event },
        env: {
          TEACODE_DAEMON_HTTP: this.opts.daemonHttp() ?? "",
          TEACODE_DISCORD_CAP: cap.token,
          TEACODE_AUTOMATION_ID: a.id,
          TEACODE_AUTOMATION_NAME: a.name,
        },
        timeoutMs: this.opts.timeoutMs ?? RUN_TIMEOUT_MS,
        signal: active.abort.signal,
      });
    } finally {
      this.opts.proxy.caps.revokeToken(cap.token);
    }
    const output =
      result.outcome === "timeout"
        ? `${result.output}\n(killed after ${Math.round((this.opts.timeoutMs ?? RUN_TIMEOUT_MS) / 1000)}s)`.trim()
        : result.outcome === "refused"
          ? `${result.output}\n(stopped: ${lostDuring ?? "automations were turned off or the bot stopped"})`.trim()
          : result.output;
    const failures = record({ ...result, output });
    if (lostDuring || result.outcome === "ok" || result.outcome === "refused") return;
    if (failures >= MAX_FAILURES) {
      await this.pause(this.store.get(a.id) ?? a, `It failed ${failures} times in a row; see tc discord automation logs ${a.id}.`, true);
    }
  }

  /** Pause with a reason (shown in lists); `notify`: a silent DM to the creator when possible. */
  private async pause(a: Automation, reason: string, notify: boolean): Promise<void> {
    const current = this.store.get(a.id);
    if (!current || current.state === "paused") return;
    this.store.setState(a.id, "paused", reason);
    this.changed();
    this.log(`discord: automation ${a.id} paused: ${reason}`);
    const host = this.host;
    if (!notify || !host) return;
    try {
      const dm = (await host.rest.rest.post("/users/@me/channels", { body: { recipient_id: a.creator.discordId } })) as { id: string };
      await host.rest.send(dm.id, {
        content: `-# Automation **${plainName(a.name, a.id)}** (\`${a.id}\`) is paused: ${reason}`,
        flags: SUPPRESS_NOTIFICATIONS,
        allowed_mentions: { parse: [] },
      });
    } catch (err) {
      this.log(`discord: couldn't DM about automation ${a.id}: ${describe(err)}`);
    }
  }

  // --- management (agent API, the RPCs, the Discord panel) ---------------------------

  info(a: Automation): AutomationInfo {
    const last = this.store.runs(a.id, 1)[0];
    return {
      id: a.id,
      name: a.name,
      script: a.script,
      lines: a.lines,
      trigger: triggerText(a.trigger),
      guildId: a.scope.guildId,
      channels: a.scope.channels,
      dms: a.scope.dms,
      categories: a.categories,
      creator: { name: a.creator.name, discordId: a.creator.discordId },
      state: a.state,
      pausedReason: a.pausedReason,
      failures: a.failures,
      runs: a.runs,
      lastRunAt: a.lastRunAt,
      lastOutcome: last?.outcome ?? null,
      createdAt: a.createdAt,
    };
  }

  /** Every automation (the owner's view), or one Discord user's own. */
  list(discordId?: string): Automation[] {
    return this.all().filter((a) => discordId === undefined || a.creator.discordId === discordId);
  }

  get(id: string): Automation | null {
    return this.store.get(id);
  }

  logs(id: string): RunRecord[] {
    return this.store.runs(id);
  }

  setPaused(id: string, paused: boolean): Automation {
    const a = this.store.get(id);
    if (!a) throw new Error(`No automation ${id}.`);
    if (paused) {
      if (a.state !== "paused") {
        this.store.setState(id, "paused", "Paused by hand.");
        for (const run of this.active.values()) if (run.automationId === id) run.abort.abort();
        this.changed();
      }
      return this.store.get(id)!;
    }
    if (!this.creatorIsOwner(a)) throw new Error(NOT_OWNERS);
    // Resuming retries an intent Discord refused (it may be switched on now).
    const needs = triggerIntents(a.trigger) & this.store.rejectedIntents;
    if (needs) this.store.rejectedIntents = this.store.rejectedIntents & ~needs;
    this.nextFire.delete(id);
    this.store.setState(id, "active");
    this.changed();
    return this.store.get(id)!;
  }

  async remove(id: string): Promise<boolean> {
    const a = this.store.get(id);
    if (!a) return false;
    for (const run of this.active.values()) if (run.automationId === id) run.abort.abort();
    this.store.remove(id);
    this.nextFire.delete(id);
    this.recentRuns.delete(id);
    this.changed();
    await rm(this.folder(id), { recursive: true, force: true }).catch(() => {});
    return true;
  }

  // --- the agent's API: /api/discord/automation/<sub> ------------------------------------

  async handleAgent(cap: Cap, ctx: DiscordProxyContext, sub: string, body: Json, waitMs: number): Promise<Response> {
    try {
      switch (sub) {
        case "add":
          return await this.agentAdd(cap, ctx, body, waitMs);
        case "update":
          return await this.agentUpdate(cap, ctx, body, waitMs);
        case "list": {
          const mine = this.list(cap.prompter.isOwner ? undefined : cap.prompter.discordId).map((a) => this.info(a));
          return reply(200, { ok: true, automations: mine, text: this.listText(mine) });
        }
        case "pause":
        case "resume": {
          const a = this.mayManage(cap, body.id);
          if (sub === "resume") {
            await this.mayCreate(cap, ctx);
            if (!this.creatorIsOwner(a)) throw new ApiError(403, NOT_OWNERS);
          }
          const after = this.setPaused(a.id, sub === "pause");
          return reply(200, { ok: true, text: `${after.name} (${after.id}) is ${after.state === "active" ? "running" : "paused"}.` });
        }
        case "rm": {
          const a = this.mayManage(cap, body.id);
          await this.remove(a.id);
          return reply(200, { ok: true, text: `Removed ${a.name} (${a.id}).` });
        }
        case "logs": {
          const a = this.mayManage(cap, body.id);
          const runs = this.logs(a.id);
          return reply(200, { ok: true, runs, text: this.logsText(a, runs) });
        }
        default:
          return reply(404, { error: `Unknown automation verb: ${sub}. See tc discord --help.` });
      }
    } catch (err) {
      if (err instanceof ApiError) return reply(err.status, { error: err.message });
      throw err;
    }
  }

  /** The automation named by `id`, if the turn's prompter made it (or is the owner). */
  private mayManage(cap: Cap, rawId: unknown): Automation {
    const id = String(rawId ?? "").trim();
    const a = id ? this.store.get(id) : null;
    if (!a || (!cap.prompter.isOwner && a.creator.discordId !== cap.prompter.discordId)) {
      throw new ApiError(404, `No automation ${id || "(no id)"} of ${cap.prompter.name}'s. See tc discord automation list.`);
    }
    return a;
  }

  private script(body: Json): { name: string; source: string; lines: number } {
    const s = (body.script ?? {}) as Json;
    const name = basename(String(s.name ?? "")).replace(/[^\w.-]+/g, "_").slice(0, 80);
    if (!name || !SCRIPT_EXTENSIONS.has(extname(name).toLowerCase())) {
      throw new ApiError(400, "The script must be a .ts or .js file (one self-contained file: Bun runs it).");
    }
    const source = typeof s.source === "string" ? s.source : "";
    if (!source.trim()) throw new ApiError(400, `${name} is empty.`);
    if (Buffer.byteLength(source) > MAX_SCRIPT_BYTES) throw new ApiError(413, `${name} is over ${MAX_SCRIPT_BYTES / 1024} KB.`);
    return { name, source, lines: source.split(/\r?\n/).length };
  }

  private trigger(body: Json): Trigger {
    const t = (body.trigger ?? {}) as Json;
    const on = typeof t.event === "string" ? t.event : "";
    const cron = typeof t.cron === "string" ? t.cron.trim() : "";
    if (Boolean(on) === Boolean(cron)) throw new ApiError(400, `Give one trigger: --on <${EVENT_NAMES.join("|")}> or --cron "<m h dom mon dow>".`);
    if (cron) {
      let spec: CronSpec;
      try {
        spec = parseCron(cron);
      } catch (err) {
        throw new ApiError(400, (err as Error).message);
      }
      if (nextCronTime(spec, this.now()) === null) throw new ApiError(400, `The cron ${cron} never fires.`);
      return { kind: "cron", cron: spec.source };
    }
    const event = eventName(on);
    if (!event) throw new ApiError(400, `Unknown event ${on}. Use one of: ${EVENT_NAMES.join(", ")}.`);
    const channels = (Array.isArray(t.channels) ? t.channels : []).map((c) => channelId(String(c)));
    const match = typeof t.match === "string" && t.match ? t.match : undefined;
    if (match) {
      try {
        compileMatch(match);
      } catch (err) {
        throw new ApiError(400, (err as Error).message);
      }
    }
    return { kind: "event", event: event as EventName, channels: [...new Set(channels)], ...(match ? { match } : {}) };
  }

  /** The server an automation works in: --guild, else the session's own. */
  private async guildOf(ctx: DiscordProxyContext, cap: Cap, raw: unknown, channels: string[]): Promise<string> {
    const given = typeof raw === "string" ? raw.trim() : "";
    if (given) {
      if (!/^\d{5,25}$/.test(given)) throw new ApiError(400, `--guild takes a server id, not ${given}.`);
      return given;
    }
    const scope = ctx.store.scopesOf(cap.sessionId)[0] ?? ctx.store.personalOf(cap.sessionId);
    if (scope?.guildId) return scope.guildId;
    for (const id of channels) {
      const ch = (await ctx.rest.channel(id).catch(() => null)) as { guild_id?: string } | null;
      if (ch?.guild_id) return ch.guild_id;
    }
    throw new ApiError(400, "Which server? This session isn't in one: add --guild <server id>.");
  }

  /** Each channel must be one teacode can see in that server. */
  private async channelNames(ctx: DiscordProxyContext, guildId: string, ids: string[]): Promise<string[]> {
    const names: string[] = [];
    for (const id of ids) {
      const ch = (await ctx.rest.channel(id).catch(() => null)) as { guild_id?: string; name?: string | null } | null;
      if (!ch) throw new ApiError(400, `teacode can't see channel ${id}.`);
      if (ch.guild_id !== guildId) throw new ApiError(400, `Channel ${id} isn't in server ${guildId}.`);
      names.push(`#${plainName(ch.name ?? undefined, id)}`);
    }
    return names;
  }

  /**
   * A guest may only set an automation on channels they can view (and read,
   * for message and reaction events): it would otherwise tell them what's
   * said where they can't look. Without --channel the same holds per event.
   */
  private async mustSee(ctx: DiscordProxyContext, cap: Cap, guildId: string, trigger: Trigger, scope: readonly string[]): Promise<void> {
    if (cap.prompter.isOwner) return;
    const resolver = this.opts.proxy.permissionResolver(ctx);
    const who = cap.prompter.name;
    if (trigger.kind === "event") {
      const needs = eventNeeds(trigger.event) | PermissionFlagsBits.ViewChannel;
      for (const id of trigger.channels) {
        if (!(await canIn(resolver, cap.prompter.discordId, guildId, id, needs))) {
          throw new ApiError(403, `${who} can't read <#${id}>, so an automation of theirs can't listen there.`);
        }
      }
    }
    for (const id of scope) {
      if (!(await canIn(resolver, cap.prompter.discordId, guildId, id, PermissionFlagsBits.ViewChannel))) {
        throw new ApiError(403, `${who} can't see <#${id}>, so an automation of theirs can't work there.`);
      }
    }
  }

  /** Raise (or join) the creation card for this request; allowed runs `onAllow` once. */
  private async approve(
    cap: Cap,
    key: string,
    ask: { title: string; command: string },
    waitMs: number,
    onAllow: () => Promise<Response>,
  ): Promise<Response> {
    const k = `${cap.token}:${key}`;
    let entry = this.approvals.get(k);
    if (!entry) {
      const signal = cardSignal(cap);
      const card = this.opts.engine.registry.permissions
        .confirm(
          {
            sessionId: cap.sessionId,
            providerId: DISCORD_PROVIDER_ID,
            title: ask.title,
            kind: "discord:automation",
            command: ask.command,
            // The owner's alone to press (status.ts keeps friends off "discord:automation" cards).
            respondent: { id: "owner", name: cap.prompter.name },
          },
          undefined,
          signal,
          { options: APPROVE_OPTIONS },
        )
        .then(({ allowed }) => allowed && !signal.aborted);
      const made: Approval = { card };
      void card.then((r) => (made.result = r));
      this.approvals.set(k, made);
      // The turn ending (or someone else steering it) drops the card and what it decided.
      signal.addEventListener("abort", () => this.approvals.delete(k), { once: true });
      entry = made;
    }
    if (entry.result === undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([entry.card, new Promise((resolve) => (timer = setTimeout(resolve, Math.max(0, waitMs))))]);
      clearTimeout(timer);
      // Let the card's own `then` record the answer first.
      await Promise.resolve();
    }
    if (cap.abort.signal.aborted) return reply(401, { error: "This turn has ended, and its Discord access ended with it." });
    if (entry.result === undefined) {
      return reply(202, { pending: true, text: `Waiting for ${cap.prompter.name} to approve the automation.` });
    }
    if (!entry.result) {
      return reply(403, { error: `${cap.prompter.name} didn't approve this automation. Don't ask again this turn; say what it would have done.` });
    }
    entry.done ??= onAllow();
    return (await entry.done).clone();
  }

  private grantText(categories: Grantable[], where: string, dms: boolean): string {
    const may = categories.map((c) => CATEGORY_LABELS[c]).join(", ");
    return `It may ${may}${dms ? ", and send DMs" : ""} ${where}`;
  }

  private async agentAdd(cap: Cap, ctx: DiscordProxyContext, body: Json, waitMs: number): Promise<Response> {
    await this.mayCreate(cap, ctx);
    const script = this.script(body);
    const trigger = this.trigger(body);
    const scopeChannels = (Array.isArray(body.in) ? body.in : []).map((c) => channelId(String(c)));
    const triggerChannels = trigger.kind === "event" ? trigger.channels : [];
    const channels = [...new Set(scopeChannels.length > 0 ? scopeChannels : triggerChannels)];
    const guildId = await this.guildOf(ctx, cap, body.guild, [...channels, ...triggerChannels]);
    const categories = parseCategories(Array.isArray(body.may) ? body.may.map(String) : typeof body.may === "string" ? [body.may] : undefined);
    const dms = body.dms === true;
    const name = (typeof body.name === "string" && body.name.trim() ? body.name.trim() : script.name.replace(/\.[^.]+$/, "")).slice(0, 60);

    const guild = (await ctx.rest.rest.get(`/guilds/${guildId}`).catch(() => null)) as { name?: string } | null;
    if (!guild) throw new ApiError(400, `teacode isn't in server ${guildId}.`);
    await this.channelNames(ctx, guildId, triggerChannels);
    const channelNames = await this.channelNames(ctx, guildId, channels);
    await this.mustSee(ctx, cap, guildId, trigger, channels);
    const draft = {
      creator: { authorId: cap.prompter.authorId, name: cap.prompter.name, discordId: cap.prompter.discordId },
      scope: { guildId, channels, dms },
    };
    const lost = await this.creatorLost(ctx, draft);
    if (lost) throw new ApiError(403, lost.replace("Its creator", cap.prompter.name));

    const hash = sha256(script.source);
    const serverName = plainName(guild.name, `server ${guildId}`);
    const where = `${channelNames.length ? `in ${channelNames.join(", ")} and server-wide calls` : "anywhere"} in ${serverName}`;
    const command = [
      `Run ${script.name} (${script.lines} line${script.lines === 1 ? "" : "s"}) ${triggerText(trigger)}${trigger.kind === "event" ? ` in ${serverName}` : ""}, acting for ${cap.prompter.name}, until it's removed`,
      `(${this.grantText(categories, where, dms)}. No more cards while it runs.)`,
    ].join("\n");
    const key = sha256(JSON.stringify({ add: hash, trigger, guildId, channels, dms, categories, name }));
    return this.approve(cap, key, { title: "Discord: set up this automation?", command }, waitMs, async () => {
      const id = randomBytes(4).toString("hex");
      await mkdir(this.folder(id), { recursive: true });
      await writeFile(join(this.folder(id), script.name), script.source);
      const now = this.now();
      this.store.insert({
        id,
        name,
        script: script.name,
        sha256: hash,
        lines: script.lines,
        trigger,
        scope: draft.scope,
        categories,
        creator: draft.creator,
        sessionId: cap.sessionId,
        state: "active",
        pausedReason: null,
        failures: 0,
        runs: 0,
        lastRunAt: null,
        createdAt: now,
        updatedAt: now,
      });
      this.changed();
      const off = this.enabled ? "" : " Automations are switched off right now, so it won't run until they're on.";
      return reply(200, { ok: true, id, text: `Automation ${name} (${id}) is set up: it runs ${triggerText(trigger)}.${off}` });
    });
  }

  private async agentUpdate(cap: Cap, ctx: DiscordProxyContext, body: Json, waitMs: number): Promise<Response> {
    await this.mayCreate(cap, ctx);
    const a = this.mayManage(cap, body.id);
    // The new script acts for whoever approves it: a guest must see what it listens to and works in.
    await this.mustSee(ctx, cap, a.scope.guildId, a.trigger, a.scope.channels);
    const script = this.script(body);
    const hash = sha256(script.source);
    const command = [
      `Replace ${a.name}'s script with ${script.name} (${script.lines} line${script.lines === 1 ? "" : "s"}); it runs ${triggerText(a.trigger)}, acting for ${cap.prompter.name}`,
      `(${this.grantText(a.categories, a.scope.channels.length ? `in ${a.scope.channels.length} channel(s) of server ${a.scope.guildId}` : `in server ${a.scope.guildId}`, a.scope.dms)})`,
    ].join("\n");
    const key = sha256(JSON.stringify({ update: a.id, hash }));
    return this.approve(cap, key, { title: "Discord: approve this automation's new script?", command }, waitMs, async () => {
      const current = this.store.get(a.id);
      if (!current) return reply(404, { error: `Automation ${a.id} was removed meanwhile.` });
      if (current.script !== script.name) await rm(this.scriptPath(current), { force: true }).catch(() => {});
      await writeFile(join(this.folder(a.id), script.name), script.source);
      this.store.replaceScript(a.id, {
        script: script.name,
        sha256: hash,
        lines: script.lines,
        creator: { authorId: cap.prompter.authorId, name: cap.prompter.name, discordId: cap.prompter.discordId },
      });
      this.changed();
      const state = current.state === "paused" ? " It's paused: resume it to run." : "";
      return reply(200, { ok: true, id: a.id, text: `Updated ${a.name} (${a.id}).${state}` });
    });
  }

  listText(list: AutomationInfo[]): string {
    if (list.length === 0) return "No automations.";
    const off = this.enabled ? "" : "Automations are switched off (settings.discord.automationsEnabled).\n";
    return (
      off +
      list
        .map((a) => {
          const head = `${a.id}  ${a.name}  ${a.state}  ${a.trigger}  (${a.script}, ${a.lines} lines; may ${a.categories.map((c) => CATEGORY_LABELS[c]).join(", ")}; by ${a.creator.name})`;
          const runs = a.runs ? `  runs: ${a.runs}, last ${a.lastOutcome ?? "?"} ${a.lastRunAt ? new Date(a.lastRunAt).toISOString() : ""}` : "  never run";
          return [head, runs, ...(a.pausedReason ? [`  paused: ${a.pausedReason}`] : [])].join("\n");
        })
        .join("\n")
    );
  }

  logsText(a: Automation, runs: RunRecord[]): string {
    if (runs.length === 0) return `${a.name} (${a.id}) hasn't run yet.`;
    return runs
      .map((r) => {
        const head = `${new Date(r.startedAt).toISOString()}  ${r.outcome}${r.exitCode !== null ? ` (exit ${r.exitCode})` : ""}  ${r.durationMs} ms  ${r.cause}`;
        return r.output ? `${head}\n${r.output.replace(/^/gm, "  ")}` : head;
      })
      .join("\n");
  }
}
