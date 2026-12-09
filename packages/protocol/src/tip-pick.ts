// Which tip a client shows. No zod here: the PWA imports it (see tips.ts).
import type { TipInfo } from "./tips.ts";

/**
 * The one tip a client shows: one being run or just run comes first (so its
 * result shows), then the session's own newest, then this device's newest.
 * `sessionId` is the open session (null: none open).
 */
export function pickTip(tips: readonly TipInfo[], sessionId: string | null): TipInfo | null {
  const visible = tips.filter(
    (t) => t.state !== "dismissed" && (!t.sessionId || t.sessionId === sessionId),
  );
  const newest = (list: TipInfo[]) =>
    list.reduce<TipInfo | null>((best, t) => (!best || t.createdAt > best.createdAt ? t : best), null);
  return (
    newest(visible.filter((t) => t.state !== "open")) ??
    newest(visible.filter((t) => t.sessionId)) ??
    newest(visible)
  );
}
