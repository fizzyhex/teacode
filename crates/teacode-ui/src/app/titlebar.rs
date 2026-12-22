//! The custom title bar: brand + sidebar toggle, the tab strip, live status,
//! the layout button and the window controls, all on one 40 px row.
//!
//! Empty stretches are `WindowControlArea::Drag` leaves (never parents of
//! buttons: the platform hit test takes the first control area under the
//! pointer, so a draggable parent would swallow its children's clicks).
//! On Windows the min/max/close buttons report their areas to the OS, which
//! gives native behaviour for free, including Snap Layouts on hover of max.

use super::*;
use gpui::WindowControlArea;

pub(super) const TITLE_BAR_H: f32 = 40.0;
/// Width of the brand block while the sidebar is collapsed.
const BRAND_COLLAPSED_W: f32 = 132.0;

/// Whether this platform draws our own chrome instead of the OS title bar.
pub(crate) const CUSTOM_CHROME: bool = cfg!(any(target_os = "windows", target_os = "macos"));
/// Room for the macOS traffic lights, which the OS keeps drawing.
const TRAFFIC_LIGHTS_W: f32 = if cfg!(target_os = "macos") { 74.0 } else { 0.0 };
/// Whether we draw min/max/close ourselves.
const OWN_CONTROLS: bool = cfg!(target_os = "windows");

/// A stretch of title bar that moves the window (and double-click maximises).
pub(super) fn drag_region(id: &'static str) -> StatefulHoverDiv {
    div().id(id).h_full().when(CUSTOM_CHROME, |d| d.window_control_area(WindowControlArea::Drag))
}

impl TeaCodeApp {
    /// Brand, connection light and sidebar toggle. Its width follows the
    /// sidebar, so the sidebar reads as one column running up into the bar.
    pub(super) fn render_brand(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let target = px(if self.sidebar_collapsed { BRAND_COLLAPSED_W + TRAFFIC_LIGHTS_W } else { SIDEBAR_W });
        let open = !self.sidebar_collapsed;
        div()
            .id("brand-shell")
            .relative()
            .h_full()
            .flex_shrink_0()
            .overflow_hidden()
            .bg(colors::BG_SURFACE())
            .border_r_1()
            .border_color(colors::BORDER_SUBTLE())
            .with_spring(
                "brand-spring",
                SpringAnimation::new(SpringConfig::new(300.0, 33.0, 1.0)).to(target),
                |d, w: Pixels| d.w(w),
            )
            .child(
                div()
                    .size_full()
                    .flex()
                    .items_center()
                    .pl(px(TRAFFIC_LIGHTS_W))
                    .child(
                        drag_region("brand-drag")
                            .flex_1()
                            .min_w_0()
                            .pl(px(14.0))
                            .flex()
                            .items_center()
                            .gap(px(8.0))
                            .tooltip(tooltip(
                                if let Some(hint) = &self.auth_error {
                                    format!("Can't sign in to the daemon — {hint}")
                                } else if self.connected {
                                    "Connected to daemon".to_string()
                                } else {
                                    "Daemon unreachable — retrying".to_string()
                                },
                                None,
                            ))
                            .on_mouse_down(
                                MouseButton::Right,
                                cx.listener(|this, ev: &MouseDownEvent, _w, cx| {
                                    if this.is_owner() {
                                        let entries = vec![icon_item(
                                            Icon::Laptop,
                                            "Devices…",
                                            None,
                                            MenuAction::OpenDevices,
                                        )];
                                        this.open_menu(ev.position, entries, None, cx);
                                        cx.stop_propagation();
                                    }
                                }),
                            )
                            .child(
                                div()
                                    .relative()
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .flex_shrink_0()
                                    .when(self.connected, |d| {
                                        d.child(
                                            div()
                                                .absolute()
                                                .size(px(8.0))
                                                .rounded_full()
                                                .shadow(vec![leaf_glow(0.45, 10.0, 0.5)]),
                                        )
                                    })
                                    .child(icon(
                                        Icon::TeacupFill,
                                        scale::ICON_LG,
                                        if self.connected { colors::ACCENT_LEAF() } else { colors::ACCENT_RED() },
                                    )),
                            )
                            .child(
                                div()
                                    .text_size(px(14.0))
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(colors::TEXT_PRIMARY())
                                    .child("teacode"),
                            ),
                    )
                    .child(
                        div()
                            .id("sidebar-toggle")
                            .mr(px(8.0))
                            .size(px(scale::CONTROL))
                            .flex_shrink_0()
                            .rounded(px(6.0))
                            .flex()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .hover(|s| s.bg(colors::BG_HOVER()))
                            .tooltip(tooltip(if open { "Hide sidebar" } else { "Show sidebar" }, Some("Ctrl+Shift+B")))
                            .on_click(cx.listener(|this, _ev, _w, cx| {
                                this.sidebar_collapsed = !this.sidebar_collapsed;
                                cx.notify();
                            }))
                            .child(icon(
                                Icon::SidebarSimple,
                                scale::ICON_LG,
                                if open { colors::TEXT_SECONDARY() } else { colors::TEXT_MUTED() },
                            )),
                    ),
            )
    }

    /// Remote button (owner only): opens the Remote sheet for Tailscale serve/share.
    pub(super) fn render_remote_button(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.is_owner() {
            return None;
        }
        let serving = self.remote_ui.status.serve.active;
        let sharing = self.remote_ui.status.share.active;
        let live = serving || sharing;
        let active = self.remote_ui.open;
        let tip = match (serving, sharing) {
            (true, true) => "Remote — serving and sharing",
            (true, false) => "Remote — serving on tailnet",
            (false, true) => "Remote — sharing session",
            (false, false) => "Remote",
        };
        Some(
            div()
                .id("remote-btn")
                .relative()
                .h(px(scale::CONTROL))
                .w(px(scale::CONTROL))
                .flex_shrink_0()
                .rounded(px(6.0))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .when(active, |d| d.bg(colors::BG_ACTIVE()))
                .hover(|s| s.bg(colors::BG_HOVER()))
                .when(!active, |d| d.tooltip(tooltip(tip, None)))
                .on_click(cx.listener(|this, _ev, _w, cx| {
                    if this.remote_ui.open {
                        this.close_remote_sheet(cx);
                    } else {
                        let focus = if !this.remote_ui.status.serve.active
                            && this.remote_ui.status.share.active
                        {
                            RemoteFocus::Share
                        } else {
                            RemoteFocus::Serve
                        };
                        this.open_remote_sheet(focus, cx);
                    }
                }))
                .child(if live {
                    broadcast_live_icon(
                        "remote-live-waves",
                        scale::ICON_LG,
                        colors::ACCENT_GREEN(),
                    )
                } else {
                    icon(
                        Icon::Broadcast,
                        scale::ICON_LG,
                        if active {
                            colors::TEXT_PRIMARY()
                        } else {
                            colors::TEXT_SECONDARY()
                        },
                    )
                    .into_any_element()
                })
                .into_any_element(),
        )
    }

    /// Devices button (owner only): opens the Devices pairing & management sheet.
    pub(super) fn render_devices_button(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.is_owner() {
            return None;
        }
        let online = self.online_device_count();
        let active = self.devices_ui.open;
        let tip = if online == 1 {
            "Devices — 1 online".to_string()
        } else if online > 1 {
            format!("Devices — {online} online")
        } else {
            "Devices".to_string()
        };
        Some(
            div()
                .id("devices-btn")
                .relative()
                .h(px(scale::CONTROL))
                .w(px(scale::CONTROL))
                .flex_shrink_0()
                .rounded(px(6.0))
                .flex()
                .items_center()
                .justify_center()
                .cursor_pointer()
                .when(active, |d| d.bg(colors::BG_ACTIVE()))
                .hover(|s| s.bg(colors::BG_HOVER()))
                .when(!active, |d| d.tooltip(tooltip(tip, None)))
                .on_click(cx.listener(|this, _ev, _w, cx| {
                    if this.devices_ui.open {
                        this.close_devices_sheet(cx);
                    } else {
                        this.open_devices_sheet(cx);
                    }
                }))
                .child(icon(
                    Icon::Laptop,
                    scale::ICON_LG,
                    if online > 0 {
                        colors::ACCENT_GREEN()
                    } else if active {
                        colors::TEXT_PRIMARY()
                    } else {
                        colors::TEXT_SECONDARY()
                    },
                ))
                .into_any_element(),
        )
    }

    /// The layout button: a live miniature of the panes, so the current tiling
    /// is always visible at a glance. Click for layout actions.
    pub(super) fn render_layout_button(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let split = self.current_tiling().is_some_and(|t| t.layout.is_split());
        let layout_open = self
            .context_menu
            .as_ref()
            .is_some_and(|m| m.owner == Some(MenuOwner::Layout));
        div()
            .id("layout-btn")
            .h(px(scale::CONTROL))
            .px(px(7.0))
            .flex_shrink_0()
            .rounded(px(6.0))
            .flex()
            .items_center()
            .gap(px(6.0))
            .cursor_pointer()
            .when(split, |d| d.bg(tint(colors::ACCENT_LEAF(), 0.06)))
            .hover(|s| s.bg(colors::BG_HOVER()))
            .when(!layout_open, |d| {
                d.tooltip(tooltip(
                    if split { "Layout — drag tabs to rearrange" } else { "Layout — drag a tab into the window to split" },
                    Some("Ctrl+\\"),
                ))
            })
            .on_click(cx.listener(|this, ev: &ClickEvent, _w, cx| {
                let split = this.current_tiling().is_some_and(|t| t.layout.is_split());
                let entries = vec![
                    icon_item(Icon::Plus, "Tile next tab beside", Some("Ctrl+\\"), MenuAction::TileNext),
                    disabled_if(item("Even out panes", None, MenuAction::EqualizeTiles), !split),
                    MenuEntry::Separator,
                    disabled_if(item("Focus pane left", Some("Ctrl+Alt+←"), MenuAction::FocusPane(-1, 0)), !split),
                    disabled_if(item("Focus pane right", Some("Ctrl+Alt+→"), MenuAction::FocusPane(1, 0)), !split),
                    MenuEntry::Separator,
                    disabled_if(
                        MenuEntry::Item {
                            icon: Some(Icon::X),
                            label: "Back to one pane".into(),
                            hint: Some("Ctrl+Shift+\\"),
                            action: MenuAction::ResetTiles,
                            disabled: false,
                            danger: false,
                            checked: false,
                        },
                        !split,
                    ),
                ];
                let p = ev.position();
                this.open_menu_for(MenuOwner::Layout, point(p.x - px(150.0), px(TITLE_BAR_H + 2.0)), entries, cx);
            }))
            .child(self.layout_minimap(18.0, 13.0))
    }

    /// Minimise / maximise-restore / close, drawn as crisp 10 px glyphs.
    pub(super) fn render_window_controls(&self, window: &Window) -> Option<AnyElement> {
        if !OWN_CONTROLS {
            return None;
        }
        let maximized = window.is_maximized();
        let c = colors::TEXT_SECONDARY();
        // Minimise: a single bar.
        let min_g = div().w(px(10.0)).h(px(1.0)).bg(c).into_any_element();
        // Maximise, or restore as two stacked windows.
        let max_g = if maximized {
                    div()
                        .relative()
                        .size(px(10.0))
                        .child(div().absolute().left(px(2.0)).top(px(0.0)).size(px(8.0)).border_1().border_color(c).rounded(px(1.0)))
                        .child(
                            div()
                                .absolute()
                                .left(px(0.0))
                                .top(px(2.0))
                                .size(px(8.0))
                                .border_1()
                                .border_color(c)
                                .rounded(px(1.0))
                                .bg(colors::BG_SURFACE()),
                        )
                        .into_any_element()
        } else {
            div().size(px(10.0)).border_1().border_color(c).rounded(px(1.0)).into_any_element()
        };
        let button = |id: &'static str, area: WindowControlArea, g: AnyElement| {
            div()
                .id(id)
                .h_full()
                .w(px(46.0))
                .flex()
                .items_center()
                .justify_center()
                .window_control_area(area)
                .hover(|s| s.bg(colors::BG_HOVER()))
                .child(g)
        };
        let close_group = SharedString::from("win-close-g");
        Some(
            div()
                .h_full()
                .flex()
                .flex_shrink_0()
                .child(button("win-min", WindowControlArea::Min, min_g))
                .child(button("win-max", WindowControlArea::Max, max_g))
                .child(
                    div()
                        .id("win-close")
                        .group(close_group.clone())
                        .h_full()
                        .w(px(46.0))
                        .relative()
                        .flex()
                        .items_center()
                        .justify_center()
                        .window_control_area(WindowControlArea::Close)
                        .hover(|s| s.bg(rgb_hsla(0xc42b1c)))
                        // Two stacked glyphs so the X can turn white on the red hover.
                        .child(div().group_hover(close_group.clone(), |s| s.opacity(0.0)).child(icon(Icon::X, 13.0, colors::TEXT_SECONDARY())))
                        .child(
                            div()
                                .absolute()
                                .size_full()
                                .flex()
                                .items_center()
                                .justify_center()
                                .opacity(0.0)
                                .group_hover(close_group, |s| s.opacity(1.0))
                                .child(icon(Icon::X, 13.0, gpui::rgb(0xffffff))),
                        ),
                )
                .into_any_element(),
        )
    }

    /// A thin leaf line under the strip while a tiled tab hovers it, saying
    /// "let go here and the pane folds back into a tab".
    pub(super) fn strip_fold_glow(&self) -> Option<AnyElement> {
        (self.drop_hint == Some(DropHint::Unsplit)).then(|| {
            div()
                .absolute()
                .left_0()
                .right_0()
                .bottom_0()
                .h(px(2.0))
                .bg(tint(colors::ACCENT_LEAF(), 0.85))
                .shadow(vec![leaf_glow(0.5, 12.0, 0.0)])
                .into_any_element()
        })
    }
}

