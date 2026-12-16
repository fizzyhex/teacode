// Context menus, the model: what a menu holds and where it goes, with no DOM.
// The desktop's right-click menus (crates/teacode-ui MenuEntry) on the web:
// right-click with a mouse, a held finger on touch, or the context-menu key
// (Shift+F10) on the focused element. The builders in lib/context-menus.ts
// fill these in; components/ContextMenu.tsx shows them.

/** An icon by name (components/Icon.tsx IconName; plain here so this file needs no JSX). */
export type MenuIcon = string;
import type { ModelHandle } from "@teacode/protocol/mentions";

export { isContextMenuKey } from "./send-menu.ts";

/** What choosing an item does: data, so the builders stay pure (components/context-menu-actions.ts runs it). */
export type MenuAction =
  | { type: "copy"; text: string; what: string }
  | { type: "copySelection" }
  | { type: "selectAll" }
  | { type: "quoteSelection" }
  // Sessions
  | { type: "openSession"; id: string }
  | { type: "newSession" }
  | { type: "renameSession"; id: string; title: string }
  | { type: "deleteSession"; id: string }
  // Sent messages waiting to be read
  | { type: "sendUnreadNow"; messageId: string }
  | { type: "editUnread"; messageId: string }
  | { type: "retractUnread"; messageId: string }
  // Running tools
  | { type: "backgroundTool"; toolId: string }
  // Files and sections
  | { type: "openFileTab"; path: string }
  | { type: "openFileApp"; path: string }
  | { type: "openSectionFile"; path: string; display: string }
  | { type: "viewImage" }
  | { type: "copyImage" }
  // Links in a reply
  | { type: "openUrl"; url: string }
  | { type: "sendReply"; text: string }
  | { type: "showModel"; handle: ModelHandle }
  | { type: "openSubagent"; id: string | null }
  // Scheduled messages
  | { type: "scheduleSendNow"; itemId: string }
  | { type: "scheduleEditTrigger"; itemId: string }
  | { type: "scheduleEditText"; itemId: string }
  | { type: "scheduleMove"; itemId: string; index: number }
  | { type: "scheduleRemove"; itemId: string }
  // Elsewhere
  | { type: "scrollToBottom" }
  | { type: "openDevices"; deviceId?: string }
  | { type: "mentionDevice"; deviceId: string }
  | { type: "closeViewer" };

export interface MenuItem {
  kind: "item";
  label: string;
  action: MenuAction;
  icon?: MenuIcon;
  /** A shortcut shown at the right, as on the desktop (only where the browser honours it). */
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Asks twice: the first choice swaps in this label (danger) and keeps the menu open. */
  confirm?: string;
}

export interface MenuSeparator {
  kind: "separator";
}

export type MenuEntry = MenuItem | MenuSeparator;

export const SEPARATOR: MenuSeparator = { kind: "separator" };

export function item(label: string, action: MenuAction, extra: Partial<Omit<MenuItem, "kind" | "label" | "action">> = {}): MenuItem {
  return { kind: "item", label, action, ...extra };
}

/** No separator first, last or twice in a row (a section that came out empty leaves none behind). */
export function tidy(entries: readonly MenuEntry[]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const e of entries) {
    if (e.kind === "separator" && (out.length === 0 || out[out.length - 1]!.kind === "separator")) continue;
    out.push(e);
  }
  while (out.length > 0 && out[out.length - 1]!.kind === "separator") out.pop();
  return out;
}

/** Whether a menu has anything to choose. */
export function hasItems(entries: readonly MenuEntry[]): boolean {
  return entries.some((e) => e.kind === "item");
}

/**
 * The next item the arrow keys land on from `from` (-1: none yet), going
 * `dir` (1 down, -1 up), wrapping, past separators and disabled items.
 * Returns -1 when nothing can be chosen.
 */
export function stepItem(entries: readonly MenuEntry[], from: number, dir: 1 | -1): number {
  const n = entries.length;
  if (n === 0) return -1;
  let i = from < 0 ? (dir === 1 ? -1 : n) : from;
  for (let k = 0; k < n; k++) {
    i = (i + dir + n) % n;
    const e = entries[i]!;
    if (e.kind === "item" && !e.disabled) return i;
  }
  return -1;
}

/** The first (`dir` 1) or last (-1) item that can be chosen, for Home and End. */
export function edgeItem(entries: readonly MenuEntry[], dir: 1 | -1): number {
  return stepItem(entries, -1, dir);
}

/** The room a menu keeps from the window's edges. */
export const MENU_MARGIN_PX = 8;

/**
 * Where a menu of `size` opened at `at` goes so it stays on screen: below
 * and right of the point as a desktop menu does, flipped above or to the left
 * when that side lacks room, and pressed inside the margins when neither fits.
 */
export function placeMenu(
  at: { x: number; y: number },
  size: { w: number; h: number },
  viewport: { w: number; h: number },
  margin = MENU_MARGIN_PX,
): { left: number; top: number } {
  const fit = (start: number, len: number, room: number, flipAt: number) => {
    if (start + len <= room - margin) return start;
    // No room after the point: open before it, if that fits.
    if (flipAt - len >= margin) return flipAt - len;
    return Math.max(margin, room - margin - len);
  };
  return {
    left: Math.round(fit(at.x, size.w, viewport.w, at.x)),
    top: Math.round(fit(at.y, size.h, viewport.h, at.y)),
  };
}

/** Below this width a touch opens a menu as a sheet from the bottom edge, in thumb reach. */
export const SHEET_MAX_WIDTH_PX = 640;

/**
 * How a menu shows: a sheet when a finger opened it on a narrow screen (a
 * small menu by a fingertip is hard to hit and hides under the hand), a menu
 * at the pointer otherwise (mouse, pen, keyboard, or a wide touch screen).
 */
export function menuPresentation(opener: "mouse" | "touch" | "pen" | "keyboard", viewportWidth: number): "sheet" | "popover" {
  return opener === "touch" && viewportWidth < SHEET_MAX_WIDTH_PX ? "sheet" : "popover";
}
