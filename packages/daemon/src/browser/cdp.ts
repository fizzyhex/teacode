// The Chrome DevTools protocol over one browser connection, with flattened
// target sessions (ported from teapilot's web/page/cdp.ts). The socket is a
// small interface so tests can stand a fake Chrome behind it.

type Listener = (params: Record<string, unknown>, sessionId?: string) => void;

/** What Cdp needs of a socket: send text, and hear messages and the close. */
export interface CdpSocket {
  send(text: string): void;
  close(): void;
  onMessage(listener: (text: string) => void): void;
  onClose(listener: () => void): void;
}

export class CdpTimeout extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`Chrome did not answer ${method} within ${timeoutMs / 1000}s`);
  }
}

/** A WebSocket (Bun's, browser-style) as a CdpSocket, once open. */
export async function openSocket(url: string, timeoutMs = 10_000): Promise<CdpSocket> {
  const ws = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Chrome's DevTools connection did not open"));
      ws.close();
    }, timeoutMs);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve();
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("Chrome's DevTools connection failed"));
    });
  });
  return {
    send: (text) => ws.send(text),
    close: () => ws.close(),
    onMessage: (listener) => ws.addEventListener("message", (e) => listener(typeof e.data === "string" ? e.data : String(e.data))),
    onClose: (listener) => {
      ws.addEventListener("close", () => listener());
      ws.addEventListener("error", () => listener());
    },
  };
}

export class Cdp {
  private next = 0;
  private readonly pending = new Map<number, (error?: Error, value?: unknown) => void>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private closed = false;
  private readonly closeListeners = new Set<() => void>();

  constructor(private readonly socket: CdpSocket) {
    socket.onMessage((raw) => {
      let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
      try {
        message = JSON.parse(raw);
      } catch {
        return;
      }
      if (message.id !== undefined) {
        this.pending.get(message.id)?.(message.error ? new Error(message.error.message ?? "protocol error") : undefined, message.result ?? {});
      } else if (message.method) {
        for (const listener of this.listeners.get(message.method) ?? []) listener(message.params ?? {}, message.sessionId);
      }
    });
    socket.onClose(() => this.fail(new Error("The browser closed")));
  }

  static async connect(url: string): Promise<Cdp> {
    return new Cdp(await openSocket(url));
  }

  get open(): boolean {
    return !this.closed;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 15_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error("The browser closed"));
    const id = ++this.next;
    const message = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
    return new Promise<T>((resolve, reject) => {
      const finish = (error?: Error, value?: unknown) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value as T);
      };
      const timer = setTimeout(() => finish(new CdpTimeout(method, timeoutMs)), timeoutMs);
      this.pending.set(id, finish);
      try {
        this.socket.send(message);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** `send`, waiting at most `timeoutMs`: undefined when no answer came by then (the desktop's `cdp_within`). */
  async within<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, sessionId: string | undefined, timeoutMs: number): Promise<T | undefined> {
    try {
      return await this.send<T>(method, params, sessionId, timeoutMs);
    } catch (error) {
      if (error instanceof CdpTimeout) return undefined;
      throw error;
    }
  }

  /** Hear the connection end (the browser closed or crashed). */
  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  on(method: string, listener: Listener): () => void {
    const set = this.listeners.get(method) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(method, set);
    return () => set.delete(listener);
  }

  close(): void {
    this.fail(new Error("The browser connection was closed"));
    try {
      this.socket.close();
    } catch {}
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const finish of [...this.pending.values()]) finish(error);
    for (const l of [...this.closeListeners]) {
      try {
        l();
      } catch {}
    }
  }
}
