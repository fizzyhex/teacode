mod app;
mod automation;
mod browser;
mod highlight;
mod icons;
mod input;
mod markdown;
mod media;
mod prompt_bubble;
mod prompt_link;
mod protocol;
mod rpc;
mod selection;
mod svg_anim;
mod teabag;
mod tiles;
mod theme;
mod util;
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
            move |_window, cx| cx.new(|cx| TeaCodeApp::new(daemon_url.clone(), cx)),
        )
        .expect("failed to open teacode window");
        automation::spawn_if_requested(window.into(), cx);
    });
}
