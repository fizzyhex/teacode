import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { showToast } from "../state/store.ts";
import { Icon, type IconName } from "./Icon.tsx";

export type ActionTone = "default" | "leaf" | "danger";

export interface MessageActionItem {
  id: string;
  label: string;
  icon: IconName;
  tone?: ActionTone;
  disabled?: boolean;
  /** Two-tap confirm is waiting for its second tap: shown in the danger state with the tooltip held open. */
  armed?: boolean;
  onAction: () => void;
}

const LONG_PRESS_MS = 450;
const HOVER_DELAY_MS = 280;
const TOUCH_TIP_HOLD_MS = 1400;
const MOVE_CANCEL_PX = 10;
/** Room a tooltip keeps from the edges of the area it shows in. */
const TIP_EDGE_PX = 8;

/**
 * Keep an open tooltip inside the transcript (or the window): nudge it
 * sideways off an edge, and show it under the button when there's no room above.
 */
function useTipPlacement(open: boolean, label: string) {
  const tipRef = useRef<HTMLSpanElement | null>(null);
  const [placement, setPlacement] = useState<{ dx: number; below: boolean }>({ dx: 0, below: false });

  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!open || !tip) {
      setPlacement((p) => (p.dx === 0 && !p.below ? p : { dx: 0, below: false }));
      return;
    }
    const area = tip.closest(".transcript-scroll")?.getBoundingClientRect() ?? {
      left: 0,
      right: document.documentElement.clientWidth,
      top: 0,
    };
    const button = tip.parentElement?.getBoundingClientRect();
    const rect = tip.getBoundingClientRect();
    // Measured as placed by the stylesheet alone, before any nudge of ours.
    const left = rect.left - placement.dx;
    const right = rect.right - placement.dx;
    let dx = 0;
    if (left < area.left + TIP_EDGE_PX) dx = area.left + TIP_EDGE_PX - left;
    else if (right > area.right - TIP_EDGE_PX) dx = area.right - TIP_EDGE_PX - right;
    const below = Boolean(button && button.top - rect.height - TIP_EDGE_PX < area.top);
    if (dx !== placement.dx || below !== placement.below) setPlacement({ dx, below });
  }, [open, label]);

  return { tipRef, ...placement };
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }

  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    el.style.pointerEvents = "none";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function useCopyFeedback(durationMs = 1500): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const triggerCopy = useCallback(
    (text: string) => {
      void copyTextToClipboard(text).then((ok) => {
        if (!ok) {
          showToast("Could not copy to clipboard.");
          return;
        }
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          setCopied(false);
          timerRef.current = null;
        }, durationMs);
      });
    },
    [durationMs],
  );

  return [copied, triggerCopy];
}

/** Returns true if a tap landed on an interactive child or while selecting text. */
export function shouldIgnoreMessageTap(target: EventTarget | null): boolean {
  if (typeof window !== "undefined") {
    const sel = window.getSelection?.()?.toString();
    if (sel && sel.length > 0) return true;
  }
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'a, button, input, textarea, select, label, summary, [role="button"], [role="toolbar"]',
    ),
  );
}

function ActionIconButton({
  item,
  tipAlign,
}: {
  item: MessageActionItem;
  tipAlign: "left" | "center" | "right";
}) {
  const [tipVisible, setTipVisible] = useState(false);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const longPressedRef = useRef(false);
  const suppressClickRef = useRef(false);

  const clearTimers = useCallback(() => {
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const handlePointerDown = (e: PointerEvent) => {
    if (e.pointerType !== "touch" || item.disabled) return;
    clearTimers();
    longPressedRef.current = false;
    suppressClickRef.current = false;
    startPosRef.current = { x: e.clientX, y: e.clientY };

    pressTimerRef.current = setTimeout(() => {
      pressTimerRef.current = null;
      longPressedRef.current = true;
      suppressClickRef.current = true;
      setTipVisible(true);
    }, LONG_PRESS_MS);
  };

  const handlePointerMove = (e: PointerEvent) => {
    if (e.pointerType !== "touch" || !pressTimerRef.current || !startPosRef.current) return;
    const dx = e.clientX - startPosRef.current.x;
    const dy = e.clientY - startPosRef.current.y;
    if (dx * dx + dy * dy > MOVE_CANCEL_PX * MOVE_CANCEL_PX) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
      startPosRef.current = null;
    }
  };

  const finishTouch = (e: PointerEvent) => {
    if (e.pointerType !== "touch") return;
    if (pressTimerRef.current) {
      clearTimeout(pressTimerRef.current);
      pressTimerRef.current = null;
    }
    startPosRef.current = null;

    if (longPressedRef.current) {
      longPressedRef.current = false;
      if (hideTimerRef.current) clearTimeout(hideTimerRef.current);
      hideTimerRef.current = setTimeout(() => {
        setTipVisible(false);
        hideTimerRef.current = null;
      }, TOUCH_TIP_HOLD_MS);
      // Clear click suppression after the synthetic click window passes.
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 350);
    }
  };

  const handlePointerEnter = (e: PointerEvent) => {
    if (e.pointerType === "touch" || item.disabled) return;
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      setTipVisible(true);
    }, HOVER_DELAY_MS);
  };

  const handlePointerLeave = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setTipVisible(false);
  };

  const handleClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      e.preventDefault();
      return;
    }
    clearTimers();
    setTipVisible(false);
    item.onAction();
  };

  const toneClass =
    item.armed
      ? " msg-action-btn-danger msg-action-btn-armed"
      : item.tone === "leaf"
      ? " msg-action-btn-leaf"
      : item.tone === "danger"
        ? " msg-action-btn-danger"
        : "";

  const tipOpen = tipVisible || Boolean(item.armed);
  const { tipRef, dx, below } = useTipPlacement(tipOpen, item.label);

  const tipClass = [
    "msg-action-tip",
    tipAlign === "left"
      ? "msg-action-tip-left"
      : tipAlign === "right"
        ? "msg-action-tip-right"
        : "msg-action-tip-center",
    tipOpen ? "msg-action-tip-open" : "",
    below ? "msg-action-tip-below" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      type="button"
      class={`msg-action-btn${toneClass}`}
      aria-label={item.label}
      disabled={item.disabled}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={finishTouch}
      onPointerCancel={finishTouch}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onFocus={(e) => {
        if ((e.currentTarget as HTMLButtonElement).matches?.(":focus-visible")) {
          setTipVisible(true);
        }
      }}
      onBlur={() => {
        clearTimers();
        setTipVisible(false);
      }}
      onContextMenu={(e) => e.preventDefault()}
      onClick={handleClick}
    >
      <Icon name={item.icon} class="icon-xs" />
      <span
        ref={tipRef}
        class={tipClass}
        style={dx ? { "--tip-dx": `${dx}px` } : undefined}
        role="tooltip"
        aria-hidden={!tipOpen}
      >
        {item.label}
      </span>
    </button>
  );
}

export function MessageActionBar({
  actions,
  align,
  visible,
  docked = false,
  ariaLabel = "Message actions",
}: {
  actions: MessageActionItem[];
  align: "left" | "right";
  visible: boolean;
  /** Floats in the slot the transcript keeps under its last item instead of taking room below the message. */
  docked?: boolean;
  ariaLabel?: string;
}) {
  if (actions.length === 0) return null;

  const wrapClass = [
    "msg-action-bar-wrap",
    align === "right" ? "msg-action-bar-right" : "msg-action-bar-left",
    visible ? (docked ? "msg-action-bar-visible msg-action-bar-docked" : "msg-action-bar-visible") : "msg-action-bar-hover",
  ].join(" ");

  return (
    <div class={wrapClass} role="toolbar" aria-label={ariaLabel} onClick={(e) => e.stopPropagation()}>
      <div class="msg-action-bar">
        {actions.map((item, idx) => {
          const tipAlign =
            align === "left" && idx === 0
              ? "left"
              : align === "right" && idx === actions.length - 1
                ? "right"
                : "center";
          return <ActionIconButton key={item.id} item={item} tipAlign={tipAlign} />;
        })}
      </div>
    </div>
  );
}
