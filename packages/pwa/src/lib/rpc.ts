import {
  WS_CLOSE_CODES,
  type AuthHelloResult,
  type ClientKind,
  type DaemonEvent,
  type RpcMethodName,
  type RpcResponse,
} from "./protocol.ts";
import { resolveDaemonEndpoints } from "./routing.ts";

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

export type ConnectionStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface RpcClientHandlers {
  onStatusChange: (status: ConnectionStatus) => void;
  onAuthenticated: (hello: AuthHelloResult) => void;
  onEvent: (event: DaemonEvent) => void;
  onAuthFailure: (reason: string) => void;
  onConnectAttemptFailed?: (attempt: number) => void;
}

export class DaemonRpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private shouldReconnect = false;
  private authCreds: { token: string; name: string; kind: ClientKind } | null = null;
  private closedByAuth = false;

  constructor(private readonly handlers: RpcClientHandlers) {}

  connectWithToken(token: string, name: string, kind: ClientKind): void {
    this.disconnect();
    this.authCreds = { token, name, kind };
    this.shouldReconnect = true;
    this.closedByAuth = false;
    this.reconnectAttempt = 0;
    this.openSocket(false);
  }

  async pairWithCode(
    code: string,
    name: string,
    kind: ClientKind,
  ): Promise<{ token: string; deviceId: string }> {
    const { wsUrl } = resolveDaemonEndpoints();
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const reqId = 1;
      let settled = false;

      const finish = (err: Error | null, value?: { token: string; deviceId: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          ws.close();
        } catch {
          // ignore
        }
        if (err) reject(err);
        else if (value) resolve(value);
      };

      const timeout = setTimeout(() => {
        finish(new Error("Pairing timed out. Check your connection and try again."));
      }, 15_000);

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: reqId,
            method: "auth.pair",
            params: { code, device: { name, kind } },
          }),
        );
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as RpcResponse;
          if (msg.id !== reqId) return;
          if (msg.error) {
            finish(new RpcError(msg.error.code, msg.error.message, msg.error.data));
          } else {
            const res = msg.result as { token?: string; deviceId?: string } | undefined;
            if (res?.token && res?.deviceId) {
              finish(null, { token: res.token, deviceId: res.deviceId });
            } else {
              finish(new Error("Unexpected pairing response from daemon."));
            }
          }
        } catch {
          finish(new Error("Invalid response from daemon."));
        }
      };

      ws.onerror = () => {
        finish(new Error("Could not connect to teacode. Check that it is running."));
      };

      ws.onclose = () => {
        if (!settled) {
          finish(new Error("Connection closed before pairing finished."));
        }
      };
    });
  }

  async redeemHandoff(
    token: string,
    name: string,
    kind: ClientKind,
    /** The token this page already holds (a browser handoff keeps it if it's the same device's). */
    current?: string,
  ): Promise<{ token: string; deviceId: string; name: string }> {
    const { wsUrl } = resolveDaemonEndpoints();
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const reqId = 1;
      let settled = false;

      const finish = (
        err: Error | null,
        value?: { token: string; deviceId: string; name: string },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          ws.close();
        } catch {
          // ignore
        }
        if (err) reject(err);
        else if (value) resolve(value);
      };

      const timeout = setTimeout(() => {
        finish(new Error("Transfer timed out. Pair this device with a code instead."));
      }, 15_000);

      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: reqId,
            method: "auth.handoff.redeem",
            params: { token, device: { name, kind }, ...(current ? { current } : {}) },
          }),
        );
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as RpcResponse;
          if (msg.id !== reqId) return;
          if (msg.error) {
            finish(new RpcError(msg.error.code, msg.error.message, msg.error.data));
          } else {
            const res = msg.result as { token?: string; deviceId?: string; name?: string } | undefined;
            if (res?.token && res?.deviceId) {
              finish(null, { token: res.token, deviceId: res.deviceId, name: res.name || name });
            } else {
              finish(new Error("Unexpected transfer response from daemon."));
            }
          }
        } catch {
          finish(new Error("Invalid response from daemon."));
        }
      };

      ws.onerror = () => {
        finish(new Error("Could not connect to teacode. Check that it is running."));
      };

      ws.onclose = () => {
        if (!settled) {
          finish(new Error("Connection closed before transfer finished."));
        }
      };
    });
  }

  retryNow(): void {
    if (!this.authCreds || !this.shouldReconnect) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    this.reconnectAttempt = 0;
    this.openSocket(true);
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.authCreds = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.rejectAllPending(new Error("Disconnected."));
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        sock.close();
      } catch {
        // ignore
      }
    }
    this.handlers.onStatusChange("disconnected");
  }

  call<T = unknown>(method: RpcMethodName, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Not connected to teacode."));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request timed out (${method}).`));
      }, 30_000);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      this.ws!.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          params,
        }),
      );
    });
  }

  private openSocket(isReconnect: boolean): void {
    if (!this.authCreds) return;
    const creds = this.authCreds;
    const { wsUrl } = resolveDaemonEndpoints();
    this.handlers.onStatusChange(isReconnect ? "reconnecting" : "connecting");

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = async () => {
      if (this.ws !== ws) return;
      try {
        const hello = await this.call<AuthHelloResult>("auth.hello", {
          token: creds.token,
          client: {
            name: creds.name,
            kind: creds.kind,
            capabilities: [],
          },
        });
        if (this.ws !== ws) return;
        this.reconnectAttempt = 0;
        this.handlers.onStatusChange("connected");
        this.handlers.onAuthenticated(hello);
      } catch (err) {
        if (this.ws !== ws) return;
        if (err instanceof RpcError && err.code === -32001) {
          this.closedByAuth = true;
          this.shouldReconnect = false;
          this.handlers.onAuthFailure(err.message || "Your access token is no longer valid.");
        }
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }

      if (parsed.method === "event" && parsed.params && typeof parsed.params === "object") {
        const event = parsed.params as DaemonEvent;
        if (event.type === "access.revoked") {
          this.closedByAuth = true;
          this.shouldReconnect = false;
        }
        this.handlers.onEvent(event);
        return;
      }

      if (typeof parsed.id === "number") {
        const req = this.pending.get(parsed.id);
        if (!req) return;
        this.pending.delete(parsed.id);
        clearTimeout(req.timer);
        const err = parsed.error as { code?: number; message?: string; data?: unknown } | undefined;
        if (err) {
          req.reject(new RpcError(err.code ?? -32000, err.message ?? "Request failed.", err.data));
        } else {
          req.resolve(parsed.result);
        }
      }
    };

    ws.onerror = () => {
      // onclose handles cleanup and reconnect.
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.rejectAllPending(new Error("Connection closed."));

      if (
        this.closedByAuth ||
        ev.code === WS_CLOSE_CODES.unauthenticated ||
        ev.code === WS_CLOSE_CODES.accessRevoked
      ) {
        this.shouldReconnect = false;
        this.handlers.onStatusChange("disconnected");
        if (!this.closedByAuth) {
          this.handlers.onAuthFailure("Access was revoked or expired.");
        }
        return;
      }

      if (this.shouldReconnect && this.authCreds) {
        this.handlers.onConnectAttemptFailed?.(this.reconnectAttempt + 1);
        this.scheduleReconnect();
      } else {
        this.handlers.onStatusChange("disconnected");
      }
    };
  }

  private scheduleReconnect(): void {
    this.handlers.onStatusChange("reconnecting");
    const delayMs = Math.min(10_000, 800 * Math.pow(1.6, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldReconnect && this.authCreds) {
        this.openSocket(true);
      }
    }, delayMs);
  }

  private rejectAllPending(err: Error): void {
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }
}
