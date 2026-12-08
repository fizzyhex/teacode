import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/** A just-enough DOM for the overlay check: positioned boxes, a hit test, and the few element members it reads. */
interface FakeEl {
  tagName: string;
  id: string;
  innerText: string;
  textContent: string;
  attrs: Record<string, string>;
  style: Record<string, string>;
  rect: { left: number; top: number; right: number; bottom: number };
  parentElement: FakeEl | null;
  getAttribute(n: string): string | null;
  hasAttribute(n: string): boolean;
  matches(sel: string): boolean;
  querySelector(sel: string): unknown;
  getBoundingClientRect(): FakeEl["rect"];
}

function fakeEl(init: {
  tag?: string;
  id?: string;
  text?: string;
  attrs?: Record<string, string>;
  style?: Record<string, string>;
  rect?: [number, number, number, number];
  parent?: FakeEl | null;
  hasMain?: boolean;
  modal?: boolean;
}): FakeEl {
  const [l, t, r, b] = init.rect ?? [0, 0, 1280, 800];
  const el: FakeEl = {
    tagName: (init.tag ?? "div").toUpperCase(),
    id: init.id ?? "",
    innerText: init.text ?? "",
    textContent: init.text ?? "",
    attrs: init.attrs ?? {},
    style: { display: "block", visibility: "visible", opacity: "1", position: "static", zIndex: "auto", ...init.style },
    rect: { left: l, top: t, right: r, bottom: b },
    parentElement: init.parent ?? null,
    getAttribute: (n) => el.attrs[n] ?? null,
    hasAttribute: (n) => n in el.attrs,
    matches: (sel) => sel === ":modal" && Boolean(init.modal),
    querySelector: () => (init.hasMain ? {} : null),
    getBoundingClientRect: () => el.rect,
  };
  return el;
}

const SNIPPET = join(import.meta.dir, "..", "..", "..", "..", "crates", "teacode-ui", "src", "browser_overlay.js");

/** Runs the snippet the desktop injects into every browser tab (shared with `tc browser page`) against a stub page. */
async function overlayCheck(opts: { top: FakeEl | null; byId?: Record<string, FakeEl>; vw?: number; vh?: number }): Promise<string> {
  const src = await Bun.file(SNIPPET).text();
  const doc = {
    body: { tagName: "BODY" },
    documentElement: { tagName: "HTML" },
    elementFromPoint: () => opts.top,
    getElementById: (id: string) => opts.byId?.[id] ?? null,
  };
  const run = new Function("document", "innerWidth", "innerHeight", "getComputedStyle", `${src}\nreturn tcOverlay();`);
  return run(doc, opts.vw ?? 1280, opts.vh ?? 800, (el: FakeEl) => el.style) as string;
}

describe("tc browser page overlay check", () => {
  test("names a top-layer dialog by aria-label, role and id", async () => {
    const dialog = fakeEl({
      tag: "dialog",
      id: "cc",
      text: "We value your privacy Consent Manage options",
      attrs: { open: "", "aria-label": "Cookie consent" },
      rect: [340, 200, 940, 600],
      modal: true,
    });
    const button = fakeEl({ tag: "button", text: "Consent", parent: dialog, rect: [400, 500, 500, 540] });
    expect(await overlayCheck({ top: button })).toBe('dialog "Cookie consent" #cc');
  });

  test("a fixed, raised layer over most of the viewport counts, named by a few words of its text", async () => {
    const wall = fakeEl({
      attrs: { role: "dialog" },
      text: "2048.org asks for your consent to use your personal data to: Store and/or access information",
      style: { position: "fixed", zIndex: "2147483647" },
    });
    const inner = fakeEl({ tag: "p", text: "x", parent: wall, rect: [500, 300, 700, 340] });
    const out = await overlayCheck({ top: inner });
    expect(out).toBe('dialog "2048.org asks for your consent to use yo..."');
    expect(out).not.toContain("\n");
  });

  test("aria-labelledby supplies the name when there is no aria-label", async () => {
    const title = fakeEl({ tag: "h2", text: "Subscribe to our newsletter" });
    const modal = fakeEl({
      attrs: { "aria-modal": "true", "aria-labelledby": "t1" },
      rect: [300, 150, 980, 650],
      style: { position: "fixed", zIndex: "50" },
    });
    expect(await overlayCheck({ top: modal, byId: { t1: title } })).toBe('overlay "Subscribe to our newsletter"');
  });

  test("says nothing for an ordinary page, a small sticky header, or a low or unraised layer", async () => {
    expect(await overlayCheck({ top: null })).toBe("");
    expect(await overlayCheck({ top: fakeEl({ tag: "p", text: "hello" }) })).toBe("");
    const header = fakeEl({ tag: "header", text: "Menu", rect: [0, 0, 1280, 60], style: { position: "fixed", zIndex: "999" } });
    expect(await overlayCheck({ top: header })).toBe("");
    const lowZ = fakeEl({ text: "Banner", style: { position: "fixed", zIndex: "1" } });
    expect(await overlayCheck({ top: lowZ })).toBe("");
    const unraised = fakeEl({ text: "Banner", style: { position: "static", zIndex: "999" } });
    expect(await overlayCheck({ top: unraised })).toBe("");
  });

  test("ignores an app shell holding the main content, a text-less canvas, hidden layers and a zero-size viewport", async () => {
    const shell = fakeEl({ text: "App", style: { position: "fixed", zIndex: "100" }, hasMain: true });
    expect(await overlayCheck({ top: shell })).toBe("");
    const canvas = fakeEl({ tag: "canvas", style: { position: "fixed", zIndex: "100" } });
    expect(await overlayCheck({ top: canvas })).toBe("");
    const hidden = fakeEl({ text: "Consent", style: { position: "fixed", zIndex: "100", opacity: "0" } });
    expect(await overlayCheck({ top: hidden })).toBe("");
    const closed = fakeEl({ tag: "dialog", text: "Closed", modal: true, style: { display: "none" } });
    expect(await overlayCheck({ top: closed })).toBe("");
    const wall = fakeEl({ text: "Consent", style: { position: "fixed", zIndex: "100" } });
    expect(await overlayCheck({ top: wall, vw: 0, vh: 0 })).toBe("");
  });
});
