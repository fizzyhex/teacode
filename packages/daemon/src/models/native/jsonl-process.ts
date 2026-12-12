import { spawn, type Subprocess } from "bun";
import { assertVendorSpawnAllowed, trackChild } from "../../vendor-guard.ts";

/** What JsonlProcess drives: a Bun subprocess, or a command in a session's sandbox (sandbox/host.ts). */
export interface JsonlChild {
  readonly pid?: number;
  readonly stdin: { write(data: string): unknown; flush(): unknown; end(): unknown };
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number | null>;
  kill(): void;
}

export interface JsonlProcessOptions {
  argv: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  /**
   * Starts the process instead of a plain spawn (a sandboxed session's vendor
   * agent, inside its sandbox). It gets `env` as given, without the daemon's
   * own environment.
   */
  spawn?: (argv: string[], opts: { cwd?: string; env: Record<string, string> }) => JsonlChild;
  /** Called for every stdout line that parses as JSON. */
  onMessage: (msg: Record<string, unknown>) => void;
  /** Called once when the process exits (after all buffered lines are delivered). */
  onExit?: (code: number | null, stderrTail: string) => void;
}

const STDERR_TAIL_BYTES = 8 * 1024;

/**
 * A child process that speaks newline-delimited JSON on stdio.
 *
 * Shared by the ACP, Claude Code stream-json and Codex app-server transports.
 * Non-JSON stdout lines are ignored (agents print banners and logs), and the
 * tail of stderr is kept so a crash can be reported with its real cause.
 */
export class JsonlProcess {
  private proc: JsonlChild | null;
  private stderrTail = "";
  private closed = false;
  readonly exited: Promise<number | null>;

  constructor(private readonly opts: JsonlProcessOptions) {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.spawn ? { ...opts.env } : { ...process.env, ...opts.env })) {
      if (v !== undefined) env[k] = v;
    }
    assertVendorSpawnAllowed(opts.argv);
    let proc: JsonlChild;
    if (opts.spawn) proc = opts.spawn(opts.argv, { cwd: opts.cwd, env });
    else {
      const child: Subprocess<"pipe", "pipe", "pipe"> = spawn(opts.argv, {
        cwd: opts.cwd,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        windowsHide: true,
      });
      trackChild(child);
      proc = child;
    }
    this.proc = proc;
    const stdoutDone = this.readStdout(proc);
    void this.readStderr(proc);
    this.exited = (async () => {
      const code = await proc.exited;
      await stdoutDone.catch(() => {});
      this.closed = true;
      this.proc = null;
      opts.onExit?.(code, this.stderrTail.trim());
      return code;
    })();
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get isAlive(): boolean {
    return !this.closed && this.proc !== null;
  }

  get stderr(): string {
    return this.stderrTail.trim();
  }

  send(message: unknown): boolean {
    if (!this.proc || this.closed) return false;
    try {
      this.proc.stdin.write(JSON.stringify(message) + "\n");
      this.proc.stdin.flush();
      return true;
    } catch {
      return false;
    }
  }

  /** Closes stdin so a stream-json CLI can finish its queued work and exit. */
  endInput(): void {
    try {
      this.proc?.stdin.end();
    } catch {
      // Already closed.
    }
  }

  kill(): void {
    if (!this.proc) return;
    try {
      this.proc.kill();
    } catch {
      // Already gone.
    }
  }

  private async readStdout(proc: JsonlChild): Promise<void> {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          this.deliver(line);
        }
      }
      this.deliver(buffer.trim());
    } catch {
      // The process went away mid-read; `exited` reports it.
    }
  }

  private deliver(line: string): void {
    if (!line || (line[0] !== "{" && line[0] !== "[")) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      try {
        this.opts.onMessage(parsed as Record<string, unknown>);
      } catch {
        // A handler bug must not kill the read loop.
      }
    }
  }

  private async readStderr(proc: JsonlChild): Promise<void> {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        this.stderrTail += decoder.decode(value, { stream: true });
        if (this.stderrTail.length > STDERR_TAIL_BYTES) {
          this.stderrTail = this.stderrTail.slice(-STDERR_TAIL_BYTES);
        }
      }
    } catch {
      // Ignore.
    }
  }
}

/** JSON-RPC style error carrying the peer's code. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

interface Pending {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  method: string;
}

export interface JsonRpcPeerOptions extends Omit<JsonlProcessOptions, "onMessage"> {
  /** Codex's app-server omits the `jsonrpc` field; ACP requires it. */
  includeJsonrpcField: boolean;
  onNotification: (method: string, params: Record<string, unknown>) => void;
  /** Answers a request from the peer. Throw `RpcError` to send an error reply. */
  onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Bidirectional JSON-RPC over a `JsonlProcess`: our requests with timeouts,
 * the peer's requests answered asynchronously, and notifications both ways.
 */
export class JsonRpcPeer {
  private readonly process: JsonlProcess;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly opts: JsonRpcPeerOptions) {
    this.process = new JsonlProcess({
      argv: opts.argv,
      cwd: opts.cwd,
      env: opts.env,
      spawn: opts.spawn,
      onMessage: (msg) => this.handle(msg),
      onExit: (code, stderr) => {
        const reason = stderr ? `: ${lastLines(stderr, 6)}` : "";
        for (const [, p] of this.pending) {
          if (p.timer) clearTimeout(p.timer);
          p.reject(new Error(`Agent process exited (code ${code ?? "?"}) during ${p.method}${reason}`));
        }
        this.pending.clear();
        opts.onExit?.(code, stderr);
      },
    });
  }

  get isAlive(): boolean {
    return this.process.isAlive;
  }

  get stderr(): string {
    return this.process.stderr;
  }

  get exited(): Promise<number | null> {
    return this.process.exited;
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry: Pending = { resolve, reject, method };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      if (!this.process.send(this.envelope({ id, method, params }))) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(new Error(`Agent process is not running (${method})`));
      }
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.process.send(this.envelope(params === undefined ? { method } : { method, params }));
  }

  kill(): void {
    this.process.kill();
  }

  private envelope(body: Record<string, unknown>): Record<string, unknown> {
    return this.opts.includeJsonrpcField ? { jsonrpc: "2.0", ...body } : body;
  }

  private handle(msg: Record<string, unknown>): void {
    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : undefined;
    if (id !== undefined && id !== null && !method) {
      const p = this.pending.get(Number(id));
      if (!p) return;
      this.pending.delete(Number(id));
      if (p.timer) clearTimeout(p.timer);
      const error = msg.error as { code?: number; message?: string; data?: unknown } | undefined;
      if (error) {
        p.reject(new RpcError(error.message ?? "Unknown agent error", error.code ?? -32000, error.data));
      } else {
        p.resolve((msg.result as Record<string, unknown>) ?? {});
      }
      return;
    }
    if (!method) return;
    const params = (msg.params as Record<string, unknown>) ?? {};
    if (id === undefined || id === null) {
      this.opts.onNotification(method, params);
      return;
    }
    this.opts
      .onRequest(method, params)
      .then((result) => {
        this.process.send(this.envelope({ id, result: result ?? {} }));
      })
      .catch((err: unknown) => {
        const code = err instanceof RpcError ? err.code : -32603;
        const message = err instanceof Error ? err.message : String(err);
        this.process.send(this.envelope({ id, error: { code, message } }));
      });
  }
}

export function lastLines(text: string, n: number): string {
  return text.trim().split(/\r?\n/).slice(-n).join("\n");
}
