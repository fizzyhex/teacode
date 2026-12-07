import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DaemonEvent, Principal } from "@teacode/protocol";
import type { AccessStore } from "../auth/access-store.ts";
import { writePrivateFileAtomic } from "../auth/tokens.ts";
import type { SessionEngine } from "../engine/session-engine.ts";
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

/** What a notification is about. */
export type PushKind = "approval" | "question" | "finished" | "scheduled";

/** The decrypted payload the PWA's service worker receives. */
export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
}

const BODY: Record<PushKind, string> = {
  approval: "Needs your approval",
  question: "Has a question for you",
  finished: "Finished",
  scheduled: "Scheduled message sent",
};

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

export interface PushServiceOptions {
  /** TEACODE_HOME: push.json lives here. */
  home: string;
  access: AccessStore;
  /** Which endpoints may be used (tests allow a local fake push service). */
  endpointAllowed?: (url: URL) => boolean;
  /** VAPID `sub` claim. Default TEACODE_PUSH_SUBJECT or a teacode mailto. */
  subject?: string;
  fetch?: typeof fetch;
}

/**
 * Web Push: VAPID keys and subscriptions in `<TEACODE_HOME>/push.json` (0600),
 * and notifications for approvals, finished turns and scheduled messages,
 * sent only to people who could see that session's events.
 */
export class PushService {
  readonly path: string;
  private data: PushFile | null = null;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(private readonly opts: PushServiceOptions) {
    this.path = join(opts.home, "push.json");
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

  /** Same visibility as events: guests only for their session, approvals only at drive, questions at chat. */
  private recipients(sessionId: string, kind: PushKind): StoredSubscription[] {
    this.prune();
    if (!this.data) return [];
    return this.data.subscriptions.filter((s) => {
      if (s.holder.kind !== "invite") return true;
      const invite = this.opts.access.getInvite(s.holder.id);
      if (!invite || invite.sessionId !== sessionId) return false;
      if (kind === "approval") return invite.level === "drive";
      if (kind === "question") return invite.level !== "view";
      return true;
    });
  }

  /** Send one notification about `sessionId` to everyone allowed to get it. */
  notify(sessionId: string, kind: PushKind, sessionTitle: string): Promise<void> {
    if (!this.data && !existsSync(this.path)) return Promise.resolve();
    const recipients = this.recipients(sessionId, kind);
    if (recipients.length === 0) return Promise.resolve();
    const payload: PushPayload = {
      title: sessionTitle || "teacode",
      body: BODY[kind],
      url: `/#session=${sessionId}`,
      tag: `${kind}:${sessionId}`,
    };
    return this.track(Promise.all(recipients.map((s) => this.deliver(s, payload, kind))).then(() => {}));
  }

  private track(job: Promise<void>): Promise<void> {
    const safe = job.catch(() => {});
    this.inFlight.add(safe);
    void safe.finally(() => this.inFlight.delete(safe));
    return safe;
  }

  private async deliver(sub: StoredSubscription, payload: PushPayload, kind: PushKind): Promise<void> {
    const data = this.load();
    try {
      const body = encryptPayload(utf8(JSON.stringify(payload)), sub.keys);
      const res = await (this.opts.fetch ?? fetch)(sub.endpoint, {
        method: "POST",
        headers: {
          Authorization: vapidAuthorization(sub.endpoint, data.vapid, this.subject()),
          TTL: "86400",
          Urgency: kind === "approval" || kind === "question" ? "high" : "normal",
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 404 || res.status === 410) {
        data.subscriptions = data.subscriptions.filter((s) => s.endpoint !== sub.endpoint);
        this.save();
      }
      await res.body?.cancel().catch(() => {});
    } catch {
      // Unreachable push service: try again next time.
    }
  }

  private subject(): string {
    return this.opts.subject ?? process.env.TEACODE_PUSH_SUBJECT ?? "mailto:teacode@users.noreply.github.com";
  }

  /** Wait for notifications already on their way (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  /** Notify on the engine's approval prompts, finished turns and fired scheduled messages. */
  attach(engine: SessionEngine): () => void {
    const title = async (sessionId: string) =>
      (await engine.store.loadMeta(sessionId).catch(() => null))?.title ?? "teacode";
    const send = (sessionId: string, kind: PushKind) => {
      void this.track(title(sessionId).then((t) => this.notify(sessionId, kind, t)));
    };
    const offEvents = engine.onEvent((event: DaemonEvent) => {
      if (event.type === "permission.requested") send(event.sessionId, "approval");
      else if (event.type === "ask.created") send(event.sessionId, "question");
      // The main conversation only, and not when someone pressed stop.
      else if (event.type === "turn.finished" && !event.subagentId && !event.stopped) send(event.sessionId, "finished");
    });
    const offScheduled = engine.onScheduleFired((event) => send(event.sessionId, "scheduled"));
    return () => {
      offEvents();
      offScheduled();
    };
  }
}
