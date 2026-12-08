//! Sizing and file paths for the Browser tabs agents drive with `tc browser`.

use super::*;

/// The page size of an agent's tab when no browser tab has been laid out yet.
const AGENT_TAB_SIZE: (u32, u32) = (1280, 800);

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

    /// Size a tab that isn't painted (a new one, or a hidden one resized) so
    /// its page lays out, and captures, at a real size.
    pub(super) fn park_browser(&self, idx: usize, cx: &mut Context<Self>) {
        let size = self.browsers[idx].viewport.unwrap_or_else(|| self.agent_tab_size(cx));
        self.browsers[idx].park_offscreen(size, cx);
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
    use super::capture_out_path;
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
