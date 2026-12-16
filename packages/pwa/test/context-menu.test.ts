import { describe, expect, test } from "bun:test";
import { edgeItem, hasItems, menuPresentation, placeMenu, SEPARATOR, stepItem, tidy, item, type MenuEntry, type MenuItem } from "../src/lib/context-menu.ts";
import {
  connectionMenu,
  fileChipMenu,
  imageMenu,
  pillMenu,
  scheduledItemMenu,
  sessionRowMenu,
  subagentTabMenu,
  tabId,
  textMenu,
  toolRowMenu,
  transcriptMenu,
  userMessageMenu,
  viewerMenu,
} from "../src/lib/context-menus.ts";
import { bindLongPress, PRESSING_CLASS } from "../src/lib/long-press.ts";

/** A menu as the desktop draws it: labels, with "—" for separators and "!" for red items. */
function shape(entries: MenuEntry[]): string[] {
  return entries.map((e) => (e.kind === "separator" ? "—" : `${e.danger ? "!" : ""}${e.label}${e.disabled ? " (off)" : ""}`));
}

function find(entries: MenuEntry[], label: string): MenuItem {
  const e = entries.find((x): x is MenuItem => x.kind === "item" && x.label === label);
  if (!e) throw new Error(`no ${label}`);
  return e;
}

describe("menu model", () => {
  test("tidy drops leading, trailing and doubled separators", () => {
    const a = item("A", { type: "newSession" });
    const b = item("B", { type: "newSession" });
    expect(tidy([SEPARATOR, a, SEPARATOR, SEPARATOR, b, SEPARATOR])).toEqual([a, SEPARATOR, b]);
    expect(tidy([SEPARATOR, SEPARATOR])).toEqual([]);
    expect(hasItems([SEPARATOR])).toBe(false);
  });

  test("arrow keys step over separators and disabled items, wrapping", () => {
    const entries: MenuEntry[] = [
      item("A", { type: "newSession" }),
      SEPARATOR,
      item("B", { type: "newSession" }, { disabled: true }),
      item("C", { type: "newSession" }),
    ];
    expect(stepItem(entries, -1, 1)).toBe(0);
    expect(stepItem(entries, 0, 1)).toBe(3);
    expect(stepItem(entries, 3, 1)).toBe(0);
    expect(stepItem(entries, -1, -1)).toBe(3);
    expect(stepItem(entries, 0, -1)).toBe(3);
    expect(edgeItem(entries, 1)).toBe(0);
    expect(edgeItem(entries, -1)).toBe(3);
    expect(stepItem([SEPARATOR], -1, 1)).toBe(-1);
  });

  test("a menu opens below-right of the pointer, flips when there's no room, and stays on screen", () => {
    const vp = { w: 400, h: 800 };
    expect(placeMenu({ x: 10, y: 10 }, { w: 200, h: 300 }, vp)).toEqual({ left: 10, top: 10 });
    // Near the right edge: opens to the left of the pointer.
    expect(placeMenu({ x: 380, y: 10 }, { w: 200, h: 300 }, vp)).toEqual({ left: 180, top: 10 });
    // Near the bottom: opens above.
    expect(placeMenu({ x: 10, y: 700 }, { w: 200, h: 300 }, vp)).toEqual({ left: 10, top: 400 });
    // Fits neither way: pressed inside the margins.
    expect(placeMenu({ x: 150, y: 100 }, { w: 380, h: 300 }, { w: 400, h: 800 })).toEqual({ left: 12, top: 100 });
    expect(placeMenu({ x: 10, y: 300 }, { w: 200, h: 700 }, vp)).toEqual({ left: 10, top: 92 });
  });

  test("a finger on a phone gets a sheet; everything else a menu at the pointer", () => {
    expect(menuPresentation("touch", 390)).toBe("sheet");
    expect(menuPresentation("touch", 1024)).toBe("popover");
    expect(menuPresentation("mouse", 390)).toBe("popover");
    expect(menuPresentation("keyboard", 390)).toBe("popover");
  });
});

describe("menus match the desktop's", () => {
  test("session row: open, rename, new, copy ids, then a red delete", () => {
    const m = sessionRowMenu({ id: "s-1", cwd: "C:/work", owner: true, title: "Fix it" });
    expect(shape(m)).toEqual(["Open", "Rename", "New session", "—", "Copy session ID", "Copy working directory", "—", "!Delete session…"]);
    expect(find(m, "Rename").action).toEqual({ type: "renameSession", id: "s-1", title: "Fix it" });
    // A session on a device that's offline can't be renamed now.
    expect(find(sessionRowMenu({ id: "s-1", owner: true, offline: true }), "Rename").disabled).toBe(true);
    // Delete goes at once, with Undo (as a swipe's Delete), so it doesn't ask twice.
    expect(find(m, "Delete session…").confirm).toBeUndefined();
    expect(find(m, "Delete session…").action).toEqual({ type: "deleteSession", id: "s-1" });
    expect(find(m, "Copy working directory").action).toEqual({ type: "copy", text: "C:/work", what: "Path" });
    // No folder, and not the owner: nothing to start or delete.
    expect(shape(sessionRowMenu({ id: "s-1", owner: false }))).toEqual(["Open", "—", "Copy session ID"]);
  });

  test("a message waiting to be read: send now, edit, retract, copy", () => {
    const base = { id: "m-1", text: "hi", unread: true, mine: true, canSendNow: true, hasSelection: false, canQuote: true };
    expect(shape(userMessageMenu(base))).toEqual(["Send now", "Edit", "!Retract", "—", "Copy message"]);
    // Someone else's, which this device may still send now.
    expect(shape(userMessageMenu({ ...base, mine: false }))).toEqual(["Send now", "—", "Copy message"]);
    // Sent without follow-up: no send now, but still yours to edit.
    expect(shape(userMessageMenu({ ...base, canSendNow: false }))).toEqual(["Edit", "!Retract", "—", "Copy message"]);
  });

  test("a read message is text: copy, select all, quote with a selection, copy message", () => {
    const base = { id: "m-1", text: "hi", unread: false, mine: true, canSendNow: false, hasSelection: false, canQuote: true };
    expect(shape(userMessageMenu(base))).toEqual(["Copy (off)", "Select All", "—", "Copy message"]);
    expect(shape(userMessageMenu({ ...base, hasSelection: true }))).toEqual(["Copy", "Select All", "Quote in reply", "—", "Copy message"]);
    // A guest who can't chat can't quote.
    expect(shape(userMessageMenu({ ...base, hasSelection: true, canQuote: false }))).toEqual(["Copy", "Select All", "—", "Copy message"]);
  });

  test("a reply: text items, the link's own, then the section's", () => {
    const m = textMenu({
      hasSelection: false,
      canQuote: true,
      copyWhat: "section",
      copyText: "# Hi",
      link: { kind: "url", url: "https://example.com" },
      section: { path: "/home/me/.chat/s/response-1.md", displayPath: "~/.chat/s/response-1.md" },
    });
    expect(shape(m)).toEqual([
      "Copy (off)",
      "Select All",
      "—",
      "Open link",
      "Copy link address",
      "—",
      "Copy section",
      "Copy file path",
      "Open in tab",
    ]);
    expect(find(m, "Copy section").action).toEqual({ type: "copy", text: "# Hi", what: "Section" });
    // Desktop-only link actions (run, stage, focus a tab) leave just the copy.
    const script = textMenu({ hasSelection: false, canQuote: true, copyWhat: "code", copyText: "ls", link: { kind: "script", path: "a.sh" } });
    expect(shape(script)).toEqual(["Copy (off)", "Select All", "—", "Copy script path", "—", "Copy code"]);
    const reply = textMenu({ hasSelection: false, canQuote: false, copyWhat: "section", copyText: "", link: { kind: "reply", text: "yes", canSend: false } });
    expect(shape(reply)).toContain("Copy reply text");
    expect(shape(reply)).not.toContain("Send this reply");
  });

  test("pills: show the model or open the subagent, and copy the handle", () => {
    const handle = { provider: "claude-code", model: "opus" };
    expect(shape(pillMenu({ kind: "model", handle, text: '@model:"claude-code/opus"' }))).toEqual(["Show model", "Copy handle"]);
    expect(pillMenu({ kind: "model", handle, text: "x" })[0]).toMatchObject({ action: { type: "showModel", handle } });
    expect(shape(pillMenu({ kind: "instance", subagentId: "sub-1", text: "@Opus #1" }))).toEqual(["Open subagent", "Copy handle"]);
  });

  test("file chips: open in a tab, in the device's app, copy the path (no reveal)", () => {
    const base = { path: "src/a.ts", full: "C:/w/src/a.ts", openable: true, viewable: true, hasSelection: false };
    expect(shape(fileChipMenu(base))).toEqual(["Open in new tab", "Open in default app", "Copy path"]);
    expect(find(fileChipMenu(base), "Copy path").action).toEqual({ type: "copy", text: "C:/w/src/a.ts", what: "Path" });
    expect(shape(fileChipMenu({ ...base, viewable: false }))).toEqual(["Open in new tab", "Copy path"]);
    expect(shape(fileChipMenu({ ...base, openable: false, hasSelection: true }))).toEqual(["Copy path", "—", "Copy selection"]);
  });

  test("pictures, tool rows, the viewer", () => {
    expect(shape(imageMenu({ path: "a.png", canView: true }))).toEqual(["View fullscreen", "Copy image", "Copy file path", "—", "Open in default app"]);
    expect(shape(imageMenu({ path: "a.svg", canView: false }))[0]).toBe("Copy image");
    expect(shape(toolRowMenu({ command: "ls", logPath: "/tmp/l" }))).toEqual(["Copy command", "Copy log path"]);
    expect(toolRowMenu({})).toEqual([]);
    // A running tool its agent waits on: whoever may drive can move it to the background.
    const running = { id: "sh-1", status: "running", canBackground: true, command: "ls", canDrive: true };
    expect(shape(toolRowMenu(running))).toEqual(["Move to background", "—", "Copy command"]);
    expect(toolRowMenu(running)[0]).toMatchObject({ action: { type: "backgroundTool", toolId: "sh-1" } });
    expect(shape(toolRowMenu({ ...running, canDrive: false }))).toEqual(["Copy command"]);
    expect(shape(toolRowMenu({ ...running, status: "backgrounded" }))).toEqual(["Copy command"]);
    // A Codex or ACP agent's own command: no request moves it.
    expect(shape(toolRowMenu({ ...running, canBackground: undefined }))).toEqual(["Copy command"]);
    expect(shape(viewerMenu({ path: "a.ts", full: "C:/a.ts" }))).toEqual(["Copy path", "Open in default app", "—", "Close tab"]);
  });

  test("scheduled messages: send, trigger, text, reorder among turn-end items, red remove", () => {
    const base = { id: "q-1", missed: false, canEditText: true, turnEndIndex: 0, turnEndCount: 3 };
    const m = scheduledItemMenu(base);
    expect(shape(m)).toEqual(["Send now", "Edit trigger", "Edit text", "—", "Move up (off)", "Move down", "—", "!Remove"]);
    expect(find(m, "Move down").action).toEqual({ type: "scheduleMove", itemId: "q-1", index: 1 });
    expect(shape(scheduledItemMenu({ ...base, turnEndIndex: 2 }))).toContain("Move down (off)");
    expect(shape(scheduledItemMenu({ ...base, missed: true, canEditText: false, turnEndIndex: -1, turnEndCount: 0 }))).toEqual([
      "Send now",
      "Reschedule",
      "—",
      "!Remove",
    ]);
  });

  test("the chat background, tabs and the connection", () => {
    expect(shape(transcriptMenu({ hasSelection: true, owner: true }))).toEqual(["Copy", "Select All", "—", "Scroll to bottom", "New session"]);
    expect(tabId("s-1", null)).toBe("s-1:chat");
    expect(tabId("s-1", "sub-2")).toBe("s-1:sub:sub-2");
    expect(shape(subagentTabMenu({ sessionId: "s-1", subagentId: "sub-2", owner: true }))).toEqual(["Copy Tab ID"]);
    expect(shape(subagentTabMenu({ sessionId: "s-1", subagentId: null, owner: true }))).toEqual(["Rename session", "Copy Tab ID", "—", "New session"]);
    expect(shape(subagentTabMenu({ sessionId: "s-1", subagentId: null, owner: false }))).toEqual(["Copy Tab ID"]);
    expect(shape(connectionMenu({ owner: true }))).toEqual(["Devices…"]);
    expect(connectionMenu({ owner: false })).toEqual([]);
  });
});

/** Just enough of an element for bindLongPress: it is its own target, and every selector matches it but `editable`. */
class FakeEl extends EventTarget {
  classes = new Set<string>();
  classList = { add: (c: string) => this.classes.add(c), remove: (c: string) => this.classes.delete(c) };
  isConnected = true;
  constructor(private editable = false) {
    super();
  }
  closest(sel: string) {
    return sel.includes("textarea") ? (this.editable ? this : null) : this;
  }
  contains() {
    return true;
  }
}

function pointer(type: string, init: { x?: number; y?: number; pointerType?: string } = {}): Event {
  return Object.assign(new Event(type, { cancelable: true }), {
    pointerType: init.pointerType ?? "touch",
    isPrimary: true,
    clientX: init.x ?? 0,
    clientY: init.y ?? 0,
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("long-press binding", () => {
  test("a held finger opens the menu with what it touched, and the element is unselectable only while pressed", async () => {
    const root = new FakeEl();
    const opened: Array<[number, number]> = [];
    const off = bindLongPress(root as unknown as HTMLElement, ".x", (_el, x, y, origin) => {
      expect(origin).toBe(root as unknown as Element);
      opened.push([x, y]);
    });
    root.dispatchEvent(pointer("pointerdown", { x: 5, y: 6 }));
    expect(root.classes.has(PRESSING_CLASS)).toBe(true);
    await wait(560);
    expect(opened).toEqual([[5, 6]]);
    // The click as the finger lifts belongs to the long-press.
    const click = pointer("click");
    root.dispatchEvent(pointer("pointerup"));
    root.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(root.classes.has(PRESSING_CLASS)).toBe(false);
    off();
  });

  test("a finger held on long after the menu opened still doesn't click as it lifts", async () => {
    const root = new FakeEl();
    const off = bindLongPress(root as unknown as HTMLElement, ".x", () => true);
    root.dispatchEvent(pointer("pointerdown"));
    await wait(1500);
    root.dispatchEvent(pointer("pointerup"));
    const click = pointer("click");
    root.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    // The next tap is a tap.
    await wait(450);
    const later = pointer("click");
    root.dispatchEvent(later);
    expect(later.defaultPrevented).toBe(false);
    off();
  });

  test("a scroll (moving past the tolerance) cancels it and gives the text back", async () => {
    const root = new FakeEl();
    let fired = 0;
    const off = bindLongPress(root as unknown as HTMLElement, ".x", () => void fired++);
    root.dispatchEvent(pointer("pointerdown", { x: 0, y: 0 }));
    root.dispatchEvent(pointer("pointermove", { x: 0, y: 14 }));
    expect(root.classes.has(PRESSING_CLASS)).toBe(false);
    await wait(560);
    expect(fired).toBe(0);
    off();
  });

  test("a mouse, a text box, or a press an inner menu took are left alone", async () => {
    let fired = 0;
    const root = new FakeEl();
    const off = bindLongPress(root as unknown as HTMLElement, ".x", () => void fired++);
    root.dispatchEvent(pointer("pointerdown", { pointerType: "mouse" }));
    const box = new FakeEl(true);
    const offBox = bindLongPress(box as unknown as HTMLElement, ".x", () => void fired++);
    box.dispatchEvent(pointer("pointerdown"));
    // A chip's own long-press claims the press; the message around it lets it be.
    const inner = new FakeEl();
    let innerFired = 0;
    const offInner = bindLongPress(inner as unknown as HTMLElement, ".x", () => void innerFired++);
    const down = pointer("pointerdown");
    inner.dispatchEvent(down);
    root.dispatchEvent(down);
    await wait(560);
    expect(fired).toBe(0);
    expect(innerFired).toBe(1);
    off();
    offBox();
    offInner();
  });
});
