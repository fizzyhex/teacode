// The daemon's side of one sandboxed session's host worker: starts it, sends
// it the policy, runs commands through it, and answers its network asks.
//
// A command run here comes back as a SandboxedProc, shaped like the Bun
// subprocess ShellManager already handles (pid, stdout/stderr streams,
// `exited`, `kill()`), so agent shells keep their yield, background and
// leftover handling unchanged.

import { spawn, type Subprocess } from "bun";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isCompiled } from "../runtime.ts";
import { trackChild } from "../vendor-guard.ts";
import { isLoopbackSecretName, mintLoopbackSentinel } from "./loopback-secrets.ts";
import { lineParser, type DaemonToWorker, type WorkerPolicy, type WorkerToDaemon } from "./protocol.ts";

/** How the daemon talks to a worker: a process (worker-main.ts), or in-process for tests. */
export interface WorkerTransport {
  send(msg: DaemonToWorker): void;
  onMessage(cb: (msg: WorkerToDaemon) => void): void;
  /** The worker went away (exited, crashed, or was closed). */
  onExit(cb: (reason: string) => void): void;
  close(): void;
}

/** The argv that starts a sandbox host worker: the compiled daemon itself, or bun on the script. */
export function workerCommand(): string[] {
  if (isCompiled()) return [process.execPath, "sandbox-worker"];
  return [process.execPath || "bun", "run", fileURLToPath(new URL("./worker-main.ts", import.meta.url))];
}

/** Starts a worker process. `env` is its whole environment (PATH included: srt hands it to commands). */
export function processTransport(env: Record<string, string>, argv = workerCommand()): WorkerTransport {
  const proc: Subprocess<"pipe", "pipe", "pipe"> = spawn(argv, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env,
    windowsHide: true,
  });
  trackChild(proc);
  const messageCbs: ((msg: WorkerToDaemon) => void)[] = [];
  const exitCbs: ((reason: string) => void)[] = [];
  let exited = false;
  let stderrTail = "";
  const parse = lineParser<WorkerToDaemon>((msg) => {
    for (const cb of messageCbs) cb(msg);
  });
  void (async () => {
    const dec = new TextDecoder();
    try {
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) parse(dec.decode(chunk, { stream: true }));
    } catch {
      // Closed
    }
  })();
  void (async () => {
    const dec = new TextDecoder();
    try {
      for await (const chunk of proc.stderr as unknown as AsyncIterable<Uint8Array>) {
        stderrTail = (stderrTail + dec.decode(chunk, { stream: true })).slice(-2000);
      }
    } catch {
      // Closed
    }
  })();
  void proc.exited.then((code) => {
    exited = true;
    const tail = stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ");
    for (const cb of exitCbs) cb(`the sandbox host stopped (exit ${code})${tail ? `: ${tail}` : ""}`);
  });
  return {
    send(msg) {
      if (exited) return;
      try {
        proc.stdin.write(`${JSON.stringify(msg)}\n`);
        proc.stdin.flush();
      } catch {
        // It is going away: onExit tells.
      }
    },
    onMessage: (cb) => void messageCbs.push(cb),
    onExit: (cb) => void exitCbs.push(cb),
    close() {
      if (exited) return;
      try {
        proc.stdin.write(`${JSON.stringify({ t: "shutdown" } satisfies DaemonToWorker)}\n`);
        proc.stdin.end();
      } catch {
        // Gone
      }
      // Its own shutdown resets the sandbox; past a few seconds, it goes anyway.
      const timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // Gone
        }
      }, 5_000);
      timer.unref?.();
    },
  };
}

/** A command running in the sandbox, as ShellManager sees an agent shell's process. */
/** A sandboxed command's stdin, for a run started with `stdin: true` (Bun's FileSink shape, the parts used). */
export interface SandboxedStdin {
  write(data: string | Uint8Array): number;
  flush(): void;
  end(): void;
}

export class SandboxedProc {
  pid = 0;
  exitCode: number | null = null;
  signalCode: string | null = null;
  /** Set for a run started with `stdin: true`. */
  stdin: SandboxedStdin | undefined = undefined;
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  /** Set once the worker has it running. */
  started = false;
  private resolveExit!: (code: number) => void;
  private readonly ctl: { stdout?: ReadableStreamDefaultController<Uint8Array>; stderr?: ReadableStreamDefaultController<Uint8Array> } = {};
  private readonly closed = { stdout: false, stderr: false };
  private done = false;
  private resolveDrained!: () => void;
  /** Exited, and both streams closed (nothing it left running still holds them). */
  readonly drained: Promise<void> = new Promise<void>((r) => (this.resolveDrained = r));

  constructor(private readonly onKill: () => void) {
    this.stdout = new ReadableStream<Uint8Array>({ start: (c) => void (this.ctl.stdout = c) });
    this.stderr = new ReadableStream<Uint8Array>({ start: (c) => void (this.ctl.stderr = c) });
    this.exited = new Promise<number>((r) => (this.resolveExit = r));
  }

  kill(): void {
    if (this.done) return;
    this.onKill();
  }

  /** @internal */ push(stream: "stdout" | "stderr", bytes: Uint8Array): void {
    if (this.closed[stream]) return;
    try {
      this.ctl[stream]?.enqueue(bytes);
    } catch {
      // Closed under us
    }
  }

  /** @internal */ eof(stream: "stdout" | "stderr"): void {
    if (this.closed[stream]) return;
    this.closed[stream] = true;
    try {
      this.ctl[stream]?.close();
    } catch {
      // Already
    }
    this.checkDrained();
  }

  private checkDrained(): void {
    if (this.done && this.closed.stdout && this.closed.stderr) this.resolveDrained();
  }

  /** @internal */ finish(code: number | null, signal: string | null, closeStreams: boolean): void {
    if (this.done) return;
    this.done = true;
    this.exitCode = code;
    this.signalCode = code === null ? (signal ?? "SIGKILL") : signal;
    if (closeStreams) {
      this.eof("stdout");
      this.eof("stderr");
    }
    // Bun reports a killed process's `exited` as 128+n; keep that shape (SIGKILL: 137).
    this.resolveExit(code ?? 137);
    this.checkDrained();
  }
}

/** Answers a worker's network ask: allow, or deny with a short reason the sandboxed client reads. */
export type AskHandler = (dest: { host: string; port: number }) => Promise<{ allow: true } | { allow: false; reason: string }>;

/** One session's worker, from the daemon's side. */
export class SandboxHost {
  private readonly procs = new Map<string, SandboxedProc>();
  private readonly readyPromise: Promise<void>;
  private stoppedReason: string | null = null;
  private rejectReady!: (err: Error) => void;

  constructor(
    private readonly transport: WorkerTransport,
    readonly policy: WorkerPolicy,
    private readonly onAsk: AskHandler,
    private readonly onGone?: (reason: string) => void,
    /** Masked credentials' real values (policy.credentials), sent ahead of `init`. */
    secrets?: Record<string, string>,
  ) {
    let resolveReady!: () => void;
    this.readyPromise = new Promise<void>((res, rej) => {
      resolveReady = res;
      this.rejectReady = rej;
    });
    // Handled by callers of ready(); never an unhandled rejection here.
    this.readyPromise.catch(() => {});
    transport.onMessage((msg) => {
      switch (msg.t) {
        case "ready":
          resolveReady();
          return;
        case "init-error":
          this.rejectReady(new Error(msg.message));
          return;
        case "started": {
          const p = this.procs.get(msg.id);
          if (p) {
            p.pid = msg.pid;
            p.started = true;
          }
          return;
        }
        case "out":
          this.procs.get(msg.id)?.push(msg.stream, Uint8Array.from(Buffer.from(msg.data, "base64")));
          return;
        case "eof":
          this.procs.get(msg.id)?.eof(msg.stream);
          return;
        case "exit": {
          const p = this.procs.get(msg.id);
          if (!p) return;
          p.finish(msg.code, msg.signal, !p.started);
          if (!p.started) this.procs.delete(msg.id);
          return;
        }
        case "spawn-error": {
          const p = this.procs.get(msg.id);
          if (!p) return;
          p.push("stderr", new TextEncoder().encode(`[teacode] The sandbox could not run the command: ${msg.message}\n`));
          p.finish(126, null, true);
          this.procs.delete(msg.id);
          return;
        }
        case "ask":
          void this.onAsk({ host: msg.host, port: msg.port })
            .catch((err: unknown) => ({ allow: false as const, reason: `the network check failed (${err instanceof Error ? err.message : String(err)})` }))
            .then((answer) =>
              this.transport.send(
                answer.allow ? { t: "answer", askId: msg.askId, allow: true } : { t: "answer", askId: msg.askId, allow: false, reason: answer.reason },
              ),
            );
          return;
        case "log":
          return;
      }
    });
    transport.onExit((reason) => this.gone(reason));
    for (const [name, value] of Object.entries(secrets ?? {})) transport.send({ t: "secret", name, value });
    transport.send({ t: "init", policy });
  }

  /** A masked credential's new value (a refreshed token): commands already running get it from here on. */
  setSecret(name: string, value: string): void {
    if (this.alive) this.transport.send({ t: "secret", name, value });
  }

  /**
   * A sentinel for `value`, a secret bound for the daemon, good for as long as
   * this worker runs (what a vendor agent's MCP config carries). Null when the
   * policy has no daemon target to put it back for: then nothing goes in.
   */
  loopbackSentinel(value: string): string | null {
    if (!this.policy.loopbackSecrets?.targets.length || !this.alive) return null;
    const sentinel = mintLoopbackSentinel();
    this.transport.send({ t: "loopback-secret", sentinel, value });
    return sentinel;
  }

  /** Revokes a sentinel `loopbackSentinel` minted (its turn ended): the daemon refuses it from then on. */
  revokeLoopbackSentinel(sentinel: string): void {
    if (this.alive) this.transport.send({ t: "loopback-secret", sentinel, value: null });
  }

  /**
   * Registers `sentinel` for `value`, a vendor API sign-in the proxy puts back
   * for `policy.vendorSecrets` (null revokes it). False when the policy has
   * no such target or the worker is gone: then the sentinel must not be used.
   */
  setVendorSecret(sentinel: string, value: string | null): boolean {
    if (!this.policy.vendorSecrets?.targets.length || !this.policy.tlsTerminate || !this.alive) return false;
    this.transport.send({ t: "vendor-secret", sentinel, value });
    return true;
  }

  /**
   * The command's variables as the sandbox gets them: each secret bound for
   * the daemon replaced by a sentinel of its own (dropped when the policy has
   * no daemon target). Returns the sentinels to revoke when it ends.
   */
  private maskLoopbackSecrets(env: Record<string, string>): { env: Record<string, string>; sentinels: string[] } {
    const out: Record<string, string> = {};
    const sentinels: string[] = [];
    const canInject = (this.policy.loopbackSecrets?.targets.length ?? 0) > 0;
    for (const [k, v] of Object.entries(env)) {
      if (!isLoopbackSecretName(k)) {
        out[k] = v;
        continue;
      }
      if (!canInject || !v) continue;
      const sentinel = mintLoopbackSentinel();
      this.transport.send({ t: "loopback-secret", sentinel, value: v });
      sentinels.push(sentinel);
      out[k] = sentinel;
    }
    return { env: out, sentinels };
  }

  /** Resolves once the sandbox is set up; rejects with srt's reason when it can't be. */
  ready(): Promise<void> {
    return this.readyPromise;
  }

  get alive(): boolean {
    return this.stoppedReason === null;
  }

  /** Runs `command` (shell text) in the sandbox. Never throws: a failure comes back as the process's output and exit. */
  run(req: { command: string; cwd: string; env: Record<string, string>; stdin?: boolean }): SandboxedProc {
    const id = randomUUID();
    const proc = new SandboxedProc(() => this.transport.send({ t: "kill", id }));
    if (req.stdin) {
      let ended = false;
      proc.stdin = {
        write: (data) => {
          const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
          if (!ended && this.alive) this.transport.send({ t: "stdin", id, data: Buffer.from(bytes).toString("base64") });
          return bytes.byteLength;
        },
        flush: () => {},
        end: () => {
          if (ended) return;
          ended = true;
          if (this.alive) this.transport.send({ t: "stdin-end", id });
        },
      };
    }
    if (!this.alive) {
      proc.push("stderr", new TextEncoder().encode(`[teacode] Not run: ${this.stoppedReason}\n`));
      proc.finish(126, null, true);
      return proc;
    }
    this.procs.set(id, proc);
    const masked = this.maskLoopbackSecrets(req.env);
    this.transport.send({ t: "run", id, command: req.command, cwd: req.cwd, env: masked.env, ...(req.stdin ? { stdin: true } : {}) });
    // Its sentinels stop working once it and what it left running are done:
    // one lifted from its command line is useless after.
    if (masked.sentinels.length) {
      void proc.drained.then(() => {
        if (this.alive) for (const sentinel of masked.sentinels) this.transport.send({ t: "loopback-secret", sentinel, value: null });
      });
    }
    void proc.exited.then(() => {
      // Its streams close on their own `eof`; then it is done with.
      void Promise.resolve().then(() => {
        if (proc.exitCode !== null || proc.signalCode !== null) setTimeout(() => this.procs.delete(id), 60_000).unref?.();
      });
    });
    return proc;
  }

  /** Commands running now. */
  get runningCount(): number {
    let n = 0;
    for (const p of this.procs.values()) if (p.exitCode === null && p.signalCode === null) n++;
    return n;
  }

  private gone(reason: string): void {
    if (this.stoppedReason !== null) return;
    this.stoppedReason = reason;
    this.rejectReady(new Error(reason));
    for (const p of this.procs.values()) {
      p.push("stderr", new TextEncoder().encode(`\n[teacode] ${reason}\n`));
      p.finish(null, "SIGKILL", true);
    }
    this.procs.clear();
    this.onGone?.(reason);
  }

  /** Stops the worker and every command it runs. */
  stop(reason = "the sandbox host was stopped"): void {
    this.transport.close();
    this.gone(reason);
  }
}
