//! Small reusable widgets: tooltips and an overlay scrollbar.

use std::cell::Cell;
use std::rc::Rc;

use gpui::{
    canvas, fill, point, px, size, AnyElement, AnyView, App, AppContext, Bounds, Context,
    CursorStyle, DispatchPhase, Div, ElementId, HitboxBehavior, Hsla, InteractiveElement,
    Interactivity, IntoElement, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent,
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

/// A thin vertical scrollbar overlaid on the right edge of its (relative)
/// parent, tracking `handle`. Drag the thumb or click the track to jump.
pub fn scrollbar(handle: ScrollHandle, state: ScrollbarState) -> impl IntoElement {
    canvas(
        |bounds, window, _| window.insert_hitbox(bounds, HitboxBehavior::Normal),
        move |bounds, hitbox, window, _cx| {
            let max = handle.max_offset().y;
            if max <= px(1.) {
                return;
            }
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
                move |ev: &MouseDownEvent, phase, window, cx| {
                    if phase != DispatchPhase::Bubble || ev.button != MouseButton::Left || !hitbox.is_hovered(window) {
                        return;
                    }
                    let grab = if thumb.contains(&ev.position) { ev.position.y - thumb.top() } else { thumb_h / 2. };
                    state.0.set(Some(grab));
                    set(ev.position.y, grab);
                    cx.stop_propagation();
                    window.refresh();
                }
            });
            window.on_mouse_event({
                let state = state.clone();
                move |ev: &MouseMoveEvent, phase, window, _| {
                    if phase != DispatchPhase::Capture {
                        return;
                    }
                    if let Some(grab) = state.0.get() {
                        if ev.pressed_button == Some(MouseButton::Left) {
                            set_from_y(ev.position.y, grab);
                        } else {
                            state.0.set(None);
                        }
                        window.refresh();
                    }
                }
            });
            window.on_mouse_event({
                let state = state.clone();
                move |_: &MouseUpEvent, phase, window, _| {
                    if phase == DispatchPhase::Capture && state.0.take().is_some() {
                        window.refresh();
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
/// through. Must be painted *before* the scroll container, so its bubble
/// listener runs after the container's.
pub fn smooth_scroll(handle: ScrollHandle, state: SmoothScroll) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |bounds, _, window, _cx| {
            // Advance an in-flight glide.
            if let Some(target) = state.target.get() {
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
                move |ev: &ScrollEvent, phase, window, _cx| {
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
                    window.refresh();
                }
            });
        },
    )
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
