//! Devices -> This device -> Colours: the two schemes (crate::palette), each shown as a small
//! teacode in its colours for this hour. Kept for this device, in `ui.json`.

use super::*;
use crate::palette::{self, Ink, Look, Scheme};

/// A line of "text" in a preview.
fn line(width: f32, color: Rgba) -> crate::widgets::HoverDiv {
    div().flex_shrink_0().w(relative_px(width)).h(px(3.0)).rounded_full().bg(color)
}

/// The app in miniature: a sidebar with a chosen session, and a reply.
fn preview(look: &Look) -> impl IntoElement {
    let c = |ink| look.ink(ink);
    let edge = tint(c(Ink::Primary), 0.1);
    let session = |chosen: bool| {
        div()
            .relative()
            .w_full()
            .h(px(12.0))
            .px(px(5.0))
            .flex()
            .items_center()
            .rounded(px(2.0))
            .when(chosen, |d| {
                d.bg(c(Ink::Active))
                    .child(div().absolute().left_0().top(px(2.0)).bottom(px(2.0)).w(px(1.5)).rounded_full().bg(c(Ink::Light)))
            })
            .child(line(if chosen { 0.8 } else { 0.62 }, if chosen { c(Ink::Primary) } else { c(Ink::Muted) }))
    };
    div()
        .w_full()
        .h(px(62.0))
        .rounded(px(scale::RADIUS_SM))
        .overflow_hidden()
        .border_1()
        .border_color(edge)
        .bg(c(Ink::Elevated))
        .flex()
        .child(
            div()
                .w(relative_px(0.32))
                .h_full()
                .flex_shrink_0()
                .bg(c(Ink::Surface))
                .border_r_1()
                .border_color(edge)
                .p(px(4.0))
                .flex()
                .flex_col()
                .gap(px(3.0))
                .children([false, true, false].map(session)),
        )
        .child(
            div().flex_1().min_w_0().h_full().p(px(7.0)).flex().flex_col().justify_center().child(
                div()
                    .w_full()
                    .px(px(8.0))
                    .py(px(8.0))
                    .rounded(px(scale::RADIUS_SM))
                    .bg(c(Ink::Active))
                    .border_1()
                    .border_color(edge)
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .child(line(0.5, c(Ink::Primary)))
                    .child(line(0.88, c(Ink::Secondary)))
                    .child(line(0.3, c(Ink::Light))),
            ),
        )
}

impl TeaCodeApp {
    pub(super) fn render_scheme_picker(&self, id_pfx: &str, live: bool, cx: &mut Context<Self>) -> AnyElement {
        let current = palette::scheme();
        let tiles = Scheme::ALL.map(|scheme| {
            let selected = scheme == current;
            div()
                .id(SharedString::from(format!("{id_pfx}-scheme-{}", scheme.name())))
                .flex_1()
                .min_w_0()
                .p(px(6.0))
                .flex()
                .flex_col()
                .items_center()
                .gap(px(5.0))
                .rounded(px(scale::RADIUS_CARD))
                .bg(colors::BG_ELEVATED())
                .border_1()
                .border_color(if selected { tint(colors::ACCENT_LEAF(), 0.45) } else { colors::BORDER_SUBTLE() })
                .when(selected, |d| d.shadow(vec![leaf_glow(0.16, 16.0, 0.0)]))
                .when(live && !selected, |d| {
                    d.cursor_pointer().hover(|s| s.bg(colors::BG_HOVER())).on_click(cx.listener(move |_, _ev, _w, cx| {
                        palette::choose(scheme, cx);
                        crate::update_prefs(cx, |p| p.scheme = scheme);
                        cx.notify();
                    }))
                })
                .child(preview(&Look::now(scheme)))
                .child(
                    div()
                        .text_size(px(11.0))
                        .text_color(if selected { colors::TEXT_PRIMARY() } else { colors::TEXT_SECONDARY() })
                        .child(scheme.name()),
                )
        });
        div()
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(
                        div()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(colors::TEXT_PRIMARY())
                            .child("Colours"),
                    )
                    .child(
                        div()
                            .text_size(px(11.0))
                            .text_color(colors::TEXT_MUTED())
                            .child("The highlight follows the time of day. Adaptive tints everything else too."),
                    ),
            )
            .child(div().flex().gap(px(6.0)).children(tiles))
            .into_any_element()
    }
}
