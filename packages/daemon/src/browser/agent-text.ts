// What `tc browser` tells a model about the page, and the page-side scripts
// behind it, for the daemon's headless browser (headless.ts). Ported from the
// desktop app's crates/teacode-ui/src/browser_agent.rs and browser_input.rs, so
// both backends word their results alike and a model's instructions hold for
// either. Keep the two in step: a wording change there belongs here too.
//
//  - after `input` and `move`, a one-line digest: where focus is, whether the
//    page changed, and the new URL if it moved (`digest`);
//  - bounded `exec`: the script runs as the DevTools console runs it, with a
//    deadline, and is stopped with its timers when it runs out;
//  - nothing modal blocks the page: dialogs are answered (`dialogReply`) and
//    `window.print()` is a no-op (`NO_PRINT_JS`);
//  - `snapshot`: the accessibility tree as a compact outline whose `[eN]` refs
//    `input`/`move` accept (`renderSnapshot`).

// ---------------------------------------------------------------------------
// Snapshot refs
// ---------------------------------------------------------------------------

/** `e12` -> 12. */
export function parseRef(name: string): number | null {
  const m = /^e(\d+)$/.exec(name.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? n : null;
}

/**
 * Snapshot refs (`e12`) and the DOM nodes (`backendNodeId`) they stand for. A
 * node keeps its ref across snapshots of the same document; a new document
 * starts over at `e1`.
 */
export class RefTable {
  private doc = "";
  private byNode = new Map<number, number>();
  private byRef = new Map<number, number>();
  private next = 1;

  /** Start over when `doc` (the page's document id) isn't the one the refs are for. */
  useDoc(doc: string): void {
    if (this.doc === doc) return;
    this.doc = doc;
    this.byNode = new Map();
    this.byRef = new Map();
    this.next = 1;
  }

  refFor(node: number): number {
    const known = this.byNode.get(node);
    if (known !== undefined) return known;
    const r = Math.max(1, this.next);
    this.next = r + 1;
    this.byNode.set(node, r);
    this.byRef.set(r, node);
    return r;
  }

  /** The node behind `name` (`e12`) for the document `doc` now showing; throws guidance otherwise. */
  nodeFor(name: string, doc: string): number {
    const n = parseRef(name);
    if (n === null) throw new Error(`"${name}" is not a ref. Refs look like e12; take them from \`tc browser snapshot\`.`);
    if (this.byRef.size === 0) throw new Error(`No snapshot refs yet. Run \`tc browser snapshot\` and use a ref from it, e.g. --click ${name}.`);
    if (this.doc !== doc) throw new Error(`Ref ${name} is from before the page changed (it navigated or reloaded). Run \`tc browser snapshot\` again.`);
    const node = this.byRef.get(n);
    if (node === undefined) throw new Error(`Unknown ref ${name}. Use a ref from the latest \`tc browser snapshot\`.`);
    return node;
  }
}

// ---------------------------------------------------------------------------
// The page probe and the post-action digest
// ---------------------------------------------------------------------------

/** One reading of the page, from PROBE_JS. */
export interface Probe {
  /** A random id the page's document got at its first probe. */
  doc: string;
  /** DOM mutations seen in this document since then. */
  n: number;
  url: string;
  /** Where keyboard focus is, e.g. `input#email`, `body`, `iframe (other site: x.com)`. */
  focus: string;
  /** The focused field's state: `value "a@b.c"`, `checked`, ... */
  field?: string | null;
  /** The `src` of the cross-origin iframe holding focus, if one does. */
  frame?: string | null;
  hasFocus: boolean;
  /** The page has a sizable canvas, whose drawing no DOM count sees. */
  canvas: boolean;
}

/** Reads a Probe. Installs, once per document, a MutationObserver that counts DOM changes. */
export const PROBE_JS = String.raw`(() => {
  const w = window;
  let s = w.__tcProbe;
  if (!s) {
    s = { doc: Math.random().toString(36).slice(2, 10), n: 0 };
    const own = (n) => n && (n.id === "__teacode_overlay_root" || n.id === "__tc_grid");
    const skip = (r) => own(r.target) || (r.type === "childList" && [...r.addedNodes, ...r.removedNodes].every(own));
    try {
      new MutationObserver((rs) => { for (const r of rs) if (!skip(r)) s.n++; })
        .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    } catch (_) {}
    try { Object.defineProperty(w, "__tcProbe", { value: s, configurable: true }); } catch (_) { w.__tcProbe = s; }
  }
  const short = (t, n) => { t = (t || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
  const label = (el) => {
    const tag = el.tagName.toLowerCase();
    let out = tag;
    if (el.id) out += "#" + el.id;
    else if (el.getAttribute("name")) out += "[name=" + el.getAttribute("name") + "]";
    if (/^(button|a|summary|option)$/.test(tag) || el.getAttribute("role") === "button") {
      const t = short(el.getAttribute("aria-label") || el.innerText, 30);
      if (t) out += ' "' + t + '"';
    }
    return out;
  };
  const fieldOf = (el) => {
    const tag = el.tagName;
    if (tag === "INPUT") {
      const type = (el.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio") return el.checked ? "checked" : "unchecked";
      if (type === "password") return "value: " + el.value.length + " characters";
      return 'value "' + short(el.value, 40) + '"';
    }
    if (tag === "TEXTAREA" || tag === "SELECT") return 'value "' + short(el.value, 40) + '"';
    return null;
  };
  let doc = document, parts = [], frame = null, field = null;
  for (let i = 0; i < 4; i++) {
    const a = doc.activeElement;
    if (!a || a === doc.body || a === doc.documentElement) { parts.push("body"); break; }
    if (a.tagName === "IFRAME" || a.tagName === "FRAME") {
      let inner = null;
      try { inner = a.contentDocument; } catch (_) {}
      if (!inner) {
        let host = "";
        try { host = new URL(a.src, location.href).host; } catch (_) {}
        parts.push("iframe (other site" + (host ? ": " + host : "") + ")");
        frame = a.src || "(no src)";
        break;
      }
      parts.push(label(a));
      doc = inner;
      continue;
    }
    parts.push(label(a));
    field = fieldOf(a);
    break;
  }
  const canvas = [...document.querySelectorAll("canvas")].some((c) => c.width * c.height >= 10000);
  return { doc: s.doc, n: s.n, url: location.href, focus: parts.join(" > "), field, frame, hasFocus: document.hasFocus(), canvas };
})()`;

/** Moves keyboard focus to the top document: focus a throwaway element in it, then remove it. */
export const FOCUS_PAGE_JS = String.raw`(() => {
  const d = document;
  const t = d.createElement("span");
  t.tabIndex = -1;
  t.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
  (d.body || d.documentElement).appendChild(t);
  t.focus({ preventScroll: true });
  t.remove();
  return true;
})()`;

/** One `tc browser input` action, as the CLI sends it. */
export interface InputAction {
  kind: string;
  x?: number;
  y?: number;
  ref?: string;
  button?: string;
  holdMs?: number;
  text?: string;
  key?: string;
  dx?: number;
  dy?: number;
  ms?: number;
}

/** Whether a key or text comes before any click: then the keys go wherever focus already is. */
export function keysBeforeClick(actions: readonly InputAction[]): boolean {
  for (const act of actions) {
    if (act.kind === "click" || act.kind === "down") return false;
    if (act.kind === "key" || act.kind === "type") return true;
  }
  return false;
}

/** Whether the actions press a mouse button (and so may move focus on purpose). */
export function hasClick(actions: readonly InputAction[]): boolean {
  return actions.some((a) => a.kind === "click" || a.kind === "down");
}

/** The actions cut before each one aimed at a snapshot ref, whose point is found right before it runs. */
export function splitAtRefs(actions: readonly InputAction[]): InputAction[][] {
  const out: InputAction[][] = [];
  for (const act of actions) {
    if (out.length === 0 || typeof act.ref === "string") out.push([]);
    out.at(-1)!.push({ ...act });
  }
  return out;
}

/**
 * The line after `input`/`move`, for a model: where focus is, whether the page
 * changed, and where it went. E.g. `focus: input#email | page changed | url: https://x.test/next`.
 */
export function digest(before: Probe | null, after: Probe | null, stillChanging: boolean, notes: readonly string[]): string {
  const parts: string[] = [];
  if (!after) parts.push("page is loading; check it again in a moment");
  else {
    let focus = `focus: ${after.focus}`;
    if (after.field) focus += ` ${after.field}`;
    if (after.frame) focus += ", keys go into that frame";
    if (!after.hasFocus) focus += " (page not focused)";
    parts.push(focus);
    if (before) {
      if (before.doc !== after.doc) parts.push("new page loaded");
      else if (after.n > before.n && stillChanging) parts.push("page changed (still changing)");
      else if (after.n > before.n) parts.push("page changed");
      else if (before.focus === after.focus && (before.field ?? null) !== (after.field ?? null)) parts.push("field changed");
      else if (after.canvas) parts.push("no DOM change (canvas not checked)");
      else parts.push("no DOM change");
      if (before.url !== after.url) parts.push(`url: ${after.url}`);
    }
  }
  parts.push(...notes);
  return parts.join(" | ");
}

// ---------------------------------------------------------------------------
// Snapshot refs: finding the element on the page
// ---------------------------------------------------------------------------

/** Where a ref's element is: its centre (scrolled into view), what it is, and what covers it. */
export interface RefTarget {
  x?: number;
  y?: number;
  label?: string;
  covered?: string | null;
  error?: string | null;
}

/** `Runtime.callFunctionOn` on the ref's node: see RefTarget. */
export const LOCATE_REF_FN = String.raw`function () {
  const el = this.nodeType === 1 ? this : this.parentElement;
  if (!el || !el.isConnected) return { error: "gone" };
  const short = (t, n) => { t = (t || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
  const label = (e) => {
    let out = e.tagName.toLowerCase();
    if (e.id) out += "#" + e.id;
    const t = short(e.getAttribute("aria-label") || e.innerText || e.value, 30);
    return t ? out + ' "' + t + '"' : out;
  };
  let r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return { error: "hidden", label: label(el) };
  const vw = innerWidth, vh = innerHeight;
  if (r.top < 0 || r.left < 0 || r.bottom > vh || r.right > vw) {
    el.scrollIntoView({ block: "center", inline: "center" });
    r = el.getBoundingClientRect();
  }
  const left = Math.max(r.left, 0), right = Math.min(r.right, vw);
  const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, vh);
  if (right <= left || bottom <= top) return { error: "offscreen", label: label(el) };
  const x = Math.round((left + right) / 2), y = Math.round((top + bottom) / 2);
  const hit = document.elementFromPoint(x, y);
  let covered = null;
  if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
    const labels = el.labels ? [...el.labels] : [];
    if (!labels.some((l) => l.contains(hit))) covered = label(hit);
  }
  return { x, y, label: label(el), covered };
}`;

/** A ref's point, or guidance (thrown) when it can't be clicked. */
export function refPoint(name: string, target: RefTarget): { x: number; y: number } {
  switch (target.error ?? null) {
    case null:
      return { x: target.x ?? 0, y: target.y ?? 0 };
    case "gone":
      throw new Error(`${name} is no longer on the page (it was removed or redrawn). Run \`tc browser snapshot\` again.`);
    case "hidden":
      throw new Error(`${name} (${target.label ?? ""}) has no size on the page, so it can't be clicked. Pick a visible element from a fresh snapshot.`);
    default:
      throw new Error(`${name} (${target.label ?? ""}) can't be scrolled into view.`);
  }
}

/** The note when something else is on top of a ref's element. */
export function coveredNote(name: string, target: RefTarget): string | null {
  return target.covered ? `${name} was covered by ${target.covered}, which got the pointer` : null;
}

/** `tc browser move --selector`: the element's centre (scrolled into view), as the desktop's `__teacode.locate`. */
export function locateSelectorExpression(selector: string): string {
  return String.raw`((selector) => {
  let el;
  try { el = document.querySelector(selector); } catch (err) { return { error: String(err && err.message || err) }; }
  if (!el) return { error: "Selector not found: " + selector };
  el.scrollIntoView({ block: "nearest", inline: "nearest" });
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})(${JSON.stringify(selector)})`;
}

// ---------------------------------------------------------------------------
// exec
// ---------------------------------------------------------------------------

/** Default and longest time an `exec` script may run, in ms. */
export const EXEC_DEFAULT_MS = 10_000;
export const EXEC_MAX_MS = 60_000;

/**
 * The page side of `exec` (installed once per document as `window.__tcExec`).
 * Each run gets its own `console` (captured into the result) and timer
 * functions: a run that is cancelled has its timers cleared and new ones refused.
 */
const EXEC_RUNTIME_JS = String.raw`((w) => {
  if (w.__tcExec) return w.__tcExec;
  const fmt = (v) => {
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (typeof v === "string") return v;
    if (typeof v === "bigint") return v + "n";
    if (typeof v !== "object") return Object.is(v, -0) ? "-0" : String(v);
    if (v instanceof Error) return v.stack || v.message || String(v);
    try { const s = JSON.stringify(v, null, 2); return s !== undefined ? s : String(v); } catch (_) { return String(v); }
  };
  const C = w.console, runs = new Map();
  const pending = (run) => run.t.size + run.i.size + run.f.size;
  const stop = (run) => {
    run.stopped = run.done = true;
    run.t.forEach((h) => w.clearTimeout(h));
    run.i.forEach((h) => w.clearInterval(h));
    run.f.forEach((h) => w.cancelAnimationFrame(h));
    run.t.clear(); run.i.clear(); run.f.clear();
  };
  const call = (fn, args) => { if (typeof fn === "function") fn(...args); };
  const api = {
    begin(id) {
      const run = { t: new Set(), i: new Set(), f: new Set(), out: [], stopped: false, done: false };
      const con = Object.create(C);
      for (const level of ["log", "info", "warn", "error", "debug"]) {
        con[level] = (...a) => {
          if (!run.done && run.out.length < 200) run.out.push("[console." + level + "] " + a.map(fmt).join(" "));
          return C[level].apply(C, a);
        };
      }
      run.scope = {
        console: con,
        print: (...a) => { con.log(...a); },
        setTimeout(fn, ms, ...a) {
          if (run.stopped) return 0;
          const h = w.setTimeout(() => { run.t.delete(h); if (!run.stopped) call(fn, a); }, ms);
          run.t.add(h);
          return h;
        },
        clearTimeout(h) { run.t.delete(h); w.clearTimeout(h); },
        setInterval(fn, ms, ...a) {
          if (run.stopped) return 0;
          const h = w.setInterval(() => { if (!run.stopped) call(fn, a); }, ms);
          run.i.add(h);
          return h;
        },
        clearInterval(h) { run.i.delete(h); w.clearInterval(h); },
        requestAnimationFrame(fn) {
          if (run.stopped) return 0;
          const h = w.requestAnimationFrame((ts) => { run.f.delete(h); if (!run.stopped) call(fn, [ts]); });
          run.f.add(h);
          return h;
        },
        cancelAnimationFrame(h) { run.f.delete(h); w.cancelAnimationFrame(h); },
      };
      run.end = (ok, v) => {
        run.done = true;
        const left = pending(run);
        if (!left) runs.delete(id);
        return ok ? { ok, value: fmt(v), console: run.out, pending: left } : { ok, error: fmt(v), console: run.out, pending: left };
      };
      runs.set(id, run);
      return run;
    },
    has(id) { return runs.has(id); },
    finish(id, ok, v) { const run = runs.get(id); return run ? run.end(ok, v) : null; },
    note(text) {
      for (const run of runs.values()) if (!run.done && run.out.length < 200) run.out.push("[teacode] " + text);
    },
    cancel(id) {
      const run = runs.get(id);
      if (!run) return null;
      const left = pending(run);
      stop(run);
      runs.delete(id);
      return { console: run.out, pending: left };
    },
    stopAll() {
      let n = 0;
      for (const run of runs.values()) { n += pending(run); stop(run); }
      runs.clear();
      return n;
    },
  };
  try { Object.defineProperty(w, "__tcExec", { value: api, configurable: true }); } catch (_) { w.__tcExec = api; }
  return api;
})(window)`;

const EXEC_SCOPE = "console, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame, cancelAnimationFrame, print";

/** Installs the exec runtime in the page (once per document). */
export function execInstallExpression(): string {
  return `${EXEC_RUNTIME_JS}, true`;
}

/** The script `exec` evaluates in REPL mode: the code in a block that starts a run. */
export function execReplScript(code: string, runId: string, asObject: boolean): string {
  const body = asObject ? `(${code.trim().replace(/;+$/, "")})` : code;
  return `{ const { ${EXEC_SCOPE} } = window.__tcExec.begin(${JSON.stringify(runId)}).scope; ${body}\n}`;
}

/** Code the console would first try as an object literal: `{...}`. */
export function looksLikeObject(code: string): boolean {
  const t = code.trim().replace(/;+$/, "").trimEnd();
  return t.startsWith("{") && t.endsWith("}");
}

/** The fallback for code that only works as a function body (`return x`). */
export function execExpression(code: string, runId: string): string {
  return (
    `(async () => {\nconst __tcRun = ${EXEC_RUNTIME_JS}.begin(${JSON.stringify(runId)});\n` +
    `const { ${EXEC_SCOPE} } = __tcRun.scope;\n` +
    `try {\nreturn __tcRun.end(true, await (async () => {\n${code}\n})());\n} catch (__tcErr) {\nreturn __tcRun.end(false, __tcErr);\n}\n})()`
  );
}

/** Whether run `runId` started: false means the script didn't compile. */
export function execBegunExpression(runId: string): string {
  return `window.__tcExec ? window.__tcExec.has(${JSON.stringify(runId)}) : false`;
}

/** Ends a run with the object a REPL evaluation gave (`this`). */
export const EXEC_FINISH_FN = "function (id, ok) { return window.__tcExec ? window.__tcExec.finish(id, ok, this) : null; }";

export function execFinishExpression(runId: string, ok: boolean, literal: string): string {
  return `window.__tcExec ? window.__tcExec.finish(${JSON.stringify(runId)}, ${ok}, ${literal}) : null`;
}

/** A DevTools RemoteObject holding a primitive, as a JS literal. */
export function remoteLiteral(remote: { type?: string; value?: unknown; unserializableValue?: string }): string {
  if (typeof remote.unserializableValue === "string") return remote.unserializableValue;
  if (remote.type !== "undefined" && "value" in remote) return JSON.stringify(remote.value) ?? "undefined";
  return "undefined";
}

export function execCancelExpression(runId: string): string {
  return `window.__tcExec ? window.__tcExec.cancel(${JSON.stringify(runId)}) : null`;
}

/** `exec --stop`: clears every timer earlier runs left behind. */
export const EXEC_STOP_ALL_JS = "window.__tcExec ? window.__tcExec.stopAll() : 0";

/** What one run returned (`run.end`). */
export interface ExecValue {
  ok: boolean;
  value?: string;
  error?: string | null;
  console?: string[];
  pending?: number;
}

/** `exec`'s output: console lines, then `=> value`. Throws when the script threw. */
export function execOutput(v: ExecValue): string {
  const parts: string[] = [];
  const consoleLines = v.console ?? [];
  if (consoleLines.length) parts.push(consoleLines.join("\n"));
  if (!v.ok) {
    const err = v.error ?? "JavaScript error";
    throw new Error(parts.length ? `${parts.join("\n")}\nError: ${err}` : err);
  }
  const value = v.value ?? "";
  if (value && value !== "undefined") parts.push(`=> ${value}`);
  else if (!parts.length) parts.push("=> undefined");
  const pending = v.pending ?? 0;
  if (pending > 0) {
    parts.push(
      `Note: the script left ${pending} timer${pending === 1 ? "" : "s"} running in the page, so it keeps acting after this call. Stop ${pending === 1 ? "it" : "them"} with \`tc browser exec --stop\` (or reload the page).`,
    );
  }
  return parts.join("\n");
}

/** The error when a script runs out of time and is stopped. */
export function execTimeoutMessage(timeoutMs: number, consoleLines: readonly string[]): string {
  const secs = Math.max(1, Math.round(timeoutMs / 1000));
  let out = `The script was still running after ${secs} s, so teacode stopped it and cancelled the timers it started.`;
  if (consoleLines.length) out += `\nConsole output before it stopped:\n${consoleLines.join("\n")}`;
  out +=
    "\nKeep exec to quick reads and single actions. For a sequence (game moves, steps in a form), call `tc browser input` once per step and look at the result. A slow but finite script can have --timeout <seconds> (up to 60). If the page still acts on its own, reload it (`tc browser page --reload`).";
  return out;
}

/** `exec --stop`'s output. */
export function execStopMessage(stopped: number): string {
  if (stopped === 0) return "No timers from earlier exec calls were running.";
  if (stopped === 1) return "Stopped 1 timer left by an earlier exec call.";
  return `Stopped ${stopped} timers left by earlier exec calls.`;
}

/** The text of a DevTools `exceptionDetails`. */
export function exceptionText(ex: { text?: string; exception?: { description?: string } } | undefined): string {
  return ex?.exception?.description ?? ex?.text ?? "JavaScript error";
}

/** A result (or the error) with the page dialogs teacode answered meanwhile. */
export function withDialogNotes(out: string, notes: readonly string[]): string {
  if (!notes.length) return out;
  return out ? `${out}\n${notes.join("\n")}` : notes.join("\n");
}

// ---------------------------------------------------------------------------
// Nothing modal: dialogs and print
// ---------------------------------------------------------------------------

/** `window.print()` does nothing but say so: its dialog would pause the page, which an agent drives. */
export const NO_PRINT_JS = String.raw`(() => {
  const w = window;
  if (w.__tcNoPrint) return;
  try { Object.defineProperty(w, "__tcNoPrint", { value: true }); } catch (_) { w.__tcNoPrint = true; }
  const text = "window.print() was skipped: the print dialog would pause this page, which an agent drives.";
  w.print = function print() {
    try { if (w.__tcExec) w.__tcExec.note(text); } catch (_) {}
    try { console.warn(text); } catch (_) {}
  };
})()`;

function short(text: string, max: number): string {
  const t = text.split(/\s+/).filter(Boolean).join(" ");
  const chars = [...t];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : t;
}

/**
 * How teacode answers a page dialog (`Page.javascriptDialogOpening` params): the
 * `Page.handleJavaScriptDialog` params, and the note for the agent's next result.
 */
export function dialogReply(ev: { type?: string; message?: string; defaultPrompt?: string }): { reply: Record<string, unknown>; note: string } {
  const kind = ev.type ?? "alert";
  const message = short(ev.message ?? "", 120);
  const quoted = message ? ` "${message}"` : "";
  switch (kind) {
    case "confirm":
      return { reply: { accept: true }, note: `[dialog] confirm${quoted}: teacode answered OK` };
    case "prompt": {
      const def = ev.defaultPrompt ?? "";
      return { reply: { accept: true, promptText: def }, note: `[dialog] prompt${quoted}: teacode answered "${short(def, 60)}"` };
    }
    case "beforeunload":
      return { reply: { accept: true }, note: "[dialog] the page asked before leaving: teacode let it leave" };
    default:
      return { reply: { accept: true }, note: `[dialog] alert${quoted}: teacode closed it` };
  }
}

// ---------------------------------------------------------------------------
// snapshot
// ---------------------------------------------------------------------------

/** Most lines a snapshot prints. */
export const SNAPSHOT_MAX_LINES = 300;
const SNAPSHOT_MAX_CHILDREN = 40;
const PASS_THROUGH_ROLES = new Set([
  "generic", "none", "presentation", "paragraph", "LineBreak", "InlineTextBox", "LabelText", "Div", "Section", "Unknown", "MenuListPopup",
]);
const ACTIONABLE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch", "combobox", "listbox", "slider",
  "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "Iframe", "Canvas", "video", "audio",
]);
const VALUE_ROLES = new Set(["textbox", "searchbox", "combobox", "slider", "spinbutton", "progressbar", "meter"]);

/** A node of `Accessibility.getFullAXTree`. */
export interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: { name: string; value?: { value?: unknown } }[];
  childIds?: string[];
  parentId?: string;
  backendDOMNodeId?: number;
}

type Item = { t: "text"; text: string } | { t: "node"; line: string; backend?: number; name: string; children: Item[] } | { t: "more"; n: number };

const axStr = (node: AxNode, key: "role" | "name" | "value"): string => {
  const v = node[key]?.value;
  return typeof v === "string" ? v : "";
};
const axRole = (node: AxNode) => axStr(node, "role");
const words = (text: string) => text.split(/\s+/).filter(Boolean).join(" ");

function axStates(node: AxNode): string[] {
  const out: string[] = [];
  for (const prop of node.properties ?? []) {
    const value = prop.value?.value;
    const is = (v: string) => value === v || (v === "true" && value === true);
    switch (prop.name) {
      case "focused":
      case "disabled":
      case "selected":
      case "required":
      case "readonly":
      case "modal":
        if (is("true")) out.push(prop.name);
        break;
      case "checked":
        if (is("true")) out.push("checked");
        else if (is("mixed")) out.push("mixed");
        else out.push("unchecked");
        break;
      case "pressed":
        if (is("true")) out.push("pressed");
        else if (is("mixed")) out.push("pressed=mixed");
        break;
      case "expanded":
        out.push(is("true") ? "expanded" : "collapsed");
        break;
      case "invalid":
        if (!is("false") && value !== undefined && value !== null) out.push("invalid");
        break;
      case "level":
        if (typeof value === "number" && Number.isInteger(value) && value >= 0) out.push(`level=${value}`);
        break;
    }
  }
  return out;
}

function axLine(node: AxNode): string {
  const raw = axRole(node);
  const role = raw === "Iframe" ? "iframe" : raw === "Canvas" ? "canvas" : raw === "RootWebArea" ? "document" : raw;
  let line = role;
  const name = short(axStr(node, "name"), 80);
  if (name) line += ` "${name.replace(/"/g, "'")}"`;
  if (VALUE_ROLES.has(raw)) {
    const v = node.value?.value;
    const text = v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v);
    if (text) line += ` value="${short(text, 60).replace(/"/g, "'")}"`;
  }
  for (const state of axStates(node)) line += ` ${state}`;
  return line;
}

function dropLabelText(items: Item[]): void {
  const nameAt = (i: number) => {
    const it = items[i];
    return it && it.t === "node" && it.name ? it.name : null;
  };
  let i = 0;
  while (i < items.length) {
    const it = items[i]!;
    const repeat = it.t === "text" && [i - 1, i + 1].some((j) => j >= 0 && nameAt(j) === words(it.text));
    if (repeat) items.splice(i, 1);
    else i++;
  }
}

function build(byId: Map<string, AxNode>, node: AxNode, depth: number): Item[] {
  if (depth > 200) return [];
  const role = axRole(node);
  const kids: Item[] = [];
  for (const id of node.childIds ?? []) {
    const child = byId.get(id);
    if (!child) continue;
    for (const item of build(byId, child, depth + 1)) {
      const prev = kids.at(-1);
      if (item.t === "text" && prev?.t === "text") {
        prev.text += ` ${item.text}`;
        continue;
      }
      kids.push(item);
    }
  }
  dropLabelText(kids);
  const ignored = node.ignored === true;
  if (role === "StaticText") {
    const text = axStr(node, "name").trim();
    return !text || ignored ? [] : [{ t: "text", text }];
  }
  if (ignored || PASS_THROUGH_ROLES.has(role) || !role) return kids;
  const name = words(axStr(node, "name"));
  const value = typeof node.value?.value === "string" ? words(node.value.value) : "";
  if (kids.length === 1 && kids[0]!.t === "text") {
    const t = words(kids[0]!.text);
    if ((name && name.includes(t)) || value === t) kids.length = 0;
  }
  if (!name && kids.length === 0 && !ACTIONABLE_ROLES.has(role)) return [];
  if (kids.length > SNAPSHOT_MAX_CHILDREN) {
    const more = kids.length - SNAPSHOT_MAX_CHILDREN;
    kids.length = SNAPSHOT_MAX_CHILDREN;
    kids.push({ t: "more", n: more });
  }
  const backend = typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : undefined;
  return [{ t: "node", line: axLine(node), backend, name, children: kids }];
}

function flatten(items: Item[], depth: number, out: [number, string, number | undefined][]): void {
  for (const item of items) {
    if (item.t === "text") out.push([depth, `text "${short(item.text, 120).replace(/"/g, "'")}"`, undefined]);
    else if (item.t === "more") out.push([depth, `… ${item.n} more`, undefined]);
    else {
      out.push([depth, item.line, item.backend]);
      flatten(item.children, depth + 1, out);
    }
  }
}

/**
 * The outline of `nodes` (`Accessibility.getFullAXTree`), from the root or from
 * the node for DOM node `scope`. Each element line gets a ref from `refs`.
 */
export function renderSnapshot(nodes: readonly AxNode[], scope: number | null, refs: RefTable, maxLines = SNAPSHOT_MAX_LINES): string {
  const byId = new Map(nodes.map((n) => [String(n.nodeId), n]));
  let root: AxNode | undefined;
  if (scope !== null) {
    root = nodes.find((n) => n.backendDOMNodeId === scope);
    if (!root) throw new Error("That element isn't rendered (it may be hidden), so it has no outline.");
  } else {
    root = nodes.find((n) => n.parentId === undefined) ?? nodes[0];
    if (!root) throw new Error("The page has no accessibility tree yet; try again once it has loaded.");
  }
  let items: Item[];
  if (axRole(root) === "RootWebArea") {
    items = [];
    for (const id of root.childIds ?? []) {
      const child = byId.get(id);
      if (child) items.push(...build(byId, child, 1));
    }
  } else items = build(byId, root, 0);
  const lines: [number, string, number | undefined][] = [];
  flatten(items, 0, lines);
  if (!lines.length) return "(nothing to show: the page has no text or controls here)";
  let out = "";
  for (const [depth, line, backend] of lines.slice(0, maxLines)) {
    out += "  ".repeat(Math.min(depth, 12));
    if (backend !== undefined) out += `[e${refs.refFor(backend)}] `;
    out += `${line}\n`;
  }
  if (lines.length > maxLines) {
    out += `[Cut at ${maxLines} of ${lines.length} lines. Outline one part with --selector <css>, e.g. --selector main or --selector form.]\n`;
  }
  return out.trimEnd();
}

/** The snapshot's first line: the selector or the page's title, and its URL. */
export function snapshotHead(selector: string | null, title: string, url: string): string {
  if (selector) return `${selector} on ${url}`;
  return title ? `"${short(title, 80)}" ${url}` : url;
}

/** The page's title from its tree (the RootWebArea's name). */
export function snapshotTitle(nodes: readonly AxNode[]): string {
  const root = nodes.find((n) => axRole(n) === "RootWebArea");
  return root ? short(axStr(root, "name"), 80) : "";
}

// ---------------------------------------------------------------------------
// input: keys and the pointer (browser_input.rs)
// ---------------------------------------------------------------------------

/** Where the agent's cursor is and which buttons it holds, in viewport CSS px. */
export interface AgentPointer {
  x: number;
  y: number;
  /** CDP `buttons` bitmask: left 1, right 2, middle 4. */
  buttons: number;
}
export const DEFAULT_POINTER: AgentPointer = { x: 80, y: 80, buttons: 0 };

export type Step = { cdp: string; params: Record<string, unknown> } | { sleep: number };

const ALT = 1;
const CTRL = 2;
const META = 4;
const SHIFT = 8;

export interface KeyDef {
  key: string;
  code: string;
  vk: number;
  text?: string;
}
export interface KeyChord {
  modifiers: number;
  key: KeyDef;
}

function modifierBit(name: string): number | null {
  switch (name.trim().toLowerCase()) {
    case "ctrl":
    case "control":
      return CTRL;
    case "shift":
      return SHIFT;
    case "alt":
    case "option":
      return ALT;
    case "meta":
    case "cmd":
    case "command":
    case "win":
    case "super":
      return META;
    default:
      return null;
  }
}

const MODIFIER_KEYS: [number, string, string, number][] = [
  [CTRL, "Control", "ControlLeft", 17],
  [ALT, "Alt", "AltLeft", 18],
  [SHIFT, "Shift", "ShiftLeft", 16],
  [META, "Meta", "MetaLeft", 91],
];

const NAMED: Record<string, [string, string, number, string?]> = {
  enter: ["Enter", "Enter", 13, "\r"],
  return: ["Enter", "Enter", 13, "\r"],
  tab: ["Tab", "Tab", 9],
  esc: ["Escape", "Escape", 27],
  escape: ["Escape", "Escape", 27],
  space: [" ", "Space", 32, " "],
  spacebar: [" ", "Space", 32, " "],
  backspace: ["Backspace", "Backspace", 8],
  delete: ["Delete", "Delete", 46],
  del: ["Delete", "Delete", 46],
  insert: ["Insert", "Insert", 45],
  ins: ["Insert", "Insert", 45],
  home: ["Home", "Home", 36],
  end: ["End", "End", 35],
  pageup: ["PageUp", "PageUp", 33],
  pgup: ["PageUp", "PageUp", 33],
  pagedown: ["PageDown", "PageDown", 34],
  pgdn: ["PageDown", "PageDown", 34],
  left: ["ArrowLeft", "ArrowLeft", 37],
  arrowleft: ["ArrowLeft", "ArrowLeft", 37],
  up: ["ArrowUp", "ArrowUp", 38],
  arrowup: ["ArrowUp", "ArrowUp", 38],
  right: ["ArrowRight", "ArrowRight", 39],
  arrowright: ["ArrowRight", "ArrowRight", 39],
  down: ["ArrowDown", "ArrowDown", 40],
  arrowdown: ["ArrowDown", "ArrowDown", 40],
  shift: ["Shift", "ShiftLeft", 16],
  ctrl: ["Control", "ControlLeft", 17],
  control: ["Control", "ControlLeft", 17],
  alt: ["Alt", "AltLeft", 18],
  meta: ["Meta", "MetaLeft", 91],
  cmd: ["Meta", "MetaLeft", 91],
  win: ["Meta", "MetaLeft", 91],
  capslock: ["CapsLock", "CapsLock", 20],
  contextmenu: ["ContextMenu", "ContextMenu", 93],
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i + 1}`, [`F${i + 1}`, `F${i + 1}`, 112 + i]])),
};

const PUNCTUATION: [string, string, string, number][] = [
  ["`", "~", "Backquote", 192],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
  ["1", "!", "Digit1", 49],
  ["2", "@", "Digit2", 50],
  ["3", "#", "Digit3", 51],
  ["4", "$", "Digit4", 52],
  ["5", "%", "Digit5", 53],
  ["6", "^", "Digit6", 54],
  ["7", "&", "Digit7", 55],
  ["8", "*", "Digit8", 56],
  ["9", "(", "Digit9", 57],
  ["0", ")", "Digit0", 48],
];

/** The key for one name or character (US layout). `modified`: a modifier is held. */
export function keyDef(name: string, shift: boolean, modified: boolean): KeyDef {
  const named = NAMED[name.toLowerCase()];
  if (named) return { key: named[0], code: named[1], vk: named[2], ...(named[3] ? { text: named[3] } : {}) };
  const chars = [...name];
  if (chars.length !== 1) return { key: name, code: name, vk: 0 };
  const c = chars[0]!;
  if (/^[a-z]$/i.test(c)) {
    const upper = c.toUpperCase();
    const key = !modified ? c : shift ? upper : c.toLowerCase();
    return { key, code: `Key${upper}`, vk: upper.charCodeAt(0), text: key };
  }
  const p = PUNCTUATION.find(([plain, shifted]) => plain === c || shifted === c);
  if (p) {
    const key = shift && c === p[0] ? p[1] : c;
    return { key, code: p[2], vk: p[3], text: key };
  }
  return { key: c, code: "", vk: 0, text: c };
}

/** A key spec: `+`-joined modifiers, then the key (`Ctrl+Shift+Tab`, `Ctrl++`). */
export function parseChord(spec: string): KeyChord | null {
  const s = spec.trim();
  if (!s) return null;
  let mods: string;
  let key: string;
  if (s === "+") [mods, key] = ["", "+"];
  else if (s.endsWith("++")) [mods, key] = [s.slice(0, -2), "+"];
  else {
    const at = s.lastIndexOf("+");
    [mods, key] = at >= 0 ? [s.slice(0, at), s.slice(at + 1)] : ["", s];
  }
  const modifiers = mods.split("+").reduce((acc, m) => acc | (modifierBit(m) ?? 0), 0);
  return { modifiers, key: keyDef(key, (modifiers & SHIFT) !== 0, modifiers !== 0) };
}

function keyEvent(type: string, key: KeyDef, modifiers: number, text: string | undefined, location: number): Record<string, unknown> {
  return {
    type,
    modifiers,
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.vk,
    nativeVirtualKeyCode: key.vk,
    isSystemKey: (modifiers & ALT) !== 0 && (modifiers & CTRL) === 0,
    ...(location ? { location } : {}),
    ...(text !== undefined ? { text, unmodifiedText: text } : {}),
  };
}

/** `Input.dispatchKeyEvent` params for one chord: modifiers down, the key down and up, modifiers up. */
export function keyEvents(chord: KeyChord): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let held = 0;
  const mods = MODIFIER_KEYS.filter(([bit]) => (chord.modifiers & bit) !== 0);
  for (const [bit, key, code, vk] of mods) {
    held |= bit;
    out.push(keyEvent("rawKeyDown", { key, code, vk }, held, undefined, 1));
  }
  const text = (chord.modifiers & (CTRL | ALT | META)) === 0 ? chord.key.text : undefined;
  out.push(keyEvent(text !== undefined ? "keyDown" : "rawKeyDown", chord.key, held, text, 0));
  out.push(keyEvent("keyUp", chord.key, held, undefined, 0));
  for (const [bit, key, code, vk] of [...mods].reverse()) {
    held &= ~bit;
    out.push(keyEvent("keyUp", { key, code, vk }, held, undefined, 1));
  }
  return out;
}

const buttonBit = (button: string) => (button === "right" ? 2 : button === "middle" ? 4 : 1);
const heldButton = (buttons: number) => (buttons & 1 ? "left" : buttons & 2 ? "right" : buttons & 4 ? "middle" : "none");

function mouse(type: string, x: number, y: number, button: string, buttons: number, clickCount: number): Step {
  return { cdp: "Input.dispatchMouseEvent", params: { type, x, y, button, buttons, clickCount, pointerType: "mouse" } };
}
export const mouseMoved = (p: AgentPointer): Step => mouse("mouseMoved", p.x, p.y, heldButton(p.buttons), p.buttons, 0);

const MULTI_CLICK_PX = 4;
const MULTI_CLICK_MS = 500;
const DEFAULT_HOLD_MS = 30;

/** `tc browser input` actions as steps; where the pointer ends up; how many actions there were. */
export function planInput(actions: readonly InputAction[], start: AgentPointer): { steps: Step[]; end: AgentPointer; count: number } {
  const p = { ...start };
  const steps: Step[] = [];
  let last: { x: number; y: number; button: string; count: number; sinceMs: number } | null = null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  for (const act of actions) {
    const button = act.button === "right" || act.button === "middle" ? act.button : "left";
    if (["move", "down", "up", "click"].includes(act.kind)) {
      p.x = num(act.x) ?? p.x;
      p.y = num(act.y) ?? p.y;
    }
    switch (act.kind) {
      case "move":
        steps.push(mouseMoved(p));
        break;
      case "down":
        steps.push(mouseMoved(p));
        p.buttons |= buttonBit(button);
        steps.push(mouse("mousePressed", p.x, p.y, button, p.buttons, 1));
        break;
      case "up":
        steps.push(mouseMoved(p));
        p.buttons &= ~buttonBit(button);
        steps.push(mouse("mouseReleased", p.x, p.y, button, p.buttons, 1));
        break;
      case "click": {
        const holdMs = num(act.holdMs);
        const hold = holdMs !== undefined && holdMs > 0 ? Math.floor(holdMs) : DEFAULT_HOLD_MS;
        const count: number =
          last && last.button === button && last.sinceMs <= MULTI_CLICK_MS && Math.abs(last.x - p.x) <= MULTI_CLICK_PX && Math.abs(last.y - p.y) <= MULTI_CLICK_PX
            ? last.count + 1
            : 1;
        steps.push(mouseMoved(p));
        p.buttons |= buttonBit(button);
        steps.push(mouse("mousePressed", p.x, p.y, button, p.buttons, count));
        steps.push({ sleep: hold });
        p.buttons &= ~buttonBit(button);
        steps.push(mouse("mouseReleased", p.x, p.y, button, p.buttons, count));
        last = { x: p.x, y: p.y, button, count, sinceMs: 0 };
        continue;
      }
      case "type":
        if (act.text) steps.push({ cdp: "Input.insertText", params: { text: act.text } });
        break;
      case "key": {
        const chord = parseChord(act.key ?? "");
        if (chord) for (const params of keyEvents(chord)) steps.push({ cdp: "Input.dispatchKeyEvent", params });
        break;
      }
      case "scroll":
        steps.push({
          cdp: "Input.dispatchMouseEvent",
          params: { type: "mouseWheel", x: p.x, y: p.y, button: "none", buttons: p.buttons, clickCount: 0, pointerType: "mouse", deltaX: num(act.dx) ?? 0, deltaY: num(act.dy) ?? 0 },
        });
        break;
      case "wait": {
        const ms = num(act.ms);
        const wait = ms !== undefined && ms >= 0 ? Math.floor(ms) : 100;
        steps.push({ sleep: wait });
        if (last) last.sinceMs += wait;
        continue;
      }
    }
    // Anything but a wait between two clicks breaks a double click.
    last = null;
  }
  return { steps, end: p, count: actions.length };
}

/** The command's output, as the desktop words it. */
export function inputSummary(count: number, p: AgentPointer): string {
  return `Executed ${count} input action${count === 1 ? "" : "s"} at (${Math.round(p.x)}, ${Math.round(p.y)})`;
}

export function moveSummary(p: AgentPointer): string {
  return `Moved agent cursor to (${Math.round(p.x)}, ${Math.round(p.y)})`;
}

// ---------------------------------------------------------------------------
// The other verbs' wording (crates/teacode-ui/src/app.rs)
// ---------------------------------------------------------------------------

/** What the address bar makes of typed text (the desktop's `normalize_url`): a URL, a host, or a search. */
export function normalizeUrl(raw: string): string {
  const t = raw.trim();
  if (!t) return "about:blank";
  if (/^(https?:\/\/|about:|file:\/\/|data:)/.test(t)) return t;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/.test(t)) return `http://${t}`;
  if (t.includes(".") && !t.includes(" ")) return `https://${t}`;
  return `https://duckduckgo.com/?q=${t.replace(/ /g, "+")}`;
}

export const openedText = (tabId: string, url: string) => `Opened browser tab ${tabId} (${url})`;

/** `page`'s answer once the page has loaded: `Loaded | title | url | WxH | n error(s)`. */
export function loadedText(title: string, url: string, width: number, height: number, errors: number): string {
  return `Loaded | ${title} | ${url} | ${width}x${height}${errors > 0 ? ` | ${errors} error(s)` : ""}`;
}

/** exec mentions the tab's console/network errors, as the desktop's does. */
export const withErrorCount = (out: string, errors: number) => (errors > 0 ? `${out}\n[${errors} console/network error(s)]` : out);

export const resizedText = (w: number, h: number) => `Browser viewport resized to ${w}x${h}`;
export const capturedText = (tabId: string, path: string) => `Captured screenshot of ${tabId} -> ${path}`;
export const capturedVideoText = (seconds: number, frames: number, tabId: string, path: string) =>
  `Captured ${seconds.toFixed(1)}s video (${frames} frames) of ${tabId} -> ${path}`;

/** A failed request as a log line: `GET https://x/y -> 404`, or `-> failed` when nothing came back. */
export function networkLogText(method: string, url: string, status: number): string {
  return status === 0 ? `${method} ${url} -> failed` : `${method} ${url} -> ${status}`;
}

export interface LogEntry {
  kind: "log" | "warn" | "error" | "network";
  text: string;
  atMs: number;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/**
 * `tc browser logs` lines (oldest first), on the local wall clock:
 * `[14:03:27.412 error] message`; an entry from an earlier local day names its date.
 */
export function formatLogLines(entries: readonly LogEntry[], errorsOnly: boolean, now = new Date()): string[] {
  const today = now.toDateString();
  return entries
    .filter((e) => !errorsOnly || e.kind === "error" || e.kind === "network")
    .map((e) => {
      const d = new Date(e.atMs);
      const date = d.toDateString() === today ? "" : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `;
      return `[${date}${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)} ${e.kind}] ${e.text}`;
    });
}

/** The coordinate grid `capture --grid` draws over the page (labels every 100 px), and its removal. */
export const GRID_ON_JS = String.raw`(() => {
  document.getElementById("__tc_grid")?.remove();
  const g = document.createElement("div");
  g.id = "__tc_grid";
  g.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;" +
    "background-image:linear-gradient(to right,rgba(255,0,80,.35) 1px,transparent 1px),linear-gradient(to bottom,rgba(255,0,80,.35) 1px,transparent 1px);" +
    "background-size:100px 100px;background-position:-1px -1px";
  const label = (x, y, t) => {
    const l = document.createElement("div");
    l.textContent = t;
    l.style.cssText = "position:absolute;left:" + x + "px;top:" + y + "px;font:10px monospace;color:#fff;background:rgba(255,0,80,.75);padding:0 2px";
    g.appendChild(l);
  };
  for (let x = 100; x < innerWidth; x += 100) label(x + 2, 2, String(x));
  for (let y = 100; y < innerHeight; y += 100) label(2, y + 2, String(y));
  (document.body || document.documentElement).appendChild(g);
  return true;
})()`;
export const GRID_OFF_JS = `(() => { document.getElementById("__tc_grid")?.remove(); return true; })()`;
