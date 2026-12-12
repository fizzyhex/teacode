// An in-memory SandboxControl for the Discord tests: it remembers which sessions
// are sandboxed, forks through the engine, and lets a test say what is available
// and which turns are running.

import type { SessionEngine } from "../../engine/session-engine.ts";
import type { NetworkAsker, NetworkGrantInfo, SandboxAvailability, SandboxControl } from "../../sandbox/types.ts";

export class FakeSandbox implements SandboxControl {
  readonly sandboxed = new Set<string>();
  readonly running = new Set<string>();
  /** Every setSandboxed call, in order. */
  readonly calls: { id: string; on: boolean }[] = [];
  readonly forks: { from: string; id: string; title?: string }[] = [];
  state: SandboxAvailability = { ok: true };
  asker: NetworkAsker | null = null;
  /** The folder network grants listGrants shows. */
  grants: NetworkGrantInfo[] = [];

  constructor(private readonly engine: Pick<SessionEngine, "forkSession" | "setSandboxState" | "sandboxTurnedOff">) {
    // The engine's friend gate reads this fake, not the session metas (which stay unsandboxed here).
    engine.setSandboxState({ sandboxedNow: (sessionId) => this.sandboxed.has(sessionId) });
  }

  async availability(): Promise<SandboxAvailability> {
    return this.state;
  }
  async isSandboxed(sessionId: string): Promise<boolean> {
    return this.sandboxed.has(sessionId);
  }
  async setSandboxed(sessionId: string, on: boolean): Promise<void> {
    this.calls.push({ id: sessionId, on });
    const was = this.sandboxed.has(sessionId);
    if (on) this.sandboxed.add(sessionId);
    else this.sandboxed.delete(sessionId);
    if (was && !on) await this.engine.sandboxTurnedOff(sessionId);
  }
  async forkSandboxed(sessionId: string, opts?: { title?: string }): Promise<string> {
    const forked = await this.engine.forkSession(sessionId, opts?.title ? { title: opts.title } : undefined);
    this.sandboxed.add(forked.id);
    this.forks.push({ from: sessionId, id: forked.id, ...(opts?.title ? { title: opts.title } : {}) });
    return forked.id;
  }
  isTurnRunning(sessionId: string): boolean {
    return this.running.has(sessionId);
  }
  setNetworkAsker(asker: NetworkAsker | null): void {
    this.asker = asker;
  }
  listGrants(): NetworkGrantInfo[] {
    return [...this.grants];
  }
  revokeGrant(cwd: string, host: string, port: number | null): boolean {
    const at = this.grants.findIndex((g) => g.cwd === cwd && g.host === host && g.port === port);
    if (at < 0) return false;
    this.grants.splice(at, 1);
    return true;
  }
}
