/**
 * An outbound JSON-RPC WebSocket connection from this daemon to a linked
 * peer daemon: signs in with the owner-device token the peer minted for us
 * (ClientKind "daemon"), reconnects with backoff, measures the round trip,
 * and offers typed calls and the peer's event stream.
 */
import {
  PROTOCOL_VERSION,
  RpcErrorCodes,
  type AuthHelloResult,
  type DaemonEvent,
  type DaemonIdentity,
  type PeerLinkResult,
  type RpcMethodName,
} from "@teacode/protocol";

/** Where to open the WebSocket for a peer's HTTPS base URL, and any extra headers. */
export interface PeerTarget {
  wsUrl: string;
  headers?: Record<string, string>;
}

/**
 * Maps a peer's HTTPS base URL (e.g. "https://coi-sim.tail1234.ts.net") to the
 * WebSocket to open. Tests point it at a loopback `serve` listener and add the
 * Host and Tailscale-User-Login headers tailscaled would set.
 */
export type PeerConnector = (url: string) => PeerTarget;

export const defaultConnector: PeerConnector = (url) => ({
  wsUrl: `${url.replace(/\/+$/, "").replace(/^http/i, "ws")}/ws`,
});

export class PeerRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** WebSocket close codes the daemon uses when access ends (see rpc-server CloseCodes). */
const CLOSE_UNAUTHENTICATED = 4401;
const CLOSE_REVOKED = 4403;

function openSocket(target: PeerTarget): WebSocket {
  // Bun's WebSocket takes headers as a second-argument option.
  return target.headers
    ? new WebSocket(target.wsUrl, { headers: target.headers } as unknown as string[])
    : new WebSocket(target.wsUrl);
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** A tiny JSON-RPC client over one WebSocket. */
class RpcSocket {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  onEvent: ((ev: DaemonEvent) => void) | null = null;
  onClose: ((code: number, reason: string) => void) | null = null;

  private constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (msg) => {
      let parsed: { id?: number; method?: string; params?: DaemonEvent; result?: unknown; error?: { code: number; message: string } };
      try {
        parsed = JSON.parse(String(msg.data));
      } catch {
        return;
      }
      if (parsed.method === "event" && parsed.params) {
        this.onEvent?.(parsed.params);
        return;
      }
      if (typeof parsed.id !== "number") return;
      const waiter = this.pending.get(parsed.id);
      if (!waiter) return;
      this.pending.delete(parsed.id);
      clearTimeout(waiter.timer);
      if (parsed.error) waiter.reject(new PeerRpcError(parsed.error.code, parsed.error.message));
      else waiter.resolve(parsed.result);
    });
    ws.addEventListener("close", (ev) => {
      for (const w of this.pending.values()) {
        clearTimeout(w.timer);
        w.reject(new Error("The linked device closed the connection."));
      }
      this.pending.clear();
      this.onClose?.(ev.code, ev.reason);
    });
  }

  static open(target: PeerTarget, timeoutMs: number): Promise<RpcSocket> {
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = openSocket(target);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("The linked device didn't answer in time."));
      }, timeoutMs);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve(new RpcSocket(ws));
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("Couldn't reach the device. Is teacode running there and available to your devices?"));
        },
        { once: true },
      );
    });
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  call<T>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    if (!this.isOpen) return Promise.reject(new Error("The linked device isn't connected."));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The linked device didn't answer ${method} in time.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // Already closed.
    }
  }
}

/**
 * The peer-side link handshake: a one-shot connection to the peer's tailnet
 * URL that calls `auth.peerLink` before any auth.hello.
 */
export async function peerHandshake(
  url: string,
  params: Record<string, unknown>,
  connector: PeerConnector = defaultConnector,
  timeoutMs = 15_000,
): Promise<PeerLinkResult> {
  const sock = await RpcSocket.open(connector(url), timeoutMs);
  try {
    return await sock.call<PeerLinkResult>("auth.peerLink", params, timeoutMs);
  } finally {
    sock.close();
  }
}

export type PeerLinkStatus = "connecting" | "open" | "closed" | "unauthorized";

export interface PeerLinkOptions {
  /** The peer's HTTPS base URL. */
  url: string;
  /** Owner-device token the peer minted for this daemon. */
  token: string;
  /** How this daemon introduces itself (device name). */
  clientName: string;
  connector?: PeerConnector;
  /** Round-trip check interval. Default 30 s. */
  pingMs?: number;
  /** Reconnect backoff. Default 1 s doubling to 30 s. */
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** Default per-call timeout. Default 30 s. */
  callTimeoutMs?: number;
  connectTimeoutMs?: number;
}

/** A long-lived, self-healing link to one peer daemon. */
export class PeerLink {
  status: PeerLinkStatus = "closed";
  identity: DaemonIdentity | null = null;
  rttMs: number | undefined;
  lastSeen: string | undefined;
  /** Why the last attempt failed, for display. */
  lastError: string | undefined;
  private sock: RpcSocket | null = null;
  private stopped = true;
  private backoff: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly eventListeners = new Set<(ev: DaemonEvent) => void>();
  private readonly statusListeners = new Set<(status: PeerLinkStatus) => void>();

  constructor(private readonly opts: PeerLinkOptions) {
    this.backoff = opts.minBackoffMs ?? 1_000;
  }

  get url(): string {
    return this.opts.url;
  }

  get isOpen(): boolean {
    return this.status === "open" && Boolean(this.sock?.isOpen);
  }

  onEvent(listener: (ev: DaemonEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onStatus(listener: (status: PeerLinkStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  private setStatus(status: PeerLinkStatus): void {
    if (this.status === status) return;
    this.status = status;
    for (const l of this.statusListeners) {
      try {
        l(status);
      } catch {
        // A listener bug must not break the link.
      }
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopPing();
    const sock = this.sock;
    this.sock = null;
    sock?.close();
    this.setStatus("closed");
  }

  /** Resolves true once the link is open (false after `timeoutMs`, or if it can't sign in). */
  waitOpen(timeoutMs = 10_000): Promise<boolean> {
    if (this.isOpen) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve(false);
      }, timeoutMs);
      const off = this.onStatus((s) => {
        if (s !== "open" && s !== "unauthorized") return;
        clearTimeout(timer);
        off();
        resolve(s === "open");
      });
    });
  }

  /**
   * An HTTP request to the peer's daemon (e.g. `/files/<id>/<ref>`), signed in
   * with the same token as the link, at the address the link's WebSocket uses.
   */
  fetchHttp(path: string, init: { method?: string; signal?: AbortSignal } = {}): Promise<Response> {
    if (!this.isOpen) {
      return Promise.reject(new Error(`${this.identity?.deviceName ?? "The linked device"} is offline.`));
    }
    const target = (this.opts.connector ?? defaultConnector)(this.opts.url);
    const base = target.wsUrl.replace(/^ws/i, "http").replace(/\/ws$/, "");
    return fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: { ...target.headers, Authorization: `Bearer ${this.opts.token}` },
      signal: init.signal ?? AbortSignal.timeout(this.opts.callTimeoutMs ?? 30_000),
      redirect: "manual",
    });
  }

  call<T = unknown>(method: RpcMethodName, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const sock = this.sock;
    if (!sock || this.status !== "open") {
      return Promise.reject(new Error(`${this.identity?.deviceName ?? "The linked device"} is offline.`));
    }
    return sock.call<T>(method, params, timeoutMs ?? this.opts.callTimeoutMs ?? 30_000);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.setStatus("connecting");
    let sock: RpcSocket;
    try {
      sock = await RpcSocket.open((this.opts.connector ?? defaultConnector)(this.opts.url), this.opts.connectTimeoutMs ?? 10_000);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) {
      sock.close();
      return;
    }
    this.sock = sock;
    sock.onEvent = (ev) => {
      for (const l of this.eventListeners) {
        try {
          l(ev);
        } catch {
          // Keep relaying.
        }
      }
    };
    sock.onClose = (code) => {
      if (this.sock !== sock) return;
      this.sock = null;
      this.stopPing();
      if (code === CLOSE_REVOKED || code === CLOSE_UNAUTHENTICATED) {
        // Revoked there (or never valid): retrying won't help.
        if (this.status === "open" || code === CLOSE_REVOKED) {
          this.lastError = "The linked device removed this one.";
          this.setStatus("unauthorized");
          return;
        }
      }
      if (this.status === "unauthorized") return;
      this.scheduleReconnect();
    };
    const started = performance.now();
    try {
      const hello = await sock.call<AuthHelloResult>(
        "auth.hello",
        {
          token: this.opts.token,
          client: { name: this.opts.clientName.slice(0, 64) || "teacode", kind: "daemon", capabilities: [] },
          protocolVersion: PROTOCOL_VERSION,
        },
        this.opts.connectTimeoutMs ?? 10_000,
      );
      this.rttMs = Math.round(performance.now() - started);
      this.identity = hello.identity ?? this.identity;
      this.lastSeen = new Date().toISOString();
      this.lastError = undefined;
      this.backoff = this.opts.minBackoffMs ?? 1_000;
      this.setStatus("open");
      this.startPing();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      if (err instanceof PeerRpcError && err.code === RpcErrorCodes.unauthenticated) {
        this.sock = null;
        sock.close();
        this.setStatus("unauthorized");
        return;
      }
      sock.close();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.setStatus("connecting");
    const delay = this.backoff;
    this.backoff = Math.min(this.backoff * 2, this.opts.maxBackoffMs ?? 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => void this.ping(), this.opts.pingMs ?? 30_000);
    (this.pingTimer as { unref?: () => void }).unref?.();
  }

  private stopPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  /** Time one cheap owner call. */
  async ping(): Promise<number | undefined> {
    if (!this.isOpen) return undefined;
    const started = performance.now();
    try {
      await this.call("settings.get", {}, 10_000);
      this.rttMs = Math.round(performance.now() - started);
      this.lastSeen = new Date().toISOString();
      return this.rttMs;
    } catch {
      return undefined;
    }
  }
}
