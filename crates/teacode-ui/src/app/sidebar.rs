//! The sidebar's width: dragged by its edge, kept in the shell prefs, and never so wide that the
//! conversation is squeezed out of a small window.

use super::*;
use crate::ui_prefs::{SIDEBAR_MAX, SIDEBAR_MIN};
use gpui::{CursorStyle, SpringPlayback};

/// What the conversation keeps, however wide the sidebar was made. A window at its smallest (720)
/// still has room for the sidebar as it comes.
const WORKSPACE_MIN: f32 = 440.0;
/// The handle's reach either side of the edge. Little of it is over the sidebar, whose scrollbar
/// thumbs stop this far from the edge.
const REACH_IN: f32 = 3.0;
const REACH_OUT: f32 = 6.0;

/// The sidebar's edge in flight.
pub(super) struct SidebarDrag;

pub(super) struct SidebarSize {
    /// The width asked for; a small window may show less.
    want: u32,
    /// The width on screen, in a window of the size last seen.
    shown: f32,
    /// It changed on this frame other than by opening or closing: the springs that follow it go
    /// straight there, so the edge stays under the pointer.
    jumped: bool,
    /// Where the pointer took hold, from the edge.
    grab: f32,
    dragging: bool,
}

/// How wide a sidebar of `want` is in a window `window_w` wide.
fn fit(want: u32, window_w: f32) -> f32 {
    let room = (window_w - WORKSPACE_MIN).floor().max(SIDEBAR_MIN as f32);
    (want.clamp(SIDEBAR_MIN, SIDEBAR_MAX) as f32).min(room)
}

/// The width to ask for with the pointer at `x`, having taken hold `grab` from the edge.
fn dragged_to(x: f32, grab: f32, window_w: f32) -> u32 {
    let at = (x - grab).round().clamp(SIDEBAR_MIN as f32, SIDEBAR_MAX as f32);
    fit(at as u32, window_w) as u32
}

impl SidebarSize {
    pub(super) fn new(want: u32) -> Self {
        Self { want, shown: fit(want, f32::MAX), jumped: false, grab: 0.0, dragging: false }
    }

    pub(super) fn width(&self) -> f32 {
        self.shown
    }

    /// Once a frame, before anything is laid out by it.
    pub(super) fn sync(&mut self, window_w: f32) {
        let shown = fit(self.want, window_w);
        self.jumped = shown != self.shown;
        self.shown = shown;
    }

    /// The spring of something as wide as the sidebar.
    pub(super) fn spring(&self, target: Pixels) -> SpringAnimation<Pixels> {
        SpringAnimation::new(SpringConfig::new(300.0, 33.0, 1.0))
            .to(target)
            .playback(if self.jumped { SpringPlayback::Completed } else { SpringPlayback::Running })
    }
}

impl TeaCodeApp {
    /// The strip along the sidebar's edge that resizes it; none while the sidebar is closed.
    pub(super) fn render_sidebar_handle(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.sidebar_collapsed {
            return None;
        }
        let active = self.sidebar_size.dragging;
        let group = SharedString::from("sidebar-edge-g");
        Some(
            div()
                .id("sidebar-edge")
                .group(group.clone())
                .absolute()
                .left(px(self.sidebar_size.width() - REACH_IN))
                .w(px(REACH_IN + REACH_OUT))
                .top_0()
                .bottom_0()
                .cursor_col_resize()
                .child(
                    div()
                        .absolute()
                        .left(px(REACH_IN - 1.5))
                        .w(px(2.0))
                        .top(px(14.0))
                        .bottom(px(14.0))
                        .rounded_full()
                        .bg(tint(colors::ACCENT_LEAF(), if active { 0.8 } else { 0.0 }))
                        .when(active, |l| l.shadow(vec![leaf_glow(0.5, 10.0, 0.0)]))
                        .when(!active, |l| l.group_hover(group, |s| s.bg(tint(colors::ACCENT_LEAF(), 0.55)))),
                )
                .when(!active, |h| h.tooltip(tooltip("Drag to resize · double-click to reset", None)))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(|this, ev: &MouseDownEvent, _w, _cx| {
                        this.sidebar_size.grab = f32::from(ev.position.x) - this.sidebar_size.width();
                    }),
                )
                .on_drag(SidebarDrag, |_, _, _, cx: &mut App| cx.new(|_| workspace::NoPreview))
                .on_click(cx.listener(|this, ev: &ClickEvent, _w, cx| {
                    if ev.click_count() >= 2 {
                        this.sidebar_size.want = SIDEBAR_W;
                        this.save_sidebar_width(cx);
                        cx.notify();
                    }
                }))
                .into_any_element(),
        )
    }

    pub(super) fn on_sidebar_drag_move(&mut self, ev: &DragMoveEvent<SidebarDrag>, window: &mut Window, cx: &mut Context<Self>) {
        let window_w = f32::from(window.viewport_size().width);
        let want = dragged_to(f32::from(ev.event.position.x), self.sidebar_size.grab, window_w);
        if !self.sidebar_size.dragging {
            // Past the widest or narrowest the pointer leaves the edge behind.
            cx.set_active_drag_cursor_style(CursorStyle::ResizeColumn, window);
        }
        // The pointer moves more often than the edge does.
        if want != self.sidebar_size.want || !self.sidebar_size.dragging {
            self.sidebar_size.want = want;
            self.sidebar_size.dragging = true;
            cx.notify();
        }
    }

    /// The edge was let go, wherever that was.
    pub(super) fn end_sidebar_drag(&mut self, cx: &mut Context<Self>) {
        if std::mem::take(&mut self.sidebar_size.dragging) {
            self.save_sidebar_width(cx);
        }
    }

    fn save_sidebar_width(&self, cx: &mut Context<Self>) {
        let want = self.sidebar_size.want;
        // Not in the middle of drawing: writing the prefs tells whoever watches them.
        cx.defer(move |cx| {
            if cx.global::<crate::Shell>().prefs.sidebar_width != want {
                crate::update_prefs(cx, |p| p.sidebar_width = want);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_conversation_keeps_its_room() {
        assert_eq!(fit(SIDEBAR_W, 1360.0), 260.0);
        assert_eq!(fit(SIDEBAR_MAX, 1360.0), 480.0);
        // Wide sidebar, smaller window: it gives way, and comes back with the window.
        assert_eq!(fit(SIDEBAR_MAX, 800.0), 360.0);
        // The smallest window still shows the default.
        assert_eq!(fit(SIDEBAR_W, 720.0), 260.0);
        // Never narrower than the least, whatever the window or the value.
        assert_eq!(fit(SIDEBAR_W, 300.0), SIDEBAR_MIN as f32);
        assert_eq!(fit(0, 1360.0), SIDEBAR_MIN as f32);
        assert_eq!(fit(u32::MAX, 1360.0), SIDEBAR_MAX as f32);
    }

    #[test]
    fn the_edge_stays_under_the_pointer() {
        assert_eq!(dragged_to(322.0, 2.0, 1360.0), 320);
        assert_eq!(dragged_to(318.4, -1.6, 1360.0), 320);
        assert_eq!(dragged_to(-40.0, 0.0, 1360.0), SIDEBAR_MIN);
        assert_eq!(dragged_to(1300.0, 0.0, 1360.0), SIDEBAR_MAX);
        // Not wider than this window shows, or letting go would jump in a bigger one.
        assert_eq!(dragged_to(700.0, 0.0, 800.0), 360);
    }

    #[test]
    fn only_a_changed_width_skips_the_spring() {
        let mut s = SidebarSize::new(300);
        s.sync(1360.0);
        assert!(!s.jumped);
        s.want = 340;
        s.sync(1360.0);
        assert!(s.jumped && s.width() == 340.0);
        s.sync(1360.0);
        assert!(!s.jumped);
        s.sync(720.0);
        assert!(s.jumped && s.width() == 280.0);
    }
}
