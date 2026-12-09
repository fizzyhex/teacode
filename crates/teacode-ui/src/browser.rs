//! Native Browser tab backed by `gpui-webview` (Wry / WebView2 / WKWebView / WebKitGTK).
//!
//! Features:
//! - Independent Shadow DOM Agent Cursor with click ripples (never occluded by native webview)
//! - Interactive address bar, back/forward/reload, viewport resize presets, element picker
//! - JS `exec` capturing both return value (sync/async) and console output in the tool result
//! - Batched `move` & `input` (click, down, up, hold, type, key, scroll, wait)
//! - Native WebView2 `CapturePreview` PNG screenshots and multi-frame video capture
//! - Console/error/failed-network ring buffer

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::mpsc;

use gpui::{AppContext, Context, Entity, Window};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::input::TextInput;

const MAX_LOG_ENTRIES: usize = 200;

#[derive(Debug, Clone)]
pub struct BrowserLogEntry {
    pub kind: String, // "log" | "warn" | "error" | "network"
    pub text: String,
    /// When the app received it, in milliseconds since the Unix epoch (UTC).
    pub at_ms: i64,
}

/// Now, in milliseconds since the Unix epoch.
pub fn now_unix_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Appends to a tab's log ring, dropping the oldest past the cap. Errors and failed requests
/// count towards the tab's error badge.
pub fn record_log(
    logs: &mut VecDeque<BrowserLogEntry>,
    error_count: &mut usize,
    kind: impl Into<String>,
    text: impl Into<String>,
    at_ms: i64,
) {
    let kind = kind.into();
    if kind == "error" || kind == "network" {
        *error_count += 1;
    }
    if logs.len() >= MAX_LOG_ENTRIES {
        logs.pop_front();
    }
    logs.push_back(BrowserLogEntry { kind, text: text.into(), at_ms });
}

/// A failed request as a log line: `GET https://x/y -> 404`, or `-> failed` when nothing came
/// back at all (the page's `fetch` threw: offline, blocked, CORS), which the page reports as 0.
pub fn network_log_text(method: &str, url: &str, status: u16) -> String {
    if status == 0 {
        format!("{method} {url} -> failed")
    } else {
        format!("{method} {url} -> {status}")
    }
}

/// `tc browser logs` output for the entries (oldest first), on the user's wall clock:
/// `[14:03:27.412 error] message`. An entry from an earlier local day also names its date
/// (`[2026-12-08 23:59:58.120 log] ...`), so a long-lived tab's log stays unambiguous.
pub fn format_log_lines(entries: &VecDeque<BrowserLogEntry>, errors_only: bool, now_unix_secs: i64) -> Vec<String> {
    let today = civil_day(now_unix_secs);
    entries
        .iter()
        .filter(|e| !errors_only || e.kind == "error" || e.kind == "network")
        .map(|e| {
            let secs = e.at_ms.div_euclid(1000);
            let ms = e.at_ms.rem_euclid(1000);
            let wall = crate::localtime::to_local_wall(secs);
            let (y, mo, d, h, mi, _) = crate::localtime::civil_of_wall(wall);
            let date = if wall.div_euclid(86_400) == today { String::new() } else { format!("{y:04}-{mo:02}-{d:02} ") };
            format!("[{date}{h:02}:{mi:02}:{:02}.{ms:03} {}] {}", wall.rem_euclid(60), e.kind, e.text)
        })
        .collect()
}

/// The local calendar day (days since the epoch on the local wall clock) of an instant.
fn civil_day(unix_secs: i64) -> i64 {
    crate::localtime::to_local_wall(unix_secs).div_euclid(86_400)
}

#[derive(Debug, Clone)]
pub enum BrowserIpcEvent {
    ExecResult {
        req_id: String,
        ok: bool,
        value: String,
        console: Vec<String>,
        error: Option<String>,
    },
    InputResult {
        req_id: String,
        ok: bool,
        summary: String,
        error: Option<String>,
    },
    MoveResult {
        req_id: String,
        ok: bool,
        x: f64,
        y: f64,
        error: Option<String>,
    },
    ConsoleLog {
        level: String,
        text: String,
    },
    NetworkError {
        method: String,
        url: String,
        status: u16,
    },
    PageLoaded {
        url: String,
        title: String,
        width: u32,
        height: u32,
    },
    TitleChanged {
        title: String,
    },
    UrlNavigated {
        url: String,
    },
    ElementPicked {
        selector: String,
        tag: String,
        text: String,
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    },
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum RawIpcMessage {
    ExecResult {
        req_id: String,
        ok: bool,
        #[serde(default)]
        value: String,
        #[serde(default)]
        console: Vec<String>,
        #[serde(default)]
        error: Option<String>,
    },
    InputResult {
        req_id: String,
        ok: bool,
        #[serde(default)]
        summary: String,
        #[serde(default)]
        error: Option<String>,
    },
    MoveResult {
        req_id: String,
        ok: bool,
        #[serde(default)]
        x: f64,
        #[serde(default)]
        y: f64,
        #[serde(default)]
        error: Option<String>,
    },
    ConsoleLog {
        level: String,
        text: String,
    },
    NetworkError {
        method: String,
        url: String,
        status: u16,
    },
    PageLoaded {
        url: String,
        title: String,
        #[serde(default)]
        width: u32,
        #[serde(default)]
        height: u32,
    },
    ElementPicked {
        selector: String,
        tag: String,
        #[serde(default)]
        text: String,
        #[serde(default)]
        x: f64,
        #[serde(default)]
        y: f64,
        #[serde(default)]
        width: f64,
        #[serde(default)]
        height: f64,
    },
}

pub struct BrowserPane {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub url: String,
    pub loading: bool,
    pub ephemeral: bool,
    pub paused: bool,
    pub picker_active: bool,
    pub agent_active: bool,
    pub viewport: Option<(u32, u32)>,
    pub last_viewport_size: (u32, u32),
    pub webview: Entity<gpui_webview::WebView>,
    pub address_input: Entity<TextInput>,
    pub ipc_rx: mpsc::Receiver<BrowserIpcEvent>,
    pub logs: VecDeque<BrowserLogEntry>,
    pub error_count: usize,
    pub last_nav_by_agent: bool,
    pub created_at: String,
    /// Captures (and agent mouse input) in flight. While any is, it owns the webview's
    /// visibility: a hidden tab is shown off screen to render a frame, and the
    /// frames painted meanwhile mustn't hide it again.
    pub captures: u32,
    /// Until when the tab keeps running while it isn't on screen: an agent
    /// used it lately (see `TeaCodeApp::keep_agent_tab_live`).
    pub live_until: Option<std::time::Instant>,
    /// Re-renders when `live_until` passes, so the tab is hidden then.
    pub live_timer: Option<gpui::Task<()>>,
    /// Shown off screen by `run_offscreen` (not on screen, still rendering).
    pub offscreen_live: std::cell::Cell<bool>,
    /// The agent cursor and held buttons, for real (DevTools) input.
    pub pointer: std::rc::Rc<std::cell::Cell<crate::browser_input::AgentPointer>>,
    /// Focus handling and snapshot refs for the agent's commands (browser_agent.rs).
    pub agent: std::rc::Rc<std::cell::RefCell<crate::browser_agent::TabAgentState>>,
}

impl BrowserPane {
    pub fn tab_id(&self) -> String {
        format!("{}:browser:{}", self.session_id, self.id)
    }

    pub fn push_log(&mut self, kind: impl Into<String>, text: impl Into<String>, at_ms: i64) {
        record_log(&mut self.logs, &mut self.error_count, kind, text, at_ms);
    }

    pub fn navigate(&mut self, raw_url: &str, by_agent: bool, cx: &mut gpui::App) {
        let normalized = normalize_url(raw_url);
        self.url = normalized.clone();
        self.loading = true;
        self.last_nav_by_agent = by_agent;
        self.address_input.update(cx, |inp, cx| {
            inp.set_value(&normalized, cx);
        });
        self.webview.update(cx, |wv, _| {
            wv.load_url(&normalized);
        });
    }

    pub fn go_back(&mut self, by_agent: bool, cx: &mut gpui::App) {
        self.last_nav_by_agent = by_agent;
        self.webview.update(cx, |wv, _| {
            let _ = wv.back();
        });
    }

    pub fn go_forward(&mut self, by_agent: bool, cx: &mut gpui::App) {
        self.last_nav_by_agent = by_agent;
        self.webview.update(cx, |wv, _| {
            let _ = wv.forward();
        });
    }

    pub fn reload(&mut self, by_agent: bool, cx: &mut gpui::App) {
        self.loading = true;
        self.last_nav_by_agent = by_agent;
        self.webview.update(cx, |wv, _| {
            let _ = wv.evaluate_script("location.reload();");
        });
    }

    pub fn set_visible(&self, visible: bool, cx: &mut gpui::App) {
        self.offscreen_live.set(false);
        self.webview.update(cx, |wv, _| {
            let _ = wv.set_visible(visible);
        });
    }

    /// Whether an agent used this tab lately, so it keeps running off screen.
    pub fn is_live(&self, now: std::time::Instant) -> bool {
        self.live_until.is_some_and(|t| now < t)
    }

    /// Keep a tab that isn't on screen rendering, as a shown one does: shown,
    /// but placed outside the window (see `park_offscreen`), where the user
    /// can't see it and it takes no input. A hidden WebView2 runs no
    /// animation frames, so a page drawn in them (most games) would freeze.
    pub fn run_offscreen(&self, size: (u32, u32), cx: &mut gpui::App) {
        let on_screen = self.webview.read(cx).visible();
        if self.offscreen_live.get() && !on_screen && native_visible(self.webview.read(cx).raw()) {
            return;
        }
        let ((x, y), (w, h)) = offscreen_bounds(size.0 as i32, size.1 as i32);
        let rect = wry::Rect {
            position: wry::dpi::LogicalPosition::new(x, y).into(),
            size: wry::dpi::LogicalSize::new(w, h).into(),
        };
        self.webview.update(cx, |wv, _| {
            if wv.visible() {
                // Leaving the screen: give keyboard focus back to the window.
                let _ = wv.set_visible(false);
            }
            let _ = wv.set_bounds(rect);
            let _ = wv.raw().set_visible(true);
        });
        self.offscreen_live.set(true);
    }

    /// Give a webview that isn't laid out on screen a real page size, off to
    /// the left of the window. Wry builds it 200x200 and gpui-webview then
    /// zeroes it, so a tab that was never shown would otherwise lay its page
    /// out (and capture) at that size. Painting the tab replaces these bounds.
    pub fn park_offscreen(&self, (width, height): (u32, u32), cx: &mut gpui::App) {
        let ((x, y), (w, h)) = offscreen_bounds(width as i32, height as i32);
        let rect = wry::Rect {
            position: wry::dpi::LogicalPosition::new(x, y).into(),
            size: wry::dpi::LogicalSize::new(w, h).into(),
        };
        self.webview.update(cx, |wv, _| {
            let _ = wv.set_bounds(rect);
        });
    }

    pub fn eval_exec(&self, req_id: &str, code: &str, cx: &mut gpui::App) -> anyhow::Result<()> {
        let script = format!(
            "window.__teacode && window.__teacode.exec({}, {});",
            serde_json::to_string(req_id)?,
            serde_json::to_string(code)?,
        );
        self.webview.update(cx, |wv, _| wv.evaluate_script(&script))?;
        Ok(())
    }

    pub fn eval_move(
        &self,
        req_id: &str,
        x: Option<f64>,
        y: Option<f64>,
        selector: Option<&str>,
        cx: &mut gpui::App,
    ) -> anyhow::Result<()> {
        let payload = json!({
            "x": x,
            "y": y,
            "selector": selector,
        });
        let script = format!(
            "window.__teacode && window.__teacode.move({}, {});",
            serde_json::to_string(req_id)?,
            payload,
        );
        self.webview.update(cx, |wv, _| wv.evaluate_script(&script))?;
        Ok(())
    }

    pub fn eval_input(&self, req_id: &str, actions: &Value, cx: &mut gpui::App) -> anyhow::Result<()> {
        let script = format!(
            "window.__teacode && window.__teacode.input({}, {});",
            serde_json::to_string(req_id)?,
            actions,
        );
        self.webview.update(cx, |wv, _| wv.evaluate_script(&script))?;
        Ok(())
    }

    pub fn set_grid_overlay(&self, enabled: bool, cx: &mut gpui::App) {
        let script = format!(
            "window.__teacode && window.__teacode.setGrid({});",
            if enabled { "true" } else { "false" }
        );
        self.webview.update(cx, |wv, _| {
            let _ = wv.evaluate_script(&script);
        });
    }

    pub fn set_picker(&mut self, enabled: bool, cx: &mut gpui::App) {
        self.picker_active = enabled;
        let script = format!(
            "window.__teacode && window.__teacode.setPicker({});",
            if enabled { "true" } else { "false" }
        );
        self.webview.update(cx, |wv, _| {
            let _ = wv.evaluate_script(&script);
        });
    }
}

pub fn normalize_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "about:blank".to_string();
    }
    if trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("about:")
        || trimmed.starts_with("file://")
        || trimmed.starts_with("data:")
    {
        return trimmed.to_string();
    }
    if trimmed.starts_with("localhost")
        || trimmed.starts_with("127.0.0.1")
        || trimmed.starts_with("0.0.0.0")
        || trimmed.starts_with("[::1]")
    {
        return format!("http://{}", trimmed);
    }
    if trimmed.contains('.') && !trimmed.contains(' ') {
        return format!("https://{}", trimmed);
    }
    // Treat plain words as a search query
    let encoded: String = trimmed
        .chars()
        .map(|c| if c == ' ' { '+' } else { c })
        .collect();
    format!("https://duckduckgo.com/?q={}", encoded)
}

/// The browser arguments of teacode's one WebView2 environment (every tab
/// must pass the same). Wry's defaults (the first two), and: a teacode window
/// that other windows cover isn't treated as hidden, so an agent's tab keeps
/// running its page (animation frames, timers) while the user works elsewhere.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const WEBVIEW2_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --autoplay-policy=no-user-gesture-required --disable-backgrounding-occluded-windows";

fn prepare_browser_webview(
    initial_url: &str,
    ephemeral: bool,
) -> (
    wry::WebViewBuilder<'static>,
    mpsc::Receiver<BrowserIpcEvent>,
    mpsc::Sender<BrowserIpcEvent>,
    String,
) {
    let url = normalize_url(initial_url);
    let (ipc_tx, ipc_rx) = mpsc::channel::<BrowserIpcEvent>();

    let tx_title = ipc_tx.clone();
    let tx_nav = ipc_tx.clone();

    let mut builder = wry::WebViewBuilder::new();
    // On Windows the caller navigates once uBlock Origin Lite is loaded
    // (build_raw_browser_webview), so the first page is filtered too.
    #[cfg(not(target_os = "windows"))]
    {
        builder = builder.with_url(&url);
    }
    #[cfg(target_os = "windows")]
    {
        use wry::WebViewBuilderExtWindows as _;
        // Every webview in the app shares one WebView2 environment, and all of
        // them must agree on this option, ephemeral tabs included.
        builder = builder
            .with_browser_extensions_enabled(true)
            .with_additional_browser_args(WEBVIEW2_BROWSER_ARGS);
    }
    let mut builder = builder
        .with_devtools(true)
        .with_initialization_script(BROWSER_INIT_SCRIPT)
        // Answers cookie-consent popups with "reject" in every frame (on
        // Windows, init scripts always reach subframes).
        .with_initialization_script(crate::browser_blocking::AUTOCONSENT_SCRIPT)
        .with_document_title_changed_handler(move |t| {
            let _ = tx_title.send(BrowserIpcEvent::TitleChanged { title: t });
        })
        .with_navigation_handler(move |nav_url| {
            let _ = tx_nav.send(BrowserIpcEvent::UrlNavigated { url: nav_url });
            true
        });

    if ephemeral {
        // InPrivate. WebView2 can't run extensions there (WebView2Feedback
        // #5081), so ephemeral tabs get autoconsent but no uBlock Origin Lite.
        builder = builder.with_incognito(true);
    }

    // Page messages (see `BROWSER_INIT_SCRIPT`). Wry's own IPC handler builds an
    // `http::Uri` from the sender's URL on Windows and silently drops every
    // message from a page whose URL it can't parse (file:, data:),
    // so Windows receives them in `attach_page_messages` instead.
    #[cfg(not(target_os = "windows"))]
    {
        let tx_ipc = ipc_tx.clone();
        builder = builder.with_ipc_handler(move |req| {
            if let Some(ev) = parse_ipc_message(req.body()) {
                let _ = tx_ipc.send(ev);
            }
        });
    }

    (builder, ipc_rx, ipc_tx, url)
}

/// Decode one message the page's injected script posted.
fn parse_ipc_message(body: &str) -> Option<BrowserIpcEvent> {
    Some(match serde_json::from_str::<RawIpcMessage>(body).ok()? {
        RawIpcMessage::ExecResult { req_id, ok, value, console, error } => {
            BrowserIpcEvent::ExecResult { req_id, ok, value, console, error }
        }
        RawIpcMessage::InputResult { req_id, ok, summary, error } => {
            BrowserIpcEvent::InputResult { req_id, ok, summary, error }
        }
        RawIpcMessage::MoveResult { req_id, ok, x, y, error } => {
            BrowserIpcEvent::MoveResult { req_id, ok, x, y, error }
        }
        RawIpcMessage::ConsoleLog { level, text } => BrowserIpcEvent::ConsoleLog { level, text },
        RawIpcMessage::NetworkError { method, url, status } => {
            BrowserIpcEvent::NetworkError { method, url, status }
        }
        RawIpcMessage::PageLoaded { url, title, width, height } => {
            BrowserIpcEvent::PageLoaded { url, title, width, height }
        }
        RawIpcMessage::ElementPicked { selector, tag, text, x, y, width, height } => {
            BrowserIpcEvent::ElementPicked { selector, tag, text, x, y, width, height }
        }
    })
}

/// Receive the page's `window.chrome.webview.postMessage` calls straight from
/// WebView2, whatever the page's origin. Wry's handler is not used: it parses
/// the sender's URL as an `http::Uri`, which fails for `file:///...` and
/// `data:` URLs, and then drops the message, so a local page never
/// reported its load or anything else. Every message comes from the page's
/// own script, exactly as with an http page, so a local page gains no power.
#[cfg(target_os = "windows")]
fn attach_page_messages(
    webview: &wry::WebView,
    tx: mpsc::Sender<BrowserIpcEvent>,
) -> anyhow::Result<()> {
    use webview2_com::WebMessageReceivedEventHandler;
    use windows::core::PWSTR;
    use wry::WebViewExtWindows as _;

    let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else {
            return Ok(());
        };
        let mut raw = PWSTR::null();
        // Not a string message: not ours.
        if unsafe { args.TryGetWebMessageAsString(&mut raw) }.is_err() || raw.is_null() {
            return Ok(());
        }
        if let Some(ev) = parse_ipc_message(&webview2_com::take_pwstr(raw)) {
            let _ = tx.send(ev);
        }
        Ok(())
    }));
    let mut token = 0i64;
    // The registration lives as long as the WebView, which owns the handler.
    unsafe { webview.webview().add_WebMessageReceived(&handler, &mut token)? };
    Ok(())
}

fn finish_browser_pane<T: 'static>(
    id: String,
    session_id: String,
    url: String,
    title: Option<String>,
    viewport: Option<(u32, u32)>,
    ephemeral: bool,
    created_at: String,
    ipc_rx: mpsc::Receiver<BrowserIpcEvent>,
    webview_entity: Entity<gpui_webview::WebView>,
    cx: &mut Context<T>,
) -> BrowserPane {
    let initial_addr = url.clone();
    let address_input = cx.new(move |cx| {
        let mut inp = TextInput::new("Enter URL or search…", false, cx);
        inp.set_value(&initial_addr, cx);
        inp
    });

    BrowserPane {
        id,
        session_id,
        title: title.unwrap_or_else(|| "Browser".to_string()),
        url,
        loading: true,
        ephemeral,
        paused: false,
        picker_active: false,
        agent_active: false,
        captures: 0,
        live_until: None,
        live_timer: None,
        offscreen_live: Default::default(),
        pointer: Default::default(),
        agent: Default::default(),
        viewport,
        last_viewport_size: viewport.unwrap_or((1280, 800)),
        webview: webview_entity,
        address_input,
        ipc_rx,
        logs: VecDeque::new(),
        error_count: 0,
        last_nav_by_agent: true,
        created_at,
    }
}

/// Build the raw `wry::WebView` on Windows without holding a GPUI `App` borrow.
///
/// WebView2 creation calls `webview2_com::wait_with_pump`, which pumps the Win32
/// message loop on the main UI thread. Calling it while GPUI holds a mutable `App`
/// borrow causes re-entrant foreground tasks to panic with `RefCell already borrowed`.
#[cfg(target_os = "windows")]
pub fn build_raw_browser_webview(
    initial_url: &str,
    ephemeral: bool,
    parent: raw_window_handle::RawWindowHandle,
) -> anyhow::Result<(wry::WebView, mpsc::Receiver<BrowserIpcEvent>, String)> {
    struct BorrowedParentWindow(raw_window_handle::RawWindowHandle);

    impl raw_window_handle::HasWindowHandle for BorrowedParentWindow {
        fn window_handle(
            &self,
        ) -> Result<raw_window_handle::WindowHandle<'_>, raw_window_handle::HandleError> {
            // SAFETY: Called on the main UI thread while the owning GPUI Window is alive.
            Ok(unsafe { raw_window_handle::WindowHandle::borrow_raw(self.0) })
        }
    }

    let (builder, ipc_rx, ipc_tx, url) = prepare_browser_webview(initial_url, ephemeral);
    let raw_webview = builder.build_as_child(&BorrowedParentWindow(parent))?;
    attach_page_messages(&raw_webview, ipc_tx)?;
    if !ephemeral {
        crate::browser_blocking::ensure_installed(&raw_webview);
    }
    raw_webview.load_url(&url)?;
    Ok((raw_webview, ipc_rx, url))
}

#[cfg(target_os = "windows")]
pub fn create_browser_pane_from_webview<T: 'static>(
    id: String,
    session_id: String,
    url: String,
    title: Option<String>,
    viewport: Option<(u32, u32)>,
    ephemeral: bool,
    created_at: String,
    raw_webview: wry::WebView,
    ipc_rx: mpsc::Receiver<BrowserIpcEvent>,
    window: &mut Window,
    cx: &mut Context<T>,
) -> BrowserPane {
    let webview_entity = cx.new(|cx| {
        let wv = gpui_webview::WebView::new(raw_webview, window, cx);
        let _ = wv.set_theme(wry::Theme::Dark);
        wv
    });

    finish_browser_pane(
        id,
        session_id,
        url,
        title,
        viewport,
        ephemeral,
        created_at,
        ipc_rx,
        webview_entity,
        cx,
    )
}

#[cfg(not(target_os = "windows"))]
pub fn create_browser_pane<T: 'static>(
    id: String,
    session_id: String,
    initial_url: &str,
    title: Option<String>,
    viewport: Option<(u32, u32)>,
    ephemeral: bool,
    created_at: String,
    window: &mut Window,
    cx: &mut Context<T>,
) -> anyhow::Result<BrowserPane> {
    let (builder, ipc_rx, _ipc_tx, url) = prepare_browser_webview(initial_url, ephemeral);

    let webview_entity = cx.new(|cx| {
        let wv = gpui_webview::WebView::build(builder, window, cx)
            .expect("failed to build gpui-webview");
        let _ = wv.set_theme(wry::Theme::Dark);
        wv
    });

    Ok(finish_browser_pane(
        id,
        session_id,
        url,
        title,
        viewport,
        ephemeral,
        created_at,
        ipc_rx,
        webview_entity,
        cx,
    ))
}

/// Capture a live PNG screenshot directly from the native WebView (works even when unfocused).
///
/// On Windows, this pumps Win32 messages while waiting for WebView2's async COM callback, so
/// callers MUST invoke it on the main UI thread without holding a GPUI `App` borrow.
#[cfg(target_os = "windows")]
pub fn capture_webview_png(
    webview: &wry::WebView,
    out_path: &Path,
    fallback_size: (u32, u32),
) -> anyhow::Result<Vec<u8>> {
    use std::sync::mpsc;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG;
    use webview2_com::CapturePreviewCompletedHandler;
    use windows::Win32::System::Com::StructuredStorage::CreateStreamOnHGlobal;
    use windows::Win32::System::Com::{IStream, STREAM_SEEK_SET};
    use wry::WebViewExtWindows as _;

    if !top_level_window_shown(webview) {
        // The app raises the window first; if it is still down, CapturePreview would only time out.
        anyhow::bail!("the teacode window is minimized or hidden and could not be shown");
    }
    let core = webview.webview();
    // A hidden WebView2 (a tab that isn't on screen) renders no frames, so
    // CapturePreview never completes. Show it off screen for the capture.
    let _shown = OffscreenShow::new(webview, fallback_size);
    let stream: IStream = unsafe { CreateStreamOnHGlobal(Default::default(), true)? };
    let (tx, rx) = mpsc::channel::<Result<(), String>>();

    let handler = CapturePreviewCompletedHandler::create(Box::new(move |res| {
        let _ = tx.send(res.map_err(|e| e.to_string()));
        Ok(())
    }));

    unsafe {
        core.CapturePreview(
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
            &stream,
            &handler,
        )?;
    }

    // Pump Windows messages briefly while waiting for WebView2's async COM callback on the UI thread.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let capture_res = loop {
        if let Ok(res) = rx.try_recv() {
            break res;
        }
        if std::time::Instant::now() >= deadline {
            anyhow::bail!("Timed out waiting for WebView2 CapturePreview");
        }
        pump_win32_messages_briefly();
        std::thread::sleep(std::time::Duration::from_millis(4));
    };

    if let Err(e) = capture_res {
        anyhow::bail!("WebView2 CapturePreview failed: {}", e);
    }

    // Read PNG bytes from COM IStream
    let mut bytes = Vec::new();
    unsafe {
        let mut new_pos = 0u64;
        stream.Seek(0, STREAM_SEEK_SET, Some(&mut new_pos))?;
        let mut buf = [0u8; 16384];
        loop {
            let mut read = 0u32;
            let hr = stream.Read(buf.as_mut_ptr() as *mut _, buf.len() as u32, Some(&mut read));
            if read > 0 {
                bytes.extend_from_slice(&buf[..read as usize]);
            }
            if hr.is_err() || read == 0 {
                break;
            }
        }
    }

    if let Some(parent) = out_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(out_path, &bytes)?;
    Ok(bytes)
}

/// Whether the top-level window holding `webview` is on screen (not minimized or hidden).
#[cfg(target_os = "windows")]
fn top_level_window_shown(webview: &wry::WebView) -> bool {
    use wry::WebViewExtWindows as _;
    extern "system" {
        fn GetAncestor(hwnd: isize, flags: u32) -> isize;
        fn IsIconic(hwnd: isize) -> i32;
        fn IsWindowVisible(hwnd: isize) -> i32;
    }
    const GA_ROOT: u32 = 2;
    let mut parent = Default::default();
    if unsafe { webview.controller().ParentWindow(&mut parent) }.is_err() {
        return true;
    }
    let root = unsafe { GetAncestor(parent.0 as isize, GA_ROOT) };
    root == 0 || unsafe { IsIconic(root) == 0 && IsWindowVisible(root) != 0 }
}

/// While alive, a hidden webview is shown but moved outside its parent's client
/// area, so it renders (and can be captured) without the user seeing it.
/// Dropping it puts the bounds back and hides it again.
#[cfg(target_os = "windows")]
pub(crate) struct OffscreenShow<'a> {
    webview: &'a wry::WebView,
    bounds: wry::Rect,
}

#[cfg(target_os = "windows")]
impl<'a> OffscreenShow<'a> {
    /// `fallback` (physical pixels) sizes a webview that was never laid out.
    pub(crate) fn new(webview: &'a wry::WebView, fallback: (u32, u32)) -> Option<Self> {
        use wry::WebViewExtWindows as _;
        let mut visible = Default::default();
        unsafe { webview.controller().IsVisible(&mut visible).ok()? };
        if visible.as_bool() {
            return None;
        }
        let bounds = webview.bounds().ok()?;
        let size = bounds.size.to_physical::<i32>(1.0);
        let (width, height) = capture_size((size.width, size.height), fallback);
        let ((x, y), (w, h)) = offscreen_bounds(width, height);
        webview
            .set_bounds(wry::Rect {
                position: wry::dpi::PhysicalPosition::new(x, y).into(),
                size: wry::dpi::PhysicalSize::new(w, h).into(),
            })
            .ok()?;
        let shown = Self { webview, bounds };
        shown.webview.set_visible(true).ok()?;
        Some(shown)
    }
}

#[cfg(target_os = "windows")]
impl Drop for OffscreenShow<'_> {
    fn drop(&mut self) {
        let _ = self.webview.set_visible(false);
        let _ = self.webview.set_bounds(self.bounds);
    }
}

/// Whether WebView2 itself shows the webview (it renders and runs its page).
#[cfg(target_os = "windows")]
fn native_visible(webview: &wry::WebView) -> bool {
    use wry::WebViewExtWindows as _;
    let mut visible = Default::default();
    unsafe { webview.controller().IsVisible(&mut visible) }.is_ok() && visible.as_bool()
}

#[cfg(not(target_os = "windows"))]
fn native_visible(_webview: &wry::WebView) -> bool {
    true
}

/// Where a `width` x `height` webview goes to render unseen: the same size
/// (at least 1x1, so there's a frame), just left of the parent's client area.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn offscreen_bounds(width: i32, height: i32) -> ((i32, i32), (i32, i32)) {
    let (w, h) = (width.max(1), height.max(1));
    ((-w - 64, 0), (w, h))
}

/// Smallest side a laid-out tab has; anything less is wry's 200x200 default
/// or gpui-webview's 0x0, never a page the agent meant to see.
const MIN_LAID_OUT_PX: i32 = 240;

/// The size to render a hidden tab at: its own, unless it was never laid out.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn capture_size((width, height): (i32, i32), fallback: (u32, u32)) -> (i32, i32) {
    if width >= MIN_LAID_OUT_PX && height >= MIN_LAID_OUT_PX {
        (width, height)
    } else {
        (fallback.0 as i32, fallback.1 as i32)
    }
}

#[cfg(target_os = "windows")]
pub(crate) fn pump_win32_messages_briefly() {
    // WebView2 COM callbacks fire on the UI thread message queue; dispatch pending messages safely.
    // We use PeekMessage/DispatchMessage via a minimal extern block to avoid extra Win32 feature bloat.
    #[repr(C)]
    struct Msg {
        hwnd: isize,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        pt_x: i32,
        pt_y: i32,
        lprivate: u32,
    }
    extern "system" {
        fn PeekMessageW(msg: *mut Msg, hwnd: isize, min: u32, max: u32, remove: u32) -> i32;
        fn TranslateMessage(msg: *const Msg) -> i32;
        fn DispatchMessageW(msg: *const Msg) -> isize;
    }
    unsafe {
        let mut msg: Msg = std::mem::zeroed();
        for _ in 0..32 {
            if PeekMessageW(&mut msg, 0, 0, 0, 1) == 0 {
                break;
            }
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub fn capture_webview_png(
    _webview: &wry::WebView,
    _out_path: &Path,
    _fallback_size: (u32, u32),
) -> anyhow::Result<Vec<u8>> {
    anyhow::bail!("Native WebView capture is currently implemented for Windows WebView2")
}

/// Encode captured PNG frames into an MP4 (via `ffmpeg` if available) or animated GIF fallback.
pub fn encode_frames_to_video(
    frame_paths: &[PathBuf],
    fps: u32,
    requested_out: &Path,
) -> anyhow::Result<(PathBuf, &'static str)> {
    if frame_paths.is_empty() {
        anyhow::bail!("No video frames captured");
    }

    // Try ffmpeg first for crisp, compact H.264 MP4
    if let Some(frames_dir) = frame_paths[0].parent() {
        let pattern = frames_dir.join("frame-%04d.png");
        let mp4_path = requested_out.with_extension("mp4");
        let status = std::process::Command::new("ffmpeg")
            .args([
                "-y",
                "-framerate",
                &fps.to_string(),
                "-i",
                &pattern.to_string_lossy(),
                "-vf",
                "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                &mp4_path.to_string_lossy(),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();

        if let Ok(st) = status {
            if st.success() && mp4_path.exists() {
                return Ok((mp4_path, "video/mp4"));
            }
        }
    }

    // Pure-Rust animated GIF fallback via `image` crate
    let gif_path = requested_out.with_extension("gif");
    let file = std::fs::File::create(&gif_path)?;
    let mut encoder = image::codecs::gif::GifEncoder::new_with_speed(file, 10);
    encoder.set_repeat(image::codecs::gif::Repeat::Infinite)?;
    let delay = image::Delay::from_numer_denom_ms(1000, fps.max(1));

    for path in frame_paths {
        let img = image::open(path)?.to_rgba8();
        let frame = image::Frame::from_parts(img, 0, 0, delay);
        encoder.encode_frame(frame)?;
    }

    Ok((gif_path, "image/gif"))
}

/// Initialization script injected into every page in a Browser tab.
/// Provides:
/// 1. Independent Shadow DOM Agent Cursor + click ripples + optional coordinate grid + element picker
/// 2. Console/error/failed-network capture
/// 3. `window.__teacode` RPC bridge for `exec`, `move`, `input`
pub const BROWSER_INIT_SCRIPT: &str = r##"
(() => {
  if (window.__teacode) return;

  // WebView2's own bridge works from any origin (file:, data:);
  // wry's `window.ipc` is the fallback on other platforms. Captured now so the
  // page can't swap it later.
  const bridge = (window.chrome && window.chrome.webview) || window.ipc;
  const post = (obj) => {
    try {
      bridge.postMessage(JSON.stringify(obj));
    } catch (_) {}
  };

  const formatVal = (v) => {
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (typeof v === "string") return v;
    if (v instanceof Error) return v.stack || v.message || String(v);
    try {
      const s = JSON.stringify(v, null, 2);
      return s !== undefined ? s : String(v);
    } catch (_) {
      return String(v);
    }
  };

  // --- Console & Error Capture ---
  let execCapture = null;
  const origConsole = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  };

  for (const level of ["log", "info", "warn", "error"]) {
    console[level] = (...args) => {
      const text = args.map(formatVal).join(" ");
      if (execCapture) {
        execCapture.push(`[console.${level}] ${text}`);
      }
      post({ type: "console_log", level, text });
      origConsole[level](...args);
    };
  }

  window.addEventListener("error", (ev) => {
    const text = ev.message || (ev.error && ev.error.stack) || "Uncaught error";
    if (execCapture) execCapture.push(`[error] ${text}`);
    post({ type: "console_log", level: "error", text });
  });

  window.addEventListener("unhandledrejection", (ev) => {
    const text = `Unhandled rejection: ${formatVal(ev.reason)}`;
    if (execCapture) execCapture.push(`[error] ${text}`);
    post({ type: "console_log", level: "error", text });
  });

  const origFetch = window.fetch ? window.fetch.bind(window) : null;
  if (origFetch) {
    window.fetch = async (...args) => {
      const req = args[0];
      const url = typeof req === "string" ? req : (req && req.url) || "";
      const method = (args[1] && args[1].method) || (req && req.method) || "GET";
      try {
        const res = await origFetch(...args);
        if (res.status >= 400) {
          post({ type: "network_error", method, url, status: res.status });
        }
        return res;
      } catch (err) {
        post({ type: "network_error", method, url, status: 0 });
        throw err;
      }
    };
  }

  // --- Shadow DOM Overlay: Independent Agent Cursor + Grid + Element Picker ---
  let shadow = null;
  let cursorEl = null;
  let cursorRing = null;
  let gridEl = null;
  let pickerBox = null;
  let pickerLabel = null;
  let cursorX = 80;
  let cursorY = 80;
  let cursorVisible = false;
  let pickerActive = false;

  function ensureOverlay() {
    if (shadow) return;
    const host = document.createElement("div");
    host.id = "__teacode_overlay_root";
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;";
    shadow = host.attachShadow({ mode: "closed" });
    shadow.innerHTML = `
      <style>
        .cursor {
          position: fixed;
          top: 0; left: 0;
          pointer-events: none;
          transform: translate3d(-100px, -100px, 0);
          transition: transform 90ms cubic-bezier(0.22, 1, 0.36, 1), opacity 150ms ease;
          opacity: 0;
          will-change: transform;
          filter: drop-shadow(0 2px 5px rgba(0,0,0,0.45));
        }
        .cursor.visible { opacity: 1; }
        .cursor.pressed svg { transform: scale(0.86); }
        .cursor svg { transition: transform 60ms ease; display: block; }
        .badge {
          position: absolute;
          left: 16px; top: 18px;
          background: #38bdf8;
          color: #0b1120;
          font: 600 10px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          padding: 2px 5px;
          border-radius: 4px;
          white-space: nowrap;
          box-shadow: 0 1px 4px rgba(0,0,0,0.35);
        }
        .ripple {
          position: fixed;
          width: 28px; height: 28px;
          margin-left: -14px; margin-top: -14px;
          border-radius: 50%;
          border: 2px solid #38bdf8;
          background: rgba(56, 189, 248, 0.22);
          pointer-events: none;
          opacity: 0;
          transform: scale(0.4);
        }
        .ripple.pop {
          animation: tc-ripple 380ms ease-out forwards;
        }
        @keyframes tc-ripple {
          0% { opacity: 0.95; transform: scale(0.35); }
          100% { opacity: 0; transform: scale(1.7); }
        }
        .grid {
          position: fixed; inset: 0; pointer-events: none; display: none;
          background-image:
            linear-gradient(to right, rgba(56,189,248,0.22) 1px, transparent 1px),
            linear-gradient(to bottom, rgba(56,189,248,0.22) 1px, transparent 1px);
          background-size: 100px 100px;
        }
        .grid.on { display: block; }
        .grid-label {
          position: fixed;
          font: 600 10px monospace;
          color: #38bdf8;
          background: rgba(11,17,32,0.72);
          padding: 1px 3px;
          border-radius: 2px;
        }
        .picker-box {
          position: fixed; pointer-events: none; display: none;
          border: 2px solid #a78bfa;
          background: rgba(167, 139, 250, 0.16);
          box-sizing: border-box;
        }
        .picker-label {
          position: fixed; pointer-events: none; display: none;
          background: #1e1b4b; color: #e0e7ff;
          border: 1px solid #a78bfa;
          font: 600 11px monospace;
          padding: 2px 6px; border-radius: 4px;
          max-width: 420px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
        }
      </style>
      <div class="grid"></div>
      <div class="picker-box"></div>
      <div class="picker-label"></div>
      <div class="ripple"></div>
      <div class="cursor">
        <svg width="20" height="22" viewBox="0 0 20 22" fill="none">
          <path d="M2 1.5L17.5 11.2L10.4 12.6L7.2 19.5L2 1.5Z" fill="#38bdf8" stroke="#0b1120" stroke-width="1.6" stroke-linejoin="round"/>
        </svg>
        <div class="badge">Agent</div>
      </div>
    `;
    cursorEl = shadow.querySelector(".cursor");
    cursorRing = shadow.querySelector(".ripple");
    gridEl = shadow.querySelector(".grid");
    pickerBox = shadow.querySelector(".picker-box");
    pickerLabel = shadow.querySelector(".picker-label");
    (document.documentElement || document.body).appendChild(host);
  }

  function showCursorAt(x, y, pressed) {
    ensureOverlay();
    cursorX = x;
    cursorY = y;
    cursorVisible = true;
    cursorEl.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    cursorEl.classList.add("visible");
    if (pressed === true) cursorEl.classList.add("pressed");
    else if (pressed === false) cursorEl.classList.remove("pressed");
  }

  function triggerRipple(x, y) {
    ensureOverlay();
    cursorRing.style.left = `${x}px`;
    cursorRing.style.top = `${y}px`;
    cursorRing.classList.remove("pop");
    void cursorRing.offsetWidth;
    cursorRing.classList.add("pop");
  }

  function setGrid(on) {
    ensureOverlay();
    gridEl.innerHTML = "";
    if (!on) {
      gridEl.classList.remove("on");
      return;
    }
    gridEl.classList.add("on");
    for (let x = 100; x < window.innerWidth; x += 100) {
      const l = document.createElement("div");
      l.className = "grid-label";
      l.style.left = `${x + 2}px`;
      l.style.top = "2px";
      l.textContent = String(x);
      gridEl.appendChild(l);
    }
    for (let y = 100; y < window.innerHeight; y += 100) {
      const l = document.createElement("div");
      l.className = "grid-label";
      l.style.left = "2px";
      l.style.top = `${y + 2}px`;
      l.textContent = String(y);
      gridEl.appendChild(l);
    }
  }

  function cssSelectorFor(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return `#${CSS.escape(el.id)}`;
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift(`#${CSS.escape(cur.id)}`);
        break;
      }
      if (cur.classList && cur.classList.length > 0) {
        const cls = Array.from(cur.classList).slice(0, 2).map((c) => `.${CSS.escape(c)}`).join("");
        part += cls;
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    return parts.join(" > ");
  }

  function onPickerMove(e) {
    if (!pickerActive) return;
    ensureOverlay();
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (!el) return;
    const r = el.getBoundingClientRect();
    pickerBox.style.display = "block";
    pickerBox.style.left = `${r.left}px`;
    pickerBox.style.top = `${r.top}px`;
    pickerBox.style.width = `${r.width}px`;
    pickerBox.style.height = `${r.height}px`;
    pickerLabel.style.display = "block";
    pickerLabel.style.left = `${Math.max(4, r.left)}px`;
    pickerLabel.style.top = `${Math.max(4, r.top - 24)}px`;
    pickerLabel.textContent = `${cssSelectorFor(el)} (${Math.round(r.left)}, ${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)})`;
  }

  function onPickerClick(e) {
    if (!pickerActive) return;
    e.preventDefault();
    e.stopPropagation();
    const el = document.elementFromPoint(e.clientX, e.clientY);
    setPicker(false);
    if (!el) return;
    const r = el.getBoundingClientRect();
    post({
      type: "element_picked",
      selector: cssSelectorFor(el),
      tag: el.tagName.toLowerCase(),
      text: (el.innerText || el.textContent || "").trim().slice(0, 80),
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      width: Math.round(r.width),
      height: Math.round(r.height),
    });
  }

  function setPicker(on) {
    pickerActive = Boolean(on);
    ensureOverlay();
    if (pickerActive) {
      window.addEventListener("mousemove", onPickerMove, true);
      window.addEventListener("click", onPickerClick, true);
    } else {
      window.removeEventListener("mousemove", onPickerMove, true);
      window.removeEventListener("click", onPickerClick, true);
      if (pickerBox) pickerBox.style.display = "none";
      if (pickerLabel) pickerLabel.style.display = "none";
    }
  }

  function buttonCode(name) {
    if (name === "right") return 2;
    if (name === "middle") return 1;
    return 0;
  }

  // The synthetic (untrusted) events below are only the fallback for builds
  // without WebView2: on Windows, `tc browser move/input` go through the
  // DevTools protocol instead (browser_input.rs) and use `pointer`/`locate`.
  function dispatchMouse(type, x, y, btnName) {
    const target = document.elementFromPoint(x, y) || document.body || document.documentElement;
    const btn = buttonCode(btnName || "left");
    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX: x,
      clientY: y,
      button: btn,
      buttons: type === "mouseup" || type === "pointerup" ? 0 : (1 << btn),
      view: window,
    };
    if (type.startsWith("pointer")) {
      target.dispatchEvent(new PointerEvent(type, { ...init, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    } else {
      target.dispatchEvent(new MouseEvent(type, init));
    }
    return target;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function insertTextAtActive(text) {
    const el = document.activeElement;
    if (!el) return;
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const start = el.selectionStart ?? el.value.length;
      const end = el.selectionEnd ?? el.value.length;
      const next = el.value.slice(0, start) + text + el.value.slice(end);
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc && desc.set) desc.set.call(el, next);
      else el.value = next;
      try { el.setSelectionRange(start + text.length, start + text.length); } catch (_) {}
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el.isContentEditable) {
      document.execCommand("insertText", false, text);
    }
  }

  function dispatchKey(keySpec) {
    const parts = String(keySpec).split("+");
    const rawKey = parts.pop() || "";
    const mods = new Set(parts.map((p) => p.toLowerCase()));
    const keyMap = { enter: "Enter", esc: "Escape", escape: "Escape", tab: "Tab", space: " ", backspace: "Backspace", delete: "Delete", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };
    const key = keyMap[rawKey.toLowerCase()] || rawKey;
    const el = document.activeElement || document.body || document.documentElement;
    const init = {
      key,
      bubbles: true,
      cancelable: true,
      ctrlKey: mods.has("ctrl") || mods.has("control"),
      shiftKey: mods.has("shift"),
      altKey: mods.has("alt"),
      metaKey: mods.has("meta") || mods.has("cmd"),
    };
    const kd = new KeyboardEvent("keydown", init);
    el.dispatchEvent(kd);
    if (key === "Backspace" && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) {
      const s = el.selectionStart ?? el.value.length;
      const e = el.selectionEnd ?? el.value.length;
      if (s !== e || s > 0) {
        const next = s !== e ? el.value.slice(0, s) + el.value.slice(e) : el.value.slice(0, s - 1) + el.value.slice(e);
        el.value = next;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } else if (key === "Enter" && el.form && el.tagName === "INPUT") {
      if (typeof el.form.requestSubmit === "function") el.form.requestSubmit();
      else el.form.submit();
    }
    el.dispatchEvent(new KeyboardEvent("keyup", init));
  }

  window.__teacode = {
    setGrid,
    setPicker,
    pointer(x, y, pressed, ripple) {
      showCursorAt(x, y, pressed === null ? undefined : pressed);
      if (ripple) triggerRipple(x, y);
    },
    locate(selector) {
      let el;
      try {
        el = document.querySelector(selector);
      } catch (err) {
        return { error: formatVal(err) };
      }
      if (!el) return { error: `Selector not found: ${selector}` };
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    },
    async exec(reqId, code) {
      const captured = [];
      const prev = execCapture;
      execCapture = captured;
      try {
        let fn;
        try {
          fn = new Function(`return (async () => { return (${code}); })();`);
        } catch (_) {
          fn = new Function(`return (async () => {\n${code}\n})();`);
        }
        const val = await fn();
        execCapture = prev;
        post({
          type: "exec_result",
          req_id: reqId,
          ok: true,
          value: formatVal(val),
          console: captured,
        });
      } catch (err) {
        execCapture = prev;
        post({
          type: "exec_result",
          req_id: reqId,
          ok: false,
          value: "",
          console: captured,
          error: formatVal(err),
        });
      }
    },
    move(reqId, opts) {
      try {
        let x = opts.x;
        let y = opts.y;
        if (opts.selector) {
          const el = document.querySelector(opts.selector);
          if (!el) {
            post({ type: "move_result", req_id: reqId, ok: false, error: `Selector not found: ${opts.selector}` });
            return;
          }
          el.scrollIntoView({ block: "nearest", inline: "nearest" });
          const r = el.getBoundingClientRect();
          x = Math.round(r.left + r.width / 2);
          y = Math.round(r.top + r.height / 2);
        }
        showCursorAt(x, y, false);
        dispatchMouse("pointermove", x, y, "left");
        dispatchMouse("mousemove", x, y, "left");
        dispatchMouse("mouseover", x, y, "left");
        post({ type: "move_result", req_id: reqId, ok: true, x, y });
      } catch (err) {
        post({ type: "move_result", req_id: reqId, ok: false, error: formatVal(err) });
      }
    },
    async input(reqId, actions) {
      try {
        let count = 0;
        for (const act of actions || []) {
          count++;
          const x = typeof act.x === "number" ? act.x : cursorX;
          const y = typeof act.y === "number" ? act.y : cursorY;
          const btn = act.button || "left";
          if (act.kind === "move") {
            showCursorAt(x, y);
            dispatchMouse("pointermove", x, y, btn);
            dispatchMouse("mousemove", x, y, btn);
          } else if (act.kind === "down") {
            showCursorAt(x, y, true);
            triggerRipple(x, y);
            const t = dispatchMouse("pointerdown", x, y, btn);
            dispatchMouse("mousedown", x, y, btn);
            if (t && typeof t.focus === "function") t.focus();
          } else if (act.kind === "up") {
            showCursorAt(x, y, false);
            dispatchMouse("pointerup", x, y, btn);
            dispatchMouse("mouseup", x, y, btn);
          } else if (act.kind === "click") {
            showCursorAt(x, y, true);
            triggerRipple(x, y);
            const t = dispatchMouse("pointerdown", x, y, btn);
            dispatchMouse("mousedown", x, y, btn);
            if (t && typeof t.focus === "function") t.focus();
            await sleep(typeof act.holdMs === "number" && act.holdMs > 0 ? act.holdMs : 30);
            showCursorAt(x, y, false);
            dispatchMouse("pointerup", x, y, btn);
            dispatchMouse("mouseup", x, y, btn);
            if (btn === "right") {
              dispatchMouse("contextmenu", x, y, btn);
            } else {
              dispatchMouse("click", x, y, btn);
            }
          } else if (act.kind === "type") {
            insertTextAtActive(act.text || "");
          } else if (act.kind === "key") {
            dispatchKey(act.key || "");
          } else if (act.kind === "scroll") {
            window.scrollBy(act.dx || 0, act.dy || 0);
          } else if (act.kind === "wait") {
            await sleep(typeof act.ms === "number" ? act.ms : 100);
          }
        }
        post({
          type: "input_result",
          req_id: reqId,
          ok: true,
          summary: `Executed ${count} input action${count === 1 ? "" : "s"} at (${Math.round(cursorX)}, ${Math.round(cursorY)})`,
        });
      } catch (err) {
        post({ type: "input_result", req_id: reqId, ok: false, error: formatVal(err) });
      }
    },
  };

  const reportLoaded = () => {
    post({
      type: "page_loaded",
      url: location.href,
      title: document.title || location.hostname || "Browser",
      width: window.innerWidth,
      height: window.innerHeight,
    });
  };

  window.addEventListener("load", reportLoaded);
  if (document.readyState === "complete") {
    setTimeout(reportLoaded, 0);
  }
})();
"##;

#[cfg(test)]
mod tests {
    use super::{
        capture_size, format_log_lines, network_log_text, now_unix_ms, offscreen_bounds, parse_ipc_message,
        record_log, BrowserIpcEvent, BrowserLogEntry, BROWSER_INIT_SCRIPT,
    };
    use crate::localtime::test_offset;
    use std::collections::VecDeque;

    /// 2026-12-09T14:03:27.412Z, the instant the page logged in the cases below.
    const T0_MS: i64 = 1_796_825_007_412;

    /// What the app does with the init script's messages: one log entry per console line or failed request.
    fn feed(logs: &mut VecDeque<BrowserLogEntry>, errors: &mut usize, body: &str, at_ms: i64) {
        match parse_ipc_message(body).expect("parses") {
            BrowserIpcEvent::ConsoleLog { level, text } => record_log(logs, errors, level, text, at_ms),
            BrowserIpcEvent::NetworkError { method, url, status } => {
                record_log(logs, errors, "network", network_log_text(&method, &url, status), at_ms)
            }
            other => panic!("not a log event: {other:?}"),
        }
    }

    fn sample_log() -> (VecDeque<BrowserLogEntry>, usize) {
        let (mut logs, mut errors) = (VecDeque::new(), 0);
        // The shapes the page posts: console.log / warn / error, an uncaught error, a fetch that got a
        // 404, and a fetch that threw (status 0).
        let bodies = [
            (r#"{"type":"console_log","level":"log","text":"hello from the test page {\"n\":1}"}"#, 0),
            (r#"{"type":"console_log","level":"warn","text":"deprecated api"}"#, 250),
            (r#"{"type":"console_log","level":"error","text":"Uncaught TypeError: x is not a function"}"#, 1_003),
            (r#"{"type":"network_error","method":"GET","url":"http://127.0.0.1:8080/missing.json","status":404}"#, 1_500),
            (r#"{"type":"network_error","method":"POST","url":"https://api.example.com/v1/save","status":0}"#, 61_999),
        ];
        for (body, dt) in bodies {
            feed(&mut logs, &mut errors, body, T0_MS + dt);
        }
        (logs, errors)
    }

    #[test]
    fn log_lines_show_the_real_local_time_with_milliseconds() {
        let (logs, errors) = sample_log();
        assert_eq!(errors, 3, "error and network entries drive the badge");
        let now = T0_MS / 1000 + 90;
        // A UTC machine.
        test_offset::with(0, || {
            assert_eq!(
                format_log_lines(&logs, false, now),
                [
                    r#"[14:03:27.412 log] hello from the test page {"n":1}"#,
                    "[14:03:27.662 warn] deprecated api",
                    "[14:03:28.415 error] Uncaught TypeError: x is not a function",
                    "[14:03:28.912 network] GET http://127.0.0.1:8080/missing.json -> 404",
                    "[14:04:29.411 network] POST https://api.example.com/v1/save -> failed",
                ]
            );
        });
        // The same instants on a UTC+5:30 wall clock (the zone shifts hours and minutes together).
        test_offset::with(5 * 3600 + 1800, || {
            let lines = format_log_lines(&logs, false, now);
            assert_eq!(lines[0], r#"[19:33:27.412 log] hello from the test page {"n":1}"#);
            assert_eq!(lines[4], "[19:34:29.411 network] POST https://api.example.com/v1/save -> failed");
        });
    }

    #[test]
    fn errors_only_keeps_errors_and_failed_requests() {
        let (logs, _) = sample_log();
        let lines = test_offset::with(0, || format_log_lines(&logs, true, T0_MS / 1000));
        assert_eq!(lines.len(), 3);
        assert!(lines[0].contains(" error]") && lines[1].contains(" network]") && lines[2].contains(" network]"));
    }

    #[test]
    fn an_entry_from_an_earlier_local_day_names_its_date() {
        let (logs, _) = sample_log();
        // Logged at 14:03 UTC on the 9th; "now" is the next morning.
        let next_day = T0_MS / 1000 + 20 * 3600;
        test_offset::with(0, || {
            let lines = format_log_lines(&logs, false, next_day);
            assert!(lines[0].starts_with("[2026-12-09 14:03:27.412 log]"), "{}", lines[0]);
        });
        // The day boundary is the local one: at UTC+10 the 14:03Z entry is 00:03 on the 10th, so a "now"
        // an hour later is the same day and no date is shown.
        test_offset::with(10 * 3600, || {
            let lines = format_log_lines(&logs, false, T0_MS / 1000 + 3600);
            assert!(lines[0].starts_with("[00:03:27.412 log]"), "{}", lines[0]);
        });
    }

    #[test]
    fn a_zero_status_reads_as_a_failed_request() {
        assert_eq!(network_log_text("GET", "http://x/y", 500), "GET http://x/y -> 500");
        assert_eq!(network_log_text("GET", "http://x/y", 0), "GET http://x/y -> failed");
    }

    #[test]
    fn the_ring_keeps_the_newest_entries() {
        let (mut logs, mut errors) = (VecDeque::new(), 0);
        for i in 0..250 {
            record_log(&mut logs, &mut errors, "log", format!("line {i}"), T0_MS + i);
        }
        assert_eq!(logs.len(), 200);
        assert_eq!(logs.front().unwrap().text, "line 50");
        assert_eq!(logs.back().unwrap().at_ms, T0_MS + 249);
    }

    #[test]
    fn now_in_milliseconds_is_a_current_epoch_time() {
        // Not the fixed 2026-01-01 the log stamps once had (1_767_225_600_000 .. +1 day).
        let now = now_unix_ms();
        assert!(now > 1_796_000_000_000, "{now}");
        let jan1 = 1_767_225_600_000..1_767_225_600_000 + 86_400_000;
        assert!(!jan1.contains(&now));
    }

    #[test]
    fn capture_size_keeps_a_laid_out_tab_and_replaces_a_default_one() {
        assert_eq!(capture_size((1092, 774), (1280, 800)), (1092, 774));
        assert_eq!(capture_size((200, 200), (1280, 800)), (1280, 800));
        assert_eq!(capture_size((0, 0), (2560, 1600)), (2560, 1600));
    }

    #[test]
    fn offscreen_bounds_keep_the_size_and_clear_the_client_area() {
        let ((x, y), (w, h)) = offscreen_bounds(1092, 774);
        assert_eq!((w, h), (1092, 774));
        assert_eq!(y, 0);
        assert!(x + w <= 0, "must end left of the parent's client area");
    }

    #[test]
    fn offscreen_bounds_never_collapse_to_nothing() {
        let ((x, _), (w, h)) = offscreen_bounds(0, -5);
        assert_eq!((w, h), (1, 1));
        assert!(x + w <= 0);
    }

    #[test]
    fn parses_every_message_the_init_script_posts() {
        let page = parse_ipc_message(
            r#"{"type":"page_loaded","url":"file:///C:/a.html","title":"Browser","width":800,"height":600}"#,
        );
        assert!(matches!(
            page,
            Some(BrowserIpcEvent::PageLoaded { ref url, width: 800, height: 600, .. })
                if url == "file:///C:/a.html"
        ));
        let cases = [
            r#"{"type":"exec_result","req_id":"1","ok":true,"value":"2","console":["x"]}"#,
            r#"{"type":"input_result","req_id":"1","ok":true,"summary":"ok"}"#,
            r#"{"type":"move_result","req_id":"1","ok":true,"x":1,"y":2}"#,
            r#"{"type":"console_log","level":"log","text":"hi"}"#,
            r#"{"type":"network_error","method":"GET","url":"u","status":404}"#,
            r#"{"type":"element_picked","selector":"a","tag":"a"}"#,
        ];
        for case in cases {
            assert!(parse_ipc_message(case).is_some(), "{case}");
        }
    }

    #[test]
    fn ignores_messages_that_are_not_ours() {
        assert!(parse_ipc_message("hello").is_none());
        assert!(parse_ipc_message(r#"{"type":"nope"}"#).is_none());
        assert!(parse_ipc_message(r#"{"type":"page_loaded"}"#).is_none());
    }

    /// Why Windows doesn't use wry's IPC handler: it turns the sender's URL
    /// into an `http::Uri` and drops the message when that fails, which it does
    /// for file: and data: pages.
    #[test]
    fn wry_ipc_would_reject_local_page_urls() {
        let parse = |url: &str| wry::http::Request::builder().uri(url).body(()).is_ok();
        assert!(parse("https://example.com/a"));
        assert!(!parse("file:///C:/Users/a/page.html"));
        assert!(!parse("data:text/html,hi"));
    }

    #[test]
    fn init_script_uses_the_webview2_bridge_before_wrys() {
        let bridge = BROWSER_INIT_SCRIPT
            .find("window.chrome.webview")
            .expect("script reads WebView2's bridge");
        let fallback = BROWSER_INIT_SCRIPT.find("|| window.ipc").expect("script falls back to wry's ipc");
        assert!(bridge < fallback);
    }
}
