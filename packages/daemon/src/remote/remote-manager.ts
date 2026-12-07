import type { RemoteStatus, TailscaleStatus } from "@teacode/protocol";
import { RemoteStore, type RemoteRecord } from "./remote-store.ts";
import {
  findTailscaleCli,
  portInUse,
  portServesTarget,
  TailscaleCli,
  type TailscaleInfo,
} from "./tailscale.ts";

/** Serve avoids the Funnel ports so a session can still be shared alongside it. */
const SERVE_PORTS = [443, 4443, 5443, 6443, 7443, 9443];
/** Funnel: 8443, else 10000, else 443 if nothing else uses it. */
const FUNNEL_PORTS = [8443, 10000, 443];

const NOT_INSTALLED = "Install Tailscale to use teacode from your other devices.";

/** A public name the daemon must accept while it is served or shared. */
export interface PublicHost {
  /** e.g. cayd-pc.tail1234.ts.net */
  host: string;
  /** e.g. https://cayd-pc.tail1234.ts.net or https://cayd-pc.tail1234.ts.net:8443 */
  origin: string;
}

/** What the remote manager needs from the daemon. */
export interface RemoteHooks {
  /** Where `tailscale serve` should proxy: the daemon, e.g. http://127.0.0.1:4789. */
  daemonTarget(): string;
  sessionExists(sessionId: string): Promise<boolean>;
  /** Accept (or stop accepting, and drop connections made through) the served name. */
  setServeHost(host: PublicHost | null): void;
  /** Start the guest-only gateway for one session. Returns its loopback URL for Funnel. */
  openShareGateway(sessionId: string, host: PublicHost): string;
  closeShareGateway(): void;
  emitStatus(status: RemoteStatus): void;
}

export interface RemoteManagerOptions {
  /**
   * The `tailscale` CLI as an argv prefix. Undefined: discover it (PATH, then the
   * usual install location). Null: behave as if Tailscale isn't installed.
   */
  tailscale?: string[] | null;
}

interface Active {
  url: string;
  record: RemoteRecord;
}

/**
 * /ts-serve and /ts-share. Every change to the node's Tailscale config is
 * recorded in remote.json first, and only handlers that still match a record
 * are ever removed.
 */
export class RemoteManager {
  private readonly store: RemoteStore;
  private serving: Active | null = null;
  private sharing: (Active & { sessionId: string }) | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    home: string,
    private readonly hooks: RemoteHooks,
    private readonly opts: RemoteManagerOptions = {},
  ) {
    this.store = new RemoteStore(home);
  }

  /** The tailnet URL while serving. */
  get serveUrl(): string | undefined {
    return this.serving?.url;
  }

  get sharedSessionId(): string | undefined {
    return this.sharing?.sessionId;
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

  private snapshot(tailscale: TailscaleStatus): RemoteStatus {
    const { funnelPorts: _ports, ...ts } = tailscale as TailscaleInfo;
    return {
      tailscale: ts,
      serve: { active: Boolean(this.serving), url: this.serving?.url },
      share: { active: Boolean(this.sharing), sessionId: this.sharing?.sessionId, url: this.sharing?.url },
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
      if (this.serving) return this.status();
      const { cli, info } = await this.ready();
      const config = await cli.serveConfig();
      const port = SERVE_PORTS.find((p) => !portInUse(config, p));
      if (port === undefined) {
        throw new Error("Every HTTPS port teacode can use is taken by other Tailscale Serve settings.");
      }
      const record: RemoteRecord = {
        kind: "serve",
        dnsName: info.dnsName,
        httpsPort: port,
        target: this.hooks.daemonTarget(),
        createdAt: new Date().toISOString(),
      };
      // Record first: if we die halfway, the next start still cleans up.
      this.store.set("serve", record);
      try {
        await cli.serve(port, record.target);
      } catch (err) {
        await this.removeRecorded(cli, "serve", record).catch(() => {});
        throw err;
      }
      const host = publicHost(info.dnsName, port);
      this.serving = { url: host.origin, record };
      this.hooks.setServeHost(host);
      return this.changed();
    });
  }

  serveStop(): Promise<RemoteStatus> {
    return this.serial(async () => {
      return this.afterChange(() => this.stopServing());
    });
  }

  private async stopServing(): Promise<void> {
    const active = this.serving;
    if (!active) return;
    this.serving = null;
    // Cut access first; the Tailscale side follows.
    this.hooks.setServeHost(null);
    await this.removeRecorded(this.cli(), "serve", active.record);
  }

  // ---------------------------------------------------------------------------
  // /ts-share
  // ---------------------------------------------------------------------------

  shareStart(sessionId: string): Promise<RemoteStatus> {
    return this.serial(async () => {
      if (this.sharing?.sessionId === sessionId) return this.status();
      if (!(await this.hooks.sessionExists(sessionId))) throw new Error(`Session ${sessionId} not found`);
      const { cli, info } = await this.ready();
      if (!info.funnelAllowed) {
        throw new Error("Allow Funnel for this computer in the Tailscale admin console to share sessions.");
      }
      await this.stopSharing();
      const config = await cli.serveConfig();
      const port = FUNNEL_PORTS.find(
        (p) => info.funnelPorts.includes(p) && !portInUse(config, p) && p !== this.serving?.record.httpsPort,
      );
      if (port === undefined) {
        throw new Error("Every port Tailscale Funnel can use is taken by other Tailscale settings.");
      }
      const host = publicHost(info.dnsName, port);
      const target = this.hooks.openShareGateway(sessionId, host);
      const record: RemoteRecord = {
        kind: "funnel",
        dnsName: info.dnsName,
        httpsPort: port,
        target,
        sessionId,
        createdAt: new Date().toISOString(),
      };
      this.store.set("share", record);
      try {
        await cli.funnel(port, target);
      } catch (err) {
        this.hooks.closeShareGateway();
        await this.removeRecorded(cli, "share", record).catch(() => {});
        throw err;
      }
      this.sharing = { url: host.origin, record, sessionId };
      return this.changed();
    });
  }

  shareStop(): Promise<RemoteStatus> {
    return this.serial(async () => {
      return this.afterChange(() => this.stopSharing());
    });
  }

  private async stopSharing(): Promise<void> {
    const active = this.sharing;
    if (!active) return;
    this.sharing = null;
    this.hooks.closeShareGateway();
    await this.removeRecorded(this.cli(), "share", active.record);
  }

  /** A deleted session can't stay shared. */
  async onSessionDeleted(sessionId: string): Promise<void> {
    if (this.sharing?.sessionId !== sessionId) return;
    await this.shareStop().catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------------------

  /**
   * Remove one handler we recorded, but only if the node still has exactly
   * what we configured there; then forget the record. If Tailscale can't be
   * asked right now, keep the record so a later start tries again.
   */
  private async removeRecorded(cli: TailscaleCli | null, slot: "serve" | "share", record: RemoteRecord): Promise<void> {
    if (!cli) {
      // Tailscale is gone, and its config with it.
      this.store.set(slot, undefined);
      return;
    }
    const config = await cli.serveConfig();
    if (portServesTarget(config, record.dnsName, record.httpsPort, record.target)) {
      await cli.off(record.kind, record.httpsPort);
    }
    this.store.set(slot, undefined);
  }

  /** At startup: undo whatever a previous daemon left configured. */
  cleanupStale(): Promise<void> {
    return this.serial(async () => {
      const recorded = this.store.read();
      const cli = this.cli();
      for (const slot of ["serve", "share"] as const) {
        const record = recorded[slot];
        if (!record) continue;
        if (slot === "serve" && this.serving) continue;
        if (slot === "share" && this.sharing) continue;
        await this.removeRecorded(cli, slot, record).catch(() => {});
      }
    });
  }

  /** On daemon shutdown: stop serving and sharing. */
  shutdown(): Promise<void> {
    return this.serial(async () => {
      await this.stopSharing().catch(() => {});
      await this.stopServing().catch(() => {});
    });
  }
}

export function publicHost(dnsName: string, port: number): PublicHost {
  const origin = port === 443 ? `https://${dnsName}` : `https://${dnsName}:${port}`;
  return { host: dnsName.toLowerCase(), origin: origin.toLowerCase() };
}
