//! Dev-only UI automation for captures and smoke tests.
//!
//! Set `TEACODE_AUTOMATION=<script>` to replay a script of synthetic input
//! against teacode's *own* window (events go through `Window::dispatch_event`,
//! never the OS input queue) and capture the window with `PrintWindow`, which
//! works even when other windows cover it.
//!
//! Script lines (coordinates are logical window pixels, `#` starts a comment):
//!   wait <ms>
//!   tick <ms>                 (like wait, but nudges the pointer in place every frame so
//!                              animations redraw even when the window is not presentable)
//!   move <x> <y>
//!   click <x> <y> [left|right|middle] [count]
//!   shiftclick <x> <y>       (a left click with Shift held, dispatched in-app)
//!   drag <x1> <y1> <x2> <y2> [left|middle]
//!   press <x> <y> [left|middle]    (button down and held: later `move`s drag)
//!   release <x> <y> [left|middle]  (button up)
//!   scroll <x> <y> <notches>  (mouse wheel; positive = up, one notch = 120)
//!   pan <x> <y> <dy> [steps]  (a touchpad: `dy` px in all, positive = up)
//!   ctrlscroll <x> <y> <notches>  (a wheel notch with Ctrl held, dispatched in-app: zooms diagrams)
//!   type <text...>            (each char dispatched as a keystroke)
//!   key <keystroke>           (gpui syntax, e.g. `enter`, `ctrl-a`, `shift-enter`)
//!   fileenter <x> <y> <path...>  (files dragged in from outside, one path per argument)
//!   fileover <x> <y>          (the file drag moves)
//!   filedrop <x> <y>          (the files are released)
//!   fileleave                 (the file drag leaves the window)
//!   shot <path.png>
//!   burst <n> <ms> <prefix>   (n shots, one every ms, saved as <prefix>-000.png… once all are taken)
//!   clock <HH:MM[:SS]> [greeting…]  (the home view's time of day, and its greeting)
//!   iconshot <path.png>       (the window's own icons, big and small, as WM_GETICON returns them)
//!   tab <tab_id>              (focus a tab: `<session>:chat`, `<session>:sub:<id>`; opens the session)
//!   minimize / restore        (teacode's own window, e.g. to test notifications)
//!   dpi <percent>  (display scaling, as on another screen)
//!   resize <w> <h>            (teacode's own window's content size, logical pixels)
//!   hide                      (teacode's own window, hidden as if closed to the tray)
//!   toast <arguments> [text]  (a notification click, as Windows sends it; text fills the reply box)
//!   sheet devices|mcp|approvals (opens that sheet)
//!   profile <provider>/<model> [x y]  (opens that model's profile card, anchored at x,y)
//!   browser <url> [ephemeral] (opens and focuses a browser tab, as the tab menu does)
//!   waitfor <milestone> [ms]  (until a startup milestone is reached, see frame_stats.rs)
//!   perf <label> / perfend    (measure the frames in between, see frame_stats.rs)
//!   quit

use std::time::Duration;

use gpui::{
    point, px, AnyWindowHandle, AsyncApp, ExternalPaths, FileDropEvent, Keystroke, Modifiers,
    MouseButton, MouseDownEvent, MouseUpEvent, Pixels, PlatformInput, Point, ScrollDelta, ScrollEvent,
};

pub fn spawn_if_requested(window: AnyWindowHandle, cx: &gpui::App) {
    let Ok(path) = std::env::var("TEACODE_AUTOMATION") else {
        return;
    };
    let Ok(script) = std::fs::read_to_string(&path) else {
        eprintln!("[automation] cannot read {path}");
        return;
    };
    cx.spawn(async move |cx| run(window, script, cx).await).detach();
}

async fn run(window: AnyWindowHandle, script: String, cx: &mut AsyncApp) {
    let mut mouse: Point<Pixels> = point(px(0.), px(0.));
    let mut held: Option<MouseButton> = None;
    let lines: Vec<String> = script.lines().map(|s| s.to_string()).collect();
    for (lineno, raw) in lines.iter().enumerate() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let (cmd, rest) = line.split_once(' ').unwrap_or((line, ""));
        let args: Vec<&str> = rest.split_whitespace().collect();
        let num = |i: usize| args.get(i).and_then(|s| s.parse::<f32>().ok()).unwrap_or(0.0);
        match cmd {
            "wait" => sleep(cx, num(0) as u64).await,
            "waitfor" => {
                // `waitfor <milestone words…> [ms]` (needs TEACODE_FRAME_STATS=1).
                let (name, limit) = match rest.rsplit_once(' ').and_then(|(n, l)| Some((n, l.parse::<u64>().ok()?))) {
                    Some((name, limit)) => (name, limit),
                    None => (rest, 30_000),
                };
                let started = std::time::Instant::now();
                while !crate::frame_stats::reached(name.trim()) {
                    if started.elapsed() > Duration::from_millis(limit) {
                        eprintln!("[automation] line {}: `{name}` not reached in {limit} ms", lineno + 1);
                        break;
                    }
                    sleep(cx, 5).await;
                }
            }
            "perf" => crate::frame_stats::begin_section(rest.trim()),
            "perfend" => crate::frame_stats::end_section(),
            "tick" => {
                let wparam = button_flag(held);
                for _ in 0..(num(0) as u64 / 16).max(1) {
                    let _ = window.update(cx, |_, w, _| {
                        w.refresh();
                        capture::post_mouse(w, 0x0200, wparam, mouse)
                    });
                    sleep(cx, 16).await;
                }
            }
            "move" => {
                let to = point(px(num(0)), px(num(1)));
                move_to(window, cx, &mut mouse, to, held, 10).await;
            }
            "press" => {
                let to = point(px(num(0)), px(num(1)));
                let button = button_arg(args.get(2));
                move_to(window, cx, &mut mouse, to, None, 4).await;
                press(window, cx, to, button, 1, true);
                held = Some(button);
            }
            "release" => {
                let to = point(px(num(0)), px(num(1)));
                let button = held.unwrap_or_else(|| button_arg(args.get(2)));
                move_to(window, cx, &mut mouse, to, held, 4).await;
                press(window, cx, to, button, 1, false);
                held = None;
            }
            "click" => {
                let to = point(px(num(0)), px(num(1)));
                let button = button_arg(args.get(2));
                let count = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(1usize);
                move_to(window, cx, &mut mouse, to, None, 4).await;
                for n in 1..=count {
                    press(window, cx, to, button, n, true);
                    sleep(cx, 16).await;
                    press(window, cx, to, button, n, false);
                    sleep(cx, 30).await;
                }
            }
            "shiftclick" => {
                let to = point(px(num(0)), px(num(1)));
                move_to(window, cx, &mut mouse, to, None, 4).await;
                let modifiers = Modifiers { shift: true, ..Default::default() };
                let down = MouseDownEvent { button: MouseButton::Left, position: to, modifiers, click_count: 1, first_mouse: false };
                let _ = window.update(cx, |_, w, cx| w.dispatch_event(PlatformInput::MouseDown(down), cx));
                sleep(cx, 16).await;
                let up = MouseUpEvent { button: MouseButton::Left, position: to, modifiers, click_count: 1 };
                let _ = window.update(cx, |_, w, cx| w.dispatch_event(PlatformInput::MouseUp(up), cx));
                sleep(cx, 30).await;
            }
            "drag" => {
                let from = point(px(num(0)), px(num(1)));
                let to = point(px(num(2)), px(num(3)));
                let button = button_arg(args.get(4));
                move_to(window, cx, &mut mouse, from, None, 4).await;
                press(window, cx, from, button, 1, true);
                move_to(window, cx, &mut mouse, to, Some(button), 14).await;
                press(window, cx, to, button, 1, false);
            }
            "scroll" => {
                let to = point(px(num(0)), px(num(1)));
                move_to(window, cx, &mut mouse, to, None, 3).await;
                let notches = num(2) as i32;
                for _ in 0..notches.unsigned_abs() {
                    let _ = window.update(cx, |_, w, _| capture::post_wheel(w, notches.signum() * 120, to));
                    sleep(cx, 40).await;
                }
            }
            // `pan x y dy [steps]`: a touchpad's scroll, a step a frame.
            "pan" => {
                let to = point(px(num(0)), px(num(1)));
                move_to(window, cx, &mut mouse, to, None, 3).await;
                let steps = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(1u32).max(1);
                for _ in 0..steps {
                    let ev = ScrollEvent {
                        position: to,
                        delta: ScrollDelta::Pixels(point(px(0.0), px(num(2) / steps as f32))),
                        ..Default::default()
                    };
                    let _ = window.update(cx, |_, w, cx| w.dispatch_event(PlatformInput::Scroll(ev), cx));
                    sleep(cx, 8).await;
                }
            }
            "ctrlscroll" => {
                let to = point(px(num(0)), px(num(1)));
                move_to(window, cx, &mut mouse, to, None, 3).await;
                let notches = num(2) as i32;
                for _ in 0..notches.unsigned_abs() {
                    let ev = ScrollEvent {
                        position: to,
                        // One notch is three lines, as Windows reports it.
                        delta: ScrollDelta::Lines(point(0.0, 3.0 * notches.signum() as f32)),
                        modifiers: Modifiers { control: true, ..Default::default() },
                        ..Default::default()
                    };
                    let _ = window.update(cx, |_, w, cx| w.dispatch_event(PlatformInput::Scroll(ev), cx));
                    sleep(cx, 40).await;
                }
            }
            "type" => {
                for ch in rest.chars() {
                    let key = if ch == ' ' { "space".to_string() } else { ch.to_lowercase().to_string() };
                    let ks = Keystroke {
                        modifiers: Modifiers { shift: ch.is_uppercase(), ..Default::default() },
                        key,
                        key_char: Some(ch.to_string()),
                    };
                    let _ = window.update(cx, |_, w, cx| w.dispatch_keystroke(ks, cx));
                    sleep(cx, 12).await;
                }
            }
            "key" => match Keystroke::parse(Box::leak(rest.trim().to_string().into_boxed_str())) {
                Ok(ks) => {
                    let _ = window.update(cx, |_, w, cx| w.dispatch_keystroke(ks, cx));
                }
                Err(e) => eprintln!("[automation] line {}: bad key: {e}", lineno + 1),
            },
            "fileenter" | "fileover" | "filedrop" | "fileleave" => {
                let at = point(px(num(0)), px(num(1)));
                if cmd != "fileleave" {
                    mouse = at;
                }
                let ev = match cmd {
                    "fileenter" => FileDropEvent::Entered {
                        position: at,
                        paths: ExternalPaths(args.iter().skip(2).map(Into::into).collect()),
                    },
                    "fileover" => FileDropEvent::Pending { position: at },
                    "filedrop" => FileDropEvent::Submit { position: at },
                    _ => FileDropEvent::Exited,
                };
                let ended = matches!(ev, FileDropEvent::Submit { .. } | FileDropEvent::Exited);
                let _ = window.update(cx, |_, w, cx| {
                    w.dispatch_event(PlatformInput::FileDrop(ev), cx);
                    if ended {
                        w.dispatch_event(PlatformInput::FileDrop(FileDropEvent::Ended), cx);
                    }
                });
            }
            "shot" => {
                sleep(cx, 120).await;
                let path = rest.trim().to_string();
                let res = window.update(cx, |_, w, _| capture::capture_window(w, &path));
                match res {
                    Ok(Ok(())) => eprintln!("[automation] saved {path}"),
                    Ok(Err(e)) => eprintln!("[automation] capture failed: {e}"),
                    Err(e) => eprintln!("[automation] window gone: {e}"),
                }
            }
            "burst" => {
                let (n, every) = (num(0) as usize, Duration::from_millis(num(1) as u64));
                let prefix = args.get(2).copied().unwrap_or("burst");
                let started = std::time::Instant::now();
                let mut frames = Vec::with_capacity(n);
                for i in 0..n {
                    let due = every * i as u32;
                    if let Some(left) = due.checked_sub(started.elapsed()) {
                        cx.background_executor().timer(left).await;
                    }
                    let at = started.elapsed().as_millis();
                    // Capturing can swallow the frame a running animation has asked for: ask again.
                    let grabbed = window.update(cx, |_, w, _| {
                        let frame = capture::grab_window(w);
                        w.refresh();
                        frame
                    });
                    if let Ok(Ok(frame)) = grabbed {
                        frames.push((at, frame));
                    }
                }
                for (i, (at, frame)) in frames.iter().enumerate() {
                    let path = format!("{prefix}-{i:03}.png");
                    match capture::save(frame, &path) {
                        Ok(()) => eprintln!("[automation] saved {path} at {at} ms"),
                        Err(e) => eprintln!("[automation] capture failed: {e}"),
                    }
                }
            }
            "clock" => {
                let (at, greeting) = rest.trim().split_once(' ').unwrap_or((rest.trim(), ""));
                let set = window.update(cx, |root, _, cx| {
                    root.downcast::<crate::app::TeaCodeApp>()
                        .map(|app| app.update(cx, |app, cx| app.automation_clock(at, greeting.trim(), cx)))
                        .unwrap_or(false)
                });
                cx.update(crate::palette::automation_jump);
                if !matches!(set, Ok(true)) {
                    eprintln!("[automation] line {}: `{at}` is not a time", lineno + 1);
                }
            }
            "iconshot" => {
                let path = rest.trim().to_string();
                match window.update(cx, |_, w, _| capture::capture_window_icon(w, &path)) {
                    Ok(Ok(())) => eprintln!("[automation] saved {path}"),
                    Ok(Err(e)) => eprintln!("[automation] icon capture failed: {e}"),
                    Err(e) => eprintln!("[automation] window gone: {e}"),
                }
            }
            "tab" => {
                let tab_id = rest.trim().to_string();
                let res = window.update(cx, |root, _, cx| {
                    root.downcast::<crate::app::TeaCodeApp>()
                        .map(|app| app.update(cx, |app, cx| app.automation_focus_tab(&tab_id, cx)))
                        .unwrap_or(false)
                });
                if !matches!(res, Ok(true)) {
                    eprintln!("[automation] line {}: no tab `{tab_id}`", lineno + 1);
                }
            }
            "toast" => {
                // `toast <arguments> [reply text…]`: a toast click, as Windows would send it.
                let (args, reply) = rest.trim().split_once(' ').unwrap_or((rest.trim(), ""));
                let inputs = if reply.is_empty() { Vec::new() } else { vec![("reply".to_string(), reply.to_string())] };
                crate::notify::platform::inject_activation(args.to_string(), inputs);
            }
            "minimize" => {
                let _ = window.update(cx, |_, w, _| capture::show_window(w, 6));
            }
            "restore" => {
                let _ = window.update(cx, |_, w, _| capture::show_window(w, 9));
            }
            "resize" => {
                // The window's content size (window_min_size still applies), e.g. to see a narrow composer.
                let _ = window.update(cx, |_, w, _| w.resize(gpui::size(px(num(0)), px(num(1)))));
            }
            "dpi" => {
                // Another display scale, in percent, as moving to a screen that has it does.
                let _ = window.update(cx, |_, w, _| capture::set_dpi(w, num(0)));
            }
            "hide" => {
                // As closing to the tray does: the window is hidden, not minimized.
                let _ = window.update(cx, |_, w, _| capture::show_window(w, 0));
            }
            "browser" => {
                let url = args.first().map(|s| s.to_string());
                let ephemeral = args.get(1) == Some(&"ephemeral");
                let _ = window.update(cx, |root, _, cx| {
                    if let Ok(app) = root.downcast::<crate::app::TeaCodeApp>() {
                        app.update(cx, |app, cx| app.queue_new_browser_tab(url, None, None, ephemeral, true, cx));
                    }
                });
            }
            "profile" => {
                // `profile <provider>/<model> [x y]`: the model's profile card, anchored at x,y.
                let target = args.first().and_then(|s| s.split_once('/')).map(|(p, m)| (p.to_string(), m.to_string()));
                match target {
                    Some((provider, model)) => {
                        let anchor = point(px(if args.len() > 2 { num(1) } else { 40.0 }), px(if args.len() > 2 { num(2) } else { 60.0 }));
                        let _ = window.update(cx, |root, _, cx| {
                            if let Ok(app) = root.downcast::<crate::app::TeaCodeApp>() {
                                app.update(cx, |app, cx| app.automation_open_profile(provider, model, anchor, cx));
                            }
                        });
                    }
                    None => eprintln!("[automation] line {}: profile needs <provider>/<model>", lineno + 1),
                }
            }
            "sheet" => {
                let sheet = match rest.trim() {
                    "devices" => Some(crate::app::Sheet::Devices),
                    "mcp" => Some(crate::app::Sheet::Mcp),
                    "approvals" => Some(crate::app::Sheet::Approvals),
                    "discord" => Some(crate::app::Sheet::Discord),
                    _ => None,
                };
                match sheet {
                    Some(sheet) => {
                        let _ = window.update(cx, |root, _, cx| {
                            if let Ok(app) = root.downcast::<crate::app::TeaCodeApp>() {
                                app.update(cx, |app, cx| app.run_command(crate::app::AppCommand::OpenSheet(sheet), cx));
                            }
                        });
                    }
                    None => eprintln!("[automation] line {}: no sheet `{}`", lineno + 1, rest.trim()),
                }
            }
            "quit" => {
                let _ = cx.update(|cx| cx.quit());
                return;
            }
            other => eprintln!("[automation] line {}: unknown command `{other}`", lineno + 1),
        }
    }
}

fn button_arg(arg: Option<&&str>) -> MouseButton {
    match arg {
        Some(&"right") => MouseButton::Right,
        Some(&"middle") => MouseButton::Middle,
        _ => MouseButton::Left,
    }
}

/// `MK_*` flags for a held button, as WM_MOUSEMOVE carries them.
fn button_flag(held: Option<MouseButton>) -> usize {
    match held {
        Some(MouseButton::Left) => 0x1,
        Some(MouseButton::Right) => 0x2,
        Some(MouseButton::Middle) => 0x10,
        _ => 0,
    }
}

async fn sleep(cx: &mut AsyncApp, ms: u64) {
    cx.background_executor().timer(Duration::from_millis(ms)).await;
}

async fn move_to(
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
    mouse: &mut Point<Pixels>,
    to: Point<Pixels>,
    pressed: Option<MouseButton>,
    steps: usize,
) {
    let from = *mouse;
    for i in 1..=steps {
        let t = i as f32 / steps as f32;
        let p = point(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t);
        let wparam = button_flag(pressed);
        let _ = window.update(cx, |_, w, _| capture::post_mouse(w, 0x0200, wparam, p));
        sleep(cx, 16).await;
    }
    *mouse = to;
}

fn press(
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
    at: Point<Pixels>,
    button: MouseButton,
    _click_count: usize,
    down: bool,
) {
    let (msg, wparam) = match (button, down) {
        (MouseButton::Right, true) => (0x0204, 0x2),
        (MouseButton::Right, false) => (0x0205, 0x0),
        (MouseButton::Middle, true) => (0x0207, 0x10),
        (MouseButton::Middle, false) => (0x0208, 0x0),
        (_, true) => (0x0201, 0x1),
        (_, false) => (0x0202, 0x0),
    };
    let _ = window.update(cx, |_, w, _| capture::post_mouse(w, msg, wparam, at));
}

#[cfg(windows)]
mod capture {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use std::ffi::c_void;

    #[repr(C)]
    struct Rect {
        l: i32,
        t: i32,
        r: i32,
        b: i32,
    }
    #[repr(C)]
    struct BitmapInfoHeader {
        size: u32,
        width: i32,
        height: i32,
        planes: u16,
        bit_count: u16,
        compression: u32,
        size_image: u32,
        x_ppm: i32,
        y_ppm: i32,
        clr_used: u32,
        clr_important: u32,
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetClientRect(h: isize, r: *mut Rect) -> i32;
        fn GetDC(h: isize) -> isize;
        fn ReleaseDC(h: isize, dc: isize) -> i32;
        fn PrintWindow(h: isize, dc: isize, flags: u32) -> i32;
    }
    #[link(name = "gdi32")]
    extern "system" {
        fn CreateCompatibleDC(dc: isize) -> isize;
        fn CreateCompatibleBitmap(dc: isize, w: i32, h: i32) -> isize;
        fn SelectObject(dc: isize, obj: isize) -> isize;
        fn DeleteObject(obj: isize) -> i32;
        fn DeleteDC(dc: isize) -> i32;
        fn GetDIBits(dc: isize, bmp: isize, start: u32, lines: u32, bits: *mut c_void, bi: *mut BitmapInfoHeader, usage: u32) -> i32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn PostMessageW(h: isize, msg: u32, wparam: usize, lparam: isize) -> i32;
        fn ShowWindow(h: isize, cmd: i32) -> i32;
    }

    /// Hides (0), minimises (6) or restores (9) teacode's own window.
    pub fn show_window(window: &gpui::Window, cmd: i32) {
        if let Some(hwnd) = hwnd_of(window) {
            unsafe {
                ShowWindow(hwnd, cmd);
            }
        }
    }

    fn hwnd_of(window: &gpui::Window) -> Option<isize> {
        let handle = HasWindowHandle::window_handle(window).ok()?;
        match handle.as_raw() {
            RawWindowHandle::Win32(h) => Some(h.hwnd.get()),
            _ => None,
        }
    }

    /// Posts a mouse message to teacode's own window queue (never the global input stream).
    pub fn post_mouse(window: &gpui::Window, msg: u32, wparam: usize, at: gpui::Point<gpui::Pixels>) {
        let Some(hwnd) = hwnd_of(window) else { return };
        let scale = window.scale_factor();
        let x = (f32::from(at.x) * scale).round() as i32;
        let y = (f32::from(at.y) * scale).round() as i32;
        let lparam = (((y as u32 & 0xffff) << 16) | (x as u32 & 0xffff)) as isize;
        unsafe {
            PostMessageW(hwnd, msg, wparam, lparam);
        }
    }

    #[repr(C)]
    struct Pt {
        x: i32,
        y: i32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn ClientToScreen(h: isize, p: *mut Pt) -> i32;
    }

    /// Tells teacode's own window that its screen is scaled by `percent` now.
    pub fn set_dpi(window: &gpui::Window, percent: f32) {
        #[repr(C)]
        struct Rect([i32; 4]);
        #[link(name = "user32")]
        extern "system" {
            fn GetWindowRect(hwnd: isize, rect: *mut Rect) -> i32;
            fn SendMessageW(hwnd: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
        }
        let Some(hwnd) = hwnd_of(window) else { return };
        let dpi = (percent * 0.96).round() as usize;
        // It carries a pointer, so it can't be posted; and sent from this thread it would come in
        // the middle of an update.
        std::thread::spawn(move || unsafe {
            let mut rect = Rect([0; 4]);
            GetWindowRect(hwnd, &mut rect);
            SendMessageW(hwnd, 0x02E0, dpi << 16 | dpi, &rect as *const Rect as isize);
        });
    }

    /// Posts a wheel message to teacode's own window. Wheel messages carry
    /// screen coordinates, so the client point is converted first.
    pub fn post_wheel(window: &gpui::Window, delta: i32, at: gpui::Point<gpui::Pixels>) {
        let Some(hwnd) = hwnd_of(window) else { return };
        let scale = window.scale_factor();
        let mut p = Pt { x: (f32::from(at.x) * scale).round() as i32, y: (f32::from(at.y) * scale).round() as i32 };
        unsafe {
            ClientToScreen(hwnd, &mut p);
        }
        let wparam = ((delta as i16 as u16 as usize) << 16) as usize;
        let lparam = (((p.y as u32 & 0xffff) << 16) | (p.x as u32 & 0xffff)) as isize;
        unsafe {
            PostMessageW(hwnd, 0x020A, wparam, lparam);
        }
    }

    #[repr(C)]
    struct IconInfo {
        is_icon: i32,
        hot_x: u32,
        hot_y: u32,
        mask: isize,
        color: isize,
    }
    #[repr(C)]
    struct Bitmap {
        kind: i32,
        width: i32,
        height: i32,
        width_bytes: i32,
        planes: u16,
        bits_pixel: u16,
        bits: *mut c_void,
    }
    #[link(name = "user32")]
    extern "system" {
        fn SendMessageW(h: isize, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn GetIconInfo(icon: isize, info: *mut IconInfo) -> i32;
    }
    #[link(name = "gdi32")]
    extern "system" {
        fn GetObjectW(obj: isize, size: i32, out: *mut c_void) -> i32;
    }

    /// An icon handle's pixels, RGBA.
    unsafe fn icon_pixels(icon: isize) -> Option<(u32, u32, Vec<u8>)> {
        let mut info = IconInfo { is_icon: 0, hot_x: 0, hot_y: 0, mask: 0, color: 0 };
        if icon == 0 || GetIconInfo(icon, &mut info) == 0 || info.color == 0 {
            return None;
        }
        let mut bm = Bitmap { kind: 0, width: 0, height: 0, width_bytes: 0, planes: 0, bits_pixel: 0, bits: std::ptr::null_mut() };
        GetObjectW(info.color, std::mem::size_of::<Bitmap>() as i32, &mut bm as *mut Bitmap as *mut c_void);
        let (w, h) = (bm.width, bm.height);
        let mut bi = BitmapInfoHeader {
            size: std::mem::size_of::<BitmapInfoHeader>() as u32,
            width: w,
            height: -h,
            planes: 1,
            bit_count: 32,
            compression: 0,
            size_image: 0,
            x_ppm: 0,
            y_ppm: 0,
            clr_used: 0,
            clr_important: 0,
        };
        let mut buf = vec![0u8; (w * h * 4).max(0) as usize];
        let dc = GetDC(0);
        GetDIBits(dc, info.color, 0, h as u32, buf.as_mut_ptr() as *mut c_void, &mut bi, 0);
        ReleaseDC(0, dc);
        DeleteObject(info.color);
        DeleteObject(info.mask);
        for px in buf.chunks_exact_mut(4) {
            px.swap(0, 2);
        }
        Some((w as u32, h as u32, buf))
    }

    /// Saves the icons the window shows (WM_GETICON): big, then small, side by side
    /// at their own sizes on a light-grey strip.
    pub fn capture_window_icon(window: &gpui::Window, path: &str) -> Result<(), String> {
        let hwnd = hwnd_of(window).ok_or("not a win32 window")?;
        const WM_GETICON: u32 = 0x007F;
        let icons: Vec<(u32, u32, Vec<u8>)> = [1usize, 0]
            .into_iter()
            .filter_map(|which| unsafe { icon_pixels(SendMessageW(hwnd, WM_GETICON, which, 0)) })
            .collect();
        if icons.is_empty() {
            return Err("the window has no icon".into());
        }
        let width = icons.iter().map(|i| i.0 + 8).sum::<u32>() + 8;
        let height = icons.iter().map(|i| i.1).max().unwrap_or(0) + 16;
        let mut strip = image::RgbaImage::from_pixel(width, height, image::Rgba([228, 228, 231, 255]));
        let mut x = 8;
        for (w, h, px) in icons {
            let icon = image::RgbaImage::from_raw(w, h, px).ok_or("bad icon bitmap")?;
            image::imageops::overlay(&mut strip, &icon, x as i64, 8);
            x += w + 8;
        }
        strip.save(path).map_err(|e| e.to_string())
    }

    const PW_CLIENTONLY: u32 = 0x1;
    const PW_RENDERFULLCONTENT: u32 = 0x2;

    pub fn capture_window(window: &gpui::Window, path: &str) -> Result<(), String> {
        save(&grab_window(window)?, path)
    }

    /// Pixels as the window gave them (BGRA), and their size.
    pub type Grabbed = (u32, u32, Vec<u8>);

    pub fn save((w, h, pixels): &Grabbed, path: &str) -> Result<(), String> {
        let mut rgba = pixels.clone();
        for px in rgba.chunks_exact_mut(4) {
            px.swap(0, 2);
            px[3] = 255;
        }
        image::save_buffer(path, &rgba, *w, *h, image::ColorType::Rgba8).map_err(|e| e.to_string())
    }

    pub fn grab_window(window: &gpui::Window) -> Result<Grabbed, String> {
        let handle = HasWindowHandle::window_handle(window).map_err(|e| e.to_string())?;
        let RawWindowHandle::Win32(h) = handle.as_raw() else {
            return Err("not a win32 window".into());
        };
        let hwnd = h.hwnd.get();
        unsafe {
            let mut rc = Rect { l: 0, t: 0, r: 0, b: 0 };
            GetClientRect(hwnd, &mut rc);
            let (w, hgt) = (rc.r - rc.l, rc.b - rc.t);
            let screen = GetDC(hwnd);
            let mem = CreateCompatibleDC(screen);
            let bmp = CreateCompatibleBitmap(screen, w, hgt);
            let old = SelectObject(mem, bmp);
            let ok = PrintWindow(hwnd, mem, PW_CLIENTONLY | PW_RENDERFULLCONTENT);
            let mut bi = BitmapInfoHeader {
                size: std::mem::size_of::<BitmapInfoHeader>() as u32,
                width: w,
                height: -hgt, // top-down
                planes: 1,
                bit_count: 32,
                compression: 0,
                size_image: 0,
                x_ppm: 0,
                y_ppm: 0,
                clr_used: 0,
                clr_important: 0,
            };
            let mut buf = vec![0u8; (w * hgt * 4) as usize];
            GetDIBits(mem, bmp, 0, hgt as u32, buf.as_mut_ptr() as *mut c_void, &mut bi, 0);
            SelectObject(mem, old);
            DeleteObject(bmp);
            DeleteDC(mem);
            ReleaseDC(hwnd, screen);
            if ok == 0 {
                return Err("PrintWindow failed".into());
            }
            Ok((w as u32, hgt as u32, buf))
        }
    }
}

#[cfg(not(windows))]
mod capture {
    pub fn post_mouse(_: &gpui::Window, _: u32, _: usize, _: gpui::Point<gpui::Pixels>) {}
    pub fn post_wheel(_: &gpui::Window, _: i32, _: gpui::Point<gpui::Pixels>) {}
    pub fn set_dpi(_: &gpui::Window, _: f32) {}
    pub fn show_window(_: &gpui::Window, _: i32) {}
    pub fn capture_window(_: &gpui::Window, _: &str) -> Result<(), String> {
        Err("capture is only implemented on Windows".into())
    }
    pub fn grab_window(_: &gpui::Window) -> Result<(), String> {
        Err("capture is only implemented on Windows".into())
    }
    pub fn save(_: &(), _: &str) -> Result<(), String> {
        Err("capture is only implemented on Windows".into())
    }
    pub fn capture_window_icon(_: &gpui::Window, _: &str) -> Result<(), String> {
        Err("capture is only implemented on Windows".into())
    }
}
