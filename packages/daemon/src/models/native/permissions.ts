import { randomUUID } from "node:crypto";
import type { DaemonEvent, PermissionOption, PermissionRequest } from "@teacode/protocol";

export type PermissionAsk = Omit<PermissionRequest, "requestId" | "createdAt">;

/** A vendor agent's question tool call, e.g. Claude's AskUserQuestion input. */
export interface VendorQuestion {
  sessionId: string;
  subagentId?: string;
  providerId: string;
  /** The tool's raw input (`{ questions: [...] }`). */
  input: unknown;
}

/**
 * Shows the questions and resolves with the result once the user answers or
 * dismisses: `answers` keyed by question text (several picks joined with ", "),
 * or null when dismissed. Throws when the input isn't a valid question set;
 * resolves `{ aborted: true }` when `signal` aborts first.
 */
export type VendorQuestionHandler = (
  question: VendorQuestion,
  signal?: AbortSignal,
) => Promise<{ answers: Record<string, string> } | { dismissed: string } | { aborted: true }>;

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
 *
 * Approval prompts are off by default (`/approvals` turns them on): vendor
 * agents then act freely, like TeaCode's own agent, and every ask is answered
 * at once with the agent's own allow option, without a card or a push.
 */
export class PermissionBroker {
  private readonly waiters = new Map<string, Waiter>();
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  private readonly alwaysAllowed = new Set<string>();
  private enabled: boolean;

  constructor(opts: { enabled?: boolean } = {}) {
    this.enabled = opts.enabled ?? false;
  }

  /** Whether vendor agents' approval prompts reach the user. */
  get approvalsEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Turns approval prompts on or off for every session. Turning them off
   * allows every open request; turning them on applies to the next request.
   * Emits `approvals.updated` when the setting changes.
   */
  setApprovalsEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      for (const waiter of [...this.waiters.values()]) waiter.resolve(autoAllowOption(waiter.request.options));
    }
    this.emit({ type: "approvals.updated", enabled });
  }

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
    if (!this.enabled) return Promise.resolve(signal?.aborted ? null : autoAllowOption(ask.options));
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

  /**
   * Where vendor agents' own question tools (Claude's AskUserQuestion) go:
   * the engine shows them as `tc ask` cards. Null (tests, no engine): such
   * tools are refused and the agent asks in its reply instead.
   */
  questionHandler: VendorQuestionHandler | null = null;

  private rememberKey(ask: PermissionAsk): string | null {
    if (!ask.kind) return null;
    return `${ask.sessionId}:${ask.subagentId ?? ""}:${ask.providerId}:${ask.kind}`;
  }

  private emit(event: DaemonEvent): void {
    for (const l of this.listeners) l(event);
  }
}

/**
 * The option that lets the action run when approvals are off. A one-time
 * allow is preferred so the agent doesn't remember a grant of its own and
 * keep skipping prompts after `/approvals` turns them back on.
 */
export function autoAllowOption(options: PermissionOption[]): string | null {
  return (options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always"))?.optionId ?? null;
}

/** Standard four-way choice for agents that only take allow/deny. */
export function standardPermissionOptions(opts: { allowAlways: boolean }): PermissionOption[] {
  const out: PermissionOption[] = [{ optionId: "allow", name: "Allow", kind: "allow_once" }];
  if (opts.allowAlways) out.push({ optionId: "allow_always", name: "Always allow", kind: "allow_always" });
  out.push({ optionId: "deny", name: "Deny", kind: "reject_once" });
  return out;
}
