// Which tip a transcript shows. No zod here: the PWA imports it (see tips.ts).
import type { TipInfo } from "./tips.ts";
import { isPeerSessionRef } from "./session-ref.ts";

/**
 * The one tip (teacode's own, for this device) a transcript shows at its end,
 * if any: one being run or just run first (so its outcome shows), then the
 * newest. Only in a session on this device: a tip is about the machine it was
 * raised on, not the linked one whose session is open.
 */
export function deviceTip(tips: readonly TipInfo[], sessionId: string | null): TipInfo | null {
  if (!sessionId || isPeerSessionRef(sessionId)) return null;
  const newest = (list: readonly TipInfo[]) =>
    list.reduce<TipInfo | null>((best, t) => (!best || t.createdAt > best.createdAt ? t : best), null);
  return newest(tips.filter((t) => t.state !== "open")) ?? newest(tips);
}
