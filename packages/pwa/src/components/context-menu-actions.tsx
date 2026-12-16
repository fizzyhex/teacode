// What a context-menu item does (lib/context-menu.ts MenuAction), for the
// actions any surface shares. Surfaces handle their own first (MenuRequest.handle).

import { opensInViewer } from "@teacode/protocol/file-viewer";
import { formatDeviceHandle } from "@teacode/protocol/mentions";
import { deviceMenuFacts } from "../lib/devices.ts";
import type { MenuAction } from "../lib/context-menu.ts";
import { formatSessionHash, navigateToHash } from "../lib/routing.ts";
import { closeFileView, openFileView } from "../lib/viewer.ts";
import { composerPillRequest, openModelProfile } from "../state/composer.ts";
import {
  activeSubagentId,
  createSession,
  deleteSessionWithUndo,
  moveToolToBackground,
  openDevicesSheet,
  peers,
  retractUnreadMessage,
  scheduleMove,
  scheduleRemove,
  scheduleSendNow,
  sendChatMessage,
  sendUnreadNow,
  showToast,
  thisDevice,
} from "../state/store.ts";
import type { MenuRequest } from "./ContextMenu.tsx";
import { copyText, openSessionFile } from "./MessageBody.tsx";
import { renamingSession } from "./RenameSessionDialog.tsx";

export function runMenuAction(action: MenuAction, req: MenuRequest): void {
  const sessionId = req.sessionId ?? "";
  switch (action.type) {
    case "copy":
      void copyText(action.text, `${action.what} copied.`);
      return;
    case "copySelection": {
      const text = window.getSelection()?.toString() ?? "";
      if (text) void copyText(text, "Copied.");
      return;
    }
    case "selectAll":
      selectContents(req.selectRoot ?? req.target ?? null);
      return;
    case "quoteSelection":
      quoteInComposer(window.getSelection()?.toString() ?? "");
      return;
    case "openSession":
      navigateToHash(formatSessionHash(action.id));
      return;
    case "newSession":
      void createSession();
      return;
    case "renameSession":
      renamingSession.value = { id: action.id, title: action.title };
      return;
    case "deleteSession":
      // As a swipe's Delete: gone at once, with a few seconds to Undo.
      deleteSessionWithUndo(action.id);
      return;
    case "sendUnreadNow":
      void sendUnreadNow(action.messageId);
      return;
    case "retractUnread":
      void retractUnreadMessage(action.messageId);
      return;
    case "backgroundTool":
      void moveToolToBackground(sessionId, action.toolId);
      return;
    case "editUnread":
      // Editing happens in the message itself (its surface handles this).
      return;
    case "openFileTab":
      if (opensInViewer(action.path)) {
        openFileView({ sessionId, path: action.path, display: action.path, full: action.path, range: null });
      } else {
        void openSessionFile(sessionId, action.path);
      }
      return;
    case "openFileApp":
      void openSessionFile(sessionId, action.path);
      return;
    case "openSectionFile":
      openFileView({ sessionId, path: action.path, display: action.display, full: action.path, range: null });
      return;
    case "viewImage": {
      const img = imageOf(req.target);
      if (img) openInNewTab(img.currentSrc || img.src);
      return;
    }
    case "copyImage":
      void copyImage(imageOf(req.target));
      return;
    case "openUrl":
      openInNewTab(action.url);
      return;
    case "sendReply":
      void sendChatMessage({ text: action.text })
        .then(() => showToast("Reply sent."))
        .catch(() => {});
      return;
    case "showModel":
      openModelProfile(action.handle, req.target ?? null);
      return;
    case "openSubagent":
      activeSubagentId.value = action.id;
      return;
    case "scheduleSendNow":
      void scheduleSendNow(action.itemId);
      return;
    case "scheduleMove":
      void scheduleMove(action.itemId, action.index);
      return;
    case "scheduleRemove":
      void scheduleRemove(action.itemId);
      return;
    case "scheduleEditTrigger":
    case "scheduleEditText":
      // The tray opens its own editors (its surface handles these).
      return;
    case "scrollToBottom": {
      const scroller = document.querySelector<HTMLElement>(".transcript-scroll");
      scroller?.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
      return;
    }
    case "openDevices":
      openDevicesSheet(action.deviceId ?? null);
      return;
    case "mentionDevice": {
      const facts = deviceMenuFacts(thisDevice.value, peers.value, action.deviceId);
      composerPillRequest.value = { handle: formatDeviceHandle(action.deviceId), label: facts.name };
      return;
    }
    case "closeViewer":
      closeFileView();
      return;
  }
}

/** Selects all the text in `root` (a reply, a message, a code block). */
export function selectContents(root: Element | null): void {
  const sel = window.getSelection();
  if (!root || !sel) return;
  const range = document.createRange();
  range.selectNodeContents(root);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** The composer's text box, where quoted text goes (Composer.tsx). */
function composerBox(): HTMLTextAreaElement | null {
  return document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]');
}

/**
 * "Quote in reply": the selection as a `> ` quote at the composer's caret,
 * as the browser's own typing (one undo step, the usual input event).
 */
export function quoteInComposer(text: string): void {
  const box = composerBox();
  if (!text.trim() || !box) return;
  const quoted = `${text.replace(/\s+$/, "").split("\n").map((l) => `> ${l}`).join("\n")}\n\n`;
  box.focus();
  const at = box.selectionStart ?? box.value.length;
  const lead = at > 0 && !box.value.slice(0, at).endsWith("\n") ? "\n" : "";
  let ok = false;
  try {
    ok = document.execCommand("insertText", false, lead + quoted);
  } catch {
    ok = false;
  }
  if (!ok) {
    const end = box.selectionEnd ?? at;
    box.value = box.value.slice(0, at) + lead + quoted + box.value.slice(end);
    box.setSelectionRange(at + lead.length + quoted.length, at + lead.length + quoted.length);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

function imageOf(el: Element | null | undefined): HTMLImageElement | null {
  if (!el) return null;
  return el instanceof HTMLImageElement ? el : el.querySelector("img");
}

function openInNewTab(url: string): void {
  const a = document.createElement("a");
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  document.body.append(a);
  a.click();
  a.remove();
}

/** Puts a picture on the clipboard (as PNG, the one type every browser takes). */
async function copyImage(img: HTMLImageElement | null): Promise<void> {
  if (!img) return;
  try {
    if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") throw new Error("no clipboard");
    const png = new Promise<Blob>((resolve, reject) => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      canvas.getContext("2d")?.drawImage(img, 0, 0);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no image"))), "image/png");
    });
    // Handed over as a promise, so Safari still counts the tap as the reason.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    showToast("Image copied.");
  } catch {
    showToast("Couldn't copy the image on this device.");
  }
}
