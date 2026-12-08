//! What `tc browser` tells a model about the page, and the page-side work
//! behind it (WebView2, through the DevTools protocol):
//!
//! - after `input` and `move`, a one-line digest: where focus is, whether the
//!   page changed, and the new URL if it moved ([`digest`]);
//! - focus handling: the page always behaves as focused
//!   (`Emulation.setFocusEmulationEnabled`, once per tab, as Playwright does),
//!   and keys aren't sent into a cross-origin iframe that took focus without
//!   the agent clicking into it ([`keys_before_click`]);
//! - bounded `exec`: the script runs as the DevTools console runs it (its
//!   last statement's value, top-level await) with a deadline and, when it
//!   runs out, is stopped, with its timers cancelled ([`exec_repl_script`]);
//! - nothing modal blocks an agent's tab: page dialogs are answered while
//!   the agent drives it ([`dialog_reply`]) and `window.print()` is a no-op
//!   there ([`NO_PRINT_JS`]);
//! - `snapshot`: the accessibility tree as a compact outline whose `[eN]`
//!   refs `input`/`move` accept ([`render_snapshot`]).
//!
//! The pure parts (wording, the outline, the exec wrapper) are here and
//! tested; the DevTools calls are in `windows_impl`.
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::Value;

/// Per-tab state for the agent's commands.
#[derive(Debug, Default)]
pub struct TabAgentState {
    /// `Emulation.setFocusEmulationEnabled` was sent to this tab.
    pub focus_emulation: bool,
    /// Dialog answering and the print guard are installed ([`ensure_agent_setup`]).
    pub page_setup: bool,
    /// Until when an agent drives the tab: page dialogs are answered for it
    /// until then (set with the tab's off-screen lease).
    pub agent_until: std::rc::Rc<std::cell::Cell<Option<std::time::Instant>>>,
    /// Dialogs answered since the agent's last command, for its next result.
    pub dialog_notes: std::rc::Rc<std::cell::RefCell<Vec<String>>>,
    /// The cross-origin iframe (its `src`) that the agent's own click put focus in.
    pub frame_focus_by_agent: Option<String>,
    pub refs: RefTable,
}

/// Snapshot refs (`e12`) and the DOM nodes (`backendNodeId`) they stand for.
/// A node keeps its ref across snapshots of the same document; a new
/// document starts over at `e1`.
#[derive(Debug, Default)]
pub struct RefTable {
    doc: String,
    by_node: HashMap<i64, u32>,
    by_ref: HashMap<u32, i64>,
    next: u32,
}

impl RefTable {
    /// Start over when `doc` (the page's document id) isn't the one the refs are for.
    pub fn use_doc(&mut self, doc: &str) {
        if self.doc != doc {
            *self = RefTable { doc: doc.to_string(), next: 1, ..Default::default() };
        }
    }

    pub fn ref_for(&mut self, node: i64) -> u32 {
        if let Some(r) = self.by_node.get(&node) {
            return *r;
        }
        let r = self.next.max(1);
        self.next = r + 1;
        self.by_node.insert(node, r);
        self.by_ref.insert(r, node);
        r
    }

    /// The node behind `name` (`e12`), for the document `doc` now showing.
    pub fn node_for(&self, name: &str, doc: &str) -> Result<i64, String> {
        let n = parse_ref(name).ok_or_else(|| format!("\"{name}\" is not a ref. Refs look like e12; take them from `tc browser snapshot`."))?;
        if self.by_ref.is_empty() {
            return Err(format!("No snapshot refs yet. Run `tc browser snapshot` and use a ref from it, e.g. --click {name}."));
        }
        if self.doc != doc {
            return Err(format!("Ref {name} is from before the page changed (it navigated or reloaded). Run `tc browser snapshot` again."));
        }
        self.by_ref
            .get(&n)
            .copied()
            .ok_or_else(|| format!("Unknown ref {name}. Use a ref from the latest `tc browser snapshot`."))
    }
}

/// `e12` -> 12.
pub fn parse_ref(name: &str) -> Option<u32> {
    let digits = name.trim().strip_prefix('e')?;
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok().filter(|n| *n > 0)
}

// ---------------------------------------------------------------------------
// The page probe and the post-action digest
// ---------------------------------------------------------------------------

/// One reading of the page, from [`PROBE_JS`].
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Probe {
    /// A random id the page's document got at its first probe.
    pub doc: String,
    /// DOM mutations seen in this document since then.
    pub n: u64,
    pub url: String,
    /// Where keyboard focus is, e.g. `input#email`, `body`, `iframe (other site: x.com)`.
    pub focus: String,
    /// The focused field's state: `value "a@b.c"`, `checked`, ...
    pub field: Option<String>,
    /// The `src` of the cross-origin iframe holding focus, if one does.
    pub frame: Option<String>,
    pub has_focus: bool,
    /// The page has a sizable canvas, whose drawing no DOM count sees.
    pub canvas: bool,
}

/// Reads [`Probe`]. Installs, once per document, a MutationObserver that
/// counts DOM changes (not teacode's own cursor overlay).
pub const PROBE_JS: &str = r##"(() => {
  const w = window;
  let s = w.__tcProbe;
  if (!s) {
    s = { doc: Math.random().toString(36).slice(2, 10), n: 0 };
    const own = (n) => n && n.id === "__teacode_overlay_root";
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
})()"##;

/// Moves keyboard focus to the top document: focus a throwaway element in
/// it, then remove that, which leaves focus on the page's body.
pub const FOCUS_PAGE_JS: &str = r##"(() => {
  const d = document;
  const t = d.createElement("span");
  t.tabIndex = -1;
  t.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
  (d.body || d.documentElement).appendChild(t);
  t.focus({ preventScroll: true });
  t.remove();
  return true;
})()"##;

/// Whether a key or text comes before any click in `actions`: then the keys
/// go wherever focus already is, and not somewhere this command clicked.
pub fn keys_before_click(actions: &Value) -> bool {
    for act in actions.as_array().map(Vec::as_slice).unwrap_or(&[]) {
        match act.get("kind").and_then(Value::as_str).unwrap_or("") {
            "click" | "down" => return false,
            "key" | "type" => return true,
            _ => {}
        }
    }
    false
}

/// Whether `actions` press a mouse button (and so may move focus on purpose).
pub fn has_click(actions: &Value) -> bool {
    actions
        .as_array()
        .is_some_and(|a| a.iter().any(|act| matches!(act.get("kind").and_then(Value::as_str), Some("click" | "down"))))
}

/// `actions` cut before each one aimed at a snapshot ref, whose point must
/// be found (and scrolled to) right before it runs.
pub fn split_at_refs(actions: &Value) -> Vec<Vec<Value>> {
    let mut out: Vec<Vec<Value>> = Vec::new();
    for act in actions.as_array().map(Vec::as_slice).unwrap_or(&[]) {
        if out.is_empty() || act.get("ref").and_then(Value::as_str).is_some() {
            out.push(Vec::new());
        }
        out.last_mut().unwrap().push(act.clone());
    }
    out
}

/// The line after `input`/`move`, for a model: where focus is, whether the
/// page changed, and where it went. E.g.
/// `focus: input#email | page changed | url: https://x.test/next`.
pub fn digest(before: Option<&Probe>, after: Option<&Probe>, still_changing: bool, notes: &[String]) -> String {
    let mut parts = Vec::new();
    match after {
        None => parts.push("page is loading; check it again in a moment".to_string()),
        Some(a) => {
            let mut focus = format!("focus: {}", a.focus);
            if let Some(field) = &a.field {
                focus.push(' ');
                focus.push_str(field);
            }
            if a.frame.is_some() {
                focus.push_str(", keys go into that frame");
            }
            if !a.has_focus {
                focus.push_str(" (page not focused)");
            }
            parts.push(focus);
            let change = match before {
                None => None,
                Some(b) if b.doc != a.doc => Some("new page loaded"),
                Some(b) if a.n > b.n && still_changing => Some("page changed (still changing)"),
                Some(b) if a.n > b.n => Some("page changed"),
                Some(b) if b.focus == a.focus && b.field != a.field => Some("field changed"),
                Some(_) if a.canvas => Some("no DOM change (canvas not checked)"),
                Some(_) => Some("no DOM change"),
            };
            parts.extend(change.map(str::to_string));
            if before.is_some_and(|b| b.url != a.url) {
                parts.push(format!("url: {}", a.url));
            }
        }
    }
    parts.extend(notes.iter().cloned());
    parts.join(" | ")
}

// ---------------------------------------------------------------------------
// Snapshot refs: finding the element on the page
// ---------------------------------------------------------------------------

/// Where a ref's element is: its centre (scrolled into view if it wasn't),
/// what it is, and what covers that point, if something else does.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct RefTarget {
    pub x: f64,
    pub y: f64,
    pub label: String,
    pub covered: Option<String>,
    pub error: Option<String>,
}

/// `Runtime.callFunctionOn` on the ref's node: see [`RefTarget`].
pub const LOCATE_REF_FN: &str = r##"function () {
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
}"##;

/// A ref's point, or guidance when it can't be clicked.
pub fn ref_point(name: &str, target: &RefTarget) -> Result<(f64, f64), String> {
    match target.error.as_deref() {
        None => Ok((target.x, target.y)),
        Some("gone") => Err(format!(
            "{name} is no longer on the page (it was removed or redrawn). Run `tc browser snapshot` again."
        )),
        Some("hidden") => Err(format!(
            "{name} ({}) has no size on the page, so it can't be clicked. Pick a visible element from a fresh snapshot.",
            target.label
        )),
        Some(_) => Err(format!("{name} ({}) can't be scrolled into view.", target.label)),
    }
}

/// The note when something else is on top of a ref's element.
pub fn covered_note(name: &str, target: &RefTarget) -> Option<String> {
    target.covered.as_ref().map(|c| format!("{name} was covered by {c}, which got the pointer"))
}

// ---------------------------------------------------------------------------
// exec
// ---------------------------------------------------------------------------

/// Default and longest time an `exec` script may run, in ms.
pub const EXEC_DEFAULT_MS: u64 = 10_000;
pub const EXEC_MAX_MS: u64 = 60_000;

/// The page side of `exec` (installed once per document as
/// `window.__tcExec`). Each run gets its own `console` (captured into the
/// result) and timer functions, which it shadows for the script: a run that
/// is cancelled has its timers cleared and new ones refused, so an async
/// loop waiting on them never resumes.
const EXEC_RUNTIME_JS: &str = r##"((w) => {
  if (w.__tcExec) return w.__tcExec;
  const fmt = (v) => {
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (typeof v === "string") return v;
    if (typeof v === "bigint") return v + "n";
    // NaN, Infinity, -0 and functions, which JSON can't show.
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
        // Models reach for print() to log (it is Python's, and some JS shells');
        // the page's print() would open the print dialog.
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
})(window)"##;

/// What the script sees in place of the page's own: its run's console and
/// timers (so a cancelled run stops), and `print` as `console.log`.
const EXEC_SCOPE: &str = "console, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame, cancelAnimationFrame, print";

/// Installs [`EXEC_RUNTIME_JS`] in the page (once per document).
pub fn exec_install_expression() -> String {
    format!("{EXEC_RUNTIME_JS}, true")
}

/// The script `exec` evaluates in REPL mode (`Runtime.evaluate` with
/// `replMode`, as the DevTools console does), after
/// [`exec_install_expression`]: the code in a block that starts a run. Its
/// value is the completion value of the last statement (`var x = 5; x` gives
/// 5) and `await` works at top level. The code starts on line 1, so line
/// numbers in errors are the script's own. `as_object` wraps code that looks
/// like `{a: 1}` in parentheses, as the console does, so it reads as an
/// object, not a block.
pub fn exec_repl_script(code: &str, run_id: &str, as_object: bool) -> String {
    let code = if as_object { format!("({})", code.trim().trim_end_matches(';')) } else { code.to_string() };
    format!(
        "{{ const {{ {EXEC_SCOPE} }} = window.__tcExec.begin({id}).scope; {code}\n}}",
        id = serde_json::to_string(run_id).unwrap_or_default(),
    )
}

/// Code the console would first try as an object literal: `{...}`.
pub fn looks_like_object(code: &str) -> bool {
    let t = code.trim().trim_end_matches(';').trim_end();
    t.starts_with('{') && t.ends_with('}')
}

/// The fallback for code that only works as a function body (`return x`,
/// which REPL mode rejects): the script inside an async function in a run
/// of [`EXEC_RUNTIME_JS`]; it evaluates to the run's result.
pub fn exec_expression(code: &str, run_id: &str) -> String {
    format!(
        "(async () => {{\nconst __tcRun = {EXEC_RUNTIME_JS}.begin({id});\n\
         const {{ {EXEC_SCOPE} }} = __tcRun.scope;\n\
         try {{\nreturn __tcRun.end(true, await (async () => {{\n{code}\n}})());\n}} catch (__tcErr) {{\nreturn __tcRun.end(false, __tcErr);\n}}\n}})()",
        id = serde_json::to_string(run_id).unwrap_or_default(),
    )
}

/// Whether run `run_id` started: false means the script didn't compile.
pub fn exec_begun_expression(run_id: &str) -> String {
    format!(
        "window.__tcExec ? window.__tcExec.has({}) : false",
        serde_json::to_string(run_id).unwrap_or_default()
    )
}

/// Ends a run with the object a REPL evaluation gave (`this`).
pub const EXEC_FINISH_FN: &str =
    "function (id, ok) { return window.__tcExec ? window.__tcExec.finish(id, ok, this) : null; }";

/// Ends run `run_id` with a primitive a REPL evaluation gave, as a literal.
pub fn exec_finish_expression(run_id: &str, ok: bool, literal: &str) -> String {
    format!(
        "window.__tcExec ? window.__tcExec.finish({}, {ok}, {literal}) : null",
        serde_json::to_string(run_id).unwrap_or_default()
    )
}

/// A DevTools `RemoteObject` holding a primitive, as a JS literal:
/// `"text"`, `42`, `true`, `null`, `undefined`, `NaN`, `-0`, `5n`.
pub fn remote_literal(remote: &Value) -> String {
    if let Some(u) = remote.get("unserializableValue").and_then(Value::as_str) {
        return u.to_string();
    }
    match remote.get("value") {
        Some(v) if remote.get("type").and_then(Value::as_str) != Some("undefined") => v.to_string(),
        _ => "undefined".into(),
    }
}

/// Cancels one run (after its deadline): its console so far, and how many timers it had.
pub fn exec_cancel_expression(run_id: &str) -> String {
    format!(
        "window.__tcExec ? window.__tcExec.cancel({}) : null",
        serde_json::to_string(run_id).unwrap_or_default()
    )
}

/// `exec --stop`: clears every timer earlier runs left behind.
pub const EXEC_STOP_ALL_JS: &str = "window.__tcExec ? window.__tcExec.stopAll() : 0";

/// What one run returned (`run.end`).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ExecValue {
    pub ok: bool,
    pub value: String,
    pub error: Option<String>,
    pub console: Vec<String>,
    pub pending: u64,
}

/// `exec`'s output: console lines, then `=> value`. `Err` when the script threw.
pub fn exec_output(v: &ExecValue) -> Result<String, String> {
    let mut parts: Vec<String> = Vec::new();
    if !v.console.is_empty() {
        parts.push(v.console.join("\n"));
    }
    if !v.ok {
        let err = v.error.clone().unwrap_or_else(|| "JavaScript error".into());
        return Err(if parts.is_empty() { err } else { format!("{}\nError: {err}", parts.join("\n")) });
    }
    if !v.value.is_empty() && v.value != "undefined" {
        parts.push(format!("=> {}", v.value));
    } else if parts.is_empty() {
        parts.push("=> undefined".into());
    }
    if v.pending > 0 {
        parts.push(format!(
            "Note: the script left {} timer{} running in the page, so it keeps acting after this call. Stop {} with `tc browser exec --stop` (or reload the page).",
            v.pending,
            if v.pending == 1 { "" } else { "s" },
            if v.pending == 1 { "it" } else { "them" },
        ));
    }
    Ok(parts.join("\n"))
}

/// The error when a script runs out of time and is stopped.
pub fn exec_timeout_message(timeout_ms: u64, console: &[String]) -> String {
    let secs = (timeout_ms as f64 / 1000.0).round().max(1.0) as u64;
    let mut out = format!(
        "The script was still running after {secs} s, so teacode stopped it and cancelled the timers it started."
    );
    if !console.is_empty() {
        out.push_str(&format!("\nConsole output before it stopped:\n{}", console.join("\n")));
    }
    out.push_str(
        "\nKeep exec to quick reads and single actions. For a sequence (game moves, steps in a form), call `tc browser input` once per step and look at the result. A slow but finite script can have --timeout <seconds> (up to 60). If the page still acts on its own, reload it (`tc browser page --reload`).",
    );
    out
}

/// `exec --stop`'s output.
pub fn exec_stop_message(stopped: u64) -> String {
    match stopped {
        0 => "No timers from earlier exec calls were running.".into(),
        1 => "Stopped 1 timer left by an earlier exec call.".into(),
        n => format!("Stopped {n} timers left by earlier exec calls."),
    }
}

/// The text of a DevTools `exceptionDetails`.
pub fn exception_text(ex: &Value) -> String {
    ex.pointer("/exception/description")
        .and_then(Value::as_str)
        .or_else(|| ex.get("text").and_then(Value::as_str))
        .unwrap_or("JavaScript error")
        .to_string()
}

/// `exec`'s output with the page dialogs teacode answered meanwhile.
pub fn with_dialog_notes(out: Result<String, String>, notes: &[String]) -> Result<String, String> {
    if notes.is_empty() {
        return out;
    }
    let add = |s: String| if s.is_empty() { notes.join("\n") } else { format!("{s}\n{}", notes.join("\n")) };
    out.map(add).map_err(add)
}

// ---------------------------------------------------------------------------
// Nothing modal: dialogs and print
// ---------------------------------------------------------------------------

/// In a tab an agent drives, `window.print()` does nothing but say so (in
/// the page's console and the running `exec`'s output). The print dialog it
/// opens otherwise pauses the page until someone closes it, which an agent
/// can't do. Ctrl+P, the browser's own print, still works for the user.
/// Installed on every new document of the tab and in the current one.
pub const NO_PRINT_JS: &str = r##"(() => {
  const w = window;
  if (w.__tcNoPrint) return;
  try { Object.defineProperty(w, "__tcNoPrint", { value: true }); } catch (_) { w.__tcNoPrint = true; }
  const text = "window.print() was skipped: the print dialog would pause this page, which an agent drives.";
  w.print = function print() {
    try { if (w.__tcExec) w.__tcExec.note(text); } catch (_) {}
    try { console.warn(text); } catch (_) {}
  };
})()"##;

/// How teacode answers a page dialog in a tab an agent drives
/// (`Page.javascriptDialogOpening` params): the `Page.handleJavaScriptDialog`
/// params, and the note for the agent's next result. Dialogs are accepted,
/// as the agent's own action (a click on "New game") usually asked for them;
/// a prompt gets its default text.
pub fn dialog_reply(ev: &Value) -> (Value, String) {
    let kind = ev.get("type").and_then(Value::as_str).unwrap_or("alert");
    let message = short(ev.get("message").and_then(Value::as_str).unwrap_or(""), 120);
    let quoted = if message.is_empty() { String::new() } else { format!(" \"{message}\"") };
    match kind {
        "confirm" => (serde_json::json!({ "accept": true }), format!("[dialog] confirm{quoted}: teacode answered OK")),
        "prompt" => {
            let default = ev.get("defaultPrompt").and_then(Value::as_str).unwrap_or("");
            (
                serde_json::json!({ "accept": true, "promptText": default }),
                format!("[dialog] prompt{quoted}: teacode answered \"{}\"", short(default, 60)),
            )
        }
        "beforeunload" => (serde_json::json!({ "accept": true }), "[dialog] the page asked before leaving: teacode let it leave".into()),
        _ => (serde_json::json!({ "accept": true }), format!("[dialog] alert{quoted}: teacode closed it")),
    }
}

// ---------------------------------------------------------------------------
// snapshot
// ---------------------------------------------------------------------------

/// Most lines a snapshot prints.
pub const SNAPSHOT_MAX_LINES: usize = 300;
/// Most children shown under one node (long lists, `<select>` options).
const SNAPSHOT_MAX_CHILDREN: usize = 40;

/// Roles that only wrap their children: printed as their children.
const PASS_THROUGH_ROLES: &[&str] = &[
    "generic", "none", "presentation", "paragraph", "LineBreak", "InlineTextBox", "LabelText", "Div", "Section", "Unknown",
    "MenuListPopup",
];

/// Roles kept even with no name or children: things to act on.
const ACTIONABLE_ROLES: &[&str] = &[
    "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch", "combobox", "listbox", "slider",
    "spinbutton", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "Iframe", "Canvas", "video", "audio",
];

/// Roles whose `value` is worth showing.
const VALUE_ROLES: &[&str] = &["textbox", "searchbox", "combobox", "slider", "spinbutton", "progressbar", "meter"];

#[derive(Debug)]
enum Item {
    Text(String),
    Node { line: String, backend: Option<i64>, name: String, children: Vec<Item> },
    More(usize),
}

fn short(text: &str, max: usize) -> String {
    let t = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if t.chars().count() > max {
        let mut s: String = t.chars().take(max - 1).collect();
        s.push('…');
        s
    } else {
        t
    }
}

fn ax_str<'a>(node: &'a Value, key: &str) -> &'a str {
    node.pointer(&format!("/{key}/value")).and_then(Value::as_str).unwrap_or("")
}

fn ax_role(node: &Value) -> &str {
    ax_str(node, "role")
}

/// The states worth showing (`checked`, `focused`, `level=2`, ...).
fn ax_states(node: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for prop in node.get("properties").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        let name = prop.get("name").and_then(Value::as_str).unwrap_or("");
        let value = prop.pointer("/value/value").cloned().unwrap_or(Value::Null);
        let is = |v: &str| value.as_str() == Some(v) || (v == "true" && value.as_bool() == Some(true));
        match name {
            "focused" | "disabled" | "selected" | "required" | "readonly" | "modal" if is("true") => out.push(name.to_string()),
            "checked" | "pressed" if is("true") => out.push(name.to_string()),
            "checked" if is("mixed") => out.push("mixed".into()),
            "checked" => out.push("unchecked".into()),
            "pressed" if is("mixed") => out.push("pressed=mixed".into()),
            "expanded" => out.push(if is("true") { "expanded" } else { "collapsed" }.into()),
            "invalid" if !is("false") && !value.is_null() => out.push("invalid".into()),
            "level" => {
                if let Some(n) = value.as_u64() {
                    out.push(format!("level={n}"));
                }
            }
            _ => {}
        }
    }
    out
}

fn ax_line(node: &Value) -> String {
    let role = match ax_role(node) {
        "Iframe" => "iframe",
        "Canvas" => "canvas",
        "RootWebArea" => "document",
        r => r,
    };
    let mut line = role.to_string();
    let name = short(ax_str(node, "name"), 80);
    if !name.is_empty() {
        line.push_str(&format!(" \"{}\"", name.replace('"', "'")));
    }
    if VALUE_ROLES.contains(&ax_role(node)) {
        let value = node.pointer("/value/value").map(|v| match v {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        });
        if let Some(v) = value.filter(|v| !v.is_empty()) {
            line.push_str(&format!(" value=\"{}\"", short(&v, 60).replace('"', "'")));
        }
    }
    for state in ax_states(node) {
        line.push(' ');
        line.push_str(&state);
    }
    line
}

struct AxTree<'a> {
    by_id: HashMap<&'a str, &'a Value>,
}

impl<'a> AxTree<'a> {
    fn id(node: &Value) -> String {
        match node.get("nodeId") {
            Some(Value::String(s)) => s.clone(),
            Some(v) => v.to_string(),
            None => String::new(),
        }
    }

    fn children(&self, node: &'a Value) -> Vec<&'a Value> {
        node.get("childIds")
            .and_then(Value::as_array)
            .map(|ids| {
                ids.iter()
                    .filter_map(|id| {
                        let key = match id {
                            Value::String(s) => s.as_str(),
                            _ => return None,
                        };
                        self.by_id.get(key).copied()
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// `node` as outline items: one node, or (for a wrapper) its children's.
    fn build(&self, node: &'a Value, depth: usize) -> Vec<Item> {
        if depth > 200 {
            return Vec::new();
        }
        let role = ax_role(node);
        let mut kids: Vec<Item> = Vec::new();
        for child in self.children(node) {
            for item in self.build(child, depth + 1) {
                // Adjacent text joins into one line.
                if let (Item::Text(t), Some(Item::Text(prev))) = (&item, kids.last_mut()) {
                    prev.push(' ');
                    prev.push_str(t);
                    continue;
                }
                kids.push(item);
            }
        }
        drop_label_text(&mut kids);
        let ignored = node.get("ignored").and_then(Value::as_bool).unwrap_or(false);
        if role == "StaticText" {
            let text = ax_str(node, "name").trim().to_string();
            return if text.is_empty() || ignored { Vec::new() } else { vec![Item::Text(text)] };
        }
        if ignored || PASS_THROUGH_ROLES.contains(&role) || role.is_empty() {
            return kids;
        }
        let name = words(ax_str(node, "name"));
        let value = node.pointer("/value/value").and_then(Value::as_str).map(words).unwrap_or_default();
        // Text that only repeats the node's name or value adds nothing.
        if let [Item::Text(t)] = kids.as_slice() {
            let t = words(t);
            if (!name.is_empty() && name.contains(&t)) || value == t {
                kids.clear();
            }
        }
        if name.is_empty() && kids.is_empty() && !ACTIONABLE_ROLES.contains(&role) {
            return Vec::new();
        }
        if kids.len() > SNAPSHOT_MAX_CHILDREN {
            let more = kids.len() - SNAPSHOT_MAX_CHILDREN;
            kids.truncate(SNAPSHOT_MAX_CHILDREN);
            kids.push(Item::More(more));
        }
        let backend = node.get("backendDOMNodeId").and_then(Value::as_i64);
        vec![Item::Node { line: ax_line(node), backend, name, children: kids }]
    }
}

fn words(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Drops text that a neighbouring element already has as its name (a
/// label's text next to its field).
fn drop_label_text(items: &mut Vec<Item>) {
    let name_at = |items: &[Item], i: Option<usize>| match i.and_then(|i| items.get(i)) {
        Some(Item::Node { name, .. }) if !name.is_empty() => Some(name.clone()),
        _ => None,
    };
    let mut i = 0;
    while i < items.len() {
        let repeat = match &items[i] {
            Item::Text(t) => {
                let t = words(t);
                [i.checked_sub(1), Some(i + 1)].into_iter().any(|j| name_at(items, j).is_some_and(|n| n == t))
            }
            _ => false,
        };
        if repeat {
            items.remove(i);
        } else {
            i += 1;
        }
    }
}

fn flatten(items: &[Item], depth: usize, out: &mut Vec<(usize, String, Option<i64>)>) {
    for item in items {
        match item {
            Item::Text(t) => out.push((depth, format!("text \"{}\"", short(t, 120).replace('"', "'")), None)),
            Item::More(n) => out.push((depth, format!("… {n} more"), None)),
            Item::Node { line, backend, children, .. } => {
                out.push((depth, line.clone(), *backend));
                flatten(children, depth + 1, out);
            }
        }
    }
}

/// The outline of `nodes` (`Accessibility.getFullAXTree`), from the root or
/// from the node for DOM node `scope`. Each element line gets a ref from
/// `refs`. At most `max_lines`, then a note on how to narrow it.
pub fn render_snapshot(nodes: &[Value], scope: Option<i64>, refs: &mut RefTable, max_lines: usize) -> Result<String, String> {
    let ids: Vec<String> = nodes.iter().map(AxTree::id).collect();
    let tree = AxTree { by_id: ids.iter().map(String::as_str).zip(nodes.iter()).collect() };
    let root = match scope {
        Some(backend) => nodes
            .iter()
            .find(|n| n.get("backendDOMNodeId").and_then(Value::as_i64) == Some(backend))
            .ok_or("That element isn't rendered (it may be hidden), so it has no outline.")?,
        None => nodes
            .iter()
            .find(|n| n.get("parentId").is_none())
            .or(nodes.first())
            .ok_or("The page has no accessibility tree yet; try again once it has loaded.")?,
    };
    // The page itself is the header, not a line: start from its children.
    let items = if ax_role(root) == "RootWebArea" {
        let mut items = Vec::new();
        for child in tree.children(root) {
            items.extend(tree.build(child, 1));
        }
        items
    } else {
        tree.build(root, 0)
    };
    let mut lines = Vec::new();
    flatten(&items, 0, &mut lines);
    if lines.is_empty() {
        return Ok("(nothing to show: the page has no text or controls here)".into());
    }
    let total = lines.len();
    let mut out = String::new();
    for (depth, line, backend) in lines.into_iter().take(max_lines) {
        out.push_str(&"  ".repeat(depth.min(12)));
        if let Some(b) = backend {
            out.push_str(&format!("[e{}] ", refs.ref_for(b)));
        }
        out.push_str(&line);
        out.push('\n');
    }
    if total > max_lines {
        out.push_str(&format!(
            "[Cut at {max_lines} of {total} lines. Outline one part with --selector <css>, e.g. --selector main or --selector form.]\n"
        ));
    }
    Ok(out.trim_end().to_string())
}

#[cfg(target_os = "windows")]
pub use windows_impl::*;

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use crate::browser_input::{cdp, cdp_within};
    use serde_json::json;
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::time::{Duration, Instant};

    pub type Shared = Rc<RefCell<TabAgentState>>;

    async fn sleep(ms: u64, cx: &gpui::AsyncApp) {
        cx.background_executor().timer(Duration::from_millis(ms)).await;
    }

    async fn eval_value(wv: &wry::WebView, expression: &str, cx: &gpui::AsyncApp) -> Result<Value, String> {
        let res = cdp(wv, "Runtime.evaluate", &json!({ "expression": expression, "returnByValue": true }), cx).await?;
        if let Some(ex) = res.get("exceptionDetails") {
            return Err(exception_text(ex));
        }
        Ok(res.pointer("/result/value").cloned().unwrap_or(Value::Null))
    }

    /// Once per tab, before the agent's first command acts on it:
    /// - the page behaves as focused even while its tab is hidden or the
    ///   window is minimized (Playwright does the same for every page);
    /// - page dialogs are answered while the agent drives the tab, and
    ///   `window.print()` does nothing, so no modal ever pauses the page.
    pub async fn ensure_agent_setup(wv: &wry::WebView, state: &Shared, cx: &gpui::AsyncApp) {
        if !state.borrow().focus_emulation
            && cdp(wv, "Emulation.setFocusEmulationEnabled", &json!({ "enabled": true }), cx).await.is_ok()
        {
            state.borrow_mut().focus_emulation = true;
        }
        if state.borrow().page_setup {
            return;
        }
        let (until, notes) = {
            let st = state.borrow();
            (st.agent_until.clone(), st.dialog_notes.clone())
        };
        if !hook_dialogs(wv, until, notes) {
            return;
        }
        let _ = cdp(wv, "Page.enable", &json!({}), cx).await;
        let _ = cdp(wv, "Page.addScriptToEvaluateOnNewDocument", &json!({ "source": NO_PRINT_JS }), cx).await;
        let _ = eval_value(wv, NO_PRINT_JS, cx).await;
        state.borrow_mut().page_setup = true;
    }

    /// The dialogs answered since the last call.
    pub fn take_dialog_notes(state: &Shared) -> Vec<String> {
        let notes = state.borrow().dialog_notes.clone();
        let taken = std::mem::take(&mut *notes.borrow_mut());
        taken
    }

    /// Answers the tab's page dialogs (alert, confirm, prompt, beforeunload)
    /// while `until` is ahead, noting each in `notes`. A dialog would
    /// otherwise pause the page until someone closes it, and an agent can't
    /// see it. Once the agent stops driving the tab, dialogs show as usual.
    fn hook_dialogs(wv: &wry::WebView, until: Rc<std::cell::Cell<Option<Instant>>>, notes: Rc<RefCell<Vec<String>>>) -> bool {
        use webview2_com::{CallDevToolsProtocolMethodCompletedHandler, CoTaskMemPWSTR, DevToolsProtocolEventReceivedEventHandler};
        use windows::core::{w, HSTRING, PCWSTR, PWSTR};
        use wry::WebViewExtWindows as _;

        let core = wv.webview();
        let Ok(receiver) = (unsafe { core.GetDevToolsProtocolEventReceiver(w!("Page.javascriptDialogOpening")) }) else {
            return false;
        };
        let answerer = core.clone();
        let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            if !until.get().is_some_and(|t| Instant::now() < t) {
                return Ok(());
            }
            let mut raw = PWSTR::null();
            unsafe { args.ParameterObjectAsJson(&mut raw)? };
            let raw = CoTaskMemPWSTR::from(raw);
            let text = unsafe { raw.as_ref().as_pcwstr().to_string() }.unwrap_or_default();
            let ev: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            let (reply, note) = dialog_reply(&ev);
            notes.borrow_mut().push(note);
            let params = HSTRING::from(reply.to_string());
            let done = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|_, _| Ok(())));
            unsafe { answerer.CallDevToolsProtocolMethod(w!("Page.handleJavaScriptDialog"), PCWSTR(params.as_ptr()), &done) }
        }));
        let mut token = Default::default();
        unsafe { receiver.add_DevToolsProtocolEventReceived(&handler, &mut token) }.is_ok()
    }

    pub async fn probe(wv: &wry::WebView, cx: &gpui::AsyncApp) -> Option<Probe> {
        let v = eval_value(wv, PROBE_JS, cx).await.ok()?;
        serde_json::from_value(v).ok()
    }

    /// Waits for the page to settle after an action: until the DOM count
    /// holds still for a moment, at most about half a second. Returns the
    /// last reading and whether the page was still changing.
    pub async fn settle(wv: &wry::WebView, cx: &gpui::AsyncApp) -> (Option<Probe>, bool) {
        sleep(100, cx).await;
        let start = Instant::now();
        let mut last = probe(wv, cx).await;
        loop {
            sleep(100, cx).await;
            let now = probe(wv, cx).await;
            let quiet = matches!((&last, &now), (Some(a), Some(b)) if a.doc == b.doc && a.n == b.n);
            let changing = matches!((&last, &now), (Some(a), Some(b)) if a.doc == b.doc && a.n != b.n);
            if now.is_some() {
                last = now;
            }
            if quiet {
                return (last, false);
            }
            if start.elapsed() >= Duration::from_millis(500) {
                return (last, changing);
            }
        }
    }

    /// Before keys: if focus sits in a cross-origin iframe the agent didn't
    /// click into (an ad, a consent frame, the page's own doing), move it to
    /// the page. Returns the note for the digest and a fresh reading.
    pub async fn guard_key_focus(
        wv: &wry::WebView,
        state: &Shared,
        before: Option<Probe>,
        cx: &gpui::AsyncApp,
    ) -> (Option<Probe>, Option<String>) {
        let Some(b) = before else { return (None, None) };
        let Some(src) = b.frame.clone() else { return (Some(b), None) };
        if state.borrow().frame_focus_by_agent.as_deref() == Some(src.as_str()) {
            return (Some(b), None);
        }
        if eval_value(wv, FOCUS_PAGE_JS, cx).await.is_err() {
            return (Some(b), None);
        }
        let note = format!("moved focus out of {} to the page before the keys", b.focus);
        (probe(wv, cx).await.or(Some(b)), Some(note))
    }

    /// After a command: remember whether the agent's click put focus in a
    /// cross-origin iframe (then later keys may go there).
    pub fn note_frame_focus(state: &Shared, clicked: bool, after: Option<&Probe>) {
        let frame = after.and_then(|p| p.frame.clone());
        let mut st = state.borrow_mut();
        if clicked || frame.is_none() {
            st.frame_focus_by_agent = frame;
        }
    }

    /// Finds a ref's element, scrolled into view.
    pub async fn locate_ref(
        wv: &wry::WebView,
        state: &Shared,
        name: &str,
        doc: Option<&str>,
        cx: &gpui::AsyncApp,
    ) -> Result<RefTarget, String> {
        let doc = doc.ok_or("The page is still loading. Try again in a moment.")?;
        let node = state.borrow().refs.node_for(name, doc)?;
        let gone = || format!("{name} is no longer on the page (it was removed or redrawn). Run `tc browser snapshot` again.");
        let resolved = cdp(wv, "DOM.resolveNode", &json!({ "backendNodeId": node }), cx).await.map_err(|_| gone())?;
        let object_id = resolved.pointer("/object/objectId").and_then(Value::as_str).ok_or_else(gone)?.to_string();
        let res = cdp(
            wv,
            "Runtime.callFunctionOn",
            &json!({ "objectId": object_id, "functionDeclaration": LOCATE_REF_FN, "returnByValue": true }),
            cx,
        )
        .await;
        let _ = cdp(wv, "Runtime.releaseObject", &json!({ "objectId": object_id }), cx).await;
        let res = res?;
        if let Some(ex) = res.get("exceptionDetails") {
            return Err(exception_text(ex));
        }
        serde_json::from_value(res.pointer("/result/value").cloned().unwrap_or(Value::Null))
            .map_err(|_| gone())
    }

    /// The DOM node a CSS selector picks, for a scoped snapshot.
    async fn selector_node(wv: &wry::WebView, selector: &str, cx: &gpui::AsyncApp) -> Result<i64, String> {
        let expression = format!("document.querySelector({})", serde_json::to_string(selector).unwrap_or_default());
        let res = cdp(wv, "Runtime.evaluate", &json!({ "expression": expression }), cx).await?;
        if let Some(ex) = res.get("exceptionDetails") {
            return Err(format!("Bad selector {selector}: {}", exception_text(ex)));
        }
        let Some(object_id) = res.pointer("/result/objectId").and_then(Value::as_str) else {
            return Err(format!("Nothing on the page matches {selector}. Run `tc browser snapshot` without --selector to see the whole page."));
        };
        let desc = cdp(wv, "DOM.describeNode", &json!({ "objectId": object_id }), cx).await;
        let _ = cdp(wv, "Runtime.releaseObject", &json!({ "objectId": object_id }), cx).await;
        desc?
            .pointer("/node/backendNodeId")
            .and_then(Value::as_i64)
            .ok_or_else(|| format!("Could not find {selector} on the page."))
    }

    /// `tc browser snapshot`.
    pub async fn snapshot(wv: &wry::WebView, state: &Shared, selector: Option<&str>, cx: &gpui::AsyncApp) -> Result<String, String> {
        ensure_agent_setup(wv, state, cx).await;
        let page = probe(wv, cx).await.ok_or("The page is still loading. Try again in a moment.")?;
        let scope = match selector {
            Some(sel) => Some(selector_node(wv, sel, cx).await?),
            None => None,
        };
        let tree = cdp_within(wv, "Accessibility.getFullAXTree", &json!({}), Duration::from_secs(20), cx)
            .await?
            .ok_or("The page took too long to describe itself. Try --selector to outline one part.")?;
        let nodes = tree.get("nodes").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
        let title = nodes
            .iter()
            .find(|n| ax_role(n) == "RootWebArea")
            .map(|n| short(ax_str(n, "name"), 80))
            .unwrap_or_default();
        let body = {
            let mut st = state.borrow_mut();
            st.refs.use_doc(&page.doc);
            render_snapshot(nodes, scope, &mut st.refs, SNAPSHOT_MAX_LINES)?
        };
        let head = match selector {
            Some(sel) => format!("{sel} on {}", page.url),
            None if title.is_empty() => page.url.clone(),
            None => format!("\"{title}\" {}", page.url),
        };
        Ok(format!("{head}\n{body}"))
    }

    static RUN_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

    /// How one try at running the script ended.
    enum Ran {
        Done(Result<String, String>),
        /// It didn't compile in this form (nothing ran): the error.
        NotCompiled(String),
        OutOfTime,
    }

    const EXEC_GROUP: &str = "tc-exec";

    /// Ends the run with what the REPL evaluation gave (`remote`, a
    /// RemoteObject), which formats it and adds its console output.
    async fn finish_run(wv: &wry::WebView, run_id: &str, ok: bool, remote: &Value, cx: &gpui::AsyncApp) -> Result<Option<ExecValue>, String> {
        let res = match remote.get("objectId").and_then(Value::as_str) {
            Some(object_id) => {
                cdp(
                    wv,
                    "Runtime.callFunctionOn",
                    &json!({
                        "objectId": object_id,
                        "functionDeclaration": EXEC_FINISH_FN,
                        "arguments": [{ "value": run_id }, { "value": ok }],
                        "returnByValue": true,
                    }),
                    cx,
                )
                .await?
            }
            None => {
                let expression = exec_finish_expression(run_id, ok, &remote_literal(remote));
                cdp(wv, "Runtime.evaluate", &json!({ "expression": expression, "returnByValue": true }), cx).await?
            }
        };
        if let Some(ex) = res.get("exceptionDetails") {
            return Err(exception_text(ex));
        }
        match res.pointer("/result/value") {
            None | Some(Value::Null) => Ok(None),
            Some(v) => serde_json::from_value(v.clone()).map(Some).map_err(|_| "The script's result could not be read.".to_string()),
        }
    }

    /// One try in REPL mode, as the DevTools console runs code.
    async fn run_repl(wv: &wry::WebView, code: &str, run_id: &str, as_object: bool, timeout_ms: u64, started: Instant, cx: &gpui::AsyncApp) -> Ran {
        // (Should the page navigate in between, the run doesn't start and
        // the body form, which installs it itself, runs the code.)
        let _ = eval_value(wv, &exec_install_expression(), cx).await;
        let params = json!({
            "expression": exec_repl_script(code, run_id, as_object),
            "replMode": true,
            "awaitPromise": true,
            "returnByValue": false,
            "objectGroup": EXEC_GROUP,
            "userGesture": true,
            "timeout": timeout_ms,
        });
        let res = match cdp_within(wv, "Runtime.evaluate", &params, Duration::from_millis(timeout_ms + 300), cx).await {
            Ok(Some(res)) => res,
            Ok(None) => return Ran::OutOfTime,
            // V8 ending a synchronous script at `timeout` comes back as a bare failure.
            Err(_) if started.elapsed() >= Duration::from_millis(timeout_ms * 9 / 10) => return Ran::OutOfTime,
            Err(e) => return Ran::Done(Err(e)),
        };
        let (ok, remote) = match res.get("exceptionDetails") {
            None => (true, res.get("result").cloned().unwrap_or(Value::Null)),
            Some(ex) => {
                let text = exception_text(ex);
                // The run starts in the script's first statement: if it didn't, the script didn't compile.
                if eval_value(wv, &exec_begun_expression(run_id), cx).await.ok().and_then(|v| v.as_bool()) != Some(true) {
                    return Ran::NotCompiled(text);
                }
                if text.contains("terminated") {
                    return Ran::OutOfTime;
                }
                (false, ex.get("exception").cloned().unwrap_or_else(|| json!({ "type": "string", "value": text })))
            }
        };
        let finished = finish_run(wv, run_id, ok, &remote, cx).await;
        let _ = cdp(wv, "Runtime.releaseObjectGroup", &json!({ "objectGroup": EXEC_GROUP }), cx).await;
        match finished {
            Ok(Some(v)) => Ran::Done(exec_output(&v)),
            // The run was cancelled meanwhile.
            Ok(None) => Ran::OutOfTime,
            Err(e) => Ran::Done(Err(e)),
        }
    }

    /// The fallback try: the script as an async function's body (`return x`).
    async fn run_body(wv: &wry::WebView, code: &str, run_id: &str, timeout_ms: u64, started: Instant, cx: &gpui::AsyncApp) -> Ran {
        let params = json!({
            "expression": exec_expression(code, run_id),
            "awaitPromise": true,
            "returnByValue": true,
            "userGesture": true,
            "timeout": timeout_ms,
        });
        match cdp_within(wv, "Runtime.evaluate", &params, Duration::from_millis(timeout_ms + 300), cx).await {
            // The script runs inside the wrapper's try, so an exception
            // outside the value is a compile error (or the stop at the deadline).
            Ok(Some(res)) => match res.get("exceptionDetails") {
                None => Ran::Done(
                    serde_json::from_value::<ExecValue>(res.pointer("/result/value").cloned().unwrap_or(Value::Null))
                        .map_err(|_| "The script's result could not be read.".to_string())
                        .and_then(|v| exec_output(&v)),
                ),
                Some(ex) if exception_text(ex).contains("terminated") => Ran::OutOfTime,
                Some(ex) => Ran::NotCompiled(exception_text(ex)),
            },
            Ok(None) => Ran::OutOfTime,
            Err(_) if started.elapsed() >= Duration::from_millis(timeout_ms * 9 / 10) => Ran::OutOfTime,
            Err(e) => Ran::Done(Err(e)),
        }
    }

    /// `tc browser exec`: runs `code` with a deadline of `timeout_ms`, and
    /// returns its console output and the value of its last statement.
    pub async fn exec(wv: &wry::WebView, state: &Shared, code: &str, timeout_ms: u64, cx: &gpui::AsyncApp) -> Result<String, String> {
        ensure_agent_setup(wv, state, cx).await;
        let _ = take_dialog_notes(state);
        let out = exec_inner(wv, code, timeout_ms, cx).await;
        with_dialog_notes(out, &take_dialog_notes(state))
    }

    async fn exec_inner(wv: &wry::WebView, code: &str, timeout_ms: u64, cx: &gpui::AsyncApp) -> Result<String, String> {
        let run_id = format!("r{}", RUN_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let started = Instant::now();
        // As the console does: `{a: 1}` first as an object, then the code as
        // it is; code that only works as a function body (`return x`) last.
        // A try that didn't compile ran nothing, so the next one is safe.
        let mut first_error: Option<String> = None;
        let mut out_of_time = false;
        for attempt in 0..3 {
            let ran = match attempt {
                0 if looks_like_object(code) => run_repl(wv, code, &run_id, true, timeout_ms, started, cx).await,
                0 => continue,
                1 => run_repl(wv, code, &run_id, false, timeout_ms, started, cx).await,
                _ => run_body(wv, code, &run_id, timeout_ms, started, cx).await,
            };
            match ran {
                Ran::Done(out) => return out,
                Ran::NotCompiled(e) => {
                    // The REPL form's error says more than the wrapped body's.
                    if attempt >= 1 && first_error.is_none() {
                        first_error = Some(e);
                    }
                }
                Ran::OutOfTime => {
                    out_of_time = true;
                    break;
                }
            }
        }
        if !out_of_time {
            return Err(first_error.unwrap_or_else(|| "The script could not be run.".into()));
        }
        // Out of time. A page still busy running the script (a loop with no
        // await) is interrupted; then the run's timers are cancelled, which
        // halts an async loop at its next wait.
        let busy = cdp_within(wv, "Runtime.evaluate", &json!({ "expression": "1" }), Duration::from_millis(400), cx)
            .await
            .map_or(true, |r| r.is_none());
        if busy {
            let _ = cdp(wv, "Runtime.terminateExecution", &json!({}), cx).await;
        }
        let cancelled = eval_value(wv, &exec_cancel_expression(&run_id), cx).await.unwrap_or(Value::Null);
        let console: Vec<String> = cancelled
            .get("console")
            .and_then(|c| serde_json::from_value(c.clone()).ok())
            .unwrap_or_default();
        Err(exec_timeout_message(timeout_ms, &console))
    }

    /// `tc browser exec --stop`.
    pub async fn exec_stop(wv: &wry::WebView, cx: &gpui::AsyncApp) -> Result<String, String> {
        let n = eval_value(wv, EXEC_STOP_ALL_JS, cx).await?.as_u64().unwrap_or(0);
        Ok(exec_stop_message(n))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn probe(doc: &str, n: u64, url: &str, focus: &str) -> Probe {
        Probe { doc: doc.into(), n, url: url.into(), focus: focus.into(), has_focus: true, ..Default::default() }
    }

    #[test]
    fn the_digest_names_focus_change_and_a_new_url() {
        let b = probe("d1", 5, "https://x.test/", "body");
        let a = probe("d1", 9, "https://x.test/next", "input#email");
        assert_eq!(digest(Some(&b), Some(&a), false, &[]), "focus: input#email | page changed | url: https://x.test/next");
        let same = probe("d1", 5, "https://x.test/", "body");
        assert_eq!(digest(Some(&b), Some(&same), false, &[]), "focus: body | no DOM change");
        let busy = probe("d1", 40, "https://x.test/", "body");
        assert_eq!(digest(Some(&b), Some(&busy), true, &[]), "focus: body | page changed (still changing)");
        let fresh = probe("d2", 1, "https://x.test/", "body");
        assert_eq!(digest(Some(&b), Some(&fresh), false, &[]), "focus: body | new page loaded");
        assert_eq!(digest(Some(&b), None, false, &[]), "page is loading; check it again in a moment");
    }

    #[test]
    fn the_digest_flags_a_canvas_an_ad_frame_and_lost_focus() {
        let b = Probe { canvas: true, ..probe("d", 3, "u", "body") };
        assert_eq!(digest(Some(&b), Some(&b), false, &[]), "focus: body | no DOM change (canvas not checked)");
        let framed = Probe {
            frame: Some("https://ads.example/x".into()),
            ..probe("d", 3, "u", "iframe (other site: ads.example)")
        };
        assert_eq!(
            digest(Some(&b.clone()), Some(&framed), false, &[]),
            "focus: iframe (other site: ads.example), keys go into that frame | no DOM change"
        );
        let unfocused = Probe { has_focus: false, ..probe("d", 3, "u", "body") };
        let note = vec!["moved focus out of iframe (other site: ads.example) to the page before the keys".to_string()];
        assert_eq!(
            digest(Some(&unfocused), Some(&unfocused), false, &note),
            "focus: body (page not focused) | no DOM change | moved focus out of iframe (other site: ads.example) to the page before the keys"
        );
    }

    #[test]
    fn the_digest_shows_a_fields_value_and_when_only_it_changed() {
        let b = Probe { field: Some("value \"\"".into()), ..probe("d", 3, "u", "input#q") };
        let a = Probe { field: Some("value \"hello\"".into()), ..probe("d", 3, "u", "input#q") };
        assert_eq!(digest(Some(&b), Some(&a), false, &[]), "focus: input#q value \"hello\" | field changed");
        let boxed = Probe { field: Some("checked".into()), ..probe("d", 3, "u", "input#agree") };
        assert_eq!(digest(Some(&probe("d", 3, "u", "body")), Some(&boxed), false, &[]), "focus: input#agree checked | no DOM change");
    }

    #[test]
    fn probes_parse_from_the_page() {
        let p: Probe = serde_json::from_value(json!({
            "doc": "abc", "n": 7, "url": "http://x/", "focus": "body", "frame": null, "hasFocus": true, "canvas": false
        }))
        .unwrap();
        assert_eq!(p, probe("abc", 7, "http://x/", "body"));
    }

    #[test]
    fn keys_count_as_aimed_only_without_a_click_first() {
        assert!(keys_before_click(&json!([{ "kind": "key", "key": "ArrowUp" }])));
        assert!(keys_before_click(&json!([{ "kind": "wait", "ms": 5 }, { "kind": "type", "text": "x" }, { "kind": "click" }])));
        assert!(!keys_before_click(&json!([{ "kind": "click", "x": 1, "y": 2 }, { "kind": "key", "key": "a" }])));
        assert!(!keys_before_click(&json!([{ "kind": "scroll", "dy": 3 }])));
        assert!(has_click(&json!([{ "kind": "down" }])));
        assert!(!has_click(&json!([{ "kind": "key", "key": "a" }])));
    }

    #[test]
    fn actions_split_before_each_ref() {
        let parts = split_at_refs(&json!([
            { "kind": "key", "key": "a" },
            { "kind": "click", "ref": "e3" },
            { "kind": "click" },
            { "kind": "click", "ref": "e4" },
        ]));
        assert_eq!(parts.iter().map(Vec::len).collect::<Vec<_>>(), [1, 2, 1]);
        assert_eq!(parts[1][0]["ref"], "e3");
        assert_eq!(split_at_refs(&json!([{ "kind": "click", "ref": "e1" }])).len(), 1);
    }

    #[test]
    fn refs_parse_stay_stable_and_go_stale_with_the_document() {
        assert_eq!(parse_ref("e12"), Some(12));
        for bad in ["e", "12", "e0", "E1", "e1x", "#e1"] {
            assert_eq!(parse_ref(bad), None, "{bad}");
        }
        let mut t = RefTable::default();
        assert!(t.node_for("e1", "d1").unwrap_err().contains("tc browser snapshot"));
        t.use_doc("d1");
        assert_eq!(t.ref_for(500), 1);
        assert_eq!(t.ref_for(600), 2);
        assert_eq!(t.ref_for(500), 1);
        t.use_doc("d1");
        assert_eq!(t.node_for("e2", "d1"), Ok(600));
        assert!(t.node_for("e9", "d1").unwrap_err().starts_with("Unknown ref e9"));
        assert!(t.node_for("e2", "d2").unwrap_err().contains("before the page changed"));
        assert!(t.node_for("foo", "d1").unwrap_err().contains("not a ref"));
        t.use_doc("d2");
        assert_eq!(t.ref_for(600), 1);
    }

    #[test]
    fn ref_targets_explain_what_went_wrong() {
        let ok = RefTarget { x: 10.0, y: 20.0, label: "button".into(), ..Default::default() };
        assert_eq!(ref_point("e1", &ok), Ok((10.0, 20.0)));
        assert_eq!(covered_note("e1", &ok), None);
        let covered = RefTarget { covered: Some("div#consent".into()), ..ok.clone() };
        assert_eq!(covered_note("e1", &covered).unwrap(), "e1 was covered by div#consent, which got the pointer");
        let hidden = RefTarget { error: Some("hidden".into()), label: "button#x".into(), ..Default::default() };
        assert!(ref_point("e2", &hidden).unwrap_err().contains("no size"));
        let gone = RefTarget { error: Some("gone".into()), ..Default::default() };
        assert!(ref_point("e3", &gone).unwrap_err().contains("no longer on the page"));
    }

    #[test]
    fn exec_runs_code_as_the_console_does_in_a_block_with_its_own_scope() {
        let r = exec_repl_script("var x = 5;\nx", "r1", false);
        // One line of prefix, so the code keeps its line numbers.
        assert_eq!(
            r,
            "{ const { console, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame, cancelAnimationFrame, print } = window.__tcExec.begin(\"r1\").scope; var x = 5;\nx\n}"
        );
        // A trailing line comment can't swallow the closing brace.
        assert!(exec_repl_script("1 // one", "r1", false).ends_with("1 // one\n}"));
        assert!(exec_repl_script(" {a: 1}; ", "r1", true).ends_with(".scope; ({a: 1})\n}"));
        assert!(exec_install_expression().starts_with("((w) => {"));
        assert!(exec_install_expression().ends_with("})(window), true"));
        assert!(looks_like_object("{a: 1}"));
        assert!(looks_like_object(" { } ;"));
        assert!(!looks_like_object("const a = {b: 1}"));
        // The fallback for `return`, as a function body.
        let b = exec_expression("const a = 1;\nreturn a", "r2");
        assert!(b.contains("{\nconst a = 1;\nreturn a\n}"));
        assert!(b.contains("const { console, setTimeout, clearTimeout, setInterval, clearInterval, requestAnimationFrame, cancelAnimationFrame, print } = __tcRun.scope;"));
        assert_eq!(exec_cancel_expression("r\"x"), "window.__tcExec ? window.__tcExec.cancel(\"r\\\"x\") : null");
        assert_eq!(exec_begun_expression("r3"), "window.__tcExec ? window.__tcExec.has(\"r3\") : false");
        assert_eq!(exec_finish_expression("r3", false, "NaN"), "window.__tcExec ? window.__tcExec.finish(\"r3\", false, NaN) : null");
    }

    #[test]
    fn print_logs_inside_exec_and_the_runtime_can_finish_and_note() {
        assert!(EXEC_RUNTIME_JS.contains("print: (...a) => { con.log(...a); }"));
        for method in ["has(id)", "finish(id, ok, v)", "note(text)"] {
            assert!(EXEC_RUNTIME_JS.contains(method), "{method}");
        }
        assert!(NO_PRINT_JS.contains("w.print = function print()"));
        assert!(NO_PRINT_JS.contains("__tcExec.note(text)"));
    }

    #[test]
    fn primitives_become_js_literals() {
        assert_eq!(remote_literal(&json!({ "type": "number", "value": 5 })), "5");
        assert_eq!(remote_literal(&json!({ "type": "string", "value": "a\"b" })), "\"a\\\"b\"");
        assert_eq!(remote_literal(&json!({ "type": "boolean", "value": true })), "true");
        assert_eq!(remote_literal(&json!({ "type": "object", "subtype": "null", "value": null })), "null");
        assert_eq!(remote_literal(&json!({ "type": "undefined" })), "undefined");
        assert_eq!(remote_literal(&json!({ "type": "number", "unserializableValue": "-Infinity" })), "-Infinity");
        assert_eq!(remote_literal(&json!({ "type": "bigint", "unserializableValue": "5n" })), "5n");
    }

    #[test]
    fn dialogs_are_accepted_and_noted() {
        let (r, n) = dialog_reply(&json!({ "type": "confirm", "message": "Start a new game?" }));
        assert_eq!(r, json!({ "accept": true }));
        assert_eq!(n, "[dialog] confirm \"Start a new game?\": teacode answered OK");
        let (r, n) = dialog_reply(&json!({ "type": "prompt", "message": "Name?", "defaultPrompt": "Ann" }));
        assert_eq!(r, json!({ "accept": true, "promptText": "Ann" }));
        assert_eq!(n, "[dialog] prompt \"Name?\": teacode answered \"Ann\"");
        let (_, n) = dialog_reply(&json!({ "type": "alert", "message": "" }));
        assert_eq!(n, "[dialog] alert: teacode closed it");
        let (r, _) = dialog_reply(&json!({ "type": "beforeunload", "message": "" }));
        assert_eq!(r, json!({ "accept": true }));
        let notes = vec!["[dialog] alert: teacode closed it".to_string()];
        assert_eq!(with_dialog_notes(Ok("=> 1".into()), &notes), Ok("=> 1\n[dialog] alert: teacode closed it".into()));
        assert_eq!(with_dialog_notes(Err("x".into()), &[]), Err("x".into()));
    }

    #[test]
    fn exec_output_matches_the_old_shape_and_warns_about_leftover_timers() {
        let v = ExecValue { ok: true, value: "42".into(), console: vec!["[console.log] hi".into()], ..Default::default() };
        assert_eq!(exec_output(&v), Ok("[console.log] hi\n=> 42".into()));
        let undef = ExecValue { ok: true, value: "undefined".into(), ..Default::default() };
        assert_eq!(exec_output(&undef), Ok("=> undefined".into()));
        let left = ExecValue { ok: true, value: "undefined".into(), pending: 1, ..Default::default() };
        let out = exec_output(&left).unwrap();
        assert!(out.starts_with("=> undefined\nNote: the script left 1 timer running"));
        assert!(out.contains("tc browser exec --stop"));
        let err = ExecValue { ok: false, error: Some("TypeError: x".into()), console: vec!["[console.log] a".into()], ..Default::default() };
        assert_eq!(exec_output(&err), Err("[console.log] a\nError: TypeError: x".into()));
    }

    #[test]
    fn a_timeout_says_the_script_was_stopped_and_what_to_do() {
        let m = exec_timeout_message(10_000, &["[console.log] move 1".into()]);
        assert!(m.starts_with("The script was still running after 10 s, so teacode stopped it"));
        assert!(m.contains("[console.log] move 1"));
        assert!(m.contains("tc browser input"));
        assert!(m.contains("--timeout"));
        assert_eq!(exec_stop_message(0), "No timers from earlier exec calls were running.");
        assert_eq!(exec_stop_message(3), "Stopped 3 timers left by earlier exec calls.");
    }

    fn ax(id: &str, role: &str, name: &str, backend: i64, children: &[&str]) -> Value {
        json!({
            "nodeId": id,
            "ignored": false,
            "role": { "type": "role", "value": role },
            "name": { "type": "computedString", "value": name },
            "backendDOMNodeId": backend,
            "childIds": children,
        })
    }

    fn form_tree() -> Vec<Value> {
        let mut root = ax("1", "RootWebArea", "Sign in", 1, &["2"]);
        root.as_object_mut().unwrap().remove("parentId");
        let mut email = ax("6", "textbox", "Email", 16, &[]);
        email["value"] = json!({ "type": "string", "value": "a@b.c" });
        email["properties"] = json!([{ "name": "focused", "value": { "type": "boolean", "value": true } }, { "name": "required", "value": { "type": "boolean", "value": true } }]);
        let mut remember = ax("8", "checkbox", "Remember me", 18, &[]);
        remember["properties"] = json!([{ "name": "checked", "value": { "type": "tristate", "value": "false" } }]);
        let mut h1 = ax("3", "heading", "Sign in", 13, &["4"]);
        h1["properties"] = json!([{ "name": "level", "value": { "type": "integer", "value": 1 } }]);
        let mut hidden = ax("11", "generic", "", 21, &[]);
        hidden["ignored"] = json!(true);
        vec![
            root,
            ax("2", "generic", "", 12, &["3", "5", "11"]),
            h1,
            ax("4", "StaticText", "Sign in", 14, &[]),
            ax("5", "form", "", 15, &["12", "6", "7", "8", "9"]),
            // A label's text, which the field already has as its name.
            ax("12", "StaticText", "Email", 22, &[]),
            email,
            ax("7", "StaticText", "We never share it.", 17, &[]),
            remember,
            ax("9", "button", "Go", 19, &["10"]),
            ax("10", "StaticText", "Go", 20, &[]),
            hidden,
        ]
    }

    #[test]
    fn a_snapshot_is_a_compact_outline_with_refs() {
        let mut refs = RefTable::default();
        refs.use_doc("d");
        let out = render_snapshot(&form_tree(), None, &mut refs, 100).unwrap();
        assert_eq!(
            out,
            [
                "[e1] heading \"Sign in\" level=1",
                "[e2] form",
                "  [e3] textbox \"Email\" value=\"a@b.c\" focused required",
                "  text \"We never share it.\"",
                "  [e4] checkbox \"Remember me\" unchecked",
                "  [e5] button \"Go\"",
            ]
            .join("\n")
        );
        assert_eq!(refs.node_for("e5", "d"), Ok(19));
        // A second snapshot keeps the refs.
        let again = render_snapshot(&form_tree(), Some(15), &mut refs, 100).unwrap();
        assert!(again.starts_with("[e2] form\n  [e3] textbox"), "{again}");
    }

    #[test]
    fn a_long_snapshot_is_cut_with_a_hint() {
        let mut nodes = vec![ax("1", "RootWebArea", "Big", 1, &[])];
        let mut ids = Vec::new();
        for i in 0..30 {
            let id = format!("n{i}");
            nodes.push(ax(&id, "link", &format!("Link {i}"), 100 + i, &[]));
            ids.push(id);
        }
        nodes[0]["childIds"] = json!(ids);
        let mut refs = RefTable::default();
        let out = render_snapshot(&nodes, None, &mut refs, 10).unwrap();
        assert_eq!(out.lines().count(), 11);
        assert!(out.ends_with("[Cut at 10 of 30 lines. Outline one part with --selector <css>, e.g. --selector main or --selector form.]"));
        // Lines that weren't shown got no refs.
        assert!(refs.node_for("e11", "").is_err());
    }

    #[test]
    fn long_lists_show_their_first_children() {
        let mut nodes = vec![ax("1", "RootWebArea", "", 1, &["l"])];
        let mut ids = Vec::new();
        for i in 0..50 {
            let id = format!("o{i}");
            nodes.push(ax(&id, "option", &format!("Country {i}"), 100 + i, &[]));
            ids.push(id);
        }
        nodes.push(ax("l", "listbox", "Country", 2, &[]));
        let last = nodes.len() - 1;
        nodes[last]["childIds"] = json!(ids);
        let out = render_snapshot(&nodes, None, &mut RefTable::default(), 100).unwrap();
        assert!(out.contains("  … 10 more"), "{out}");
        assert!(render_snapshot(&nodes, Some(999), &mut RefTable::default(), 100).unwrap_err().contains("isn't rendered"));
    }
}
