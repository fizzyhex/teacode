import type { ClientCapability, ClientKind, DaemonEvent } from "@teacode/protocol";

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** A minimal JSON-RPC WebSocket client for tests. */
export class TestClient {
  readonly events: DaemonEvent[] = [];
  readonly closed: Promise<{ code: number; reason: string }>;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly eventWaiters: Array<{ pred: (e: DaemonEvent) => boolean; resolve: (e: DaemonEvent) => void }> = [];
  /** Hook to answer events (e.g. play the desktop executing browser commands). */
  onEvent: ((e: DaemonEvent) => void) | null = null;

  private constructor(readonly ws: WebSocket) {
    this.closed = new Promise((resolve) => {
      ws.addEventListener("close", (ev) => resolve({ code: ev.code, reason: ev.reason }), { once: true });
    });
    ws.addEventListener("message", (msg) => {
      const parsed = JSON.parse(String(msg.data)) as {
        id?: number;
        method?: string;
        params?: DaemonEvent;
        result?: unknown;
        error?: { code: number; message: string };
      };
      if (parsed.method === "event" && parsed.params) {
        const ev = parsed.params;
        this.events.push(ev);
        for (const w of [...this.eventWaiters]) {
          if (w.pred(ev)) {
            this.eventWaiters.splice(this.eventWaiters.indexOf(w), 1);
            w.resolve(ev);
          }
        }
        this.onEvent?.(ev);
        return;
      }
      if (typeof parsed.id === "number") {
        const waiter = this.pending.get(parsed.id);
        if (!waiter) return;
        this.pending.delete(parsed.id);
        if (parsed.error) waiter.reject(new RpcError(parsed.error.code, parsed.error.message));
        else waiter.resolve(parsed.result);
      }
    });
  }

  static async open(url: string, headers?: Record<string, string>): Promise<TestClient> {
    const ws = new WebSocket(url, headers ? ({ headers } as unknown as string[]) : undefined);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")), { once: true });
    });
    return new TestClient(ws);
  }

  /** Open and say hello with `token`. */
  static async connect(
    url: string,
    token: string,
    client: { name?: string; kind?: ClientKind; capabilities?: ClientCapability[] } = {},
  ): Promise<TestClient> {
    const c = await TestClient.open(url);
    await c.call("auth.hello", {
      token,
      client: { name: client.name ?? "Test", kind: client.kind ?? "desktop", capabilities: client.capabilities ?? [] },
    });
    return c;
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /** Resolve with the first event (already received or future) matching `pred`. */
  waitForEvent<T extends DaemonEvent = DaemonEvent>(
    pred: (e: DaemonEvent) => boolean,
    timeoutMs = 5_000,
  ): Promise<T> {
    const existing = this.events.find(pred);
    if (existing) return Promise.resolve(existing as T);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for event")), timeoutMs);
      this.eventWaiters.push({
        pred,
        resolve: (e) => {
          clearTimeout(timer);
          resolve(e as T);
        },
      });
    });
  }

  close(): void {
    this.ws.close();
  }
}

/** Expect `promise` to reject with a JSON-RPC error of `code`. */
export async function rpcErrorCode(promise: Promise<unknown>): Promise<number> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof RpcError) return err.code;
    throw err;
  }
  throw new Error("Expected the call to fail");
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
