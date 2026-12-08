// One context menu for the whole app (the desktop's right-click menus, on the
// web): `useContextMenu` binds a surface, `ContextMenuHost` (in App) shows
// whichever menu is open. A mouse opens it with the right button (Shift+right
// click keeps the browser's own), a finger by holding still (lib/long-press.ts),
// the keyboard with the context-menu key or Shift+F10 on the focused element.
// At a pointer it's a menu by the pointer, kept on screen; opened by a finger
// on a phone it's a sheet from the bottom edge (lib/context-menu.ts).

import { signal } from "@preact/signals";
import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  edgeItem,
  hasItems,
  isContextMenuKey,
  menuPresentation,
  placeMenu,
  stepItem,
  type MenuAction,
  type MenuEntry,
  type MenuItem,
} from "../lib/context-menu.ts";
import { bindLongPress } from "../lib/long-press.ts";
import { runMenuAction } from "./context-menu-actions.tsx";
import { Icon, type IconName } from "./Icon.tsx";

/** What a surface hands over to open its menu. */
export interface MenuRequest {
  entries: MenuEntry[];
  /** The menu's name for screen readers ("Session", "File"). */
  label: string;
  /** A line atop the sheet (what the menu is for), when it helps. */
  title?: string;
  sessionId?: string;
  /** What "Select All" selects. */
  selectRoot?: HTMLElement | null;
  /** The element the menu is about (a chip, a picture): actions act on it. */
  target?: HTMLElement | null;
  /** Handles actions that belong to the surface (start editing in place); true when it did. */
  handle?: (action: MenuAction) => boolean;
}

type Opener = "mouse" | "touch" | "pen" | "keyboard";

interface OpenMenu extends MenuRequest {
  x: number;
  y: number;
  opener: Opener;
  presentation: "sheet" | "popover";
  returnFocus: HTMLElement | null;
  /** Bumped on every open, so a menu opened over another starts fresh. */
  seq: number;
}

export const openMenu = signal<OpenMenu | null>(null);
let seq = 0;

export function openContextMenu(req: MenuRequest, at: { x: number; y: number }, opener: Opener, from?: Element | null): void {
  if (!hasItems(req.entries)) return;
  const focused = (from ?? document.activeElement) as HTMLElement | null;
  openMenu.value = {
    ...req,
    x: at.x,
    y: at.y,
    opener,
    presentation: menuPresentation(opener, window.innerWidth),
    returnFocus: focused instanceof HTMLElement ? focused : null,
    seq: ++seq,
  };
}

export function closeContextMenu(restoreFocus = false): void {
  const m = openMenu.value;
  if (!m) return;
  openMenu.value = null;
  if (restoreFocus && m.returnFocus?.isConnected) m.returnFocus.focus({ preventScroll: true });
}

/** Whether text is selected now (the menus' Copy and Quote). */
export function hasTextSelection(): boolean {
  const sel = typeof window !== "undefined" ? window.getSelection?.() : null;
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim());
}

function pointerKind(e: Event): Opener {
  const t = (e as PointerEvent).pointerType;
  return t === "touch" || t === "pen" ? t : "mouse";
}

/**
 * Gives `ref`'s element context menus. `resolve` gets what was pressed (the
 * innermost element) and returns the menu for it, or null to leave the
 * browser's own. `longPress` names the elements a held finger opens a menu
 * on (others keep the system's long-press).
 */
export function useContextMenu(
  ref: RefObject<HTMLElement | null>,
  resolve: (origin: Element) => MenuRequest | null,
  opts: { longPress?: string } = {},
): void {
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;
  const longPress = opts.longPress;
  const bound = useRef<{ el: HTMLElement; longPress?: string; off: () => void } | null>(null);

  // Bound again whenever the element changes (a picture that finished loading is a new one).
  useEffect(() => {
    const el = ref.current;
    if (bound.current && bound.current.el === el && bound.current.longPress === longPress) return;
    bound.current?.off();
    bound.current = el ? { el, longPress, off: bindContextMenu(el, resolveRef, longPress) } : null;
  });
  useEffect(
    () => () => {
      bound.current?.off();
      bound.current = null;
    },
    [],
  );
}

function bindContextMenu(
  root: HTMLElement,
  resolveRef: { current: (origin: Element) => MenuRequest | null },
  longPress: string | undefined,
): () => void {
  {
    let keyedAt = -Infinity;
    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      // Just opened from the keyboard: this is the same request.
      if (performance.now() - keyedAt < 400) {
        e.preventDefault();
        return;
      }
      const kind = pointerKind(e);
      // Shift+right-click: the browser's own menu (spelling, translate, inspect).
      if (e.shiftKey && kind === "mouse") return;
      const origin = e.target as Element | null;
      if (!origin || !root.contains(origin)) return;
      const req = resolveRef.current(origin);
      if (!req || !hasItems(req.entries)) return;
      e.preventDefault();
      e.stopPropagation();
      if (kind === "touch") navigator.vibrate?.(8);
      openContextMenu(req, { x: e.clientX, y: e.clientY }, kind, origin);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isContextMenuKey(e)) return;
      const origin = e.target as HTMLElement | null;
      if (!origin || !root.contains(origin)) return;
      const req = resolveRef.current(origin);
      if (!req || !hasItems(req.entries)) return;
      e.preventDefault();
      e.stopPropagation();
      keyedAt = performance.now();
      const r = origin.getBoundingClientRect();
      openContextMenu(req, { x: r.left + Math.min(16, r.width / 2), y: r.bottom }, "keyboard", origin);
    };
    root.addEventListener("contextmenu", onContextMenu);
    root.addEventListener("keydown", onKeyDown);
    const unbind = longPress
      ? bindLongPress(root, longPress, (_el, x, y, origin) => {
          const req = resolveRef.current(origin);
          if (!req || !hasItems(req.entries)) return false;
          openContextMenu(req, { x, y }, "touch", origin);
          return true;
        })
      : null;
    return () => {
      root.removeEventListener("contextmenu", onContextMenu);
      root.removeEventListener("keydown", onKeyDown);
      unbind?.();
    };
  }
}

// ---------------------------------------------------------------------------
// The menu
// ---------------------------------------------------------------------------

export function ContextMenuHost() {
  const m = openMenu.value;
  if (!m) return null;
  return <MenuView key={m.seq} menu={m} />;
}

function MenuView({ menu }: { menu: OpenMenu }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const [active, setActive] = useState(-1);
  const [armed, setArmed] = useState<number | null>(null);
  const sheet = menu.presentation === "sheet";
  const withIcons = menu.entries.some((e) => e.kind === "item" && e.icon);

  // Kept on screen: measured, then placed.
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el || sheet) return;
    const r = el.getBoundingClientRect();
    setPos(placeMenu({ x: menu.x, y: menu.y }, { w: r.width, h: r.height }, { w: window.innerWidth, h: window.innerHeight }));
  }, [menu, sheet]);

  // Focus moves into the menu; from the keyboard, onto its first item.
  // (Once shown: a menu still hidden while it's measured can't take focus.)
  const shown = sheet || pos !== null;
  useEffect(() => {
    if (!shown) return;
    if (menu.opener === "keyboard") setActive(edgeItem(menu.entries, 1));
    else panelRef.current?.focus({ preventScroll: true });
  }, [menu, shown]);
  useEffect(() => {
    if (active < 0 || !shown) return;
    panelRef.current?.querySelector<HTMLElement>(`[data-ix="${active}"]`)?.focus({ preventScroll: true });
  }, [active, shown]);

  // A tap or click elsewhere, a scroll or a resize puts it away (a sheet's backdrop takes its own taps).
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (sheet) return;
      if (e.target instanceof Node && panelRef.current?.contains(e.target)) return;
      closeContextMenu();
    };
    const onScroll = (e: Event) => {
      if (sheet || (e.target instanceof Node && panelRef.current?.contains(e.target))) return;
      closeContextMenu();
    };
    const onResize = () => closeContextMenu();
    const onBlur = () => closeContextMenu();
    // Escape wherever focus is (the menu's own keys handle it when focus is inside).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      closeContextMenu(true);
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
    };
  }, [sheet]);

  const choose = (ix: number) => {
    const entry = menu.entries[ix];
    if (!entry || entry.kind !== "item" || entry.disabled) return;
    // Asks twice: the first choice arms it.
    if (entry.confirm && armed !== ix) {
      setArmed(ix);
      setActive(ix);
      return;
    }
    closeContextMenu(menu.opener === "keyboard");
    if (menu.handle?.(entry.action)) return;
    runMenuAction(entry.action, menu);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        e.preventDefault();
        const next = stepItem(menu.entries, active, e.key === "ArrowDown" ? 1 : -1);
        if (next >= 0) setActive(next);
        return;
      }
      case "Home":
      case "End":
        e.preventDefault();
        setActive(edgeItem(menu.entries, e.key === "Home" ? 1 : -1));
        return;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        closeContextMenu(true);
        return;
      case "Tab":
        e.preventDefault();
        closeContextMenu(true);
        return;
      case "Enter":
      case " ":
        if (active >= 0) {
          e.preventDefault();
          choose(active);
        }
        return;
    }
    // A letter jumps to the next item that starts with it.
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const key = e.key.toLowerCase();
      const n = menu.entries.length;
      for (let k = 1; k <= n; k++) {
        const i = (Math.max(active, -1) + k + n) % n;
        const it = menu.entries[i];
        if (it?.kind === "item" && !it.disabled && it.label.toLowerCase().startsWith(key)) {
          setActive(i);
          break;
        }
      }
    }
  };

  const items = menu.entries.map((e, ix) => {
    if (e.kind === "separator") return <div key={`s${ix}`} class="ctx-sep" role="separator" />;
    return <MenuRow key={`i${ix}`} entry={e} ix={ix} armed={armed === ix} withIcon={withIcons} onChoose={choose} onHover={setActive} />;
  });

  const panel = (
    <div
      ref={panelRef}
      class={sheet ? "ctx-sheet" : "popover ctx-menu"}
      role="menu"
      aria-label={menu.label}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      style={sheet ? undefined : pos ? { left: `${pos.left}px`, top: `${pos.top}px` } : { left: `${menu.x}px`, top: `${menu.y}px`, visibility: "hidden" }}
    >
      {sheet && menu.title && <div class="ctx-sheet-title">{menu.title}</div>}
      {items}
    </div>
  );

  if (!sheet) return panel;
  return (
    <div
      class="ctx-sheet-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) closeContextMenu();
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {panel}
    </div>
  );
}

function MenuRow({
  entry,
  ix,
  armed,
  withIcon,
  onChoose,
  onHover,
}: {
  entry: MenuItem;
  ix: number;
  armed: boolean;
  withIcon: boolean;
  onChoose: (ix: number) => void;
  onHover: (ix: number) => void;
}) {
  const danger = entry.danger || armed;
  return (
    <button
      type="button"
      role="menuitem"
      class={danger ? "menu-item ctx-item ctx-item-danger" : "menu-item ctx-item"}
      data-ix={ix}
      tabIndex={-1}
      disabled={entry.disabled}
      aria-disabled={entry.disabled || undefined}
      onPointerMove={(e) => {
        if (e.pointerType === "mouse" && !entry.disabled) onHover(ix);
      }}
      onClick={() => onChoose(ix)}
    >
      {withIcon && (entry.icon ? <Icon name={entry.icon as IconName} class="icon-sm" /> : <span class="ctx-icon-gap" aria-hidden="true" />)}
      <span class="ctx-label">{armed && entry.confirm ? entry.confirm : entry.label}</span>
      {entry.hint && <span class="ctx-hint">{entry.hint}</span>}
    </button>
  );
}
