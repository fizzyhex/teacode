import type { DaemonEvent } from "@teacode/protocol";

/**
 * The agent's guess at each session's next prompt (Claude Code's
 * `prompt_suggestion`), shown as ghost text in an empty composer.
 *
 * Clients say which sessions' composers they show (`promptSuggestions.watch`);
 * agents only predict for sessions somebody watches, the way Orca pauses
 * Claude's suggestions while no reader displays them.
 */
export class PromptSuggestions {
  private readonly current = new Map<string, string>();
  /** sessionId -> connections showing its composer. */
  private readonly watchers = new Map<string, Set<string>>();

  constructor(
    private readonly emit: (event: DaemonEvent) => void,
    private readonly setWanted: (sessionId: string, wanted: boolean) => void,
  ) {}

  /** A new suggestion from the agent. */
  offer(sessionId: string, suggestion: string): void {
    if (this.current.get(sessionId) === suggestion) return;
    this.current.set(sessionId, suggestion);
    this.emit({ type: "prompt.suggestion", sessionId, suggestion });
  }

  /** The user wrote something: the guess is stale. */
  clear(sessionId: string): void {
    if (!this.current.delete(sessionId)) return;
    this.emit({ type: "prompt.suggestion", sessionId, suggestion: null });
  }

  get(sessionId: string): string | null {
    return this.current.get(sessionId) ?? null;
  }

  /** `connId` starts or stops showing `sessionId`'s composer; returns the current suggestion. */
  watch(connId: string, sessionId: string, watching: boolean): string | null {
    let set = this.watchers.get(sessionId);
    const before = (set?.size ?? 0) > 0;
    if (watching) {
      if (!set) this.watchers.set(sessionId, (set = new Set()));
      set.add(connId);
    } else if (set) {
      set.delete(connId);
      if (set.size === 0) this.watchers.delete(sessionId);
    }
    const after = (this.watchers.get(sessionId)?.size ?? 0) > 0;
    if (before !== after) this.setWanted(sessionId, after);
    return this.get(sessionId);
  }

  /** A connection closed: it watches nothing any more. */
  unwatchAll(connId: string): void {
    for (const [sessionId, set] of [...this.watchers]) {
      if (set.has(connId)) this.watch(connId, sessionId, false);
    }
  }

  isWatched(sessionId: string): boolean {
    return (this.watchers.get(sessionId)?.size ?? 0) > 0;
  }
}
