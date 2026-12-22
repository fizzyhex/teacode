import type { ModelServerState, OpenAICompatEndpoint } from "@teacode/protocol";
import { normalizeBaseUrl } from "./openai-compat.ts";

/**
 * Starts and stops the owner's local model servers (settings.json `endpoints[].launch`), so
 * a model can be picked while its server is down, and two servers that don't fit in the
 * machine together (`launch.shares`, e.g. "gpu") take turns.
 *
 * A model call takes a lease on its server. When the server is down, the lease waits until
 *  1. no call is running on a server it shares with, and no other session's turn is using one
 *     (a turn between two calls, in a tool, still counts),
 *  2. those servers are stopped and gone, and its own has started and answers.
 * Leases are granted in the order they were asked for, so a busy model can't keep another
 * waiting for ever: while one waits, only sessions that were already on the running model go on
 * using it. A session's own turn never blocks its own calls (a turn that asks a subagent on the
 * other model would otherwise wait for itself).
 */

export type ServerProbe = "up" | "loading" | "down";

/** The use of a server for one call; it stays up until this is released. */
export interface Lease {
  release(): void;
}

/** A running turn, as the engine sees it. */
export interface RunningTurn {
  sessionId: string;
  provider: string;
}

export interface LauncherDeps {
  endpoints(): readonly OpenAICompatEndpoint[];
  /** The turns running now, in any session. */
  turns?(): readonly RunningTurn[];
  /** A server's state changed (null: it's up). */
  onState?(providerId: string, state: ModelServerState | null): void;
  /** Called when a server came up or went away, before leases are granted. */
  onServers?(providerIds: string[]): Promise<void> | void;
  probe?(endpoint: OpenAICompatEndpoint): Promise<ServerProbe>;
  run?(argv: readonly string[]): Promise<{ exitCode: number | null; output: string }>;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

/** Loading a large model from disk, and pinning it in memory, can take minutes. */
export const START_TIMEOUT_MS = 10 * 60_000;
export const STOP_TIMEOUT_MS = 60_000;
/** How long the start or stop command itself may take (it only has to launch the server). */
const COMMAND_TIMEOUT_MS = 120_000;
const POLL_MS = 1_000;
/** Polls without an answer after which a server that was loading counts as ended. */
const GONE_POLLS = 8;
/** A linked device's turn is not visible here: its server counts as in use this long after its last call. */
export const REMOTE_LINGER_MS = 60_000;

async function defaultProbe(endpoint: OpenAICompatEndpoint): Promise<ServerProbe> {
  try {
    const res = await fetch(`${normalizeBaseUrl(endpoint.baseUrl)}/models`, {
      headers: { accept: "application/json", ...(endpoint.apiKey ? { authorization: `Bearer ${endpoint.apiKey}` } : {}) },
      signal: AbortSignal.timeout(3_000),
    });
    await res.arrayBuffer().catch(() => {});
    // A server that is still reading its model listens already and answers 503 (llama.cpp, NInfer).
    return res.ok ? "up" : res.status === 503 ? "loading" : "down";
  } catch (err) {
    // Connected but too busy to answer is not down.
    return (err as { name?: string })?.name === "TimeoutError" ? "loading" : "down";
  }
}

async function defaultRun(argv: readonly string[]): Promise<{ exitCode: number | null; output: string }> {
  const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
  const timer = setTimeout(() => proc.kill(), COMMAND_TIMEOUT_MS);
  try {
    const exitCode = await proc.exited;
    // A server the command left running can hold the pipes open: don't wait for their end.
    const read = (s: ReadableStream<Uint8Array>) => Promise.race([new Response(s).text().catch(() => ""), Bun.sleep(500).then(() => "")]);
    const [out, err] = await Promise.all([read(proc.stdout), read(proc.stderr)]);
    return { exitCode, output: `${out}\n${err}`.trim() };
  } finally {
    clearTimeout(timer);
  }
}

interface Waiter {
  provider: string;
  sessionId?: string;
  remote?: boolean;
  signal?: AbortSignal;
  /** Sessions with a turn already under way on the other servers: they finish it first. */
  before: Set<string>;
  resolve(lease: Lease): void;
  reject(err: Error): void;
}

interface Group {
  leases: Set<{ provider: string; sessionId?: string }>;
  waiting: Waiter[];
  /** Until when a linked device's last call counts as its turn going on, by provider. */
  lingerUntil: Map<string, number>;
  pumping: boolean;
}

export class ServerLauncher {
  private readonly groups = new Map<string, Group>();
  private readonly states = new Map<string, ModelServerState>();
  private readonly probe: NonNullable<LauncherDeps["probe"]>;
  private readonly run: NonNullable<LauncherDeps["run"]>;
  private readonly sleep: NonNullable<LauncherDeps["sleep"]>;
  private readonly now: NonNullable<LauncherDeps["now"]>;

  constructor(private readonly deps: LauncherDeps) {
    this.probe = deps.probe ?? defaultProbe;
    this.run = deps.run ?? defaultRun;
    this.sleep = deps.sleep ?? ((ms) => Bun.sleep(ms));
    this.now = deps.now ?? Date.now;
  }

  private endpoint(providerId: string): OpenAICompatEndpoint | undefined {
    return this.deps.endpoints().find((e) => e.id === providerId && e.launch);
  }

  /** Whether teacode starts this provider's server. */
  manages(providerId: string): boolean {
    return this.endpoint(providerId) !== undefined;
  }

  state(providerId: string): ModelServerState | null {
    return this.states.get(providerId) ?? null;
  }

  /** The servers that can't run beside this one. */
  private rivals(endpoint: OpenAICompatEndpoint): OpenAICompatEndpoint[] {
    const shares = endpoint.launch?.shares;
    return shares ? this.deps.endpoints().filter((e) => e.id !== endpoint.id && e.launch?.shares === shares) : [];
  }

  private group(endpoint: OpenAICompatEndpoint): Group {
    const key = endpoint.launch?.shares ? `shares:${endpoint.launch.shares}` : `id:${endpoint.id}`;
    let g = this.groups.get(key);
    if (!g) this.groups.set(key, (g = { leases: new Set(), waiting: [], lingerUntil: new Map(), pumping: false }));
    return g;
  }

  private setState(providerId: string, state: ModelServerState | null): void {
    if ((this.states.get(providerId) ?? null) === state) return;
    if (state) this.states.set(providerId, state);
    else this.states.delete(providerId);
    this.deps.onState?.(providerId, state);
  }

  private turnsOn(providers: ReadonlySet<string>): RunningTurn[] {
    return (this.deps.turns?.() ?? []).filter((t) => providers.has(t.provider));
  }

  /**
   * Use a server for one call: resolves once it is up, starting it if `wake` (the default), and
   * keeps it up until the lease is released. Without `wake`, a server that is down is an error.
   * `remote`: a linked device's call, whose turn this daemon can't see (see REMOTE_LINGER_MS).
   */
  async acquire(
    providerId: string,
    opts: { sessionId?: string; wake?: boolean; remote?: boolean; signal?: AbortSignal } = {},
  ): Promise<Lease> {
    const endpoint = this.endpoint(providerId);
    if (!endpoint) return { release() {} };
    const group = this.group(endpoint);
    if (opts.wake === false) {
      const up = (await this.probe(endpoint)) === "up";
      // Being stopped for another one: it only still answers.
      const leaving = this.rivals(endpoint).some((e) => this.states.get(e.id) === "starting");
      if (!up || leaving) throw new Error(`${endpoint.name} isn't running.`);
      return this.lease(group, providerId, opts);
    }
    return new Promise<Lease>((resolve, reject) => {
      const rivals = new Set(this.rivals(endpoint).map((e) => e.id));
      const before = new Set<string>();
      for (const t of this.turnsOn(rivals)) before.add(t.sessionId);
      for (const l of group.leases) if (l.sessionId && rivals.has(l.provider)) before.add(l.sessionId);
      const waiter: Waiter = { provider: providerId, sessionId: opts.sessionId, remote: opts.remote, signal: opts.signal, before, resolve, reject };
      group.waiting.push(waiter);
      // A turn stopped while the server loads ends now; the server comes up all the same.
      opts.signal?.addEventListener("abort", () => this.refuse(group, waiter, new Error("Stopped.")), { once: true });
      void this.pump(group);
    });
  }

  private lease(group: Group, provider: string, by: { sessionId?: string; remote?: boolean }): Lease {
    const held = { provider, sessionId: by.sessionId };
    group.leases.add(held);
    return {
      release: () => {
        if (!group.leases.delete(held)) return;
        if (by.remote) group.lingerUntil.set(provider, this.now() + REMOTE_LINGER_MS);
      },
    };
  }

  private grant(group: Group, w: Waiter): void {
    group.waiting = group.waiting.filter((x) => x !== w);
    // Its turn is under way from here on: whoever waits for the other server lets it finish.
    if (w.sessionId) for (const x of group.waiting) if (x.provider !== w.provider) x.before.add(w.sessionId);
    w.resolve(this.lease(group, w.provider, w));
  }

  private refuse(group: Group, w: Waiter, err: Error): void {
    if (!group.waiting.includes(w)) return;
    group.waiting = group.waiting.filter((x) => x !== w);
    w.reject(err);
  }

  /** Whether `w` may go ahead of the one at the head of the queue, on the server that is still up for it. */
  private mayPass(head: Waiter, w: Waiter): boolean {
    return w.provider === head.provider || (w.sessionId !== undefined && head.before.has(w.sessionId));
  }

  /** Why the servers `rivals` can't be stopped for `w` yet. */
  private busy(group: Group, w: Waiter, rivals: ReadonlySet<string>): boolean {
    for (const l of group.leases) if (rivals.has(l.provider)) return true;
    // Only turns that were under way: a newer one asks for its server first, and queues behind this.
    const running = new Set(this.turnsOn(rivals).map((t) => t.sessionId));
    for (const s of w.before) if (!running.has(s)) w.before.delete(s);
    if ([...w.before].some((s) => s !== w.sessionId)) return true;
    for (const [provider, until] of group.lingerUntil) if (rivals.has(provider) && until > this.now()) return true;
    return false;
  }

  private async pump(group: Group): Promise<void> {
    if (group.pumping) return;
    group.pumping = true;
    try {
      while (group.waiting.length > 0) {
        for (const w of [...group.waiting]) if (w.signal?.aborted) this.refuse(group, w, new Error("Stopped."));
        const head = group.waiting[0];
        if (!head) break;
        const endpoint = this.endpoint(head.provider);
        if (!endpoint) {
          // Its launch settings went away meanwhile: nothing to manage.
          group.waiting = group.waiting.filter((x) => x !== head);
          head.resolve({ release() {} });
          continue;
        }
        const rivals = this.rivals(endpoint);
        const rivalIds = new Set(rivals.map((e) => e.id));
        if ((await this.probe(endpoint)) === "up") {
          this.setState(head.provider, null);
          for (const w of [...group.waiting]) if (w.provider === head.provider) this.grant(group, w);
          continue;
        }
        if (this.busy(group, head, rivalIds)) {
          this.setState(head.provider, "waiting");
          // Turns that were on the running server before go on using it.
          for (const w of group.waiting.slice(1)) {
            if (w.provider === head.provider || !this.mayPass(head, w)) continue;
            const other = this.endpoint(w.provider);
            if (other && (await this.probe(other)) === "up") this.grant(group, w);
          }
          await this.sleep(POLL_MS);
          continue;
        }
        try {
          await this.switchTo(endpoint, rivals);
        } catch (err) {
          this.setState(head.provider, "stopped");
          const error = err instanceof Error ? err : new Error(String(err));
          for (const w of [...group.waiting]) if (w.provider === head.provider) this.refuse(group, w, error);
        }
      }
    } finally {
      group.pumping = false;
      if (group.waiting.length > 0) void this.pump(group);
    }
  }

  private async switchTo(endpoint: OpenAICompatEndpoint, rivals: readonly OpenAICompatEndpoint[]): Promise<void> {
    this.setState(endpoint.id, "starting");
    for (const rival of rivals) {
      if ((await this.probe(rival)) === "down") continue;
      const res = await this.run(rival.launch!.stop);
      const until = this.now() + STOP_TIMEOUT_MS;
      while ((await this.probe(rival)) !== "down") {
        if (this.now() >= until) throw new Error(`Couldn't stop ${rival.name} to make room for ${endpoint.name}.${tail(res.output)}`);
        await this.sleep(POLL_MS);
      }
      this.setState(rival.id, "stopped");
    }
    let output = "";
    if ((await this.probe(endpoint)) === "down") {
      const res = await this.run(endpoint.launch!.start);
      output = res.output;
      if (res.exitCode !== 0) throw new Error(`${endpoint.name} didn't start.${tail(output)}`);
    }
    const until = this.now() + START_TIMEOUT_MS;
    let loading = false;
    let gone = 0;
    for (let found = await this.probe(endpoint); found !== "up"; found = await this.probe(endpoint)) {
      loading ||= found === "loading";
      gone = found === "down" ? gone + 1 : 0;
      // It listened, then ended: too little memory, or a file it can't read.
      if (loading && gone >= GONE_POLLS) throw new Error(`${endpoint.name} ended while it was starting; its log says why.${tail(output)}`);
      if (this.now() >= until) throw new Error(`${endpoint.name} didn't answer within ${START_TIMEOUT_MS / 60_000} minutes of starting.${tail(output)}`);
      await this.sleep(POLL_MS);
    }
    // Listed anew first: until then its rows are the remembered ones, which would read as stopped.
    await Promise.resolve(this.deps.onServers?.([endpoint.id, ...rivals.map((r) => r.id)])).catch(() => {});
    this.setState(endpoint.id, null);
  }
}

/** The last line of what a command printed, for an error message. */
function tail(output: string): string {
  const line = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  return line ? ` ${line.slice(0, 300)}` : "";
}
