//! Devices -> This device -> App icon: the eleven variants by direction, a
//! Detailed / Simple / Shape switch, and the daemon setting behind them
//! (applied to the window, tray and shortcuts by `crate::app_icon`).

use super::*;
use crate::app_icon;
use crate::protocol::{AppIcon, AppIconForm, DaemonSettingsInfo};

/// Tiles in a group's row (the PWA's grid has the same three columns).
const TILES_PER_ROW: usize = 3;

const FORMS: [(AppIconForm, &str); 3] =
    [(AppIconForm::Detailed, "Detailed"), (AppIconForm::Simple, "Simple"), (AppIconForm::Shape, "Shape")];

impl TeaCodeApp {
    /// New daemon settings: kept for the Devices sheet, and the icon they name shown.
    pub(super) fn adopt_settings(&mut self, settings: DaemonSettingsInfo, cx: &mut Context<Self>) {
        // An older daemon has no icon setting: keep whatever is showing.
        if let Some(icon) = &settings.app_icon {
            app_icon::apply(cx, icon);
        }
        let next_searxng = settings
            .web_search
            .as_ref()
            .and_then(|w| w.searxng_url.clone())
            .unwrap_or_default();
        if self.devices_ui.searxng_url_input.read(cx).value() != next_searxng {
            self.devices_ui.searxng_url_input.update(cx, |i, cx| i.set_value(&next_searxng, cx));
        }
        self.devices_ui.settings = settings;
        cx.notify();
    }

    pub(super) fn set_app_icon(&mut self, icon: AppIcon, cx: &mut Context<Self>) {
        app_icon::apply(cx, &icon);
        self.devices_ui.settings.app_icon = Some(icon.clone());
        if !mesh_demo::is_demo_mesh() {
            self.client.call("settings.set", "settings.set", json!({ "appIcon": icon }));
        }
        cx.notify();
    }

    pub(super) fn render_app_icon_picker(
        &self,
        settings: &DaemonSettingsInfo,
        open: bool,
        id_pfx: &str,
        live: bool,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let current = settings.app_icon.clone().unwrap_or_else(app_icon::default_icon);
        let form = if app_icon::has_form(&current.variant, current.form) { current.form } else { AppIconForm::Detailed };
        let (group_title, variant_title) = app_icon::describe(&current);
        let mut detail = format!("{group_title} · {variant_title}");
        match form {
            AppIconForm::Simple => detail.push_str(" · simple"),
            AppIconForm::Shape => detail.push_str(" · shape"),
            AppIconForm::Detailed => {}
        }
        if app_icon::is_default(&current) {
            detail.push_str(" · default");
        }

        let summary = div()
            .flex()
            .items_center()
            .gap(px(10.0))
            .child(
                img(app_icon::thumbnail(&current))
                    .size(px(scale::CONTROL))
                    .flex_shrink_0()
                    .object_fit(ObjectFit::Contain),
            )
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(2.0))
                    .child(
                        div()
                            .text_size(px(12.5))
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(colors::TEXT_PRIMARY())
                            .child("App icon"),
                    )
                    .child(div().min_w_0().truncate().text_size(px(11.0)).text_color(colors::TEXT_MUTED()).child(detail)),
            )
            .child(
                inline_action(
                    SharedString::from(format!("{id_pfx}-app-icon-toggle")),
                    if open { "Done" } else { "Change" },
                    ActionTone::Secondary,
                )
                .when(live, |d| {
                    d.on_click(cx.listener(|this, _ev, _w, cx| {
                        this.devices_ui.app_icon_open = !this.devices_ui.app_icon_open;
                        this.devices_ui.app_icon_view = None;
                        cx.notify();
                    }))
                }),
            );

        let mut block = div()
            .pt(px(8.0))
            .border_t_1()
            .border_color(colors::BORDER_SUBTLE())
            .flex()
            .flex_col()
            .gap(px(10.0))
            .child(summary);
        if !open {
            return block.into_any_element();
        }

        // The form the grid shows: picking one applies it at once where the
        // current variant has it; a form the variant lacks (Shape on riso or
        // glaze, Simple on oil) only shows the variants that have it to pick
        // from, and greys the rest with what they come in.
        let view = self.devices_ui.app_icon_view.unwrap_or(form);
        let variant = current.variant.clone();
        let forms = segmented_track().children(FORMS.into_iter().map(|(f, label)| {
            let selected = view == f;
            let v = variant.clone();
            segment(SharedString::from(format!("{id_pfx}-app-icon-form-{label}")), selected, live)
                .child(label)
                .when(live && !selected, |d| {
                    d.on_click(cx.listener(move |this, _ev, _w, cx| {
                        this.devices_ui.app_icon_view = Some(f);
                        if app_icon::has_form(&v, f) {
                            this.set_app_icon(AppIcon { variant: v.clone(), form: f }, cx);
                        }
                        cx.notify();
                    }))
                })
        }));
        block = block.child(div().flex().child(forms));

        for group in app_icon::GROUPS {
            let lacks = !group.variants.iter().any(|v| app_icon::has_form(v.id, view));
            let tiles = group.variants.iter().map(|v| {
                let has = app_icon::has_form(v.id, view);
                let icon = AppIcon { variant: v.id.to_string(), form: if has { view } else { AppIconForm::Detailed } };
                let selected = has && v.id == current.variant && view == form;
                let pick = icon.clone();
                div()
                    .id(SharedString::from(format!("{id_pfx}-app-icon-{}", v.id)))
                    .relative()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .items_center()
                    .gap(px(4.0))
                    .pt(px(8.0))
                    .pb(px(6.0))
                    .px(px(4.0))
                    .rounded(px(scale::RADIUS_CARD))
                    .when(has, |d| d.bg(colors::BG_ELEVATED()))
                    .border_1()
                    .border_color(if selected { tint(colors::ACCENT_LEAF(), 0.45) } else { colors::BORDER_SUBTLE() })
                    .when(selected, |d| d.shadow(vec![leaf_glow(0.16, 16.0, 0.0)]))
                    .when(live && has && !selected, |d| {
                        d.cursor_pointer().hover(|s| s.bg(colors::BG_HOVER())).on_click(cx.listener(
                            move |this, _ev, _w, cx| this.set_app_icon(pick.clone(), cx),
                        ))
                    })
                    .child(
                        img(app_icon::thumbnail(&icon))
                            .size(px(48.0))
                            .object_fit(ObjectFit::Contain)
                            .when(!has, |d| d.grayscale(true).opacity(0.3)),
                    )
                    .child(
                        div()
                            .max_w_full()
                            .truncate()
                            .text_size(px(11.0))
                            .text_color(if selected {
                                colors::TEXT_PRIMARY()
                            } else if has {
                                colors::TEXT_SECONDARY()
                            } else {
                                colors::TEXT_MUTED()
                            })
                            .child(v.title),
                    )
                    .when(v.id == app_icon::DEFAULT_VARIANT, |d| {
                        d.child(
                            div()
                                .absolute()
                                .top(px(4.0))
                                .right(px(4.0))
                                .px(px(4.0))
                                .rounded(px(scale::RADIUS_SM))
                                .bg(tint(colors::ACCENT_LEAF(), 0.14))
                                .text_size(px(9.5))
                                .text_color(colors::ACCENT_LEAF())
                                .child("Default"),
                        )
                    })
            });
            // A group the shown form skips says which forms it comes in.
            let comes_in = FORMS
                .iter()
                .filter(|(f, _)| group.variants.iter().any(|v| app_icon::has_form(v.id, *f)))
                .map(|(_, l)| *l)
                .collect::<Vec<_>>()
                .join(" and ");
            block = block.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(5.0))
                    .child(
                        div()
                            .flex()
                            .gap(px(4.0))
                            .text_size(px(11.5))
                            .child(div().text_color(colors::TEXT_SECONDARY()).child(group.title))
                            .when(lacks, |d| d.child(div().text_color(colors::TEXT_MUTED()).child(format!("· {comes_in} only")))),
                    )
                    // A shorter group (oil: two) keeps the tile width of the others.
                    .child(
                        div()
                            .flex()
                            .gap(px(6.0))
                            .children(tiles)
                            .children((group.variants.len()..TILES_PER_ROW).map(|_| div().flex_1().min_w_0())),
                    ),
            );
        }

        block
            .child(
                div()
                    .text_size(px(11.0))
                    .line_height(px(15.0))
                    .text_color(colors::TEXT_MUTED())
                    .child(SHORTCUT_NOTE),
            )
            .into_any_element()
    }
}

/// What changes where (Windows can't restyle a running program's own file).
#[cfg(target_os = "windows")]
const SHORTCUT_NOTE: &str = "Changes the window, taskbar, tray and Start menu icons now. teacode-ui.exe itself keeps the default.";
#[cfg(not(target_os = "windows"))]
const SHORTCUT_NOTE: &str = "Changes the window and tray icons now.";
