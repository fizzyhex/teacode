// The sandbox host worker's logic, apart from its stdin/stdout wiring
// (worker-main.ts) so tests can drive it in-process with a fake backend.
//
// It sets the session's sandbox up once (`init`), runs each command it is
// sent inside it and streams the output back, kills on request, and forwards
// every network destination no rule decided to the daemon (`ask`), waiting
// for the daemon's `answer` with no timeout of its own: the daemon ends the
// wait (a deny) when the turn ends or the session's worker stops.

import { randomBytes } from "node:crypto";
import type { AskAnswer, SandboxBackend } from "./backend.ts";
import type { DaemonToWorker, WorkerToDaemon } from "./protocol.ts";

type Spawned = {
  pid: number;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  signalCode: string | null;
  kill(): void;
};

export type SpawnFn = (argv: string[], opts: { cwd: string; env: Record<string, string> }) => Spawned;

const bunSpawn: SpawnFn = (argv, opts) =>
  Bun.spawn(argv, {
    cwd: opts.cwd,
    env: opts.env,
    // The worker's stdin is its line from the daemon; nobody types into an agent's shell.
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    windowsHide: true,
  }) as unknown as Spawned;

export class SandboxWorkerCore {
  private initialized: Promise<void> | null = null;
  private initError: string | null = null;
  private readonly running = new Map<string, Spawned>();
  /** Runs asked to stop before they started (the kill raced the wrap). */
  private readonly killedEarly = new Set<string>();
  private readonly asks = new Map<string, (answer: AskAnswer) => void>();
  private shuttingDown = false;

  constructor(
    private readonly backend: SandboxBackend,
    private readonly send: (msg: WorkerToDaemon) => void,
    private readonly spawn: SpawnFn = bunSpawn,
  ) {}

  handle(msg: DaemonToWorker): void {
    switch (msg.t) {
      case "init":
        if (this.initialized) return;
        this.initialized = this.backend
          .initialize(msg.policy, (dest) => this.ask(dest))
          .then(
            () => this.send({ t: "ready" }),
            (err: unknown) => {
              this.initError = err instanceof Error ? err.message : String(err);
              this.send({ t: "init-error", message: this.initError });
            },
          );
        return;
      case "run":
        void this.run(msg);
        return;
      case "kill": {
        const p = this.running.get(msg.id);
        if (p) p.kill();
        else this.killedEarly.add(msg.id);
        return;
      }
      case "answer": {
        const resolve = this.asks.get(msg.askId);
        if (!resolve) return;
        this.asks.delete(msg.askId);
        resolve(msg.allow ? true : { allow: false, reason: msg.reason || "denied" });
        return;
      }
      case "shutdown":
        void this.shutdown();
        return;
    }
  }

  private ask(dest: { host: string; port: number }): Promise<AskAnswer> {
    if (this.shuttingDown) return Promise.resolve({ allow: false, reason: "the sandbox is shutting down" });
    const askId = randomBytes(8).toString("hex");
    return new Promise<AskAnswer>((resolve) => {
      this.asks.set(askId, resolve);
      this.send({ t: "ask", askId, host: dest.host, port: dest.port });
    });
  }

  private async run(msg: Extract<DaemonToWorker, { t: "run" }>): Promise<void> {
    const fail = (message: string) => this.send({ t: "spawn-error", id: msg.id, message });
    if (!this.initialized) return fail("the sandbox was not set up");
    await this.initialized;
    if (this.initError) return fail(`the sandbox could not be set up: ${this.initError}`);
    if (this.killedEarly.delete(msg.id)) return this.send({ t: "exit", id: msg.id, code: null, signal: "SIGKILL" });
    let proc: Spawned;
    try {
      // 22 random base64url characters: srt binds per-command network lists to this id.
      const commandId = randomBytes(16).toString("base64url");
      const wrapped = await this.backend.wrap(msg.command, { cwd: msg.cwd, env: msg.env, commandId });
      if (this.killedEarly.delete(msg.id)) return this.send({ t: "exit", id: msg.id, code: null, signal: "SIGKILL" });
      proc = this.spawn(wrapped.argv, { cwd: msg.cwd, env: wrapped.env });
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
    this.running.set(msg.id, proc);
    this.send({ t: "started", id: msg.id, pid: proc.pid });
    const pump = async (stream: ReadableStream<Uint8Array>, name: "stdout" | "stderr") => {
      try {
        for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
          if (chunk.byteLength) this.send({ t: "out", id: msg.id, stream: name, data: Buffer.from(chunk).toString("base64") });
        }
      } catch {
        // Closed
      }
      this.send({ t: "eof", id: msg.id, stream: name });
    };
    const pumps = Promise.all([pump(proc.stdout, "stdout"), pump(proc.stderr, "stderr")]);
    // The exit as soon as it happens: the daemon tells a finished command from
    // one that left `cmd &` holding the pipes by which comes first.
    const code = await proc.exited.catch(() => null);
    this.send({ t: "exit", id: msg.id, code, signal: proc.signalCode ?? null });
    await pumps;
    this.running.delete(msg.id);
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    for (const resolve of this.asks.values()) resolve({ allow: false, reason: "the sandbox is shutting down" });
    this.asks.clear();
    for (const p of this.running.values()) {
      try {
        p.kill();
      } catch {
        // Gone
      }
    }
    if (this.initialized) {
      await this.initialized.catch(() => {});
      await this.backend.reset().catch(() => {});
    }
  }
}
