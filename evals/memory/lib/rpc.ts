// A small JSON-RPC WebSocket client for the teacode daemon (same wire as the desktop app and PWA).
// Reconnects (auth.hello again, subscriptions restored) when the socket drops mid-run.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// biome-ignore lint/suspicious/noExplicitAny: wire events are validated by the daemon; the harness reads a few fields.
export type DaemonEvent = { type: string; sessionId?: string; subagentId?: string } & Record<string, any>;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export interface DaemonTarget {
  /** HTTP base, e.g. http://127.0.0.1:4789 */
  url: string;
  token: string;
}

/** The token file the local daemon writes: `<TEACODE_HOME or ~/.teacode>/daemon-token`. */
export function localTokenPath(): string {
  return join(process.env.TEACODE_HOME || join(homedir(), ".teacode"), "daemon-token");
}

export function resolveToken(opts: { token?: string; tokenFile?: string }): string {
  if (opts.token) return opts.token;
  if (process.env.TEACODE_TOKEN) return process.env.TEACODE_TOKEN;
  const file = opts.tokenFile ?? localTokenPath();
  if (!existsSync(file)) throw new Error(`No daemon token: pass --token, set TEACODE_TOKEN, or --token-file (looked for ${file}).`);
  return readFileSync(file, "utf8").trim();
}

export class RpcClient {
  private ws!: WebSocket;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<(e: DaemonEvent) => void>();
  private readonly subscribed = new Set<string>();
  private connecting: Promise<void> | null = null;
  private closedByUs = false;
  hello: Record<string, unknown> = {};

  constructor(
    private readonly target: DaemonTarget,
    private readonly clientName = "teacode-eval",
  ) {}

  static async connect(target: DaemonTarget, clientName?: string): Promise<RpcClient> {
    const c = new RpcClient(target, clientName);
    await c.open();
    return c;
  }

  private wsUrl(): string {
    return `${this.target.url.replace(/^http/, "ws").replace(/\/$/, "")}/ws`;
  }

  private open(): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const origin = this.target.url.replace(/\/$/, "");
      const ws = new WebSocket(this.wsUrl(), { headers: { Origin: origin } } as never);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", () => reject(new Error(`WebSocket to ${this.wsUrl()} failed to open`)), { once: true });
      });
      this.ws = ws;
      ws.addEventListener("message", (m) => this.onMessage(String(m.data)));
      ws.addEventListener("close", () => this.onClose());
      this.hello = (await this.rawCall("auth.hello", { token: this.target.token, client: { name: this.clientName, kind: "cli", capabilities: [] } })) as Record<string, unknown>;
      for (const id of this.subscribed) await this.rawCall("session.subscribe", { id });
    })().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private onClose(): void {
    for (const [, p] of this.pending) p.reject(new Error("daemon connection closed"));
    this.pending.clear();
  }

  private onMessage(data: string): void {
    const msg = JSON.parse(data) as { id?: number; method?: string; params?: DaemonEvent; result?: unknown; error?: { code: number; message: string } };
    if (msg.method === "event" && msg.params) {
      for (const l of [...this.listeners]) l(msg.params);
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message));
      else p.resolve(msg.result);
    }
  }

  private rawCall(method: string, params: unknown, timeoutMs = 120_000): Promise<unknown> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /** A call; reconnects once if the socket is gone. */
  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    if (this.ws.readyState !== WebSocket.OPEN) await this.open();
    try {
      return (await this.rawCall(method, params, timeoutMs)) as T;
    } catch (e) {
      if (e instanceof Error && e.message === "daemon connection closed" && !this.closedByUs) {
        await this.open();
        return (await this.rawCall(method, params, timeoutMs)) as T;
      }
      throw e;
    }
  }

  async subscribe(sessionId: string): Promise<void> {
    this.subscribed.add(sessionId);
    await this.call("session.subscribe", { id: sessionId });
  }

  onEvent(listener: (e: DaemonEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  close(): void {
    this.closedByUs = true;
    this.ws.close();
  }
}
