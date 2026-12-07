import type { RemoteStatus, TailscaleStatus } from "@teacode/protocol";
import { RemoteStore, type RemoteRecord } from "./remote-store.ts";
import {
  findTailscaleCli,
  ourHandler,
  portInUse,
  TailscaleCli,
  type TailscaleInfo,
} from "./tailscale.ts";

/** Serve avoids the Funnel ports so a session can still be shared alongside it. */
export const SERVE_PORTS = [443, 4443, 5443, 6443, 7443, 9443];
/** Funnel: 8443, else 10000, else 443 if nothing else uses it. */
const FUNNEL_PORTS = [8443, 10000, 443];

const NOT_INSTALLED = "Install Tailscale to use teacode from your other devices.";

/** How often a handler Tailscale wouldn't remove is tried again. */
const DEFAULT_RETRY_MS = 30_000;

/** A public name the daemon must accept while it is served or shared. */
export interface PublicHost {
  /** e.g. cayd-pc.tail1234.ts.net */
  host: string;
  /** e.g. https://cayd-pc.tail1234.ts.net or https://cayd-pc.tail1234.ts.net:8443 */
  origin: string;
}

/** The two loopback listeners Tailscale proxies to. */
export type ListenerKind = "serve" | "share";

/** Who a listener lets in: the public name, and for "share" the one shared session. */
export interface ListenerGrant {
  host: PublicHost;
  sessionId?: string;
}

/** What the remote manager needs from the daemon. */
export interface RemoteHooks {
  sessionExists(sessionId: string): Promise<boolean>;
  /**
   * Bind (or re-grant) the loopback listener Tailscale will proxy to, and
   * return its URL. `grant` null: bound but refusing everything. `port` 0:
   * any free port. Throws if the port can't be bound.
   */
  openListener(kind: ListenerKind, grant: ListenerGrant | null, port?: number): string;
  /** Drop every connection made through it and refuse everything from now on; keep the port bound. */
  sealListener(kind: ListenerKind): void;
  /** Free the port (only once Tailscale no longer points at it). */
  releaseListener(kind: ListenerKind): void;
  emitStatus(status: RemoteStatus): void;
}

export interface RemoteManagerOptions {
  /**
   * The `tailscale` CLI as an argv prefix. Undefined: discover it (PATH, then the
   * usual install location). Null: behave as if Tailscale isn't installed.
   */
  tailscale?: string[] | null;
  /** How often to retry removing a handler Tailscale refused to remove. Default 30 s. */
  retryMs?: number;
  /** The daemon's own port: never held as a listener (old records proxied straight to it). */
  daemonPort?: () => number | undefined;
}

/** One handler teacode configured in Tailscale (or is still trying to remove). */
interface Slot {
  record: RemoteRecord;
  /** The public origin, e.g. https://box.tail1234.ts.net:8443 */
  url: string;
  sessionId?: string;
  /**
   * Access is cut and the listener refuses everything, but the handler is
   * still configured in Tailscale (removal failed, or is under way). The
   * slot stays (and status says active) until Tailscale lets go of it.
   */
  stopping: boolean;
}

/**
 * /ts-serve and /ts-share. Every change to the node's Tailscale config is
 * recorded in remote.json first, and only handlers that still match a record
 * are ever removed. A record (and the loopback port it points at) is kept
 * until Tailscale has really let go of it.
 */
export class RemoteManager {
  private readonly store: RemoteStore;
  private readonly slots: { serve?: Slot; share?: Slot } = {};
  private queue: Promise<unknown> = Promise.resolve();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    home: string,
    private readonly hooks: RemoteHooks,
    private readonly opts: RemoteManagerOptions = {},
  ) {
    this.store = new RemoteStore(home);
  }

  /** The tailnet URL while serving. */
  get serveUrl(): string | undefined {
    const s = this.slots.serve;
    return s && !s.stopping ? s.url : undefined;
  }

  get sharedSessionId(): string | undefined {
    const s = this.slots.share;
    return s && !s.stopping ? s.sessionId : undefined;
  }

  private cli(): TailscaleCli | null {
    const argv = this.opts.tailscale === undefined ? findTailscaleCli() : this.opts.tailscale;
    return argv ? new TailscaleCli(argv) : null;
  }

  /** One change at a time. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private async tailscaleInfo(cli: TailscaleCli | null): Promise<TailscaleInfo> {
    if (!cli) return { installed: false, running: false, problem: NOT_INSTALLED, funnelPorts: [] };
    try {
      return await cli.status();
    } catch {
      return { installed: false, running: false, problem: NOT_INSTALLED, funnelPorts: [] };
    }
  }

  /**
   * A slot that is still configured in Tailscale is reported active (with its
   * URL), even while stopping: the address is still out there.
   */
  private snapshot(tailscale: TailscaleStatus): RemoteStatus {
    const { funnelPorts: _ports, ...ts } = tailscale as TailscaleInfo;
    const serve = this.slots.serve;
    const share = this.slots.share;
    return {
      tailscale: ts,
      serve: serve ? { active: true, url: serve.url } : { active: false },
      share: share ? { active: true, sessionId: share.sessionId, url: share.url } : { active: false },
    };
  }

  async status(): Promise<RemoteStatus> {
    return this.snapshot(await this.tailscaleInfo(this.cli()));
  }

  private async changed(): Promise<RemoteStatus> {
    const status = await this.status();
    this.hooks.emitStatus(status);
    return status;
  }

  /** Run a change; report the new status even if Tailscale complained, then rethrow. */
  private async afterChange(change: () => Promise<void>): Promise<RemoteStatus> {
    let failure: unknown;
    try {
      await change();
    } catch (err) {
      failure = err;
    }
    const status = await this.changed();
    if (failure) throw failure;
    return status;
  }

  /** Tailscale ready for HTTPS, or a user-facing error. */
  private async ready(): Promise<{ cli: TailscaleCli; info: TailscaleInfo & { dnsName: string } }> {
    const cli = this.cli();
    if (!cli) throw new Error(NOT_INSTALLED);
    const info = await this.tailscaleInfo(cli);
    if (info.problem) throw new Error(info.problem);
    if (!info.dnsName) throw new Error("Turn on MagicDNS in the Tailscale admin console.");
    return { cli, info: info as TailscaleInfo & { dnsName: string } };
  }

  // ---------------------------------------------------------------------------
  // /ts-serve
  // ---------------------------------------------------------------------------

  serveStart(): Promise<RemoteStatus> {
    return this.serial(async () => {
      if (this.slots.serve && !this.slots.serve.stopping) return this.status();
      // A handler Tailscale wouldn't remove last time has to go first.
      await this.remove("serve");
      const { cli, info } = await this.ready();
      const config = await cli.serveConfig();
      const port = SERVE_PORTS.find((p) => !portInUse(config, p));
      if (port === undefined) {
        throw new Error("Every HTTPS port teacode can use is taken by other Tailscale Serve settings.");
      }
      const host = publicHost(info.dnsName, port);
      await this.configure(cli, "serve", { host }, {
        kind: "serve",
        dnsName: info.dnsName,
        httpsPort: port,
      });
      return this.changed();
    });
  }

  serveStop(): Promise<RemoteStatus> {
    return this.serial(() => this.afterChange(() => this.remove("serve")));
  }

  // ---------------------------------------------------------------------------
  // /ts-share
  // ---------------------------------------------------------------------------

  shareStart(sessionId: string): Promise<RemoteStatus> {
    return this.serial(async () => {
      const current = this.slots.share;
      if (current && !current.stopping && current.sessionId === sessionId) return this.status();
      if (!(await this.hooks.sessionExists(sessionId))) throw new Error(`Session ${sessionId} not found`);
      const { cli, info } = await this.ready();
      if (!info.funnelAllowed) {
        throw new Error("Allow Funnel for this computer in the Tailscale admin console to share sessions.");
      }
      // Another session (or a share Tailscale wouldn't remove) has to go first.
      await this.remove("share");
      const config = await cli.serveConfig();
      const servePort = this.slots.serve?.record.httpsPort;
      const port = FUNNEL_PORTS.find(
        (p) => info.funnelPorts.includes(p) && !portInUse(config, p) && p !== servePort,
      );
      if (port === undefined) {
        throw new Error("Every port Tailscale Funnel can use is taken by other Tailscale settings.");
      }
      const host = publicHost(info.dnsName, port);
      await this.configure(cli, "share", { host, sessionId }, {
        kind: "funnel",
        dnsName: info.dnsName,
        httpsPort: port,
        sessionId,
      });
      return this.changed();
    });
  }

  shareStop(): Promise<RemoteStatus> {
    return this.serial(() => this.afterChange(() => this.remove("share")));
  }

  /** A deleted session can't stay shared. */
  async onSessionDeleted(sessionId: string): Promise<void> {
    if (this.slots.share?.sessionId !== sessionId) return;
    await this.shareStop().catch(() => {});
  }

  /**
   * Open the listener, record what we're about to configure, then tell
   * Tailscale. If Tailscale fails, undo; if even that fails, the record and
   * the (sealed) listener stay until a retry succeeds.
   */
  private async configure(
    cli: TailscaleCli,
    slot: ListenerKind,
    grant: ListenerGrant,
    partial: Omit<RemoteRecord, "target" | "createdAt">,
  ): Promise<void> {
    const target = this.hooks.openListener(slot, grant);
    const record: RemoteRecord = { ...partial, target, createdAt: new Date().toISOString() };
    // Record first: if we die halfway, the next start still cleans up.
    this.store.set(slot, record);
    this.slots[slot] = { record, url: grant.host.origin, sessionId: grant.sessionId, stopping: false };
    try {
      if (record.kind === "serve") await cli.serve(record.httpsPort, target);
      else await cli.funnel(record.httpsPort, target);
    } catch (err) {
      await this.remove(slot).catch(() => {});
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Removal
  // ---------------------------------------------------------------------------

  /**
   * Cut access, then remove the handler from Tailscale. Only when Tailscale
   * has let go are the record and the listener's port released; otherwise the
   * slot stays (reported active), the listener keeps refusing everything, and
   * a retry is scheduled. Throws what went wrong.
   */
  private async remove(slot: ListenerKind): Promise<void> {
    const s = this.slots[slot];
    if (!s) return;
    s.stopping = true;
    this.hooks.sealListener(slot);
    try {
      await this.removeRecorded(this.cli(), slot, s.record);
    } catch (err) {
      this.scheduleRetry();
      throw err;
    }
    if (this.slots[slot] === s) delete this.slots[slot];
    this.hooks.releaseListener(slot);
  }

  /**
   * Remove one handler we recorded, but only if the node still has what we
   * configured there; then forget the record. Throws (keeping the record) if
   * Tailscale can't be asked, refuses, or has other handlers on that port.
   */
  private async removeRecorded(cli: TailscaleCli | null, slot: ListenerKind, record: RemoteRecord): Promise<void> {
    if (!cli) {
      // Tailscale is gone, and its config with it.
      this.store.set(slot, undefined);
      return;
    }
    const config = await cli.serveConfig();
    const state = ourHandler(config, record.dnsName, record.httpsPort, record.target);
    if (state === "shared") {
      throw new Error(
        `Other Tailscale Serve settings were added on port ${record.httpsPort}, so teacode won't turn it off. ` +
          `Remove teacode's part with \`tailscale ${record.kind} --https=${record.httpsPort} --set-path=/ off\`, then try again.`,
      );
    }
    if (state === "alone") await cli.off(record.kind, record.httpsPort);
    this.store.set(slot, undefined);
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.closed) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.retryStopping();
    }, this.opts.retryMs ?? DEFAULT_RETRY_MS);
    (this.retryTimer as { unref?: () => void }).unref?.();
  }

  /** Try again to remove whatever Tailscale wouldn't let go of. */
  private retryStopping(): Promise<void> {
    return this.serial(async () => {
      if (this.closed) return;
      let removed = false;
      for (const slot of ["serve", "share"] as const) {
        if (!this.slots[slot]?.stopping) continue;
        try {
          await this.remove(slot);
          removed = true;
        } catch {
          // Scheduled again by remove().
        }
      }
      if (removed) await this.changed().catch(() => {});
    });
  }

  /**
   * At startup: undo whatever a previous daemon left configured. While that
   * is pending, hold the loopback port it points at (refusing everything) so
   * nothing else on this machine can take it and receive Tailscale's traffic.
   */
  cleanupStale(): Promise<void> {
    return this.serial(async () => {
      const recorded = this.store.read();
      let stuck = false;
      for (const slot of ["serve", "share"] as const) {
        const record = recorded[slot];
        if (!record || this.slots[slot]) continue;
        this.slots[slot] = {
          record,
          url: publicHost(record.dnsName, record.httpsPort).origin,
          sessionId: record.sessionId,
          stopping: true,
        };
        this.hold(slot, record.target);
        try {
          await this.remove(slot);
        } catch {
          stuck = true;
        }
      }
      if (stuck) await this.changed().catch(() => {});
    });
  }

  private hold(slot: ListenerKind, target: string): void {
    let port: number;
    try {
      const url = new URL(target);
      if (url.hostname !== "127.0.0.1") return;
      port = Number(url.port);
    } catch {
      return;
    }
    if (!Number.isInteger(port) || port <= 0 || port === this.opts.daemonPort?.()) return;
    try {
      this.hooks.openListener(slot, null, port);
    } catch {
      // Taken already: nothing we can do but remove the handler.
    }
  }

  /** On daemon shutdown: stop serving and sharing. What Tailscale refuses stays recorded for next start. */
  shutdown(): Promise<void> {
    return this.serial(async () => {
      this.closed = true;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      await this.remove("share").catch(() => {});
      await this.remove("serve").catch(() => {});
    });
  }
}

export function publicHost(dnsName: string, port: number): PublicHost {
  const origin = port === 443 ? `https://${dnsName}` : `https://${dnsName}:${port}`;
  return { host: dnsName.toLowerCase(), origin: origin.toLowerCase() };
}
