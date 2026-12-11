import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSessionRef, type DaemonEvent, type Principal, type SectionAuthor } from "@teacode/protocol";
import {
  buildNotification,
  replyFiles,
  type NotificationAgent,
  type NotificationContent,
  type NotificationInput,
} from "@teacode/protocol/notification-content";
import type { AccessStore } from "../auth/access-store.ts";
import { writePrivateFileAtomic } from "../auth/tokens.ts";
import type { SessionEngine } from "../engine/session-engine.ts";
import {
  DEFAULT_IDLE_MINUTES,
  decidePush,
  type ClientPresence,
  type IdleProbe,
  type PushGateDecision,
  type SystemIdle,
} from "./attendance.ts";
import {
  encryptPayload,
  utf8,
  generateVapidKeys,
  validSubscriptionKeys,
  vapidAuthorization,
  type VapidKeys,
} from "./web-push.ts";

/** Who a subscription belongs to; it lives exactly as long as that grant. */
export type PushHolder =
  | { kind: "device"; id: string }
  | { kind: "invite"; id: string }
  /** The owner token itself (no paired device). */
  | { kind: "owner" };

export interface StoredSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  holder: PushHolder;
  createdAt: string;
}

interface PushFile {
  vapid: VapidKeys;
  subscriptions: StoredSubscription[];
}

/**
 * Who may hear about it: approvals reach drive guests, questions chat guests,
 * handoffs and failures every guest of the session.
 */
export type PushAudience = "approval" | "question" | "everyone";

/** The decrypted payload the PWA's service worker receives. */
export interface PushPayload {
  title: string;
  /** The lead sentence(s); the service worker adds `fileLines` below it. */
  body: string;
  fileLines: string[];
  url: string;
  /** One per session: a newer notification replaces the older one. */
  tag: string;
  kind: NotificationContent["kind"];
  sessionId: string;
  /** When it happened (ms since epoch). */
  timestamp: number;
  /** Which buttons to offer; the service worker keeps only what the platform can do. */
  actions?: NotificationContent["actions"];
  /** The model's provider, for an in-app avatar (`/providers/<key>.svg`). */
  provider?: string;
}

/** The browsers' push services. TEACODE_PUSH_HOSTS adds more (comma list). */
const PUSH_SERVICE_HOSTS = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  "push.services.mozilla.com",
  "push.apple.com",
  "notify.windows.com",
];

const MAX_PER_HOLDER = 10;
const MAX_TOTAL = 500;
/** A handoff waits this long: a queued or steered message starting the next turn means nobody needs telling. */
const DEFAULT_SETTLE_MS = 1500;
/** Notifications that couldn't go out (asleep, offline) are retried this often, while still relevant. */
const RETRY_INTERVAL_MS = 60_000;
/** ...and for at most this long. */
const RETRY_MAX_AGE_MS = 6 * 3600_000;

/** Only real push services: the daemon never POSTs to an address a client picked. */
export function defaultEndpointAllowed(url: URL): boolean {
  if (url.protocol !== "https:" || (url.port && url.port !== "443")) return false;
  const host = url.hostname.toLowerCase();
  const extra = (process.env.TEACODE_PUSH_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return [...PUSH_SERVICE_HOSTS, ...extra].some((s) => host === s || host.endsWith(`.${s}`));
}

/** What the gate needs to know about the machine a session runs on. */
export interface PushGateSources {
  /** This machine's OS idle probe; null: none (client focus stands in). */
  idleProbe?: IdleProbe | null;
  /** Every connected client's latest `client.presence` report. */
  presence?: () => ClientPresence[];
  /** Minutes without input before this machine counts as unattended (settings). */
  idleMinutes?: () => number;
  /** A linked device's own answer for its sessions; null when it can't say. */
  peerUnattended?: (deviceId: string) => Promise<boolean | null>;
}

export interface PushServiceOptions extends PushGateSources {
  /** TEACODE_HOME: push.json lives here. */
  home: string;
  access: AccessStore;
  /** Which endpoints may be used (tests allow a local fake push service). */
  endpointAllowed?: (url: URL) => boolean;
  /** VAPID `sub` claim. Default TEACODE_PUSH_SUBJECT or a teacode mailto. */
  subject?: string;
  fetch?: typeof fetch;
  /** How long a handoff waits for a next turn before notifying. Default 1.5 s. */
  settleMs?: number;
  now?: () => number;
  /** Logs each gate decision (diagnostics, tests). */
  onDecision?: (sessionId: string, decision: PushGateDecision) => void;
}

/** What one turn of a session produced, collected from its events. */
interface TurnNotes {
  author?: SectionAuthor;
  /** turn.started's agent and model, until a section names its author. */
  agent?: string;
  model?: string;
  reply?: string;
  written: string[];
}

interface Settling {
  timer: ReturnType<typeof setTimeout>;
  /** Notify now (the delay is over, or idle() is flushing). */
  fire: () => void;
  /** Drop it: the session moved on. */
  cancel: () => void;
}

interface Pending {
  sessionId: string;
  payload: PushPayload;
  audience: PushAudience;
  at: number;
}

/**
 * Web Push: VAPID keys and subscriptions in `<TEACODE_HOME>/push.json` (0600),
 * and notifications for handoffs, questions and failed turns, sent only to
 * people who could see that session's events, and only while nobody is at
 * the machine the session runs on (see attendance.ts).
 */
export class PushService {
  readonly path: string;
  private data: PushFile | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly turns = new Map<string, TurnNotes>();
  /** Handoffs waiting out the settle delay, per session. */
  private readonly settling = new Map<string, Settling>();
  /** Per session: a notification no push service took yet (asleep, offline). */
  private readonly pending = new Map<string, Pending>();
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private sessionTitle: (sessionId: string) => Promise<string | undefined> = async () => undefined;
  private agentInfo: (author: Partial<SectionAuthor> & { label: string }) => NotificationAgent = (a) => ({ name: a.label });

  constructor(private readonly opts: PushServiceOptions) {
    this.path = join(opts.home, "push.json");
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private load(): PushFile {
    if (this.data) return this.data;
    let data: PushFile | null = null;
    if (existsSync(this.path)) {
      try {
        const raw = JSON.parse(readFileSync(this.path, "utf8")) as Partial<PushFile>;
        if (raw.vapid?.publicKey && raw.vapid.privateKey) {
          data = { vapid: raw.vapid, subscriptions: Array.isArray(raw.subscriptions) ? raw.subscriptions : [] };
        }
      } catch {
        // Unreadable: start over with new keys (old subscriptions can't be used with them anyway).
      }
    }
    if (!data) {
      data = { vapid: generateVapidKeys(), subscriptions: [] };
      this.data = data;
      this.save();
    }
    this.data = data;
    return data;
  }

  private save(): void {
    if (this.data) writePrivateFileAtomic(this.path, `${JSON.stringify(this.data, null, 2)}\n`);
  }

  /** The VAPID public key (base64url) browsers subscribe with. */
  publicKey(): string {
    return this.load().vapid.publicKey;
  }

  static holderOf(principal: Principal): PushHolder {
    if (principal.kind === "guest") return { kind: "invite", id: principal.id };
    if (principal.deviceId) return { kind: "device", id: principal.deviceId };
    return { kind: "owner" };
  }

  private static sameHolder(a: PushHolder, b: PushHolder): boolean {
    return a.kind === b.kind && ("id" in a ? a.id : "") === ("id" in b ? b.id : "");
  }

  subscribe(principal: Principal, sub: { endpoint: string; keys: { p256dh: string; auth: string } }): void {
    let url: URL;
    try {
      url = new URL(sub.endpoint);
    } catch {
      throw new Error("That push subscription isn't valid.");
    }
    if (sub.endpoint.length > 2048 || !(this.opts.endpointAllowed ?? defaultEndpointAllowed)(url)) {
      throw new Error("This browser's push service isn't supported.");
    }
    if (!validSubscriptionKeys(sub.keys.p256dh, sub.keys.auth)) {
      throw new Error("That push subscription isn't valid.");
    }
    const holder = PushService.holderOf(principal);
    const data = this.load();
    // The same browser may sign in as someone else later: the newest holder
    // wins, but only that browser (same keys) can move it. An endpoint alone
    // isn't proof: anyone who learned it could take someone else's notifications.
    const existing = data.subscriptions.find((s) => s.endpoint === sub.endpoint);
    if (
      existing &&
      !PushService.sameHolder(existing.holder, holder) &&
      (existing.keys.p256dh !== sub.keys.p256dh || existing.keys.auth !== sub.keys.auth)
    ) {
      throw new Error("That push subscription belongs to someone else.");
    }
    let subs = data.subscriptions.filter((s) => s.endpoint !== sub.endpoint);
    const mine = subs.filter((s) => PushService.sameHolder(s.holder, holder));
    if (mine.length >= MAX_PER_HOLDER) {
      const drop = new Set(mine.slice(0, mine.length - MAX_PER_HOLDER + 1));
      subs = subs.filter((s) => !drop.has(s));
    }
    if (subs.length >= MAX_TOTAL) throw new Error("Too many devices have notifications on. Turn some off first.");
    subs.push({
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      holder,
      createdAt: new Date().toISOString(),
    });
    data.subscriptions = subs;
    this.save();
  }

  /** Remove the caller's own subscription. Someone else's is left alone. */
  unsubscribe(principal: Principal, endpoint: string): boolean {
    const holder = PushService.holderOf(principal);
    const data = this.load();
    const before = data.subscriptions.length;
    data.subscriptions = data.subscriptions.filter(
      (s) => !(s.endpoint === endpoint && PushService.sameHolder(s.holder, holder)),
    );
    if (data.subscriptions.length === before) return false;
    this.save();
    return true;
  }

  /** Subscriptions, for tests and diagnostics. */
  list(): StoredSubscription[] {
    return existsSync(this.path) || this.data ? [...this.load().subscriptions] : [];
  }

  private holderValid(holder: PushHolder): boolean {
    if (holder.kind === "owner") return true;
    if (holder.kind === "device") return Boolean(this.opts.access.getDevice(holder.id));
    const invite = this.opts.access.getInvite(holder.id);
    return Boolean(invite && !this.opts.access.isExpired(invite));
  }

  /** Drop subscriptions whose device or invite is gone or expired. */
  prune(): void {
    if (!this.data && !existsSync(this.path)) return;
    const data = this.load();
    const kept = data.subscriptions.filter((s) => this.holderValid(s.holder));
    if (kept.length === data.subscriptions.length) return;
    data.subscriptions = kept;
    this.save();
  }

  private hasSubscriptions(): boolean {
    return Boolean(this.data || existsSync(this.path)) && this.load().subscriptions.length > 0;
  }

  /** Same visibility as events: guests only for their session, approvals only at drive, questions at chat. */
  private recipients(sessionId: string, audience: PushAudience): StoredSubscription[] {
    this.prune();
    if (!this.data) return [];
    return this.data.subscriptions.filter((s) => {
      if (s.holder.kind !== "invite") return true;
      const invite = this.opts.access.getInvite(s.holder.id);
      if (!invite || invite.sessionId !== sessionId) return false;
      if (audience === "approval") return invite.level === "drive";
      if (audience === "question") return invite.level !== "view";
      return true;
    });
  }

  // ---------------------------------------------------------------------------
  // The gate
  // ---------------------------------------------------------------------------

  /** Minutes of no input before a machine counts as unattended. */
  idleMinutes(): number {
    return this.opts.idleMinutes?.() ?? DEFAULT_IDLE_MINUTES;
  }

  /** This machine's OS reading (null: no probe here). */
  async systemIdle(): Promise<SystemIdle | null> {
    return (await this.opts.idleProbe?.().catch(() => null)) ?? null;
  }

  /** Whether to notify about `sessionId` now. A peer's session asks the peer about its own machine. */
  async decide(sessionId: string): Promise<PushGateDecision> {
    const ref = parseSessionRef(sessionId);
    const clients = this.opts.presence?.() ?? [];
    const idleThresholdMs = this.idleMinutes() * 60_000;
    const now = this.now();
    if (ref?.deviceId) {
      // The session's machine is the peer: it answers for itself.
      const peer = this.opts.peerUnattended ? await this.opts.peerUnattended(ref.deviceId).catch(() => null) : null;
      return decidePush({ system: null, clients, sessionId, idleThresholdMs, now, peer });
    }
    return decidePush({ system: await this.systemIdle(), clients, sessionId, idleThresholdMs, now });
  }

  // ---------------------------------------------------------------------------
  // Sending
  // ---------------------------------------------------------------------------

  /** Send a built notification to everyone allowed to get it, if the gate says so. */
  notify(content: NotificationContent, audience: PushAudience, extra: { provider?: string } = {}): Promise<void> {
    if (!this.hasSubscriptions()) return Promise.resolve();
    const recipients = this.recipients(content.sessionId, audience);
    if (recipients.length === 0) return Promise.resolve();
    return this.track(
      this.decide(content.sessionId).then(async (decision) => {
        this.opts.onDecision?.(content.sessionId, decision);
        if (!decision.push) return;
        const payload: PushPayload = {
          title: content.title,
          body: content.body,
          fileLines: content.fileLines,
          url: `/#session=${encodeURIComponent(content.sessionId)}`,
          tag: content.tag,
          kind: content.kind,
          sessionId: content.sessionId,
          timestamp: this.now(),
          ...(content.actions ? { actions: content.actions } : {}),
          ...(extra.provider ? { provider: extra.provider } : {}),
        };
        await this.send(recipients, payload, audience);
      }),
    );
  }

  private async send(recipients: StoredSubscription[], payload: PushPayload, audience: PushAudience): Promise<void> {
    const results = await Promise.all(recipients.map((s) => this.deliver(s, payload)));
    // Nobody could be reached (asleep, offline): try again later while it still matters.
    if (results.length > 0 && results.every((r) => r === "unreachable")) {
      this.pending.set(payload.sessionId, { sessionId: payload.sessionId, payload, audience, at: this.now() });
    } else {
      this.pending.delete(payload.sessionId);
    }
  }

  /** Retry notifications that couldn't go out, if the session still waits on the user (wake, reconnect). */
  retryPending(): Promise<void> {
    const now = this.now();
    const jobs: Promise<void>[] = [];
    for (const [key, p] of this.pending) {
      if (now - p.at > RETRY_MAX_AGE_MS) {
        this.pending.delete(key);
        continue;
      }
      const recipients = this.recipients(p.sessionId, p.audience);
      if (recipients.length === 0) {
        this.pending.delete(key);
        continue;
      }
      jobs.push(this.send(recipients, p.payload, p.audience));
    }
    return this.track(Promise.all(jobs).then(() => {}));
  }

  /** Session ids with a notification waiting to be retried (tests, diagnostics). */
  pendingSessions(): string[] {
    return [...this.pending.keys()];
  }

  private track(job: Promise<void>): Promise<void> {
    const safe = job.catch(() => {});
    this.inFlight.add(safe);
    void safe.finally(() => this.inFlight.delete(safe));
    return safe;
  }

  private async deliver(sub: StoredSubscription, payload: PushPayload): Promise<"sent" | "gone" | "unreachable"> {
    const data = this.load();
    try {
      const body = encryptPayload(utf8(JSON.stringify(payload)), sub.keys);
      const res = await (this.opts.fetch ?? fetch)(sub.endpoint, {
        method: "POST",
        headers: {
          Authorization: vapidAuthorization(sub.endpoint, data.vapid, this.subject()),
          TTL: "86400",
          Urgency: payload.kind === "question" ? "high" : "normal",
          // Replaces an undelivered notification about the same session at the push service.
          Topic: topicFor(payload.tag),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      await res.body?.cancel().catch(() => {});
      if (res.status === 404 || res.status === 410) {
        data.subscriptions = data.subscriptions.filter((s) => s.endpoint !== sub.endpoint);
        this.save();
        return "gone";
      }
      return res.status >= 500 || res.status === 429 ? "unreachable" : "sent";
    } catch {
      // Unreachable push service: try again later.
      return "unreachable";
    }
  }

  private subject(): string {
    return this.opts.subject ?? process.env.TEACODE_PUSH_SUBJECT ?? "mailto:teacode@users.noreply.github.com";
  }

  /** Wait for notifications already on their way, and handoffs still settling (tests, shutdown). */
  async idle(): Promise<void> {
    for (const s of [...this.settling.values()]) s.fire();
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  /** The user acted in the session: earlier notifications about it no longer matter. */
  private touched(sessionId: string): void {
    this.pending.delete(sessionId);
    this.settling.get(sessionId)?.cancel();
  }

  /**
   * Feed one event: this daemon's own, or a linked device's relayed with its
   * namespaced session id. Handoffs, questions and failures notify; tool calls,
   * progress and subagents' own turns don't.
   */
  observe(event: DaemonEvent): void {
    switch (event.type) {
      case "turn.started": {
        if (event.subagentId) return;
        this.touched(event.sessionId);
        this.turns.set(event.sessionId, { agent: event.agent, model: event.model, written: [] });
        return;
      }
      case "user.message":
      case "ask.answered":
      case "permission.resolved":
        this.touched(event.sessionId);
        return;
      case "session.deleted":
        this.touched(event.sessionId);
        this.turns.delete(event.sessionId);
        return;
      case "section.updated": {
        if (event.section.subagentId) return;
        const notes = this.turns.get(event.sessionId);
        if (!notes) return;
        notes.reply = event.section.content;
        if (event.section.author) notes.author = event.section.author;
        return;
      }
      case "tool.finished": {
        if (event.subagentId) return;
        const t = event.tool;
        const wrote = t.path && (t.diff !== undefined || t.addedLines !== undefined || /write|edit|patch|create/i.test(t.tool));
        if (wrote && t.status === "completed") this.turns.get(event.sessionId)?.written.push(t.path!);
        return;
      }
      case "turn.finished": {
        // The main conversation only, and not when someone pressed stop.
        if (event.subagentId) return;
        const notes = this.turns.get(event.sessionId) ?? { written: [] };
        this.turns.delete(event.sessionId);
        if (event.stopped) return;
        this.settle(event.sessionId, () => this.turnFinished(event.sessionId, notes, event.error));
        return;
      }
      case "ask.created": {
        const q = event.ask.questions[0];
        void this.track(
          this.content(event.sessionId, {
            kind: "question",
            label: event.ask.agent,
            text: q?.question,
            options: q?.options.map((o) => o.label),
          }).then((c) => this.notify(c.content, "question", c.extra)),
        );
        return;
      }
      case "permission.requested": {
        const r = event.request;
        void this.track(
          this.content(event.sessionId, {
            kind: "question",
            text: `Allow ${r.title.replace(/[.?!]+$/, "")}?`,
            options: r.options.map((o) => o.name),
          }).then((c) => this.notify(c.content, "approval", c.extra)),
        );
        return;
      }
      default:
        return;
    }
  }

  /** Run `fn` after the settle delay unless the session moves on first. */
  private settle(sessionId: string, fn: () => Promise<void>): void {
    this.touched(sessionId);
    const ms = this.opts.settleMs ?? DEFAULT_SETTLE_MS;
    let release!: () => void;
    // Tracked, so idle() waits for it (and flushes it).
    void this.track(new Promise<void>((resolve) => (release = resolve)));
    const entry: Settling = {
      timer: setTimeout(() => entry.fire(), ms),
      fire: () => {
        if (this.settling.get(sessionId) !== entry) return;
        this.settling.delete(sessionId);
        clearTimeout(entry.timer);
        void fn().finally(release);
      },
      cancel: () => {
        if (this.settling.get(sessionId) !== entry) return;
        this.settling.delete(sessionId);
        clearTimeout(entry.timer);
        release();
      },
    };
    this.settling.set(sessionId, entry);
  }

  private async turnFinished(sessionId: string, notes: TurnNotes, error: string | undefined): Promise<void> {
    const reply = notes.reply ?? "";
    const files = error ? [] : [...notes.written, ...replyFiles(reply)];
    const c = await this.content(sessionId, {
      kind: error ? "failure" : "handoff",
      author: notes.author,
      label: notes.author?.label ?? notes.agent,
      model: notes.author?.model ?? notes.model,
      text: error ?? reply,
      files,
    });
    await this.notify(c.content, "everyone", c.extra);
  }

  private async content(
    sessionId: string,
    what: {
      kind: NotificationInput["kind"];
      author?: SectionAuthor;
      label?: string;
      model?: string;
      text?: string;
      options?: string[];
      files?: string[];
    },
  ): Promise<{ content: NotificationContent; extra: { provider?: string } }> {
    const sessionTitle = await this.sessionTitle(sessionId).catch(() => undefined);
    const label = what.author?.label ?? what.label;
    const agent = label
      ? this.agentInfo({ ...(what.author ?? {}), ...(what.model ? { model: what.model } : {}), label })
      : undefined;
    const content = buildNotification({
      kind: what.kind,
      sessionId,
      sessionTitle,
      agent,
      text: what.text,
      options: what.options,
      files: what.files,
    });
    return { content, extra: what.author?.provider ? { provider: what.author.provider } : {} };
  }

  /**
   * Notify on the engine's handoffs, questions, approval prompts and failed
   * turns. Relayed peer events come in through `observe` (see rpc-server).
   */
  attach(
    engine: SessionEngine,
    describe: {
      sessionTitle?: (sessionId: string) => Promise<string | undefined>;
      agentInfo?: (author: Partial<SectionAuthor> & { label: string }) => NotificationAgent;
    } = {},
  ): () => void {
    this.sessionTitle =
      describe.sessionTitle ?? (async (sessionId) => (await engine.store.loadMeta(sessionId).catch(() => null))?.title);
    if (describe.agentInfo) this.agentInfo = describe.agentInfo;
    // Prose lab runs notify nobody.
    const offEvents = engine.onEvent((event: DaemonEvent) => {
      if ("sessionId" in event && engine.isLabSession(event.sessionId)) return;
      this.observe(event);
    });
    this.retryTimer = setInterval(() => void this.retryPending(), RETRY_INTERVAL_MS);
    (this.retryTimer as { unref?: () => void }).unref?.();
    return () => {
      offEvents();
      if (this.retryTimer) clearInterval(this.retryTimer);
      this.retryTimer = null;
      for (const s of [...this.settling.values()]) s.cancel();
    };
  }
}

/** RFC 8030 Topic: at most 32 base64url characters. */
function topicFor(tag: string): string {
  const hash = new Bun.CryptoHasher("sha256").update(tag).digest("base64url");
  return hash.slice(0, 32);
}
