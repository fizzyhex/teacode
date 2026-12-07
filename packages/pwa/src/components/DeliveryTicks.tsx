import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { formatClockTime } from "../lib/format.ts";
import type { DeliveryState } from "../lib/protocol.ts";
import { Icon } from "./Icon.tsx";
import { useDismiss } from "./useDismiss.ts";

const LONG_PRESS_MS = 400;
const HOVER_DELAY_MS = 180;
const MOVE_CANCEL_PX = 10;

export function DeliveryTicks({
  delivery,
  sentAt,
  readAt,
}: {
  delivery?: DeliveryState;
  sentAt: string;
  readAt?: string;
}) {
  const isUnread = delivery === "unread";
  const sentTime = formatClockTime(sentAt);
  const readTime = readAt ? formatClockTime(readAt) : sentTime;

  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [hoverOpen, setHoverOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const pressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const suppressClickRef = useRef(false);

  const open = pinnedOpen || hoverOpen;

  const close = useCallback(() => {
    setPinnedOpen(false);
    setHoverOpen(false);
  }, []);

  useDismiss(wrapRef, pinnedOpen, close);

  useEffect(() => {
    return () => {
      if (pressTimerRef.current) clearTimeout(pressTimerRef.current);
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const primaryText = isUnread ? "Unread" : readTime ? `Read ${readTime}` : "Read";
  const secondaryText = isUnread
    ? sentTime
      ? `Delivered ${sentTime}`
      : null
    : readAt && sentTime
      ? `Sent ${sentTime}`
      : null;

  const ariaLabel = secondaryText ? `${primaryText} · ${secondaryText}` : primaryText;

  const handlePointerDown = (e: PointerEvent) => {
    if (e.pointerType !== "touch") return;
    if (pressTimerRef.current) clearTimeout(pressTimerRef.current);
    suppressClickRef.current = false;
    startPosRef.current = { x: e.clientX, y: e.clientY };

    pressTimerRef.current = setTimeout(() => {
      pressTimerRef.current = null;
      suppressClickRef.current = true;
      setPinnedOpen(true);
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
    if (suppressClickRef.current) {
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 350);
    }
  };

  const handlePointerEnter = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null;
      setHoverOpen(true);
    }, HOVER_DELAY_MS);
  };

  const handlePointerLeave = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setHoverOpen(false);
  };

  const handleClick = (e: MouseEvent) => {
    e.stopPropagation();
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      e.preventDefault();
      return;
    }
    setPinnedOpen((prev) => !prev);
  };

  return (
    <span class="delivery-wrap" ref={wrapRef}>
      <button
        type="button"
        class={isUnread ? "delivery-ticks delivery-ticks-unread" : "delivery-ticks delivery-ticks-read"}
        aria-label={ariaLabel}
        aria-expanded={open}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishTouch}
        onPointerCancel={finishTouch}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
        onFocus={(e) => {
          if ((e.currentTarget as HTMLButtonElement).matches?.(":focus-visible")) {
            setHoverOpen(true);
          }
        }}
        onBlur={() => setHoverOpen(false)}
        onContextMenu={(e) => e.preventDefault()}
        onClick={handleClick}
      >
        <Icon name={isUnread ? "check" : "checks"} class="icon-xs" />
      </button>

      <span class={open ? "delivery-popover delivery-popover-open" : "delivery-popover"} role="tooltip" aria-hidden={!open}>
        <span class="delivery-popover-primary">{primaryText}</span>
        {secondaryText && <span class="delivery-popover-meta">{secondaryText}</span>}
      </span>
    </span>
  );
}
