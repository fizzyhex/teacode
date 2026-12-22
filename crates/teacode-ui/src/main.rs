// Release builds are a windowed app on Windows: no console window next to teacode.
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod app;
mod app_icon;
mod automation;
mod brewing;
mod browser;
mod browser_agent;
mod browser_blocking;
mod browser_input;
mod frame_stats;
mod highlight;
mod icons;
mod diagram_zoom;
mod doc;
mod find;
mod input;
mod live_md;
mod localtime;
mod markdown;
mod md_edit;
mod mentions;
mod media;
mod mermaid;
mod prompt_bubble;
mod prompt_link;
mod protocol;
mod protocol_approvals;
mod rpc;
mod scene;
mod scroll;
mod selection;
mod setup;
mod svg_anim;
mod svg_block;
mod teabag;
mod tiles;
mod theme;
mod thumbs;
mod user_md;
mod util;
mod visual;
mod widgets;

mod daemon_supervisor;
mod notify;
mod notify_content;
mod palette;
mod tray;
mod ui_prefs;

use std::path::PathBuf;

use gpui::{
    point, px, size, App, AppContext, Bounds, Global, QuitMode, TitlebarOptions, WindowBounds,
    WindowHandle, WindowOptions,
};

use crate::app::{AppCommand, TeaCodeApp};
use crate::daemon_supervisor::DaemonSupervisor;
use crate::ui_prefs::{UiPrefs, BACKGROUND_FLAG};

/// Desktop-shell state: the one main window, the prefs, and the daemon we may have started.
pub struct Shell {
    pub daemon_url: String,
    pub prefs: UiPrefs,
    prefs_path: Option<PathBuf>,
    /// Started with `--background` (e.g. at sign-in): the tray is the app.
    started_background: bool,
    window: Option<WindowHandle<TeaCodeApp>>,
    /// The main window's native handle (Windows), for notifications' window state and flash.
    pub hwnd: Option<isize>,
    automation_started: bool,
    supervisor: DaemonSupervisor,
}

impl Global for Shell {}

impl Shell {
    /// Whether the main window exists (it may be hidden to the tray).
    pub fn has_window(&self) -> bool {
        self.window.is_some()
    }

    /// The tray is shown only for people who opted in (or started teacode in the background).
    pub fn tray_wanted(&self) -> bool {
        self.started_background || self.prefs.run_in_background || self.prefs.launch_at_startup
    }

    /// True once a daemon this process started has exited on its own.
    pub fn daemon_exited(&mut self) -> bool {
        self.supervisor.exited()
    }
}

/// "0.1.0 (abc123def456)": the package version and, when the build stamped it, the git commit.
pub fn build_label() -> String {
    match option_env!("TEACODE_BUILD_COMMIT").filter(|c| !c.is_empty()) {
        Some(commit) => format!("{} ({commit})", env!("CARGO_PKG_VERSION")),
        None => env!("CARGO_PKG_VERSION").to_string(),
    }
}

fn main() {
    if std::env::args().skip(1).any(|a| a == "--version") {
        println!("teacode-ui {}", build_label());
        return;
    }
    // teacode-setup.exe (this program with the app appended) and `--uninstall`.
    if setup::run_if_requested() {
        return;
    }
    eprintln!("[teacode-ui] {}", build_label());
    frame_stats::milestone("main");
    let daemon_url =
        std::env::var("TEACODE_URL").unwrap_or_else(|_| "ws://127.0.0.1:4789".to_string());
    let started_background = std::env::args().skip(1).any(|a| a == BACKGROUND_FLAG);

    let prefs_path = UiPrefs::default_path();
    let prefs = prefs_path.as_deref().map(UiPrefs::load).unwrap_or_default();
    palette::start(prefs.scheme);
    // Keep the OS autostart entry in step with the pref (and with where this exe lives now),
    // but only for the real install: a scratch TEACODE_HOME or an automation run must never
    // rewrite or delete the user's entry.
    if ui_prefs::startup_entry_blocked().is_none() {
        if let Err(err) = ui_prefs::reconcile_startup(prefs.launch_at_startup) {
            eprintln!("[startup] could not update launch at startup: {err}");
        }
    }
    // Finding or starting the daemon doesn't hold up the window: it connects when the daemon answers.
    let (supervisor_tx, supervisor_rx) = tokio::sync::oneshot::channel();
    let supervised_url = daemon_url.clone();
    std::thread::spawn(move || {
        let supervisor = DaemonSupervisor::ensure(&supervised_url);
        frame_stats::milestone("daemon checked");
        // Quit meanwhile: dropping it stops the daemon it started.
        let _ = supervisor_tx.send(supervisor);
    });
    // Fetches or updates uBlock Origin Lite for browser tabs (at most daily).
    browser_blocking::spawn_update_check();

    gpui::application().with_assets(icons::Assets).run(move |cx| {
        // Closing the last window quits unless the tray keeps teacode alive (see on_window_closed).
        cx.set_quit_mode(QuitMode::Explicit);
        cx.set_global(Shell {
            daemon_url,
            prefs,
            prefs_path,
            started_background,
            window: None,
            hwnd: None,
            automation_started: false,
            supervisor: DaemonSupervisor::none(),
        });
        cx.spawn(async move |cx| {
            let Ok(supervisor) = supervisor_rx.await else { return };
            cx.update(|cx| {
                let issue = supervisor.startup_issue.clone();
                let shell = cx.global_mut::<Shell>();
                shell.supervisor = supervisor;
                if let (Some(issue), Some(window)) = (issue, shell.window) {
                    let _ = window.update(cx, |app, _, cx| app.set_daemon_startup_issue(Some(issue), cx));
                }
            });
        })
        .detach();
        cx.on_window_closed(|cx, closed| {
            let shell = cx.global_mut::<Shell>();
            if shell.window.is_some_and(|w| w.window_id() == closed) {
                shell.window = None;
                shell.hwnd = None;
            }
            if cx.windows().is_empty() && !tray::is_active(cx) {
                cx.quit();
            }
        })
        .detach();
        cx.on_app_quit(|cx| {
            // Quit stops the daemon only if we started it.
            cx.global_mut::<Shell>().supervisor.stop();
            async {}
        })
        .detach();

        theme::sync_reduce_motion(cx);
        cx.spawn(async move |cx| loop {
            cx.background_executor().timer(std::time::Duration::from_secs(3)).await;
            cx.update(|cx| {
                theme::sync_reduce_motion(cx);
                palette::follow_clock(cx);
            });
        })
        .detach();

        notify::start(cx);
        tray::sync(cx);
        // `--background` starts with no window, unless there's no tray to come back from.
        if !started_background || !tray::is_active(cx) {
            show_main_window(cx);
        }
    });
}

/// Brings the main window up: unhides it if it was hidden to the tray, else creates it.
pub fn show_main_window(cx: &mut App) -> Option<WindowHandle<TeaCodeApp>> {
    if let Some(handle) = cx.global::<Shell>().window {
        let shown = handle
            .update(cx, |_, window, _| {
                #[cfg(target_os = "windows")]
                win32_window::show(window);
                window.activate_window();
            })
            .is_ok();
        if shown {
            return Some(handle);
        }
        cx.global_mut::<Shell>().window = None;
    }
    open_main_window(cx)
}

fn open_main_window(cx: &mut App) -> Option<WindowHandle<TeaCodeApp>> {
    let daemon_url = cx.global::<Shell>().daemon_url.clone();
    let bounds = Bounds::centered(None, size(px(1360.0), px(860.0)), cx);
    let window = cx
        .open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                // teacode draws its own title bar (tabs, status, window controls).
                titlebar: Some(TitlebarOptions {
                    title: Some("teacode".into()),
                    appears_transparent: app::CUSTOM_CHROME,
                    traffic_light_position: Some(point(px(14.0), px(13.0))),
                }),
                window_min_size: Some(size(px(720.0), px(480.0))),
                // A window that isn't in front draws at 30 fps at most, except in an automation
                // run: its window never is, and what it measures should be what a user gets.
                inactive_frame_interval: WindowOptions::default()
                    .inactive_frame_interval
                    .filter(|_| std::env::var_os("TEACODE_AUTOMATION").is_none()),
                // Nor may an automation run's window catch what the user is typing elsewhere.
                focus: std::env::var_os("TEACODE_AUTOMATION").is_none(),
                ..Default::default()
            },
            move |window, cx| {
                #[cfg(target_os = "windows")]
                apply_window_icon(window);
                window.on_window_should_close(cx, |window, cx| {
                    if !hide_on_close(cx) {
                        return true;
                    }
                    #[cfg(target_os = "windows")]
                    win32_window::hide(window);
                    #[cfg(not(target_os = "windows"))]
                    let _ = window;
                    false
                });
                cx.new(|cx| TeaCodeApp::new(daemon_url.clone(), cx))
            },
        )
        .map_err(|err| eprintln!("failed to open teacode window: {err}"))
        .ok()?;
    let startup_issue = cx.global::<Shell>().supervisor.startup_issue.clone();
    let _ = window.update(cx, |app, w, cx| {
        app.set_window_handle(w.window_handle());
        if let Some(issue) = startup_issue {
            app.set_daemon_startup_issue(Some(issue), cx);
        }
    });
    #[cfg(target_os = "windows")]
    let hwnd = window.update(cx, |_, w, _| win32_window::hwnd(w).map(|h| h.0 as isize)).ok().flatten();
    #[cfg(not(target_os = "windows"))]
    let hwnd = None;
    frame_stats::milestone("window open");
    let shell = cx.global_mut::<Shell>();
    shell.window = Some(window);
    shell.hwnd = hwnd;
    // This device's chosen icon, before the daemon answers (it confirms or changes it).
    let icon = app_icon::read_saved().unwrap_or_else(app_icon::default_icon);
    app_icon::apply(cx, &icon);
    let shell = cx.global_mut::<Shell>();
    if !std::mem::replace(&mut shell.automation_started, true) {
        automation::spawn_if_requested(window.into(), cx);
    }
    Some(window)
}

/// Closing the window hides it to the tray when "Run in background" is on, or when
/// teacode was started in the background (closing then returns to where it began).
fn hide_on_close(cx: &App) -> bool {
    let shell = cx.global::<Shell>();
    cfg!(target_os = "windows")
        && tray::is_active(cx)
        && (shell.prefs.run_in_background || shell.started_background)
}

/// Shows the window and hands the app a command (the tray's "Devices…", "MCP servers…").
pub fn run_app_command(cx: &mut App, command: AppCommand) {
    if let Some(handle) = show_main_window(cx) {
        let _ = handle.update(cx, |app, _, cx| app.run_command(command, cx));
    }
}

/// Sends an RPC on whichever daemon connection is up: the window's, else the tray's.
pub fn call_daemon(cx: &mut App, tag: &str, method: &str, params: serde_json::Value) {
    if let Some(handle) = cx.global::<Shell>().window {
        let sent = handle.update(cx, |app, _, _| app.client.call(tag, method, params.clone())).is_ok();
        if sent {
            return;
        }
    }
    if !tray::call_daemon(cx, tag, method, params) {
        eprintln!("[notify] no daemon connection for {method}");
    }
}

/// Changes the shell prefs and saves them to `ui.json`.
pub fn update_prefs(cx: &mut App, change: impl FnOnce(&mut UiPrefs)) {
    let shell = cx.global_mut::<Shell>();
    change(&mut shell.prefs);
    if let Some(path) = shell.prefs_path.as_deref() {
        if let Err(err) = shell.prefs.save(path) {
            eprintln!("[prefs] could not save {}: {err}", path.display());
        }
    }
}

/// Hiding to the tray: the HWND is hidden, not destroyed, so the app keeps its state.
#[cfg(target_os = "windows")]
pub(crate) mod win32_window {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow, SW_HIDE, SW_RESTORE, SW_SHOW,
    };

    /// Whether the window is minimized or hidden to the tray, so nothing in it renders.
    pub fn is_down(window: &gpui::Window) -> bool {
        hwnd(window).is_some_and(|h| unsafe { IsIconic(h).as_bool() || !IsWindowVisible(h).as_bool() })
    }

    pub fn hwnd(window: &gpui::Window) -> Option<HWND> {
        let handle = HasWindowHandle::window_handle(window).ok()?;
        let RawWindowHandle::Win32(win32) = handle.as_raw() else {
            return None;
        };
        Some(HWND(win32.hwnd.get() as *mut core::ffi::c_void))
    }

    pub fn hide(window: &gpui::Window) {
        if let Some(hwnd) = hwnd(window) {
            unsafe {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }
    }

    pub fn show(window: &gpui::Window) {
        if let Some(hwnd) = hwnd(window) {
            unsafe {
                let cmd = if IsIconic(hwnd).as_bool() { SW_RESTORE } else { SW_SHOW };
                let _ = ShowWindow(hwnd, cmd);
                let _ = SetForegroundWindow(hwnd);
            }
        }
    }
}

/// Loads icon resource ID 1 (embedded from `assets/icon/teacode.ico` by `build.rs`)
/// and attaches it to the Win32 HWND so the taskbar, Alt-Tab switcher, and title
/// chrome show the custom teacode icon.
#[cfg(target_os = "windows")]
pub(crate) fn apply_window_icon(window: &gpui::Window) {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};

    const IMAGE_ICON: u32 = 1;
    const LR_SHARED: u32 = 0x8000;
    const SM_CXICON: i32 = 11;
    const SM_CYICON: i32 = 12;
    const SM_CXSMICON: i32 = 49;
    const SM_CYSMICON: i32 = 50;
    const WM_SETICON: u32 = 0x0080;
    const ICON_SMALL: usize = 0;
    const ICON_BIG: usize = 1;

    extern "system" {
        fn GetModuleHandleW(module_name: *const u16) -> isize;
        fn GetSystemMetrics(index: i32) -> i32;
        fn LoadImageW(
            hinst: isize,
            name: *const u16,
            img_type: u32,
            cx: i32,
            cy: i32,
            load: u32,
        ) -> isize;
        fn SendMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
    }

    let Ok(handle) = HasWindowHandle::window_handle(window) else {
        return;
    };
    let RawWindowHandle::Win32(win32) = handle.as_raw() else {
        return;
    };
    let hwnd = win32.hwnd.get();

    unsafe {
        let hinst = GetModuleHandleW(std::ptr::null());
        let res_id = 1usize as *const u16; // MAKEINTRESOURCEW(1)
        let big = LoadImageW(
            hinst,
            res_id,
            IMAGE_ICON,
            GetSystemMetrics(SM_CXICON),
            GetSystemMetrics(SM_CYICON),
            LR_SHARED,
        );
        if big != 0 {
            SendMessageW(hwnd, WM_SETICON, ICON_BIG, big);
        }
        let small = LoadImageW(
            hinst,
            res_id,
            IMAGE_ICON,
            GetSystemMetrics(SM_CXSMICON),
            GetSystemMetrics(SM_CYSMICON),
            LR_SHARED,
        );
        if small != 0 {
            SendMessageW(hwnd, WM_SETICON, ICON_SMALL, small);
        }
    }
}
