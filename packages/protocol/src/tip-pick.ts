// Which tips a transcript shows. No zod here: the PWA imports it (see tips.ts).
import type { TipInfo } from "./tips.ts";
import { isPeerSessionRef } from "./session-ref.ts";

/**
 * The agent tips that sit in a transcript, each where its agent left it:
 * the open session's (and, in a subagent's tab, that subagent's) that aren't
 * closed. A successful one stays as a one-line note; the daemon lists it.
 */
export function sessionTips(
  tips: readonly TipInfo[],
  sessionId: string | null,
  subagentId: string | null = null,
): TipInfo[] {
  if (!sessionId) return [];
  return tips.filter(
    (t) =>
      t.sessionId === sessionId &&
      (t.subagentId ?? null) === subagentId &&
      t.state !== "dismissed",
  );
}

/**
 * The one device-wide tip (teacode's own) a transcript shows at its end, if
 * any: one being run or just run first (so its outcome shows), then the
 * newest. Only in a session on this device: a tip is about the machine it
 * was raised on, not the linked one whose session is open. While the session
 * has an agent tip of its own unresolved, teacode's waits (stays hidden) so at
 * most one decision shows; one being run or just run is never pulled away.
 */
export function deviceTip(tips: readonly TipInfo[], sessionId: string | null): TipInfo | null {
  if (!sessionId || isPeerSessionRef(sessionId)) return null;
  const visible = tips.filter((t) => !t.sessionId && t.state !== "dismissed");
  const newest = (list: TipInfo[]) =>
    list.reduce<TipInfo | null>((best, t) => (!best || t.createdAt > best.createdAt ? t : best), null);
  const pick = newest(visible.filter((t) => t.state !== "open")) ?? newest(visible);
  return pick && (pick.state === "open" || pick.state === "failed") && hasOpenAgentTip(tips, sessionId) ? null : pick;
}

/** The session's own transcript has an agent tip still to decide (not done, not dismissed). */
export function hasOpenAgentTip(tips: readonly TipInfo[], sessionId: string): boolean {
  return sessionTips(tips, sessionId).some((t) => t.source === "agent" && t.state !== "done");
}
