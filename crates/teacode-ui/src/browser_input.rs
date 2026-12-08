//! `tc browser input` / `move` as real browser input.
//!
//! On Windows the actions go to the tab's WebView2 through the Chrome DevTools
//! Protocol (`Input.dispatchKeyEvent`, `Input.dispatchMouseEvent`,
//! `Input.insertText`), so the page gets trusted events with proper
//! key/code/keyCode and the browser's default actions (focus, typing, form
//! submit, selection) happen. CDP input goes straight to the page: it needs no
//! OS focus, never touches the user's mouse or keyboard, and works while the
//! tab is hidden or the window is minimized.
//!
//! Elsewhere (no WebView2) the injected script's JS path in browser.rs is used.
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use serde_json::{json, Value};

/// Where the agent's cursor is and which buttons it holds, in viewport CSS px.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AgentPointer {
    pub x: f64,
    pub y: f64,
    /// CDP `buttons` bitmask: left 1, right 2, middle 4.
    pub buttons: u32,
}

impl Default for AgentPointer {
    /// The injected overlay's starting point.
    fn default() -> Self {
        Self { x: 80.0, y: 80.0, buttons: 0 }
    }
}

/// One thing to do, in order.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    /// A DevTools method call whose failure fails the command.
    Cdp(&'static str, Value),
    /// Draw the agent cursor overlay; best effort (a page may lack the overlay).
    Overlay { x: f64, y: f64, pressed: Option<bool>, ripple: bool },
    Sleep(u64),
}

// CDP modifier bits.
const ALT: u32 = 1;
const CTRL: u32 = 2;
const META: u32 = 4;
const SHIFT: u32 = 8;

/// A key as the browser should see it (US layout).
#[derive(Debug, Clone, PartialEq)]
pub struct KeyDef {
    pub key: String,
    pub code: String,
    /// Windows virtual-key code (also the DOM `keyCode`/`which`).
    pub vk: u32,
    /// The character a plain press types, if any.
    pub text: Option<String>,
}

/// A parsed `--key` value such as `ArrowLeft`, `a`, `Ctrl+A` or `Shift+Tab`.
#[derive(Debug, Clone, PartialEq)]
pub struct KeyChord {
    pub modifiers: u32,
    pub key: KeyDef,
}

fn modifier_bit(name: &str) -> Option<u32> {
    match name.trim().to_ascii_lowercase().as_str() {
        "ctrl" | "control" => Some(CTRL),
        "shift" => Some(SHIFT),
        "alt" | "option" => Some(ALT),
        "meta" | "cmd" | "command" | "win" | "super" => Some(META),
        _ => None,
    }
}

/// The modifier keys themselves, pressed around a chord in this order.
const MODIFIER_KEYS: [(u32, &str, &str, u32); 4] = [
    (CTRL, "Control", "ControlLeft", 17),
    (ALT, "Alt", "AltLeft", 18),
    (SHIFT, "Shift", "ShiftLeft", 16),
    (META, "Meta", "MetaLeft", 91),
];

/// Named (non-character) keys: lowercase alias -> (key, code, vk, text).
fn named_key(name: &str) -> Option<(&'static str, &'static str, u32, Option<&'static str>)> {
    Some(match name {
        "enter" | "return" => ("Enter", "Enter", 13, Some("\r")),
        "tab" => ("Tab", "Tab", 9, None),
        "esc" | "escape" => ("Escape", "Escape", 27, None),
        "space" | "spacebar" => (" ", "Space", 32, Some(" ")),
        "backspace" => ("Backspace", "Backspace", 8, None),
        "delete" | "del" => ("Delete", "Delete", 46, None),
        "insert" | "ins" => ("Insert", "Insert", 45, None),
        "home" => ("Home", "Home", 36, None),
        "end" => ("End", "End", 35, None),
        "pageup" | "pgup" => ("PageUp", "PageUp", 33, None),
        "pagedown" | "pgdn" => ("PageDown", "PageDown", 34, None),
        "left" | "arrowleft" => ("ArrowLeft", "ArrowLeft", 37, None),
        "up" | "arrowup" => ("ArrowUp", "ArrowUp", 38, None),
        "right" | "arrowright" => ("ArrowRight", "ArrowRight", 39, None),
        "down" | "arrowdown" => ("ArrowDown", "ArrowDown", 40, None),
        "shift" => ("Shift", "ShiftLeft", 16, None),
        "ctrl" | "control" => ("Control", "ControlLeft", 17, None),
        "alt" => ("Alt", "AltLeft", 18, None),
        "meta" | "cmd" | "win" => ("Meta", "MetaLeft", 91, None),
        "capslock" => ("CapsLock", "CapsLock", 20, None),
        "contextmenu" => ("ContextMenu", "ContextMenu", 93, None),
        "f1" => ("F1", "F1", 112, None),
        "f2" => ("F2", "F2", 113, None),
        "f3" => ("F3", "F3", 114, None),
        "f4" => ("F4", "F4", 115, None),
        "f5" => ("F5", "F5", 116, None),
        "f6" => ("F6", "F6", 117, None),
        "f7" => ("F7", "F7", 118, None),
        "f8" => ("F8", "F8", 119, None),
        "f9" => ("F9", "F9", 120, None),
        "f10" => ("F10", "F10", 121, None),
        "f11" => ("F11", "F11", 122, None),
        "f12" => ("F12", "F12", 123, None),
        _ => return None,
    })
}

/// US-layout punctuation: (plain, shifted, code, vk). Digits' shifted symbols too.
const PUNCTUATION: [(char, char, &str, u32); 21] = [
    ('`', '~', "Backquote", 192),
    ('-', '_', "Minus", 189),
    ('=', '+', "Equal", 187),
    ('[', '{', "BracketLeft", 219),
    (']', '}', "BracketRight", 221),
    ('\\', '|', "Backslash", 220),
    (';', ':', "Semicolon", 186),
    ('\'', '"', "Quote", 222),
    (',', '<', "Comma", 188),
    ('.', '>', "Period", 190),
    ('/', '?', "Slash", 191),
    ('1', '!', "Digit1", 49),
    ('2', '@', "Digit2", 50),
    ('3', '#', "Digit3", 51),
    ('4', '$', "Digit4", 52),
    ('5', '%', "Digit5", 53),
    ('6', '^', "Digit6", 54),
    ('7', '&', "Digit7", 55),
    ('8', '*', "Digit8", 56),
    ('9', '(', "Digit9", 57),
    ('0', ')', "Digit0", 48),
];

/// The key for one name or character. `modified` says a modifier is held,
/// which makes a letter's case follow Shift rather than how it was written.
pub fn key_def(name: &str, shift: bool, modified: bool) -> KeyDef {
    if let Some((key, code, vk, text)) = named_key(&name.to_ascii_lowercase()) {
        return KeyDef { key: key.into(), code: code.into(), vk, text: text.map(Into::into) };
    }
    let mut chars = name.chars();
    let (Some(c), None) = (chars.next(), chars.next()) else {
        // An unlisted multi-character name (e.g. `MediaPlayPause`): pass it through.
        return KeyDef { key: name.into(), code: name.into(), vk: 0, text: None };
    };
    if c.is_ascii_alphabetic() {
        let upper = c.to_ascii_uppercase();
        let key = if !modified {
            c
        } else if shift {
            upper
        } else {
            c.to_ascii_lowercase()
        };
        return KeyDef {
            key: key.to_string(),
            code: format!("Key{upper}"),
            vk: upper as u32,
            text: Some(key.to_string()),
        };
    }
    if let Some(&(plain, shifted, code, vk)) = PUNCTUATION.iter().find(|p| p.0 == c || p.1 == c) {
        let key = if shift && c == plain { shifted } else { c };
        return KeyDef { key: key.to_string(), code: code.into(), vk, text: Some(key.to_string()) };
    }
    // Anything else (é, 字, ...) is a character with no US key behind it.
    KeyDef { key: c.to_string(), code: String::new(), vk: 0, text: Some(c.to_string()) }
}

/// Parse a key spec: `+`-joined modifiers, then the key (`Ctrl+Shift+Tab`,
/// `Ctrl++`). Unknown modifier names are ignored. Empty specs give `None`.
pub fn parse_chord(spec: &str) -> Option<KeyChord> {
    let spec = spec.trim();
    if spec.is_empty() {
        return None;
    }
    let (mods, key) = if spec == "+" {
        ("", "+")
    } else if let Some(prefix) = spec.strip_suffix("++") {
        (prefix, "+")
    } else {
        spec.rsplit_once('+').unwrap_or(("", spec))
    };
    let modifiers = mods.split('+').filter_map(modifier_bit).fold(0, |acc, b| acc | b);
    let key = key_def(key, modifiers & SHIFT != 0, modifiers != 0);
    Some(KeyChord { modifiers, key })
}

fn key_event(kind: &str, key: &KeyDef, modifiers: u32, text: Option<&str>, location: u32) -> Value {
    let mut params = json!({
        "type": kind,
        "modifiers": modifiers,
        "key": key.key,
        "code": key.code,
        "windowsVirtualKeyCode": key.vk,
        "nativeVirtualKeyCode": key.vk,
        // Alt chords are system keys on Windows (WM_SYSKEYDOWN).
        "isSystemKey": modifiers & ALT != 0 && modifiers & CTRL == 0,
    });
    if location != 0 {
        params["location"] = json!(location);
    }
    if let Some(text) = text {
        params["text"] = json!(text);
        params["unmodifiedText"] = json!(text);
    }
    params
}

/// `Input.dispatchKeyEvent` params for one chord: modifiers down, the key down
/// (`keyDown` with text when it types a character, so the page also gets
/// keypress/input; `rawKeyDown` otherwise) and up, then modifiers up.
pub fn key_events(chord: &KeyChord) -> Vec<Value> {
    let mut out = Vec::new();
    let mut held = 0;
    let mods: Vec<_> = MODIFIER_KEYS.iter().filter(|m| chord.modifiers & m.0 != 0).collect();
    for &&(bit, key, code, vk) in &mods {
        held |= bit;
        let def = KeyDef { key: key.into(), code: code.into(), vk, text: None };
        out.push(key_event("rawKeyDown", &def, held, None, 1));
    }
    // Ctrl/Alt/Meta chords are shortcuts, not typing.
    let text = if chord.modifiers & (CTRL | ALT | META) == 0 { chord.key.text.as_deref() } else { None };
    let down = if text.is_some() { "keyDown" } else { "rawKeyDown" };
    out.push(key_event(down, &chord.key, held, text, 0));
    out.push(key_event("keyUp", &chord.key, held, None, 0));
    for &&(bit, key, code, vk) in mods.iter().rev() {
        held &= !bit;
        let def = KeyDef { key: key.into(), code: code.into(), vk, text: None };
        out.push(key_event("keyUp", &def, held, None, 1));
    }
    out
}

fn button_bit(button: &str) -> u32 {
    match button {
        "right" => 2,
        "middle" => 4,
        _ => 1,
    }
}

/// The button a `mouseMoved` reports: the one held, if any.
fn held_button(buttons: u32) -> &'static str {
    if buttons & 1 != 0 {
        "left"
    } else if buttons & 2 != 0 {
        "right"
    } else if buttons & 4 != 0 {
        "middle"
    } else {
        "none"
    }
}

fn mouse(kind: &str, x: f64, y: f64, button: &str, buttons: u32, click_count: u32) -> Step {
    Step::Cdp(
        "Input.dispatchMouseEvent",
        json!({
            "type": kind,
            "x": x,
            "y": y,
            "button": button,
            "buttons": buttons,
            "clickCount": click_count,
            "pointerType": "mouse",
        }),
    )
}

pub fn mouse_moved(p: AgentPointer) -> Step {
    mouse("mouseMoved", p.x, p.y, held_button(p.buttons), p.buttons, 0)
}

/// Two clicks this close in space and time make a double click.
const MULTI_CLICK_PX: f64 = 4.0;
const MULTI_CLICK_MS: u64 = 500;
const DEFAULT_HOLD_MS: u64 = 30;

struct LastClick {
    x: f64,
    y: f64,
    button: String,
    count: u32,
    /// Milliseconds slept since the click ended.
    since_ms: u64,
}

/// Turn `tc browser input` actions into steps. Returns the steps, where the
/// pointer ends up, and how many actions there were.
pub fn plan_input(actions: &Value, start: AgentPointer) -> (Vec<Step>, AgentPointer, usize) {
    let list = actions.as_array().map(Vec::as_slice).unwrap_or(&[]);
    let mut p = start;
    let mut steps = Vec::new();
    let mut last_click: Option<LastClick> = None;
    for act in list {
        let kind = act.get("kind").and_then(Value::as_str).unwrap_or("");
        let num = |k: &str| act.get(k).and_then(Value::as_f64);
        let button = act.get("button").and_then(Value::as_str).unwrap_or("left");
        let button = if matches!(button, "right" | "middle") { button } else { "left" };
        let positional = matches!(kind, "move" | "down" | "up" | "click");
        if positional {
            p.x = num("x").unwrap_or(p.x);
            p.y = num("y").unwrap_or(p.y);
        }
        match kind {
            "move" => {
                steps.push(Step::Overlay { x: p.x, y: p.y, pressed: None, ripple: false });
                steps.push(mouse_moved(p));
            }
            "down" => {
                steps.push(Step::Overlay { x: p.x, y: p.y, pressed: Some(true), ripple: true });
                steps.push(mouse_moved(p));
                p.buttons |= button_bit(button);
                steps.push(mouse("mousePressed", p.x, p.y, button, p.buttons, 1));
            }
            "up" => {
                steps.push(Step::Overlay { x: p.x, y: p.y, pressed: Some(false), ripple: false });
                steps.push(mouse_moved(p));
                p.buttons &= !button_bit(button);
                steps.push(mouse("mouseReleased", p.x, p.y, button, p.buttons, 1));
            }
            "click" => {
                let hold = num("holdMs").filter(|ms| *ms > 0.0).map(|ms| ms as u64).unwrap_or(DEFAULT_HOLD_MS);
                let count = match &last_click {
                    Some(l)
                        if l.button == button
                            && l.since_ms <= MULTI_CLICK_MS
                            && (l.x - p.x).abs() <= MULTI_CLICK_PX
                            && (l.y - p.y).abs() <= MULTI_CLICK_PX =>
                    {
                        l.count + 1
                    }
                    _ => 1,
                };
                steps.push(Step::Overlay { x: p.x, y: p.y, pressed: Some(true), ripple: true });
                steps.push(mouse_moved(p));
                p.buttons |= button_bit(button);
                steps.push(mouse("mousePressed", p.x, p.y, button, p.buttons, count));
                steps.push(Step::Sleep(hold));
                steps.push(Step::Overlay { x: p.x, y: p.y, pressed: Some(false), ripple: false });
                p.buttons &= !button_bit(button);
                steps.push(mouse("mouseReleased", p.x, p.y, button, p.buttons, count));
                last_click = Some(LastClick { x: p.x, y: p.y, button: button.into(), count, since_ms: 0 });
                continue;
            }
            "type" => {
                let text = act.get("text").and_then(Value::as_str).unwrap_or("");
                if !text.is_empty() {
                    steps.push(Step::Cdp("Input.insertText", json!({ "text": text })));
                }
            }
            "key" => {
                if let Some(chord) = parse_chord(act.get("key").and_then(Value::as_str).unwrap_or("")) {
                    for params in key_events(&chord) {
                        steps.push(Step::Cdp("Input.dispatchKeyEvent", params));
                    }
                }
            }
            "scroll" => {
                steps.push(mouse("mouseWheel", p.x, p.y, "none", p.buttons, 0));
                if let Some(Step::Cdp(_, params)) = steps.last_mut() {
                    params["deltaX"] = json!(num("dx").unwrap_or(0.0));
                    params["deltaY"] = json!(num("dy").unwrap_or(0.0));
                }
            }
            "wait" => {
                let ms = num("ms").filter(|ms| *ms >= 0.0).map(|ms| ms as u64).unwrap_or(100);
                steps.push(Step::Sleep(ms));
                if let Some(l) = &mut last_click {
                    l.since_ms += ms;
                }
                continue;
            }
            _ => {}
        }
        // Anything but a wait between two clicks breaks a double click.
        last_click = None;
    }
    (steps, p, list.len())
}

/// The command's output, as the JS path words it.
pub fn input_summary(count: usize, p: AgentPointer) -> String {
    format!(
        "Executed {count} input action{} at ({}, {})",
        if count == 1 { "" } else { "s" },
        p.x.round(),
        p.y.round()
    )
}

fn overlay_expression(x: f64, y: f64, pressed: Option<bool>, ripple: bool) -> String {
    format!(
        "window.__teacode && window.__teacode.pointer && window.__teacode.pointer({x}, {y}, {}, {ripple})",
        pressed.map_or("null".to_string(), |p| p.to_string()),
    )
}

#[cfg(target_os = "windows")]
pub use windows_impl::{cdp, cdp_within, move_pointer, run_steps};

#[cfg(target_os = "windows")]
mod windows_impl {
    use super::*;
    use std::time::Duration;

    /// A DevTools call that never answers (a hung renderer) fails after this.
    const CDP_TIMEOUT: Duration = Duration::from_secs(10);

    /// Call one DevTools method on the tab and wait for its answer. WebView2
    /// answers on the UI thread's message loop, which GPUI already runs.
    pub async fn cdp(
        webview: &wry::WebView,
        method: &str,
        params: &Value,
        cx: &gpui::AsyncApp,
    ) -> Result<Value, String> {
        cdp_within(webview, method, params, CDP_TIMEOUT, cx)
            .await?
            .ok_or_else(|| format!("{method} timed out"))
    }

    /// `cdp`, waiting at most `timeout`: `Ok(None)` when no answer came by then.
    pub async fn cdp_within(
        webview: &wry::WebView,
        method: &str,
        params: &Value,
        timeout: Duration,
        cx: &gpui::AsyncApp,
    ) -> Result<Option<Value>, String> {
        use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
        use windows::core::{HSTRING, PCWSTR};
        use wry::WebViewExtWindows as _;

        let (tx, rx) = tokio::sync::oneshot::channel::<Result<Value, String>>();
        let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |res, json| {
            let parsed = serde_json::from_str::<Value>(&json).unwrap_or(Value::Null);
            let out = match res {
                Ok(()) => Ok(parsed),
                Err(e) => Err(parsed
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| e.to_string())),
            };
            let _ = tx.send(out);
            Ok(())
        }));
        let method_w = HSTRING::from(method);
        let params_w = HSTRING::from(params.to_string());
        unsafe {
            webview
                .webview()
                .CallDevToolsProtocolMethod(PCWSTR(method_w.as_ptr()), PCWSTR(params_w.as_ptr()), &handler)
        }
        .map_err(|e| format!("{method} failed: {e}"))?;
        let timeout = cx.background_executor().timer(timeout);
        match futures_util::future::select(rx, Box::pin(timeout)).await {
            futures_util::future::Either::Left((Ok(res), _)) => res.map(Some).map_err(|e| format!("{method} failed: {e}")),
            futures_util::future::Either::Left((Err(_), _)) => Err(format!("{method} got no answer")),
            futures_util::future::Either::Right(_) => Ok(None),
        }
    }

    /// While alive, the tab shows no native context menu. A real right click
    /// would otherwise pop WebView2's menu up on the user's screen, where the
    /// agent can neither see nor use it.
    struct NoContextMenu {
        webview: ICoreWebView2_11,
        token: i64,
    }

    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_11;

    impl NoContextMenu {
        fn new(webview: &wry::WebView) -> Option<Self> {
            use webview2_com::ContextMenuRequestedEventHandler;
            use windows::core::Interface as _;
            use wry::WebViewExtWindows as _;
            let core: ICoreWebView2_11 = webview.webview().cast().ok()?;
            let handler = ContextMenuRequestedEventHandler::create(Box::new(|_, args| {
                if let Some(args) = args {
                    unsafe { args.SetHandled(true)? };
                }
                Ok(())
            }));
            let mut token = 0i64;
            unsafe { core.add_ContextMenuRequested(&handler, &mut token) }.ok()?;
            Some(Self { webview: core, token })
        }
    }

    impl Drop for NoContextMenu {
        fn drop(&mut self) {
            let _ = unsafe { self.webview.remove_ContextMenuRequested(self.token) };
        }
    }

    /// How long after a right click its menu request may still arrive.
    const MENU_GRACE: Duration = Duration::from_millis(400);

    fn is_right_press(step: &Step) -> bool {
        matches!(step, Step::Cdp(_, p) if p["type"] == "mousePressed" && p["button"] == "right")
    }

    /// Run planned steps in order, each DevTools call answered before the next.
    pub async fn run_steps(webview: &wry::WebView, steps: &[Step], cx: &gpui::AsyncApp) -> Result<(), String> {
        let mut no_menu = None;
        let res = run_steps_inner(webview, steps, &mut no_menu, cx).await;
        if no_menu.is_some() {
            cx.background_executor().timer(MENU_GRACE).await;
        }
        res
    }

    async fn run_steps_inner(
        webview: &wry::WebView,
        steps: &[Step],
        no_menu: &mut Option<Option<NoContextMenu>>,
        cx: &gpui::AsyncApp,
    ) -> Result<(), String> {
        for step in steps {
            match step {
                Step::Cdp(method, params) => {
                    if no_menu.is_none() && is_right_press(step) {
                        *no_menu = Some(NoContextMenu::new(webview));
                    }
                    cdp(webview, method, params, cx).await?;
                }
                Step::Overlay { x, y, pressed, ripple } => {
                    let expression = overlay_expression(*x, *y, *pressed, *ripple);
                    let _ = cdp(webview, "Runtime.evaluate", &json!({ "expression": expression }), cx).await;
                }
                Step::Sleep(ms) => {
                    cx.background_executor().timer(Duration::from_millis(*ms)).await;
                }
            }
        }
        Ok(())
    }

    /// `tc browser move`: a point, or an element's centre found in the page
    /// (scrolled into view), then a real mouse move there. Returns the point.
    pub async fn move_pointer(
        webview: &wry::WebView,
        mut p: AgentPointer,
        x: Option<f64>,
        y: Option<f64>,
        selector: Option<&str>,
        cx: &gpui::AsyncApp,
    ) -> Result<AgentPointer, String> {
        if let Some(selector) = selector {
            let expression = format!(
                "window.__teacode && window.__teacode.locate ? window.__teacode.locate({}) : {{ error: 'The page is not ready.' }}",
                serde_json::to_string(selector).unwrap_or_default()
            );
            let res = cdp(webview, "Runtime.evaluate", &json!({ "expression": expression, "returnByValue": true }), cx).await?;
            if let Some(err) = res.pointer("/exceptionDetails/exception/description").and_then(Value::as_str) {
                return Err(err.to_string());
            }
            let value = res.pointer("/result/value").cloned().unwrap_or(Value::Null);
            if let Some(err) = value.get("error").and_then(Value::as_str) {
                return Err(err.to_string());
            }
            match (value.get("x").and_then(Value::as_f64), value.get("y").and_then(Value::as_f64)) {
                (Some(vx), Some(vy)) => (p.x, p.y) = (vx, vy),
                _ => return Err(format!("Could not locate {selector}")),
            }
        } else {
            p.x = x.unwrap_or(p.x);
            p.y = y.unwrap_or(p.y);
        }
        run_steps(webview, &[Step::Overlay { x: p.x, y: p.y, pressed: None, ripple: false }, mouse_moved(p)], cx).await?;
        Ok(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chord(spec: &str) -> KeyChord {
        parse_chord(spec).expect(spec)
    }

    #[test]
    fn arrows_and_named_keys_carry_their_key_codes() {
        for (spec, key, code, vk) in [
            ("ArrowLeft", "ArrowLeft", "ArrowLeft", 37),
            ("left", "ArrowLeft", "ArrowLeft", 37),
            ("ArrowUp", "ArrowUp", "ArrowUp", 38),
            ("RIGHT", "ArrowRight", "ArrowRight", 39),
            ("down", "ArrowDown", "ArrowDown", 40),
            ("Enter", "Enter", "Enter", 13),
            ("esc", "Escape", "Escape", 27),
            ("Escape", "Escape", "Escape", 27),
            ("Tab", "Tab", "Tab", 9),
            ("Backspace", "Backspace", "Backspace", 8),
            ("Delete", "Delete", "Delete", 46),
            ("space", " ", "Space", 32),
            ("PageDown", "PageDown", "PageDown", 34),
            ("F5", "F5", "F5", 116),
        ] {
            let c = chord(spec);
            assert_eq!((c.key.key.as_str(), c.key.code.as_str(), c.key.vk), (key, code, vk), "{spec}");
            assert_eq!(c.modifiers, 0, "{spec}");
        }
    }

    #[test]
    fn characters_map_to_us_keys() {
        let a = chord("a");
        assert_eq!((a.key.key.as_str(), a.key.code.as_str(), a.key.vk, a.key.text.as_deref()), ("a", "KeyA", 65, Some("a")));
        let big = chord("Z");
        assert_eq!((big.key.key.as_str(), big.key.code.as_str(), big.key.vk), ("Z", "KeyZ", 90));
        let seven = chord("7");
        assert_eq!((seven.key.code.as_str(), seven.key.vk), ("Digit7", 55));
        let bang = chord("!");
        assert_eq!((bang.key.key.as_str(), bang.key.code.as_str(), bang.key.vk), ("!", "Digit1", 49));
        let slash = chord("/");
        assert_eq!((slash.key.code.as_str(), slash.key.vk), ("Slash", 191));
        let e = chord("é");
        assert_eq!((e.key.key.as_str(), e.key.code.as_str(), e.key.vk, e.key.text.as_deref()), ("é", "", 0, Some("é")));
    }

    #[test]
    fn chords_parse_modifiers_and_fold_letter_case() {
        let c = chord("Ctrl+A");
        assert_eq!(c.modifiers, CTRL);
        assert_eq!((c.key.key.as_str(), c.key.code.as_str(), c.key.vk), ("a", "KeyA", 65));
        let c = chord("ctrl+shift+a");
        assert_eq!(c.modifiers, CTRL | SHIFT);
        assert_eq!(c.key.key, "A");
        let c = chord("Shift+Tab");
        assert_eq!((c.modifiers, c.key.vk), (SHIFT, 9));
        let c = chord("Cmd+Alt+Left");
        assert_eq!((c.modifiers, c.key.vk), (META | ALT, 37));
        let c = chord("Shift+1");
        assert_eq!((c.key.key.as_str(), c.key.vk), ("!", 49));
        let c = chord("Ctrl++");
        assert_eq!((c.modifiers, c.key.key.as_str(), c.key.code.as_str()), (CTRL, "+", "Equal"));
        assert_eq!(chord("+").key.key, "+");
        assert!(parse_chord("").is_none());
        assert!(parse_chord("   ").is_none());
    }

    #[test]
    fn a_printable_key_types_its_character_with_one_key_down() {
        let ev = key_events(&chord("a"));
        assert_eq!(ev.len(), 2);
        assert_eq!(ev[0]["type"], "keyDown");
        assert_eq!(ev[0]["text"], "a");
        assert_eq!(ev[0]["windowsVirtualKeyCode"], 65);
        assert_eq!(ev[0]["nativeVirtualKeyCode"], 65);
        assert_eq!(ev[1]["type"], "keyUp");
        assert!(ev[1].get("text").is_none());
    }

    #[test]
    fn a_non_printable_key_is_a_raw_key_down() {
        let ev = key_events(&chord("ArrowLeft"));
        assert_eq!(ev.len(), 2);
        assert_eq!(ev[0]["type"], "rawKeyDown");
        assert_eq!(ev[0]["key"], "ArrowLeft");
        assert_eq!(ev[0]["code"], "ArrowLeft");
        assert_eq!(ev[0]["windowsVirtualKeyCode"], 37);
        assert!(ev[0].get("text").is_none());
        // Enter types "\r" so forms submit and textareas break lines.
        assert_eq!(key_events(&chord("Enter"))[0]["text"], "\r");
    }

    #[test]
    fn a_chord_presses_its_modifiers_around_the_key() {
        let ev = key_events(&chord("Ctrl+Shift+A"));
        let seq: Vec<(String, String, u64)> = ev
            .iter()
            .map(|e| (e["type"].as_str().unwrap().into(), e["key"].as_str().unwrap().into(), e["modifiers"].as_u64().unwrap()))
            .collect();
        assert_eq!(
            seq,
            vec![
                ("rawKeyDown".into(), "Control".into(), 2),
                ("rawKeyDown".into(), "Shift".into(), 10),
                ("rawKeyDown".into(), "A".into(), 10),
                ("keyUp".into(), "A".into(), 10),
                ("keyUp".into(), "Shift".into(), 2),
                ("keyUp".into(), "Control".into(), 0),
            ]
        );
        // A shortcut types nothing.
        assert!(ev[2].get("text").is_none());
        // Shift alone still types.
        assert_eq!(key_events(&chord("Shift+a"))[1]["text"], "A");
    }

    fn cdp_types(steps: &[Step]) -> Vec<String> {
        steps
            .iter()
            .filter_map(|s| match s {
                Step::Cdp(_, p) => p.get("type").and_then(Value::as_str).map(str::to_string).or(Some("text".into())),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn a_click_moves_presses_and_releases_where_it_points() {
        let (steps, end, count) = plan_input(
            &json!([{ "kind": "click", "x": 120, "y": 45, "button": "left" }]),
            AgentPointer::default(),
        );
        assert_eq!(count, 1);
        assert_eq!((end.x, end.y, end.buttons), (120.0, 45.0, 0));
        assert_eq!(cdp_types(&steps), ["mouseMoved", "mousePressed", "mouseReleased"]);
        let Step::Cdp(_, pressed) = &steps[2] else { panic!() };
        assert_eq!((pressed["x"].as_f64(), pressed["button"].as_str(), pressed["clickCount"].as_u64()), (Some(120.0), Some("left"), Some(1)));
        assert!(steps.contains(&Step::Sleep(30)));
        assert_eq!(input_summary(count, end), "Executed 1 input action at (120, 45)");
    }

    #[test]
    fn two_clicks_in_one_spot_make_a_double_click() {
        let (steps, _, _) = plan_input(
            &json!([{ "kind": "click", "x": 10, "y": 10 }, { "kind": "click" }]),
            AgentPointer::default(),
        );
        let counts: Vec<u64> = steps
            .iter()
            .filter_map(|s| match s {
                Step::Cdp(_, p) if p["type"] == "mousePressed" => p["clickCount"].as_u64(),
                _ => None,
            })
            .collect();
        assert_eq!(counts, [1, 2]);
        let (steps, _, _) = plan_input(
            &json!([{ "kind": "click", "x": 10, "y": 10 }, { "kind": "wait", "ms": 900 }, { "kind": "click" }]),
            AgentPointer::default(),
        );
        let counts: Vec<u64> = steps
            .iter()
            .filter_map(|s| match s {
                Step::Cdp(_, p) if p["type"] == "mousePressed" => p["clickCount"].as_u64(),
                _ => None,
            })
            .collect();
        assert_eq!(counts, [1, 1]);
    }

    #[test]
    fn a_drag_holds_the_button_while_moving() {
        let (steps, end, count) = plan_input(
            &json!([
                { "kind": "down", "x": 5, "y": 5 },
                { "kind": "move", "x": 50, "y": 60 },
                { "kind": "up" },
                { "kind": "type", "text": "hi" },
                { "kind": "key", "key": "Enter" },
                { "kind": "scroll", "dx": 0, "dy": 300 },
            ]),
            AgentPointer::default(),
        );
        assert_eq!(count, 6);
        assert_eq!((end.x, end.y, end.buttons), (50.0, 60.0, 0));
        let drag = steps
            .iter()
            .find_map(|s| match s {
                Step::Cdp(_, p) if p["type"] == "mouseMoved" && p["x"] == 50.0 => Some(p.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!((drag["button"].as_str(), drag["buttons"].as_u64()), (Some("left"), Some(1)));
        assert!(steps.contains(&Step::Cdp("Input.insertText", json!({ "text": "hi" }))));
        let wheel = steps
            .iter()
            .find_map(|s| match s {
                Step::Cdp(_, p) if p["type"] == "mouseWheel" => Some(p.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!((wheel["x"].as_f64(), wheel["deltaY"].as_f64()), (Some(50.0), Some(300.0)));
    }
}
