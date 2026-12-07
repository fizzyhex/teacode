import { useEffect, useRef, useState } from "preact/hooks";
import { isContextMenuKey, LongPress } from "../lib/send-menu.ts";
import { Icon } from "./Icon.tsx";
import { useDismiss } from "./useDismiss.ts";

/**
 * The composer's send button. A tap or click sends; a long press (touch),
 * right-click (mouse) or Shift+F10 / the context-menu key opens a small menu
 * with "Send without follow-up".
 */
export function SendButton({
  disabled,
  busy,
  onSend,
  onSendWithoutFollowUp,
}: {
  disabled: boolean;
  busy: boolean;
  onSend: () => void;
  onSendWithoutFollowUp: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [focusItem, setFocusItem] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const itemRef = useRef<HTMLButtonElement | null>(null);
  const pointerTypeRef = useRef<string>("mouse");
  const pressRef = useRef<LongPress | null>(null);
  pressRef.current ??= new LongPress(() => {
    navigator.vibrate?.(10);
    setFocusItem(false);
    setMenuOpen(true);
  });
  const press = pressRef.current;

  useDismiss(wrapRef, menuOpen, () => {
    // Escape from the menu item: back to the button, as with any menu.
    if (itemRef.current && document.activeElement === itemRef.current) buttonRef.current?.focus();
    setMenuOpen(false);
  });

  useEffect(() => () => press.cancel(), [press]);
  useEffect(() => {
    if (menuOpen && focusItem) itemRef.current?.focus();
  }, [menuOpen, focusItem]);
  // Nothing to send any more: nothing to send without follow-up either.
  useEffect(() => {
    if (disabled) setMenuOpen(false);
  }, [disabled]);

  const openFromKeyboard = () => {
    setFocusItem(true);
    setMenuOpen(true);
  };

  const pick = () => {
    setMenuOpen(false);
    buttonRef.current?.focus();
    onSendWithoutFollowUp();
  };

  return (
    <div class="send-wrap" ref={wrapRef}>
      <button
        ref={buttonRef}
        type="button"
        class="btn-circle btn-circle-send"
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onPointerDown={(e) => {
          pointerTypeRef.current = e.pointerType;
          if (e.pointerType === "mouse") press.cancel();
          else press.down(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => press.move(e.clientX, e.clientY)}
        onPointerUp={() => press.up()}
        onPointerCancel={() => press.cancel()}
        onContextMenu={(e) => {
          e.preventDefault();
          if (disabled) return;
          // A touch long press can raise this before our own timer fires: the
          // click that ends the press must not send.
          if (pointerTypeRef.current !== "mouse") press.markFired();
          setFocusItem(false);
          setMenuOpen(true);
        }}
        onKeyDown={(e) => {
          if (isContextMenuKey(e)) {
            e.preventDefault();
            openFromKeyboard();
          }
        }}
        onClick={() => {
          if (!press.takeClick()) return;
          if (menuOpen) {
            setMenuOpen(false);
            return;
          }
          onSend();
        }}
        title={busy ? "Send steer (hold for more)" : "Send message (hold for more)"}
        aria-label={busy ? "Send steer" : "Send message"}
      >
        <Icon name="paper-plane-right-fill" />
      </button>

      {menuOpen && (
        <div class="popover send-menu" role="menu" aria-label="Send options">
          <button
            ref={itemRef}
            type="button"
            class="menu-item"
            role="menuitem"
            title="No reply now and no turn used: the agent reads it at its next turn"
            onClick={pick}
            onKeyDown={(e) => {
              if (e.key === "Escape" || e.key === "Tab") {
                setMenuOpen(false);
                buttonRef.current?.focus();
                if (e.key === "Escape") e.preventDefault();
              }
            }}
          >
            <Icon name="bell-slash" class="icon-sm" />
            <span>Send without follow-up</span>
          </button>
        </div>
      )}
    </div>
  );
}
