import { randomUUID } from "node:crypto";
import type { ApprovalMode, DaemonEvent, ModelInfo, PermissionOption, PermissionRequest, ToolReview } from "@teacode/protocol";

export type PermissionAsk = Omit<PermissionRequest, "requestId" | "createdAt">;

/** What an approval policy makes of an ask: settle it now, or show the user a card. */
export type PolicyOutcome =
  | { kind: "allow"; review?: ToolReview }
  | { kind: "deny"; message: string; review: ToolReview }
  /** `timeoutMs`: deny when nobody answers by then (an unavailable reviewer's escalation). */
  | { kind: "card"; review?: ToolReview; timeoutMs?: number };

/** What a vendor agent runs with (see claude-code.ts, codex.ts). */
export interface VendorApprovalPlan {
  mode: ApprovalMode;
  /** The agent's own reviewer is on (Claude's auto mode, Codex auto-review). */
  ownReviewer: boolean;
  /** The model the agent's own reviewer should use (Claude: CLAUDE_CODE_AUTO_MODE_MODEL). */
  reviewerModel?: ModelInfo;
}

/** An Anthropic-compatible endpoint in the daemon for teacode's models. */
export interface VendorModelGateway {
  /** Null before the daemon listens. */
  baseUrl(): string | null;
  /** The model id Claude asks for to reach `model`. */
  register(model: ModelInfo): string;
}

/** Decides each vendor ask before any card (see PermissionBroker.policy). */
export interface ApprovalPolicy {
  decide(ask: PermissionAsk, signal?: AbortSignal): Promise<PolicyOutcome>;
  vendorPlan(sessionId: string, providerId: string): Promise<VendorApprovalPlan>;
  /** The agent's own reviewer refused to start (e.g. a model Claude's auto mode won't take): teacode's stands in. */
  ownReviewerUnavailable(sessionId: string, providerId: string, reason: string): void;
}

/** The option chosen, and for a refusal the message the agent gets. */
export interface AskDecision {
  optionId: string | null;
  message?: string;
  review?: ToolReview;
}

/** "Strata reviewer", "Claude Code's classifier"... the muted label on a card or a review mark. */
export function reviewerLabel(review: ToolReview): string {
  if (review.by === "teacode") return review.model ? `${review.model} reviewer` : "teacode reviewer";
  if (review.by === "claude-code") return "Claude Code's classifier";
  if (review.by === "codex") return "Codex auto-review";
  if (review.by === "user") return "You";
  return review.model ?? review.by;
}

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

  /**
   * Decides each ask before any card: the protected-process guard, then the
   * session's approval mode (see approvals/). Without one, `enabled` decides.
   */
  policy: ApprovalPolicy | null = null;

  /** How a vendor agent should run for a session (its permission flags). */
  async vendorPlan(sessionId: string, providerId: string): Promise<VendorApprovalPlan> {
    if (this.policy) return this.policy.vendorPlan(sessionId, providerId);
    return { mode: this.enabled ? "manual" : "unrestricted", ownReviewer: false };
  }

  ownReviewerUnavailable(sessionId: string, providerId: string, reason: string): void {
    this.policy?.ownReviewerUnavailable(sessionId, providerId, reason);
  }

  /** Serves teacode's models to Claude Code as Anthropic models (its auto-mode classifier); see approvals/anthropic-gateway.ts. */
  modelGateway: VendorModelGateway | null = null;

  /** Whether vendor agents' approval prompts reach the user. */
  get approvalsEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Turns approval prompts on or off for every session. Turning them off
   * allows every open request; turning them on applies to the next request.
   * Emits `approvals.updated` when the setting changes.
   */
  setApprovalsEnabled(enabled: boolean, opts: { quiet?: boolean } = {}): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    // With a policy, it decides per session which waiting requests to let through.
    if (!enabled && !this.policy) {
      for (const waiter of [...this.waiters.values()]) if (modeGated(waiter.request)) waiter.resolve(autoAllowOption(waiter.request.options));
    }
    if (!opts.quiet) this.emit({ type: "approvals.updated", enabled, mode: enabled ? "manual" : "unrestricted" });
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
  async ask(ask: PermissionAsk, signal?: AbortSignal): Promise<string | null> {
    return (await this.decide(ask, signal)).optionId;
  }

  /**
   * Like `ask`, with why: a refusal's message goes back to agents that take
   * one (Claude's `deny` message), and `review` says who decided.
   */
  async decide(ask: PermissionAsk, signal?: AbortSignal): Promise<AskDecision> {
    if (signal?.aborted) return { optionId: null };
    const outcome: PolicyOutcome = this.policy
      ? await this.policy.decide(ask, signal)
      : this.enabled
        ? { kind: "card" }
        : { kind: "allow" };
    if (outcome.kind === "deny") {
      return { optionId: rejectOption(ask.options), message: outcome.message, review: outcome.review };
    }
    if (outcome.kind === "allow") {
      return { optionId: signal?.aborted ? null : autoAllowOption(ask.options), review: outcome.review };
    }
    const rememberKey = this.rememberKey(ask);
    if (rememberKey && this.alwaysAllowed.has(rememberKey)) {
      const allow = ask.options.find((o) => o.kind === "allow_always") ?? ask.options.find((o) => o.kind === "allow_once");
      if (allow) return { optionId: allow.optionId };
    }
    const review = outcome.review;
    // An unavailable reviewer's card waits only so long: then the action is denied.
    let timedOut = false;
    const limit = outcome.timeoutMs ? new AbortController() : null;
    const timer = limit
      ? setTimeout(() => {
          timedOut = true;
          limit.abort();
        }, outcome.timeoutMs)
      : null;
    const onAbort = () => limit?.abort();
    if (limit) signal?.addEventListener("abort", onAbort, { once: true });
    const optionId = await this.showCard(cardFields(ask, review), limit?.signal ?? signal, rememberKey);
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    const chosen = ask.options.find((o) => o.optionId === optionId);
    const denied = !chosen || chosen.kind === "reject_once" || chosen.kind === "reject_always";
    if (!denied) return { optionId, review: { by: "user", decision: "allow" } };
    if (timedOut) {
      return { optionId: rejectOption(ask.options), message: "Reviewer unavailable and nobody answered.", review: { by: "teacode", decision: "deny", reason: "Reviewer unavailable and nobody answered." } };
    }
    return {
      optionId,
      message: optionId === null ? "The request was cancelled." : "The user denied this action.",
      review: { by: "user", decision: "deny" },
    };
  }

  /** Lets a waiting request through (its session no longer gates it). Cards that always ask are left alone. */
  allowPending(requestId: string): boolean {
    const waiter = this.waiters.get(requestId);
    if (!waiter || !modeGated(waiter.request)) return false;
    waiter.resolve(autoAllowOption(waiter.request.options));
    return true;
  }

  /**
   * Shows a card for an action teacode's own loop wants to run (Ask me, or an
   * escalation in Approve for me): true when the user allows it.
   */
  async confirm(
    ask: Omit<PermissionAsk, "options">,
    review: ToolReview | undefined,
    signal?: AbortSignal,
    opts: { options?: PermissionOption[] } = {},
  ): Promise<{ allowed: boolean; always: boolean }> {
    const options = opts.options ?? standardPermissionOptions({ allowAlways: true });
    const optionId = await this.showCard(cardFields({ ...ask, options }, review), signal, null);
    const chosen = options.find((o) => o.optionId === optionId);
    return {
      allowed: chosen?.kind === "allow_once" || chosen?.kind === "allow_always",
      always: chosen?.kind === "allow_always",
    };
  }

  /** A request still waiting for an answer. */
  request(requestId: string): PermissionRequest | undefined {
    return this.waiters.get(requestId)?.request;
  }

  /** Shows a permission card and waits for the user's choice (null: cancelled). */
  private showCard(ask: PermissionAsk, signal: AbortSignal | undefined, rememberKey: string | null): Promise<string | null> {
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

/** A card's reason line and muted reviewer label (none for the user's own Manual approvals). */
function cardFields(ask: PermissionAsk, review: ToolReview | undefined): PermissionAsk {
  return {
    ...ask,
    ...(review?.reason ? { reviewReason: review.reason } : {}),
    ...(review && review.by !== "user" ? { reviewer: reviewerLabel(review) } : {}),
  };
}

/**
 * Whether a waiting card follows the approvals mode. The Discord proxy's
 * consent cards (and any card with a named respondent) always ask: switching
 * approvals off, or a session to unrestricted, never answers them.
 */
export function modeGated(request: Pick<PermissionRequest, "providerId" | "respondent">): boolean {
  return request.providerId !== "discord" && !request.respondent;
}

/**
 * Whether someone may answer a card: the owner always; with a `respondent`,
 * only that author besides the owner; without one, anyone the session lets answer.
 */
export function mayRespond(request: Pick<PermissionRequest, "respondent">, who: { owner: boolean; id?: string }): boolean {
  if (who.owner || !request.respondent) return true;
  return who.id !== undefined && who.id === request.respondent.id;
}

/** The option that refuses (null when the agent offers none: the request is cancelled instead). */
export function rejectOption(options: PermissionOption[]): string | null {
  return (options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always"))?.optionId ?? null;
}

/** Standard four-way choice for agents that only take allow/deny. */
export function standardPermissionOptions(opts: { allowAlways: boolean }): PermissionOption[] {
  const out: PermissionOption[] = [{ optionId: "allow", name: "Allow", kind: "allow_once" }];
  if (opts.allowAlways) out.push({ optionId: "allow_always", name: "Always allow", kind: "allow_always" });
  out.push({ optionId: "deny", name: "Deny", kind: "reject_once" });
  return out;
}
