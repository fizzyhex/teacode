//! Sizing and file paths for the Browser tabs agents drive with `tc browser`.

use super::*;

/// The page size of an agent's tab when no browser tab has been laid out yet.
const AGENT_TAB_SIZE: (u32, u32) = (1280, 800);

/// How long a tab keeps running off screen after an agent's last command to
/// it. A hidden WebView2 runs no animation frames and throttles its timers,
/// so a page that draws in `requestAnimationFrame` (most games, many apps)
/// would sit frozen between the agent's commands, or never start after a
/// reload. Running costs what a shown tab costs, so it ends a while after the
/// agent stops; the next command starts it again.
const AGENT_LIVE_FOR: Duration = Duration::from_secs(180);

/// Commands that act on an existing tab's page (not `new`, `logs`).
fn acts_on_page(action: &str) -> bool {
    matches!(action, "page" | "exec" | "move" | "input" | "snapshot" | "capture" | "resize")
}

impl TeaCodeApp {
    /// The page size (logical px) for an agent tab that isn't on screen: the
    /// size a browser tab last had in this window, else 1280x800.
    pub(super) fn agent_tab_size(&self, cx: &App) -> (u32, u32) {
        self.browsers
            .iter()
            .rev()
            .map(|b| b.webview.read(cx).bounds().size)
            .find(|s| f32::from(s.width) >= 240.0 && f32::from(s.height) >= 240.0)
            .map(|s| (f32::from(s.width).round() as u32, f32::from(s.height).round() as u32))
            .unwrap_or(AGENT_TAB_SIZE)
    }

    /// An agent sent `action` (from the daemon: `request_id` isn't empty) to
    /// a tab: keep that tab running off screen for a while.
    pub(super) fn note_agent_browser_command(
        &mut self,
        request_id: &str,
        session_id: &str,
        tab_id: Option<&str>,
        action: &str,
        cx: &mut Context<Self>,
    ) {
        if request_id.is_empty() || !acts_on_page(action) {
            return;
        }
        if let Some(idx) = self.resolve_browser_index(session_id, tab_id) {
            if !self.browsers[idx].paused {
                self.keep_agent_tab_live(idx, cx);
            }
        }
    }

    /// Keep tab `idx` running while it isn't on screen, for `AGENT_LIVE_FOR`
    /// from now (`sync_browser_visibility` shows it off screen meanwhile).
    pub(super) fn keep_agent_tab_live(&mut self, idx: usize, cx: &mut Context<Self>) {
        let b = &mut self.browsers[idx];
        let until = Instant::now() + AGENT_LIVE_FOR;
        b.live_until = Some(until);
        // Page dialogs are answered for the agent as long (browser_agent.rs).
        b.agent.borrow().agent_until.set(Some(until));
        // Replacing the task cancels the previous one.
        b.live_timer = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(AGENT_LIVE_FOR + Duration::from_millis(250)).await;
            let _ = this.update(cx, |_, cx| cx.notify());
        }));
        cx.notify();
    }

    /// Size a tab that isn't painted (a new one, or a hidden one resized) so
    /// its page lays out, and captures, at a real size.
    pub(super) fn park_browser(&self, idx: usize, cx: &mut Context<Self>) {
        let size = self.browsers[idx].viewport.unwrap_or_else(|| self.agent_tab_size(cx));
        self.browsers[idx].park_offscreen(size, cx);
    }

    /// `tc browser input` as real browser input (DevTools on WebView2). Returns
    /// false where that isn't available, and the caller uses the page's JS path.
    pub(super) fn native_browser_input(
        &mut self,
        idx: usize,
        request_id: &str,
        actions: &serde_json::Value,
        cx: &mut Context<Self>,
    ) -> bool {
        #[cfg(target_os = "windows")]
        {
            use crate::browser_agent as agent;
            use crate::browser_input::{input_summary, plan_input, run_steps, AgentPointer};
            let pointer = self.browsers[idx].pointer.clone();
            let state = self.browsers[idx].agent.clone();
            let actions = actions.clone();
            self.run_native_browser_input(idx, request_id, true, cx, async move |wv, cx| {
                agent::ensure_agent_setup(wv, &state, cx).await;
                let _ = agent::take_dialog_notes(&state);
                let mut before = agent::probe(wv, cx).await;
                let mut notes = Vec::new();
                if agent::keys_before_click(&actions) {
                    let (fresh, note) = agent::guard_key_focus(wv, &state, before, cx).await;
                    before = fresh;
                    notes.extend(note);
                }
                let (mut p, mut count) = (pointer.get(), 0);
                for mut part in agent::split_at_refs(&actions) {
                    if let Some(name) = part[0].get("ref").and_then(|r| r.as_str()).map(str::to_string) {
                        let target = agent::locate_ref(wv, &state, &name, before.as_ref().map(|b| b.doc.as_str()), cx).await?;
                        let (x, y) = agent::ref_point(&name, &target)?;
                        part[0]["x"] = json!(x);
                        part[0]["y"] = json!(y);
                        notes.extend(agent::covered_note(&name, &target));
                    }
                    let (steps, end, n) = plan_input(&serde_json::Value::Array(part), p);
                    if let Err(e) = run_steps(wv, &steps, cx).await {
                        pointer.set(AgentPointer { buttons: 0, ..end });
                        return Err(e);
                    }
                    (p, count) = (end, count + n);
                }
                pointer.set(p);
                let (after, changing) = agent::settle(wv, cx).await;
                notes.extend(agent::take_dialog_notes(&state));
                agent::note_frame_focus(&state, agent::has_click(&actions), after.as_ref());
                let digest = agent::digest(before.as_ref(), after.as_ref(), changing, &notes);
                Ok(json!({ "output": format!("{}\n{digest}", input_summary(count, p)) }))
            });
            return true;
        }
        #[allow(unreachable_code)]
        {
            let _ = (idx, request_id, actions, cx);
            false
        }
    }

    /// `tc browser move` as a real mouse move; see `native_browser_input`.
    /// `params`: `x`/`y`, `selector` or `ref`.
    pub(super) fn native_browser_move(
        &mut self,
        idx: usize,
        request_id: &str,
        params: &serde_json::Value,
        cx: &mut Context<Self>,
    ) -> bool {
        #[cfg(target_os = "windows")]
        {
            use crate::browser_agent as agent;
            let pointer = self.browsers[idx].pointer.clone();
            let state = self.browsers[idx].agent.clone();
            let mut x = params.get("x").and_then(|v| v.as_f64());
            let mut y = params.get("y").and_then(|v| v.as_f64());
            let selector = params.get("selector").and_then(|v| v.as_str()).map(str::to_string);
            let ref_name = params.get("ref").and_then(|v| v.as_str()).map(str::to_string);
            self.run_native_browser_input(idx, request_id, true, cx, async move |wv, cx| {
                agent::ensure_agent_setup(wv, &state, cx).await;
                let _ = agent::take_dialog_notes(&state);
                let before = agent::probe(wv, cx).await;
                let mut notes = Vec::new();
                let mut selector = selector;
                if let Some(name) = &ref_name {
                    let target = agent::locate_ref(wv, &state, name, before.as_ref().map(|b| b.doc.as_str()), cx).await?;
                    let (rx, ry) = agent::ref_point(name, &target)?;
                    (x, y, selector) = (Some(rx), Some(ry), None);
                    notes.extend(agent::covered_note(name, &target));
                }
                let p = crate::browser_input::move_pointer(wv, pointer.get(), x, y, selector.as_deref(), cx).await?;
                pointer.set(p);
                let (after, changing) = agent::settle(wv, cx).await;
                notes.extend(agent::take_dialog_notes(&state));
                let digest = agent::digest(before.as_ref(), after.as_ref(), changing, &notes);
                Ok(json!({ "x": p.x, "y": p.y, "output": format!("Moved agent cursor to ({:.0}, {:.0})\n{digest}", p.x, p.y) }))
            });
            return true;
        }
        #[allow(unreachable_code)]
        {
            let _ = (idx, request_id, params, cx);
            false
        }
    }

    /// `tc browser exec` through DevTools, with a deadline; see `browser_agent::exec`.
    pub(super) fn native_browser_exec(
        &mut self,
        idx: usize,
        request_id: &str,
        params: &serde_json::Value,
        cx: &mut Context<Self>,
    ) -> bool {
        #[cfg(target_os = "windows")]
        {
            use crate::browser_agent as agent;
            let state = self.browsers[idx].agent.clone();
            let code = params.get("code").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let stop = params.get("stop").and_then(|v| v.as_bool()).unwrap_or(false);
            let timeout_ms = params
                .get("timeoutMs")
                .and_then(|v| v.as_u64())
                .unwrap_or(agent::EXEC_DEFAULT_MS)
                .clamp(100, agent::EXEC_MAX_MS);
            self.run_native_browser_input(idx, request_id, false, cx, async move |wv, cx| {
                let out = if stop {
                    agent::exec_stop(wv, cx).await?
                } else {
                    agent::exec(wv, &state, &code, timeout_ms, cx).await?
                };
                Ok(json!({ "output": out, "withErrorCount": !stop }))
            });
            return true;
        }
        #[allow(unreachable_code)]
        {
            let _ = (idx, request_id, params, cx);
            false
        }
    }

    /// `tc browser snapshot`: the page as a text outline with refs.
    pub(super) fn browser_snapshot(&mut self, idx: usize, request_id: &str, params: &serde_json::Value, cx: &mut Context<Self>) {
        #[cfg(target_os = "windows")]
        {
            let state = self.browsers[idx].agent.clone();
            let selector = params.get("selector").and_then(|v| v.as_str()).map(str::to_string);
            self.run_native_browser_input(idx, request_id, false, cx, async move |wv, cx| {
                let out = crate::browser_agent::snapshot(wv, &state, selector.as_deref(), cx).await?;
                Ok(json!({ "output": out }))
            });
            return;
        }
        #[allow(unreachable_code)]
        {
            let _ = (idx, params, cx);
            self.browsers[idx].agent_active = false;
            self.send_browser_cmd_result(request_id, false, None, Some("tc browser snapshot needs teacode's Windows desktop app.".into()));
        }
    }

    /// Run `work` against the tab's webview off the current borrow, then
    /// answer the command with its result. `mouse`: the work sends mouse
    /// input, which a hidden tab only routes (promptly, or at all after it
    /// navigated) while shown, so it is shown off screen meanwhile, as for a
    /// capture.
    #[cfg(target_os = "windows")]
    fn run_native_browser_input(
        &mut self,
        idx: usize,
        request_id: &str,
        mouse: bool,
        cx: &mut Context<Self>,
        work: impl AsyncFnOnce(&wry::WebView, &gpui::AsyncApp) -> Result<serde_json::Value, String> + 'static,
    ) {
        let wv = self.browsers[idx].webview.read(cx).handle();
        let bid = self.browsers[idx].id.clone();
        let req = request_id.to_string();
        let show_size = mouse.then(|| {
            self.browsers[idx].captures += 1;
            self.browsers[idx].viewport.unwrap_or_else(|| self.agent_tab_size(cx))
        });
        cx.spawn(async move |this, cx| {
            let shown = show_size.and_then(|size| crate::browser::OffscreenShow::new(wv.raw(), size));
            let res = work(wv.raw(), cx).await;
            drop(shown);
            let _ = this.update(cx, |app, cx| {
                if show_size.is_some() {
                    app.end_browser_capture(&bid, cx);
                }
                let pane = app.browsers.iter_mut().find(|b| b.id == bid);
                let errors = pane.as_ref().map_or(0, |b| b.error_count);
                if let Some(b) = pane {
                    b.agent_active = false;
                }
                match res {
                    Ok(mut result) => {
                        // exec, like the page's JS path, mentions the tab's console/network errors.
                        let with_errors = result.as_object_mut().and_then(|o| o.remove("withErrorCount"));
                        if with_errors.and_then(|v| v.as_bool()) == Some(true) && errors > 0 {
                            let out = result["output"].as_str().unwrap_or("").to_string();
                            result["output"] = json!(format!("{out}\n[{errors} console/network error(s)]"));
                        }
                        app.send_browser_cmd_result(&req, true, Some(result), None)
                    }
                    Err(e) => app.send_browser_cmd_result(&req, false, None, Some(e)),
                }
                cx.notify();
            });
        })
        .detach();
    }
}

/// A capture needs a window that renders. If teacode is minimized or hidden to
/// the tray, bring it up (and leave it up: dropping it again would be
/// jarring) and return a flag that turns true once the window has painted.
pub(super) fn raise_for_capture(window: &mut Window) -> Option<Rc<std::cell::Cell<bool>>> {
    #[cfg(target_os = "windows")]
    if crate::win32_window::is_down(window) {
        crate::win32_window::show(window);
        window.activate_window();
        let painted = Rc::new(std::cell::Cell::new(false));
        let flag = painted.clone();
        window.on_next_frame(move |_, _| flag.set(true));
        window.refresh();
        return Some(painted);
    }
    let _ = window;
    None
}

/// Waits for a raised window's first frame, then a few more so the page's
/// compositor has drawn into it too. Returns at once if nothing was raised.
pub(super) async fn await_raised(painted: Option<Rc<std::cell::Cell<bool>>>, cx: &gpui::AsyncApp) {
    let Some(painted) = painted else { return };
    let deadline = Instant::now() + Duration::from_secs(3);
    while !painted.get() && Instant::now() < deadline {
        cx.background_executor().timer(Duration::from_millis(16)).await;
    }
    cx.background_executor().timer(Duration::from_millis(120)).await;
}

/// The file a capture is written to. The `tc` CLI resolves it against the
/// agent's shell, so a relative path here would land in teacode's own folder:
/// refuse it rather than guess.
pub(super) fn capture_out_path(params: &serde_json::Value) -> Result<PathBuf, String> {
    let raw = params.get("outPath").and_then(|v| v.as_str()).unwrap_or("").trim();
    if raw.is_empty() {
        return Err("Capture needs an output path.".into());
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(format!("Capture path must be absolute, not \"{raw}\"."));
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::{acts_on_page, capture_out_path, AGENT_LIVE_FOR};

    #[test]
    fn only_page_commands_keep_a_tab_live_and_for_minutes() {
        for a in ["page", "exec", "move", "input", "snapshot", "capture", "resize"] {
            assert!(acts_on_page(a), "{a}");
        }
        for a in ["new", "logs", ""] {
            assert!(!acts_on_page(a), "{a}");
        }
        assert!(AGENT_LIVE_FOR.as_secs() >= 60 && AGENT_LIVE_FOR.as_secs() <= 600);
    }
    use serde_json::json;

    #[test]
    fn capture_out_path_takes_only_absolute_paths() {
        let abs = if cfg!(windows) { "C:\\work\\shot.png" } else { "/work/shot.png" };
        assert_eq!(capture_out_path(&json!({ "outPath": abs })).unwrap().to_string_lossy(), abs);
        for rel in ["./2048_game.png", "shot.png", "..\\x.png", ""] {
            assert!(capture_out_path(&json!({ "outPath": rel })).is_err(), "{rel}");
        }
        assert!(capture_out_path(&json!({})).is_err());
    }
}
