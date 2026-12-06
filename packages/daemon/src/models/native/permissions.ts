import { randomUUID } from "node:crypto";
import type { DaemonEvent, PermissionOption, PermissionRequest } from "@teacode/protocol";

export type PermissionAsk = Omit<PermissionRequest, "requestId" | "createdAt">;

interface Waiter {
  request: PermissionRequest;
  resolve: (optionId: string | null) => void;
}

/**
 * Relays approval prompts from vendor agents (ACP `session/request_permission`,
 * Claude `can_use_tool`, Codex `requestApproval`) to the TeaCode UI as
 * permission cards, and resolves them with the option the user picks.
 *
 * "Always allow" choices are remembered per session, provider and tool kind,
 * so a provider that has no memory of its own (Claude in stream-json mode)
 * still stops asking.
 */
export class PermissionBroker {
  private readonly waiters = new Map<string, Waiter>();
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  private readonly alwaysAllowed = new Set<string>();

  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  pending(sessionId?: string): PermissionRequest[] {
    return [...this.waiters.values()]
      .map((w) => w.request)
      .filter((r) => !sessionId || r.sessionId === sessionId);
  }

  /**
   * Asks the user. Resolves with the chosen `optionId`, or `null` if the
   * request was cancelled (turn stopped, client gone).
   */
  ask(ask: PermissionAsk, signal?: AbortSignal): Promise<string | null> {
    const rememberKey = this.rememberKey(ask);
    if (rememberKey && this.alwaysAllowed.has(rememberKey)) {
      const allow = ask.options.find((o) => o.kind === "allow_always") ?? ask.options.find((o) => o.kind === "allow_once");
      if (allow) return Promise.resolve(allow.optionId);
    }
    if (signal?.aborted) return Promise.resolve(null);

    const request: PermissionRequest = {
      ...ask,
      requestId: randomUUID(),
      createdAt: new Date().toISOString(),
    };
    return new Promise((resolve) => {
      const finish = (optionId: string | null) => {
        if (!this.waiters.delete(request.requestId)) return;
        signal?.removeEventListener("abort", onAbort);
        const chosen = ask.options.find((o) => o.optionId === optionId);
        if (chosen?.kind === "allow_always" && rememberKey) this.alwaysAllowed.add(rememberKey);
        this.emit({
          type: "permission.resolved",
          sessionId: request.sessionId,
          requestId: request.requestId,
          optionId,
        });
        resolve(optionId);
      };
      const onAbort = () => finish(null);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.set(request.requestId, { request, resolve: finish });
      this.emit({ type: "permission.requested", sessionId: request.sessionId, request });
    });
  }

  respond(requestId: string, optionId: string | null): boolean {
    const waiter = this.waiters.get(requestId);
    if (!waiter) return false;
    if (optionId !== null && !waiter.request.options.some((o) => o.optionId === optionId)) {
      throw new Error(`Unknown permission option ${optionId}`);
    }
    waiter.resolve(optionId);
    return true;
  }

  /** Cancels every open request for a session (turn stopped). */
  cancelSession(sessionId: string, subagentId?: string): void {
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.request.sessionId !== sessionId) continue;
      if (subagentId !== undefined && waiter.request.subagentId !== subagentId) continue;
      waiter.resolve(null);
    }
  }

  private rememberKey(ask: PermissionAsk): string | null {
    if (!ask.kind) return null;
    return `${ask.sessionId}:${ask.subagentId ?? ""}:${ask.providerId}:${ask.kind}`;
  }

  private emit(event: DaemonEvent): void {
    for (const l of this.listeners) l(event);
  }
}

/** Standard four-way choice for agents that only take allow/deny. */
export function standardPermissionOptions(opts: { allowAlways: boolean }): PermissionOption[] {
  const out: PermissionOption[] = [{ optionId: "allow", name: "Allow", kind: "allow_once" }];
  if (opts.allowAlways) out.push({ optionId: "allow_always", name: "Always allow", kind: "allow_always" });
  out.push({ optionId: "deny", name: "Deny", kind: "reject_once" });
  return out;
}
