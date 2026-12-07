mod app;
mod automation;
mod browser;
mod frame_stats;
mod highlight;
mod icons;
mod doc;
mod input;
mod live_md;
mod markdown;
mod md_edit;
mod media;
mod prompt_bubble;
mod prompt_link;
mod protocol;
mod rpc;
mod scroll;
mod selection;
mod svg_anim;
mod teabag;
mod tiles;
mod theme;
mod util;
mod visual;
mod widgets;

use gpui::{point, px, size, AppContext, Bounds, TitlebarOptions, WindowBounds, WindowOptions};

use crate::app::TeaCodeApp;

fn main() {
    let daemon_url =
        std::env::var("TEACODE_URL").unwrap_or_else(|_| "ws://127.0.0.1:4789".to_string());

    gpui::application().with_assets(icons::Assets).run(move |cx| {
        let bounds = Bounds::centered(None, size(px(1360.0), px(860.0)), cx);
        let window = cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                // teacode draws its own title bar (tabs, status, window controls).
                titlebar: Some(TitlebarOptions {
                    title: Some("teacode".into()),
                    appears_transparent: app::CUSTOM_CHROME,
                    traffic_light_position: Some(point(px(14.0), px(13.0))),
                }),
                window_min_size: Some(size(px(720.0), px(480.0))),
                ..Default::default()
            },
            move |window, cx| {
                #[cfg(target_os = "windows")]
                apply_window_icon(window);
                cx.new(|cx| TeaCodeApp::new(daemon_url.clone(), cx))
            },
        )
        .expect("failed to open teacode window");
        theme::sync_reduce_motion(cx);
        cx.spawn(async move |cx| loop {
            cx.background_executor().timer(std::time::Duration::from_secs(3)).await;
            cx.update(theme::sync_reduce_motion);
        })
        .detach();
        automation::spawn_if_requested(window.into(), cx);
    });
}

/// Loads icon resource ID 1 (embedded from `assets/icon/teacode.ico` by `build.rs`)
/// and attaches it to the Win32 HWND so the taskbar, Alt-Tab switcher, and title
/// chrome show the custom teacode icon.
#[cfg(target_os = "windows")]
fn apply_window_icon(window: &gpui::Window) {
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
