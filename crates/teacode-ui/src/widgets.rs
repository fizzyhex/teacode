//! Small reusable widgets: tooltips, an overlay scrollbar and eased scrolling.

use std::cell::Cell;
use std::rc::Rc;

use gpui::prelude::FluentBuilder;
use gpui::{
    canvas, fill, point, px, size, Animation, AnimationExt, AnyElement, AnyView, App, AppContext, Bounds, ClickEvent, Context,
    CursorStyle, DispatchPhase, Div, ElementId, HitboxBehavior, Hsla, InteractiveElement,
    Interactivity, IntoElement, ListAlignment, ListState, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent,
    ParentElement, Pixels, Point, Render, ScrollDelta, ScrollEvent, ScrollHandle, SharedString, Stateful,
    StatefulInteractiveElement, StyleRefinement, Styled, Window,
};

use crate::theme::colors;

pub struct Tooltip {
    text: SharedString,
    hint: Option<SharedString>,
}

impl Render for Tooltip {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .mt(px(6.))
            .px(px(8.))
            .py(px(4.))
            .rounded(px(5.))
            .bg(colors::BG_POPOVER())
            .border_1()
            .border_color(colors::BORDER_STRONG())
            .shadow(crate::theme::float_shadow())
            .flex()
            .items_center()
            .gap(px(8.))
            .text_size(px(11.5))
            .text_color(colors::TEXT_PRIMARY())
            .child(self.text.clone())
            .children(self.hint.clone().map(|h| {
                div()
                    .px(px(4.))
                    .rounded(px(3.))
                    .bg(colors::BG_ACTIVE())
                    .text_size(px(10.5))
                    .text_color(colors::TEXT_SECONDARY())
                    .child(h)
            }))
    }
}

/// Builder for `.tooltip(...)`: a label plus an optional shortcut hint.
pub fn tooltip(
    text: impl Into<SharedString>,
    hint: Option<&'static str>,
) -> impl Fn(&mut Window, &mut App) -> AnyView + 'static {
    let text = text.into();
    move |_, cx| {
        let text = text.clone();
        cx.new(|_| Tooltip { text, hint: hint.map(SharedString::from) }).into()
    }
}

thread_local! {
    /// The switch the user flipped last, and when: only that one slides its
    /// knob (a picker opening must not animate every switch in it).
    static LAST_TOGGLED: std::cell::RefCell<Option<(SharedString, std::time::Instant)>> =
        const { std::cell::RefCell::new(None) };
}

const TOGGLE_SLIDE: std::time::Duration = std::time::Duration::from_millis(160);

/// Compact inline toggle switch (28×16 track, 12px knob) used in picker rows.
/// Stops mouse-down and click propagation when interactive so toggling does not
/// activate or close the enclosing row. The knob slides when flipped.
pub fn toggle_switch(
    id: impl Into<SharedString>,
    on: bool,
    live: bool,
    tooltip_text: Option<&'static str>,
    on_toggle: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> StatefulHoverDiv {
    let id: SharedString = id.into();
    let track_bg = if on {
        colors::ACCENT_PURPLE()
    } else {
        colors::BORDER_STRONG()
    };
    let sliding = LAST_TOGGLED.with(|l| {
        l.borrow().as_ref().is_some_and(|(k, at)| *k == id && at.elapsed() < TOGGLE_SLIDE * 3)
    });
    const TRAVEL: f32 = 12.0;
    let knob = div().size(px(12.)).rounded(px(999.)).bg(colors::TEXT_PRIMARY());
    let knob = if sliding {
        knob.with_animation(
            SharedString::from(format!("{id}-slide-{on}")),
            Animation::new(TOGGLE_SLIDE).with_easing(crate::theme::ease_out),
            move |d, t| {
                let x = if on { TRAVEL * t } else { TRAVEL * (1.0 - t) };
                d.ml(px(x))
            },
        )
        .into_any_element()
    } else {
        knob.ml(px(if on { TRAVEL } else { 0.0 })).into_any_element()
    };
    let key = id.clone();
    div()
        .id(id)
        .flex_shrink_0()
        .w(px(28.))
        .h(px(16.))
        .p(px(2.))
        .rounded(px(999.))
        .bg(track_bg)
        .flex()
        .items_center()
        .when(live, |d| {
            d.cursor_pointer()
                .when_some(tooltip_text, |d, tip| d.tooltip(tooltip(tip, None)))
                .on_mouse_down(MouseButton::Left, |_ev, _w, cx| {
                    cx.stop_propagation();
                })
                .on_click(move |ev, window, cx| {
                    cx.stop_propagation();
                    LAST_TOGGLED.with(|l| *l.borrow_mut() = Some((key.clone(), std::time::Instant::now())));
                    on_toggle(ev, window, cx);
                })
        })
        .child(knob)
}

/// Places a drag preview relative to the pointer, independent of the source.
///
/// GPUI draws a drag view at `pointer - grab`, where `grab` is where the
/// pointer sat inside the *source* element when the drag threshold was
/// crossed. A preview smaller than its source (an image card, a pane grip),
/// or a fast first move, would otherwise leave the chip floating far from the
/// cursor. Wrapping the preview in this shifts it so the pointer lands at
/// `anchor` inside the preview instead (anchor may be negative to sit the
/// preview below-right of the pointer, like an OS drag badge).
pub fn drag_anchored(grab: Point<Pixels>, anchor: Point<Pixels>, preview: impl IntoElement) -> impl IntoElement {
    gpui::div()
        .relative()
        .left(grab.x - anchor.x)
        .top(grab.y - anchor.y)
        .child(preview)
}

/// Grab offset of an in-progress thumb drag, shared across frames.
#[derive(Clone, Default)]
pub struct ScrollbarState(Rc<Cell<Option<Pixels>>>);

/// Something a scrollbar and eased wheel scrolling can drive: a plain
/// scroll container's [`ScrollHandle`] or a virtualized list's [`ChatScroll`].
/// Offsets are negative-down, like `ScrollHandle::offset().y`.
pub trait Scrollable: Clone + 'static {
    fn offset(&self) -> Point<Pixels>;
    fn max_offset(&self) -> Point<Pixels>;
    fn set_offset(&self, offset: Point<Pixels>);
    /// The viewport, in window coordinates.
    fn bounds(&self) -> Bounds<Pixels>;
    fn thumb_drag_started(&self) {}
    fn thumb_drag_ended(&self) {}
}

impl Scrollable for ScrollHandle {
    fn offset(&self) -> Point<Pixels> {
        ScrollHandle::offset(self)
    }
    fn max_offset(&self) -> Point<Pixels> {
        ScrollHandle::max_offset(self)
    }
    fn set_offset(&self, offset: Point<Pixels>) {
        ScrollHandle::set_offset(self, offset)
    }
    fn bounds(&self) -> Bounds<Pixels> {
        ScrollHandle::bounds(self)
    }
}

/// Scroll state of a virtualized conversation ([`gpui::list`]), with the
/// pixel-offset API of a [`ScrollHandle`] so scroll code can treat both alike.
///
/// Every row is measured once (and again when it changes or the width does),
/// so offsets, the scrollbar and jumps to a row are exact; only rows near the
/// viewport are rendered on each frame.
#[derive(Clone)]
pub struct ChatScroll(ListState, Rc<Cell<bool>>);

impl Default for ChatScroll {
    fn default() -> Self {
        Self(ListState::new(0, ListAlignment::Top, px(600.)).measure_all(), Rc::default())
    }
}

impl ChatScroll {
    pub fn list(&self) -> &ListState {
        &self.0
    }

    /// Whether `scroll_to_bottom` was asked for since this was last called:
    /// a list that gets its rows afterwards should still start at the end.
    pub fn take_bottom_request(&self) -> bool {
        self.1.take()
    }

    pub fn offset(&self) -> Point<Pixels> {
        let max = self.max_offset().y;
        // Right after `scroll_to_bottom` the list reports the full content
        // height until its next layout settles the anchor: clamp it.
        let y = self.0.scroll_px_offset_for_scrollbar().y;
        point(px(0.), y.max(-max).min(px(0.)))
    }

    pub fn max_offset(&self) -> Point<Pixels> {
        self.0.max_offset_for_scrollbar()
    }

    pub fn set_offset(&self, offset: Point<Pixels>) {
        self.0.set_offset_from_scrollbar(offset);
    }

    pub fn bounds(&self) -> Bounds<Pixels> {
        self.0.viewport_bounds()
    }

    /// Pins the view to the end, even while the last row is still growing.
    pub fn scroll_to_bottom(&self) {
        self.0.scroll_to_end();
        self.1.set(true);
    }
}

impl Scrollable for ChatScroll {
    fn offset(&self) -> Point<Pixels> {
        ChatScroll::offset(self)
    }
    fn max_offset(&self) -> Point<Pixels> {
        ChatScroll::max_offset(self)
    }
    fn set_offset(&self, offset: Point<Pixels>) {
        ChatScroll::set_offset(self, offset)
    }
    fn bounds(&self) -> Bounds<Pixels> {
        ChatScroll::bounds(self)
    }
    fn thumb_drag_started(&self) {
        self.0.scrollbar_drag_started();
    }
    fn thumb_drag_ended(&self) {
        self.0.scrollbar_drag_ended();
    }
}

/// A thin vertical scrollbar overlaid on the right edge of its (relative)
/// parent, tracking `handle`. Drag the thumb or click the track to jump.
pub fn scrollbar<S: Scrollable>(handle: S, state: ScrollbarState) -> impl IntoElement {
    canvas(
        |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
        move |bounds, hitbox, window, _cx| {
            let max = handle.max_offset().y;
            if max <= px(1.) {
                return;
            }
            // Repaint just the view this sits in, so a cached view is redrawn
            // without invalidating every other one (as `window.refresh()` would).
            let view = window.current_view();
            let track_h = bounds.size.height;
            let view_h = handle.bounds().size.height.max(px(1.));
            let thumb_h = (track_h * (view_h / (view_h + max))).max(px(28.)).min(track_h);
            let travel = (track_h - thumb_h).max(px(1.));
            let progress = (-handle.offset().y / max).clamp(0., 1.);
            let thumb = Bounds::new(
                point(bounds.right() - px(8.), bounds.top() + travel * progress),
                size(px(5.), thumb_h),
            );
            let dragging = state.0.get().is_some();
            let hovered = hitbox.is_hovered(window);
            let color: Hsla = if dragging || hovered {
                crate::theme::tint(colors::TEXT_SECONDARY(), 0.55).into()
            } else {
                crate::theme::tint(colors::TEXT_SECONDARY(), 0.22).into()
            };
            window.paint_quad(fill(thumb, color).corner_radii(px(3.)));
            window.set_cursor_style(CursorStyle::Arrow, &hitbox);

            let set_from_y = {
                let handle = handle.clone();
                move |y: Pixels, grab: Pixels| {
                    let p = ((y - grab - bounds.top()) / travel).clamp(0., 1.);
                    let mut off = handle.offset();
                    off.y = -(max * p);
                    handle.set_offset(off);
                }
            };

            window.on_mouse_event({
                let state = state.clone();
                let set = set_from_y.clone();
                let handle = handle.clone();
                move |ev: &MouseDownEvent, phase, window, cx| {
                    if phase != DispatchPhase::Bubble || ev.button != MouseButton::Left || !hitbox.is_hovered(window) {
                        return;
                    }
                    let grab = if thumb.contains(&ev.position) { ev.position.y - thumb.top() } else { thumb_h / 2. };
                    state.0.set(Some(grab));
                    handle.thumb_drag_started();
                    set(ev.position.y, grab);
                    cx.stop_propagation();
                    cx.notify(view);
                }
            });
            window.on_mouse_event({
                let state = state.clone();
                let handle = handle.clone();
                move |ev: &MouseMoveEvent, phase, _window, cx| {
                    if phase != DispatchPhase::Capture {
                        return;
                    }
                    if let Some(grab) = state.0.get() {
                        if ev.pressed_button == Some(MouseButton::Left) {
                            set_from_y(ev.position.y, grab);
                        } else {
                            state.0.set(None);
                            handle.thumb_drag_ended();
                        }
                        cx.notify(view);
                    }
                }
            });
            window.on_mouse_event({
                let state = state.clone();
                move |_: &MouseUpEvent, phase, _window, cx| {
                    if phase == DispatchPhase::Capture && state.0.take().is_some() {
                        handle.thumb_drag_ended();
                        cx.notify(view);
                    }
                }
            });
        },
    )
    .absolute()
    .top_0()
    .right_0()
    .w(px(12.))
    .h_full()
}

/// Shared state for [`smooth_scroll`]: where an eased scroll is heading.
#[derive(Clone, Default)]
pub struct SmoothScroll {
    target: Rc<Cell<Option<Pixels>>>,
    before: Rc<Cell<Option<Pixels>>>,
    last_tick: Rc<Cell<Option<std::time::Instant>>>,
}

impl SmoothScroll {
    /// The offset (negative-down, like `ScrollHandle::offset().y`) an eased
    /// scroll is travelling toward, if one is in flight.
    pub fn target(&self) -> Option<Pixels> {
        self.target.get()
    }

    /// Glide to `y` (a `ScrollHandle` offset) instead of jumping.
    pub fn glide_to(&self, y: Pixels) {
        self.target.set(Some(y));
        self.last_tick.set(None);
    }

    pub fn cancel(&self) {
        self.target.set(None);
    }
}

/// Eases mouse-wheel scrolling of `handle`. Notched wheels report whole lines
/// and would otherwise jump ~60px at a time; this lets the scroll container
/// apply the wheel as usual, then winds the offset back and glides it to the
/// same place over a few frames. Precise (touchpad) deltas pass straight
/// through. Must come *before* the scroll container among its siblings: the
/// glide then advances in prepaint ahead of the container's layout (so each
/// frame shows the step it took), and its bubble listener runs after the
/// container's.
pub fn smooth_scroll<S: Scrollable>(handle: S, state: SmoothScroll) -> impl IntoElement {
    let glide = {
        let handle = handle.clone();
        let state = state.clone();
        move |_bounds: Bounds<Pixels>, window: &mut Window, _cx: &mut App| {
            // Advance an in-flight glide.
            let Some(target) = state.target.get() else { return };
            let now = std::time::Instant::now();
            let dt = state
                .last_tick
                .get()
                .map(|t| (now - t).as_secs_f32().min(0.05))
                .unwrap_or(1.0 / 120.0);
            state.last_tick.set(Some(now));
            let max = handle.max_offset().y;
            let target = target.clamp(-max, px(0.));
            let mut off = handle.offset();
            let k = 1.0 - (-dt * 16.0).exp();
            let next = off.y + (target - off.y) * k;
            if (target - next).abs() < px(0.5) {
                off.y = target;
                state.target.set(None);
                state.last_tick.set(None);
            } else {
                off.y = next;
                window.request_animation_frame();
            }
            handle.set_offset(off);
        }
    };
    canvas(glide, move |bounds, _, window, _cx| {
        let view = window.current_view();
        window.on_mouse_event({
            let handle = handle.clone();
            let state = state.clone();
            move |ev: &ScrollEvent, phase, _window, _cx| {
                if phase == DispatchPhase::Capture && bounds.contains(&ev.position) {
                    state.before.set(Some(handle.offset().y));
                }
            }
        });
        window.on_mouse_event({
            let handle = handle.clone();
            let state = state.clone();
            move |ev: &ScrollEvent, phase, _window, cx| {
                if phase != DispatchPhase::Bubble {
                    return;
                }
                let Some(before) = state.before.take() else { return };
                let after = handle.offset().y;
                if after == before {
                    return;
                }
                if !matches!(ev.delta, ScrollDelta::Lines(_)) {
                    // Touchpads are already smooth; drop any glide so
                    // the two don't fight.
                    state.target.set(None);
                    return;
                }
                let from = state.target.get().unwrap_or(before);
                let max = handle.max_offset().y;
                let target = (from + (after - before)).clamp(-max, px(0.));
                let mut off = handle.offset();
                off.y = before;
                handle.set_offset(off);
                if state.target.get().is_none() {
                    state.last_tick.set(None);
                }
                state.target.set(Some(target));
                cx.notify(view);
            }
        });
    })
    .absolute()
    .size_full()
}

/// Wrapper around GPUI's `Div` / `Stateful<Div>` whose `.hover(...)` composes
/// onto any previously set hover `StyleRefinement` instead of hitting GPUI's
/// `debug_assert!("hover style already set")`.
///
/// The combined hover style is handed to GPUI once, inside [`IntoElement::into_element`].
pub struct Hoverable<E> {
    inner: E,
    hover: Option<StyleRefinement>,
}

pub type HoverDiv = Hoverable<Div>;
pub type StatefulHoverDiv = Hoverable<Stateful<Div>>;

/// Drop-in replacement for `gpui::div()` whose `.hover(...)` composes safely.
#[track_caller]
pub fn div() -> HoverDiv {
    Hoverable {
        inner: gpui::div(),
        hover: None,
    }
}

impl HoverDiv {
    /// Assign an element ID, preserving any accumulated hover style.
    pub fn id(self, id: impl Into<ElementId>) -> StatefulHoverDiv {
        Hoverable {
            inner: self.inner.id(id),
            hover: self.hover,
        }
    }
}

impl<E: InteractiveElement> Hoverable<E> {
    /// Refine the hover style for this element. Safe to call multiple times
    /// (for example, a reusable button helper setting a default hover style
    /// and a caller overriding or extending it).
    pub fn hover(mut self, f: impl FnOnce(StyleRefinement) -> StyleRefinement) -> Self {
        let base = self.hover.take().unwrap_or_default();
        self.hover = Some(f(base));
        self
    }
}

impl<E: Styled> Styled for Hoverable<E> {
    fn style(&mut self) -> &mut StyleRefinement {
        self.inner.style()
    }
}

impl<E: ParentElement> ParentElement for Hoverable<E> {
    fn extend(&mut self, elements: impl IntoIterator<Item = AnyElement>) {
        self.inner.extend(elements);
    }
}

impl<E: InteractiveElement> InteractiveElement for Hoverable<E> {
    fn interactivity(&mut self) -> &mut Interactivity {
        self.inner.interactivity()
    }
}

impl<E: StatefulInteractiveElement> StatefulInteractiveElement for Hoverable<E> {}

impl<E: InteractiveElement + IntoElement> IntoElement for Hoverable<E> {
    type Element = E::Element;

    fn into_element(self) -> Self::Element {
        match self.hover {
            Some(hover) => self.inner.hover(move |_| hover).into_element(),
            None => self.inner.into_element(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui::{rgb, Background};

    #[test]
    fn hoverable_composes_and_overrides_without_panicking() {
        let el = div()
            .id("btn")
            .hover(|s| s.bg(rgb(0x111111)).border_color(rgb(0x222222)))
            .hover(|s| s.bg(rgb(0x333333)).text_color(rgb(0x444444)));

        let hover = el.hover.as_ref().expect("hover style should be set");
        assert_eq!(hover.background, Some(Background::from(rgb(0x333333)).into()));
        assert_eq!(hover.border_color, Some(rgb(0x222222).into()));
        assert_eq!(hover.text.color, Some(rgb(0x444444).into()));

        // Lowering to GPUI's Stateful<Div> calls InteractiveElement::hover once.
        let _stateful = el.into_element();
    }

    #[test]
    fn hoverable_preserves_hover_across_id() {
        let el = div()
            .hover(|s| s.border_color(rgb(0xaaaaaa)))
            .id("with-id")
            .hover(|s| s.bg(rgb(0xbbbbbb)));

        let hover = el.hover.as_ref().expect("hover style should be set");
        assert_eq!(hover.border_color, Some(rgb(0xaaaaaa).into()));
        assert_eq!(hover.background, Some(Background::from(rgb(0xbbbbbb)).into()));

        let _stateful = el.into_element();
    }
}
