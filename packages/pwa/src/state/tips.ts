// Tips: decisions left for the owner (built-in detectors, `tc tip`), one card
// at a time over the composer. Owner only; never part of any model's context.
import { computed, signal } from "@preact/signals";
import { pickTip } from "@teacode/protocol/tip-pick";
import type { DaemonEvent, TipInfo } from "../lib/protocol.ts";
import { activeSession, isOwner, rpc, showToast } from "./store.ts";

/** Every tip the daemon lists (open, running, just run). */
export const tips = signal<TipInfo[]>([]);

/** The one tip to show in the open session. */
export const shownTip = computed<TipInfo | null>(() =>
  isOwner.value ? pickTip(tips.value, activeSession.value?.id ?? null) : null,
);

export async function loadTips(): Promise<void> {
  try {
    const list = await rpc.call<TipInfo[]>("tips.list", {});
    tips.value = Array.isArray(list) ? list : [];
  } catch {
    // Older daemons have no tips.
    tips.value = [];
  }
}

export function applyTipsEvent(event: DaemonEvent): boolean {
  if (event.type !== "tips.updated") return false;
  tips.value = event.tips;
  return true;
}

function replace(tip: TipInfo): void {
  tips.value = tips.value.map((t) => (t.id === tip.id ? tip : t));
}

export async function acceptTip(id: string): Promise<void> {
  try {
    const tip = await rpc.call<TipInfo>("tip.accept", { tipId: id });
    if (tip) replace(tip);
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Couldn't run that.");
  }
}

/** "Not now", or "Don't show again" with `forever`. Also closes a run's card. */
export async function dismissTip(id: string, forever = false): Promise<void> {
  const before = tips.value;
  tips.value = before.filter((t) => t.id !== id);
  try {
    await rpc.call("tip.dismiss", { tipId: id, forever });
  } catch (err) {
    tips.value = before;
    showToast(err instanceof Error ? err.message : "Couldn't close that tip.");
  }
}
