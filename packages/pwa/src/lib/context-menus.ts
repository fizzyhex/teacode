// The PWA's context menus, one builder per surface, each the desktop's menu
// for the same thing (crates/teacode-ui: app.rs open_text_menu and friends)
// with its labels, order, separators and red items. Items a browser can't do
// for this device (reveal in Explorer, terminal and browser tabs, running
// scripts) are left out. Pure: each takes plain facts and returns entries.

import type { ModelHandle } from "@teacode/protocol/mentions";
import { item, SEPARATOR, tidy, type MenuEntry } from "./context-menu.ts";

/** A desktop tab's id (`ActiveTab::tab_id`): the main chat, or a subagent's. */
export function tabId(sessionId: string, subagentId: string | null): string {
  const prefix = sessionId || "none";
  return subagentId ? `${prefix}:sub:${subagentId}` : `${prefix}:chat`;
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export interface SessionRowFacts {
  id: string;
  cwd?: string | null;
  /** Owner devices start, rename and delete sessions; others only open them. */
  owner: boolean;
  /** On a device that's offline now: it can't be renamed. */
  offline?: boolean;
  title?: string;
}

/** A session row in the list (desktop: the sidebar's session row). */
export function sessionRowMenu(s: SessionRowFacts): MenuEntry[] {
  return tidy([
    item("Open", { type: "openSession", id: s.id }),
    ...(s.owner
      ? [item("Rename", { type: "renameSession", id: s.id, title: s.title ?? "" }, { icon: "pencil-simple", disabled: s.offline })]
      : []),
    ...(s.owner ? [item("New session", { type: "newSession" }, { icon: "plus" })] : []),
    SEPARATOR,
    item("Copy session ID", { type: "copy", text: s.id, what: "Session ID" }, { icon: "copy" }),
    ...(s.cwd ? [item("Copy working directory", { type: "copy", text: s.cwd, what: "Path" })] : []),
    SEPARATOR,
    ...(s.owner
      ? [item("Delete session…", { type: "deleteSession", id: s.id }, { icon: "trash", danger: true })]
      : []),
  ]);
}

// ---------------------------------------------------------------------------
// Messages and replies
// ---------------------------------------------------------------------------

/** What sits under the pointer in a reply or message, with its own actions. */
export type LinkHit =
  | { kind: "url"; url: string }
  | { kind: "script"; path: string }
  | { kind: "prompt"; text: string }
  | { kind: "reply"; text: string; canSend: boolean }
  | { kind: "color"; raw: string }
  | { kind: "tab"; id: string }
  | { kind: "model"; handle: ModelHandle; text: string }
  | { kind: "instance"; subagentId: string; text: string }
  /** A device pill: its name, and the ssh command when one is known. */
  | { kind: "device"; deviceId: string; name: string; ssh: string | null };

function linkItems(link: LinkHit): MenuEntry[] {
  switch (link.kind) {
    case "url":
      return [
        item("Open link", { type: "openUrl", url: link.url }),
        item("Copy link address", { type: "copy", text: link.url, what: "Link" }),
      ];
    case "script":
      // Scripts run from the desktop: only the path travels.
      return [item("Copy script path", { type: "copy", text: link.path, what: "Path" })];
    case "prompt":
      return [item("Copy prompt", { type: "copy", text: link.text, what: "Prompt" })];
    case "reply":
      return [
        ...(link.canSend ? [item("Send this reply", { type: "sendReply", text: link.text })] : []),
        item("Copy reply text", { type: "copy", text: link.text, what: "Reply" }),
      ];
    case "color":
      return [item("Copy colour", { type: "copy", text: link.raw, what: "Colour" })];
    case "tab":
      return [item("Copy Tab ID", { type: "copy", text: link.id, what: "Tab ID" })];
    case "model":
      return [
        item("Show model", { type: "showModel", handle: link.handle }),
        item("Copy handle", { type: "copy", text: link.text, what: "Handle" }),
      ];
    case "instance":
      return [
        item("Open subagent", { type: "openSubagent", id: link.subagentId }),
        item("Copy handle", { type: "copy", text: link.text, what: "Handle" }),
      ];
    case "device":
      return [
        item("Mention", { type: "mentionDevice", deviceId: link.deviceId }, { icon: "at" }),
        item("Open Devices", { type: "openDevices", deviceId: link.deviceId }),
        SEPARATOR,
        item("Copy name", { type: "copy", text: link.name, what: "Name" }, { icon: "copy" }),
        ...(link.ssh ? [item("Copy ssh command", { type: "copy", text: link.ssh, what: "ssh command" })] : []),
      ];
  }
}

/** A model, subagent or device pill: its own actions only. */
export function pillMenu(link: LinkHit): MenuEntry[] {
  return tidy(linkItems(link));
}

export interface TextMenuFacts {
  hasSelection: boolean;
  /** Quoting goes into the composer: only where this device may chat. */
  canQuote: boolean;
  /** "section", "message" or "code": the last group's "Copy …". */
  copyWhat: "section" | "message" | "code";
  copyText: string;
  link?: LinkHit | null;
  /** A reply's own file (desktop: copy its path, open it in a tab). */
  section?: { path: string; displayPath: string } | null;
}

/** Right-click in a reply, a message or a code block (desktop: open_text_menu). */
export function textMenu(f: TextMenuFacts): MenuEntry[] {
  return tidy([
    item("Copy", { type: "copySelection" }, { disabled: !f.hasSelection }),
    item("Select All", { type: "selectAll" }),
    ...(f.hasSelection && f.canQuote ? [item("Quote in reply", { type: "quoteSelection" })] : []),
    SEPARATOR,
    ...(f.link ? linkItems(f.link) : []),
    SEPARATOR,
    item(`Copy ${f.copyWhat}`, { type: "copy", text: f.copyText, what: f.copyWhat[0]!.toUpperCase() + f.copyWhat.slice(1) }),
    ...(f.section
      ? [
          item("Copy file path", { type: "copy", text: f.section.displayPath, what: "Path" }),
          item("Open in tab", { type: "openSectionFile", path: f.section.path, display: f.section.displayPath }),
        ]
      : []),
  ]);
}

export interface UserMessageFacts {
  id: string;
  text: string;
  unread: boolean;
  mine: boolean;
  canSendNow: boolean;
  hasSelection: boolean;
  canQuote: boolean;
  link?: LinkHit | null;
}

/**
 * A sent message. One still waiting to be read gets its own actions (send it
 * now; edit or retract your own); any other is text (desktop: the same split).
 */
export function userMessageMenu(m: UserMessageFacts): MenuEntry[] {
  const ownUnread = m.unread && m.mine;
  if (m.unread && (m.canSendNow || ownUnread)) {
    return tidy([
      ...(m.canSendNow ? [item("Send now", { type: "sendUnreadNow", messageId: m.id }, { icon: "paper-plane-right-fill" })] : []),
      ...(ownUnread
        ? [
            item("Edit", { type: "editUnread", messageId: m.id }, { icon: "pencil-simple" }),
            item("Retract", { type: "retractUnread", messageId: m.id }, { icon: "x", danger: true }),
          ]
        : []),
      SEPARATOR,
      item("Copy message", { type: "copy", text: m.text, what: "Message" }, { icon: "copy" }),
    ]);
  }
  return textMenu({ hasSelection: m.hasSelection, canQuote: m.canQuote, copyWhat: "message", copyText: m.text, link: m.link });
}

// ---------------------------------------------------------------------------
// Files, pictures, tools
// ---------------------------------------------------------------------------

export interface FileChipFacts {
  path: string;
  /** The full path, as the daemon resolved it (shown on hover). */
  full: string;
  /** There and a file (not a folder, not missing or withheld). */
  openable: boolean;
  /** Opens in the file viewer (text and code); else a new browser tab. */
  viewable: boolean;
  hasSelection: boolean;
}

/**
 * A file or path chip (desktop: linked_file_menu). "Open in new tab" is the
 * viewer for text and code, a browser tab for the rest; "Open in default app"
 * hands the file to this device. Folders open on the computer that has them.
 */
export function fileChipMenu(f: FileChipFacts): MenuEntry[] {
  return tidy([
    ...(f.openable ? [item("Open in new tab", { type: "openFileTab", path: f.path }, { icon: "file" })] : []),
    ...(f.openable && f.viewable ? [item("Open in default app", { type: "openFileApp", path: f.path }, { icon: "download-simple" })] : []),
    item("Copy path", { type: "copy", text: f.full, what: "Path" }, { icon: "copy" }),
    ...(f.hasSelection ? [SEPARATOR, item("Copy selection", { type: "copySelection" })] : []),
  ]);
}

/** A picture in the transcript (desktop: open_image_menu, less Reveal and the terminal). */
export function imageMenu(f: { path: string; canView: boolean }): MenuEntry[] {
  return tidy([
    ...(f.canView ? [item("View fullscreen", { type: "viewImage" }, { icon: "magnifying-glass" })] : []),
    item("Copy image", { type: "copyImage" }, { icon: "copy" }),
    item("Copy file path", { type: "copy", text: f.path, what: "Path" }, { icon: "copy" }),
    SEPARATOR,
    item("Open in default app", { type: "openFileApp", path: f.path }),
  ]);
}

/**
 * A tool call's row (desktop: the tool row, less "Open in terminal tab").
 * A running command or subagent its agent waits on can be moved to the
 * background by whoever may drive (`tool.background`); tools no request can
 * move (a Codex or ACP agent's own commands) don't offer it.
 */
export function toolRowMenu(t: {
  id?: string;
  status?: string;
  canBackground?: boolean;
  command?: string | null;
  logPath?: string | null;
  canDrive?: boolean;
}): MenuEntry[] {
  const movable = Boolean(t.id && t.status === "running" && t.canBackground && t.canDrive);
  return tidy([
    ...(movable ? [item("Move to background", { type: "backgroundTool", toolId: t.id! }, { icon: "stack" }), SEPARATOR] : []),
    ...(t.command ? [item("Copy command", { type: "copy", text: t.command, what: "Command" }, { icon: "copy" })] : []),
    ...(t.logPath ? [item("Copy log path", { type: "copy", text: t.logPath, what: "Log path" }, { icon: "copy" })] : []),
  ]);
}

/** The file viewer's header (desktop: the viewer tab's menu, less mention, reveal and tab id). */
export function viewerMenu(v: { path: string; full: string }): MenuEntry[] {
  return tidy([
    item("Copy path", { type: "copy", text: v.full, what: "Path" }, { icon: "copy" }),
    item("Open in default app", { type: "openFileApp", path: v.path }, { icon: "download-simple" }),
    SEPARATOR,
    item("Close tab", { type: "closeViewer" }, { icon: "x" }),
  ]);
}

// ---------------------------------------------------------------------------
// Scheduled messages
// ---------------------------------------------------------------------------

export interface ScheduledFacts {
  id: string;
  missed: boolean;
  /** Your own message: its text can change. */
  canEditText: boolean;
  /** Its place among the "after this turn" items, -1 when it waits on something else. */
  turnEndIndex: number;
  turnEndCount: number;
}

/** A scheduled message in the tray (desktop: the scheduled row's menu). */
export function scheduledItemMenu(s: ScheduledFacts): MenuEntry[] {
  const reorder = s.turnEndIndex >= 0 && s.turnEndCount > 1;
  return tidy([
    item("Send now", { type: "scheduleSendNow", itemId: s.id }, { icon: "paper-plane-right-fill" }),
    item(s.missed ? "Reschedule" : "Edit trigger", { type: "scheduleEditTrigger", itemId: s.id }, { icon: "calendar-blank" }),
    ...(s.canEditText ? [item("Edit text", { type: "scheduleEditText", itemId: s.id }, { icon: "pencil-simple" })] : []),
    ...(reorder
      ? [
          SEPARATOR,
          item("Move up", { type: "scheduleMove", itemId: s.id, index: Math.max(0, s.turnEndIndex - 1) }, {
            icon: "caret-up",
            disabled: s.turnEndIndex === 0,
          }),
          item("Move down", { type: "scheduleMove", itemId: s.id, index: Math.min(s.turnEndIndex + 1, s.turnEndCount - 1) }, {
            icon: "caret-down",
            disabled: s.turnEndIndex + 1 >= s.turnEndCount,
          }),
        ]
      : []),
    SEPARATOR,
    item("Remove", { type: "scheduleRemove", itemId: s.id }, { icon: "x", danger: true }),
  ]);
}

// ---------------------------------------------------------------------------
// Around the transcript
// ---------------------------------------------------------------------------

/** The transcript's empty space (desktop: the chat background). */
export function transcriptMenu(f: { hasSelection: boolean; owner: boolean }): MenuEntry[] {
  return tidy([
    item("Copy", { type: "copySelection" }, { disabled: !f.hasSelection }),
    item("Select All", { type: "selectAll" }),
    SEPARATOR,
    item("Scroll to bottom", { type: "scrollToBottom" }, { icon: "arrow-down" }),
    ...(f.owner ? [item("New session", { type: "newSession" }, { icon: "plus" })] : []),
  ]);
}

/** The Main or a subagent's pill above the transcript (desktop: its tab). */
export function subagentTabMenu(f: { sessionId: string; subagentId: string | null; owner: boolean; title?: string }): MenuEntry[] {
  const main = f.subagentId === null;
  return tidy([
    ...(main && f.owner
      ? [item("Rename session", { type: "renameSession", id: f.sessionId, title: f.title ?? "" }, { icon: "pencil-simple" })]
      : []),
    item("Copy Tab ID", { type: "copy", text: tabId(f.sessionId, f.subagentId), what: "Tab ID" }, { icon: "copy" }),
    ...(main && f.owner ? [SEPARATOR, item("New session", { type: "newSession" }, { icon: "plus" })] : []),
  ]);
}

/** The connection cup (desktop: the title bar's daemon dot). Owner only. */
export function connectionMenu(f: { owner: boolean }): MenuEntry[] {
  return f.owner ? [item("Devices…", { type: "openDevices" }, { icon: "laptop" })] : [];
}
