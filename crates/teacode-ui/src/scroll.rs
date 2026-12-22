//! Windows-style scrolling shared by every scroll container in the app.
//!
//! One [`ScrollCtl`] per scroll container holds an in-flight eased scroll and
//! the middle-button autoscroll state. A [`hook`] element placed inside the
//! container (or as a later sibling of a virtualized [`gpui::list`]) wires the
//! controller to the container's [`ScrollTarget`]:
//!
//! * **Wheel.** A notch (`ScrollDelta::Lines`, which GPUI already scales by
//!   `SPI_GETWHEELSCROLLLINES`) moves [`LINE_PX`] per line and glides there
//!   with an ease-out over [`WHEEL_ANIM`]; notches that arrive mid-glide add to
//!   where the glide is heading. Sub-notch line deltas (high-resolution wheels)
//!   move at once, and pixel deltas (precision touchpads, touch) are left to
//!   GPUI untouched, unless GPUI doesn't scroll the target itself
//!   ([`ScrollHook::with_pixels`]). The innermost hovered container that can still move in
//!   the wheel's direction takes the event; the containers around it don't.
//! * **Middle button.** A middle click (press and release in place) starts
//!   autoscroll with an origin marker at the click; the pointer's distance
//!   from it sets the speed ([`autoscroll_speed`]). Any click or Esc ends it.
//!   Pressing and dragging autoscrolls while held and stops on release.
//!   Elements that give the middle button a meaning of their own (tabs close
//!   on it) stop propagation and keep it.
//! * **Keys.** [`handle_key`] scrolls the hovered container, or the focused
//!   conversation, by a page, a line or to an end, with the wheel's easing.
//!
//! Text inputs keep their own keys: Home/End always move the caret, and
//! PgUp/PgDn page the caret only in a multi-line input whose text overflows
//! it. Otherwise PgUp/PgDn bubble up and scroll the conversation, and so do
//! Ctrl+Home/Ctrl+End from an empty input.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::rc::{Rc, Weak};
use std::time::{Duration, Instant};

use gpui::{
    canvas, fill, point, px, size, AnyElement, App, Bounds, CursorStyle, DispatchPhase, Element, ElementId, EntityId,
    GlobalElementId, Hitbox, HitboxBehavior, InspectorElementId, IntoElement, KeyDownEvent, LayoutId, MouseButton,
    MouseDownEvent, MouseMoveEvent, MouseUpEvent, ParentElement, PathBuilder, Pixels, Point, Position, ScrollDelta,
    ScrollEvent, ScrollHandle, SharedString, StatefulInteractiveElement, Style, Styled, Window,
};

use crate::theme::colors;
use crate::widgets::{ChatScroll, Scrollable};

/// Distance of one wheel "line". GPUI hands us notches already multiplied by
/// the system's lines-per-notch (3 by default), so a default notch is 100px:
/// the distance Edge and other Chromium apps scroll per notch on Windows.
pub const LINE_PX: f32 = 100.0 / 3.0;
/// One arrow-key step, as in Edge.
pub const ARROW_PX: f32 = 40.0;
/// How much of the previous page stays in view after PgUp/PgDn (about two
/// lines of text, like Windows list and edit controls keeping a line).
pub const PAGE_OVERLAP: f32 = 40.0;
/// Duration of a wheel-notch or arrow-key glide.
pub const WHEEL_ANIM: Duration = Duration::from_millis(200);
/// Duration of a page or Home/End glide: longer moves get a little longer.
pub const PAGE_ANIM: Duration = Duration::from_millis(250);
/// Radius around the autoscroll origin where nothing moves.
pub const AUTOSCROLL_DEAD_ZONE: f32 = 12.0;
/// Pointer travel with the middle button held that turns a click into a
/// press-and-drag autoscroll.
const DRAG_THRESHOLD: f32 = 6.0;
const MARKER_R: f32 = 19.0;

// ---------------------------------------------------------------------------
// Curves (pure, unit-tested)
// ---------------------------------------------------------------------------

/// Cubic ease-out: fast start, gentle landing, like Windows smooth scrolling.
pub fn ease_out(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    1.0 - (1.0 - t).powi(3)
}

/// Autoscroll speed in px/s for a pointer `dy` px from the origin (positive
/// is below it, scrolling the content down). Nothing inside the dead zone,
/// then linear growth plus a quadratic term so far-off pointers race.
pub fn autoscroll_speed(dy: f32) -> f32 {
    let d = dy.abs() - AUTOSCROLL_DEAD_ZONE;
    if d <= 0.0 {
        return 0.0;
    }
    (d * 6.0 + d * d * 0.05).min(9000.0) * dy.signum()
}

/// A page step for a viewport `h` px tall.
pub fn page_px(h: f32) -> f32 {
    (h - PAGE_OVERLAP).max(h * 0.5).max(ARROW_PX)
}

/// Pixel distance for a wheel delta of `lines` (positive = up), and whether
/// it is a whole notch (to animate) rather than a high-resolution fraction.
/// `lines_per_notch` is `SPI_GETWHEELSCROLLLINES`; `u32::MAX` means "one
/// page per notch".
pub fn wheel_px(lines: f32, lines_per_notch: u32, page: f32) -> (f32, bool) {
    if lines_per_notch == u32::MAX || lines.abs() > 10_000.0 {
        // WHEEL_PAGESCROLL: GPUI multiplied by u32::MAX; one page per notch.
        return (page * lines.signum(), true);
    }
    let notch = lines_per_notch.max(1) as f32;
    (lines * LINE_PX, lines.abs() >= notch - 0.01)
}

#[derive(Clone, Copy, Debug)]
struct Anim {
    from: f32,
    to: f32,
    start: Instant,
    dur: f32,
}

impl Anim {
    /// Position at `now`, and whether the glide has landed.
    fn at(&self, now: Instant) -> (f32, bool) {
        let t = if self.dur <= 0.0 { 1.0 } else { (now - self.start).as_secs_f32() / self.dur };
        if t >= 1.0 {
            (self.to, true)
        } else {
            (self.from + (self.to - self.from) * ease_out(t), false)
        }
    }
}

/// `SPI_GETWHEELSCROLLLINES`, re-read at most once a second.
fn wheel_lines_setting() -> u32 {
    thread_local! {
        static CACHE: Cell<Option<(u32, Instant)>> = const { Cell::new(None) };
    }
    CACHE.with(|c| match c.get() {
        Some((v, at)) if at.elapsed() < Duration::from_secs(1) => v,
        _ => {
            let v = read_wheel_lines();
            c.set(Some((v, Instant::now())));
            v
        }
    })
}

#[cfg(windows)]
fn read_wheel_lines() -> u32 {
    #[link(name = "user32")]
    extern "system" {
        fn SystemParametersInfoW(action: u32, param: u32, pv: *mut std::ffi::c_void, winini: u32) -> i32;
    }
    const SPI_GETWHEELSCROLLLINES: u32 = 0x0068;
    let mut v: u32 = 3;
    let ok = unsafe { SystemParametersInfoW(SPI_GETWHEELSCROLLLINES, 0, &mut v as *mut u32 as *mut _, 0) };
    if ok == 0 {
        3
    } else {
        v
    }
}

#[cfg(not(windows))]
fn read_wheel_lines() -> u32 {
    3
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

/// A scroll container the controller can drive (vertical axis only).
/// Offsets are negative-down, like `ScrollHandle::offset().y`.
pub trait ScrollTarget: 'static {
    fn offset_y(&self) -> Pixels;
    fn max_y(&self) -> Pixels;
    fn set_y(&self, y: Pixels);
    /// The viewport, in window coordinates.
    fn viewport(&self) -> Bounds<Pixels>;
}

impl ScrollTarget for ScrollHandle {
    fn offset_y(&self) -> Pixels {
        Scrollable::offset(self).y
    }
    fn max_y(&self) -> Pixels {
        Scrollable::max_offset(self).y
    }
    fn set_y(&self, y: Pixels) {
        let mut off = Scrollable::offset(self);
        off.y = y;
        Scrollable::set_offset(self, off);
    }
    fn viewport(&self) -> Bounds<Pixels> {
        Scrollable::bounds(self)
    }
}

impl ScrollTarget for ChatScroll {
    fn offset_y(&self) -> Pixels {
        self.offset().y
    }
    fn max_y(&self) -> Pixels {
        self.max_offset().y
    }
    fn set_y(&self, y: Pixels) {
        self.set_offset(point(px(0.), y));
    }
    fn viewport(&self) -> Bounds<Pixels> {
        self.bounds()
    }
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
struct Auto {
    origin: Point<Pixels>,
    /// The middle button is still down from the press that started it.
    held: bool,
    /// The pointer left the origin while held: release ends it.
    moved: bool,
    last: Option<Instant>,
}

#[derive(Default)]
struct Ctl {
    anim: Cell<Option<Anim>>,
    auto: Cell<Option<Auto>>,
    /// A button whose release is swallowed (the click that ended autoscroll).
    swallow_up: Cell<Option<MouseButton>>,
    target: RefCell<Option<Rc<dyn ScrollTarget>>>,
    hitbox: RefCell<Option<Hitbox>>,
    view: Cell<Option<EntityId>>,
    registered: Cell<bool>,
}

/// Scroll state of one container: an eased scroll in flight and autoscroll.
/// Cheap to clone (shared).
#[derive(Clone, Default)]
pub struct ScrollCtl(Rc<Ctl>);

impl ScrollCtl {
    fn id(&self) -> usize {
        Rc::as_ptr(&self.0) as usize
    }

    fn target_rc(&self) -> Option<Rc<dyn ScrollTarget>> {
        self.0.target.borrow().clone()
    }

    /// The offset an eased scroll is travelling toward, if one is in flight.
    pub fn target(&self) -> Option<Pixels> {
        self.0.anim.get().map(|a| px(a.to))
    }

    /// Glide to offset `y` (negative-down) instead of jumping.
    pub fn glide_to(&self, y: Pixels) {
        if let Some(t) = self.target_rc() {
            glide(&self.0, &*t, f32::from(y), PAGE_ANIM);
        }
    }

    pub fn cancel(&self) {
        self.0.anim.set(None);
    }

    /// Scroll by `dy` px (positive = toward the top), eased over `dur`.
    pub fn scroll_by(&self, dy: f32, dur: Duration) {
        let Some(t) = self.target_rc() else { return };
        let base = self.0.anim.get().map(|a| a.to).unwrap_or(f32::from(t.offset_y()));
        glide(&self.0, &*t, base + dy, dur);
    }

    fn notify(&self, cx: &mut App) {
        if let Some(v) = self.0.view.get() {
            cx.notify(v);
        }
    }
}

/// Starts (or retargets) a glide from where the content is now to `to`.
fn glide(ctl: &Ctl, t: &dyn ScrollTarget, to: f32, dur: Duration) {
    let max = f32::from(t.max_y()).max(0.0);
    let to = to.clamp(-max, 0.0);
    let now = Instant::now();
    let from = match ctl.anim.get() {
        Some(a) => a.at(now).0,
        None => f32::from(t.offset_y()),
    };
    if (to - from).abs() < 0.5 {
        ctl.anim.set(None);
        t.set_y(px(to));
        return;
    }
    let dur = if reduce_motion() { 0.0 } else { dur.as_secs_f32() };
    ctl.anim.set(Some(Anim { from, to, start: now, dur }));
}

thread_local! {
    static REDUCE_MOTION: Cell<bool> = const { Cell::new(false) };
    /// Every controller drawn so far, for keyboard routing.
    static AREAS: RefCell<Vec<Weak<Ctl>>> = const { RefCell::new(Vec::new()) };
    /// The container that takes the current wheel / middle-press event:
    /// (event key, controller id, viewport area).
    static CLAIM: Cell<Option<(u64, usize, f32)>> = const { Cell::new(None) };
    /// The controller in autoscroll mode, if any.
    static ACTIVE: RefCell<Weak<Ctl>> = const { RefCell::new(Weak::new()) };
    static KEYED: RefCell<HashMap<SharedString, Area>> = RefCell::new(HashMap::new());
}

fn reduce_motion() -> bool {
    REDUCE_MOTION.with(Cell::get)
}

/// Identifies one dispatched event, so a claim never outlives it.
fn event_key(pos: Point<Pixels>, a: f32, b: f32) -> u64 {
    let mut h = f32::from(pos.x).to_bits() as u64;
    h = h.wrapping_mul(0x100000001b3) ^ f32::from(pos.y).to_bits() as u64;
    h = h.wrapping_mul(0x100000001b3) ^ a.to_bits() as u64;
    h.wrapping_mul(0x100000001b3) ^ b.to_bits() as u64
}

/// Offers `id` for the event: the smallest (innermost) container wins, and
/// among equals the one drawn last (on top).
fn claim(key: u64, id: usize, area: f32) {
    CLAIM.with(|c| match c.get() {
        Some((k, _, a)) if k == key && a < area => {}
        _ => c.set(Some((key, id, area))),
    });
}

fn take_claim(key: u64, id: usize) -> bool {
    CLAIM.with(|c| match c.get() {
        Some((k, i, _)) if k == key && i == id => {
            c.set(None);
            true
        }
        _ => false,
    })
}

fn active_is(ctl: &Rc<Ctl>) -> bool {
    ACTIVE.with(|a| a.borrow().upgrade().is_some_and(|x| Rc::ptr_eq(&x, ctl)))
}

fn end_autoscroll(ctl: &Ctl) {
    ctl.auto.set(None);
    ACTIVE.with(|a| *a.borrow_mut() = Weak::new());
}

/// Ends autoscroll (Esc). Returns whether one was running.
pub fn cancel_autoscroll(cx: &mut App) -> bool {
    let Some(ctl) = ACTIVE.with(|a| a.borrow().upgrade()) else { return false };
    end_autoscroll(&ctl);
    ScrollCtl(ctl).notify(cx);
    true
}

// ---------------------------------------------------------------------------
// Keyed areas (containers without a handle of their own)
// ---------------------------------------------------------------------------

/// A scroll handle and its controller, for a container that has no state of
/// its own to keep them in. Get one with [`area`].
#[derive(Clone)]
pub struct Area {
    pub handle: ScrollHandle,
    pub ctl: ScrollCtl,
    key: SharedString,
}

impl Area {
    /// The hook for this area. It starts back at the top whenever the
    /// container comes back after not being drawn (a picker reopening),
    /// like GPUI's own per-element scroll state.
    pub fn hook(&self) -> ScrollHook {
        hook(self.handle.clone(), &self.ctl).reset_on_mount(self.key.clone())
    }
}

/// The shared [`Area`] for `key`.
pub fn area(key: impl Into<SharedString>) -> Area {
    let key = key.into();
    KEYED.with(|m| {
        m.borrow_mut()
            .entry(key.clone())
            .or_insert_with(|| Area { handle: ScrollHandle::new(), ctl: ScrollCtl::default(), key })
            .clone()
    })
}

/// Builder sugar for a vertical scroll container (`overflow_y_scroll`).
pub trait ScrollAreaExt: StatefulInteractiveElement + ParentElement + Sized {
    /// Tracks the shared [`Area`] for `key` and hooks it up.
    fn scroll_area(self, key: impl Into<SharedString>) -> Self {
        let a = area(key);
        self.track_scroll(&a.handle).child(a.hook())
    }

    /// Tracks `handle` and hooks `ctl` to it.
    fn scroll_with(self, handle: &ScrollHandle, ctl: &ScrollCtl) -> Self {
        self.track_scroll(handle).child(hook(handle.clone(), ctl))
    }
}

impl<E: StatefulInteractiveElement + ParentElement + Sized> ScrollAreaExt for E {}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

fn visible(ctl: &Ctl, window: &Window) -> bool {
    let Some(hb) = ctl.hitbox.borrow().clone() else { return false };
    let b = hb.bounds;
    if b.size.width <= px(1.) || b.size.height <= px(1.) {
        return false;
    }
    let inset = px(6.).min(b.size.width / 2.).min(b.size.height / 2.);
    [b.center(), b.origin + point(inset, inset), b.bottom_right() - point(inset, inset)]
        .into_iter()
        .any(|p| hb.is_hovered_at(p, window))
}

fn can_scroll(ctl: &Ctl) -> bool {
    ctl.target.borrow().as_ref().is_some_and(|t| t.max_y() > px(0.5))
}

fn hovered_area(window: &Window) -> Option<Rc<Ctl>> {
    let mouse = window.mouse_position();
    AREAS.with(|areas| {
        let mut areas = areas.borrow_mut();
        areas.retain(|w| w.strong_count() > 0);
        areas
            .iter()
            .filter_map(Weak::upgrade)
            .filter(|c| can_scroll(c))
            .filter_map(|c| {
                let hb = c.hitbox.borrow().clone()?;
                hb.is_hovered_at(mouse, window).then(|| (f32::from(hb.size.width) * f32::from(hb.size.height), c.clone()))
            })
            .min_by(|a, b| a.0.total_cmp(&b.0))
            .map(|(_, c)| c)
    })
}

/// Scroll keys for the hovered container, else `focused` (the conversation
/// the composer belongs to). PgUp/PgDn page; Home/End go to an end;
/// Ctrl+Home/Ctrl+End do so in `focused`; with `lines`, Up/Down step a line.
/// Call from a bubble-phase key handler so a focused input keeps the keys it
/// uses. Returns whether the key was used.
pub fn handle_key(ev: &KeyDownEvent, focused: Option<&ScrollCtl>, lines: bool, window: &Window, cx: &mut App) -> bool {
    let ks = &ev.keystroke;
    let m = ks.modifiers;
    if m.alt || m.platform || m.function {
        return false;
    }
    enum Op {
        Page(bool),
        Line(bool),
        End(bool),
    }
    let (op, ctrl_target) = match (ks.key.as_str(), m.control) {
        ("pageup", false) => (Op::Page(false), false),
        ("pagedown", false) => (Op::Page(true), false),
        ("home", ctrl) => (Op::End(false), ctrl),
        ("end", ctrl) => (Op::End(true), ctrl),
        ("up", false) if lines && !m.shift => (Op::Line(false), false),
        ("down", false) if lines && !m.shift => (Op::Line(true), false),
        _ => return false,
    };
    let focused = focused.map(|f| f.0.clone()).filter(|c| can_scroll(c) && visible(c, window));
    let target = if ctrl_target { focused } else { hovered_area(window).or(focused) };
    let Some(ctl) = target else { return false };
    let ctl = ScrollCtl(ctl);
    let Some(t) = ctl.target_rc() else { return false };
    REDUCE_MOTION.with(|r| r.set(cx.reduce_motion()));
    match op {
        Op::Page(down) => {
            let step = page_px(f32::from(t.viewport().size.height));
            ctl.scroll_by(if down { -step } else { step }, PAGE_ANIM);
        }
        Op::Line(down) => ctl.scroll_by(if down { -ARROW_PX } else { ARROW_PX }, WHEEL_ANIM),
        Op::End(bottom) => {
            let to = if bottom { -f32::from(t.max_y()) } else { 0.0 };
            glide(&ctl.0, &*t, to, PAGE_ANIM);
        }
    }
    ctl.notify(cx);
    true
}

// ---------------------------------------------------------------------------
// The hook element
// ---------------------------------------------------------------------------

/// Wires `ctl` to `target`. Put it inside the scroll container (any
/// position: it takes no space), or for a virtualized list, as a sibling
/// drawn after the list.
pub fn hook(target: impl ScrollTarget, ctl: &ScrollCtl) -> ScrollHook {
    ScrollHook { target: Rc::new(target), ctl: ctl.clone(), reset_key: None, pixels: false }
}

pub struct ScrollHook {
    target: Rc<dyn ScrollTarget>,
    ctl: ScrollCtl,
    reset_key: Option<SharedString>,
    pixels: bool,
}

impl ScrollHook {
    /// Scroll back to the top when the container is drawn again after a
    /// frame without it.
    pub fn reset_on_mount(mut self, key: impl Into<SharedString>) -> Self {
        self.reset_key = Some(key.into());
        self
    }

    /// Takes a touchpad's pixel deltas too: for a target that is no scroll
    /// container of GPUI's.
    pub fn with_pixels(mut self) -> Self {
        self.pixels = true;
        self
    }
}

impl Element for ScrollHook {
    /// The autoscroll marker, laid out here and drawn deferred (on top).
    type RequestLayoutState = Option<(AnyElement, LayoutId)>;
    type PrepaintState = Option<Hitbox>;

    fn id(&self) -> Option<ElementId> {
        self.reset_key.clone().map(|k| ElementId::Name(format!("{k}-scroll-hook").into()))
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        global_id: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, Self::RequestLayoutState) {
        REDUCE_MOTION.with(|r| r.set(cx.reduce_motion()));
        let ctl = &self.ctl.0;
        *ctl.target.borrow_mut() = Some(self.target.clone());
        ctl.view.set(Some(window.current_view()));
        if let Some(id) = global_id {
            let fresh = window.with_element_state::<(), _>(id, |state, _| (state.is_none(), ()));
            if fresh {
                ctl.anim.set(None);
                self.target.set_y(px(0.));
            }
        }
        // Advance here, before any container's prepaint reads its offset, so
        // each frame shows the step it took.
        if step(ctl, &*self.target, window) {
            window.request_animation_frame();
        }
        let marker = ctl.auto.get().map(|auto| {
            let mut el = autoscroll_marker(auto.origin, self.target.clone()).into_any_element();
            let id = el.request_layout(window, cx);
            (el, id)
        });
        let mut style = Style::default();
        style.position = Position::Absolute;
        style.size = size(px(0.).into(), px(0.).into());
        let layout = window.request_layout(style, marker.as_ref().map(|(_, id)| *id), cx);
        (layout, marker)
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        marker: &mut Self::RequestLayoutState,
        window: &mut Window,
        _cx: &mut App,
    ) -> Option<Hitbox> {
        let viewport = self.target.viewport();
        if viewport.size.width <= px(0.) || viewport.size.height <= px(0.) {
            *self.ctl.0.hitbox.borrow_mut() = None;
            return None;
        }
        let hitbox = window.insert_hitbox(viewport, HitboxBehavior::Normal);
        *self.ctl.0.hitbox.borrow_mut() = Some(hitbox.clone());
        if !self.ctl.0.registered.replace(true) {
            AREAS.with(|a| a.borrow_mut().push(Rc::downgrade(&self.ctl.0)));
        }
        if let (Some(auto), Some((el, id))) = (self.ctl.0.auto.get(), marker.take()) {
            // Deferred elements are prepainted at their layout position plus
            // the offset given: shift it so the disc centres on the origin.
            let laid_out = window.layout_bounds(id).origin - window.element_offset();
            let want = auto.origin - point(px(MARKER_R), px(MARKER_R));
            window.defer_draw(el, want - laid_out, 3, None);
        }
        Some(hitbox)
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        _bounds: Bounds<Pixels>,
        _: &mut Self::RequestLayoutState,
        hitbox: &mut Option<Hitbox>,
        window: &mut Window,
        _cx: &mut App,
    ) {
        let Some(hitbox) = hitbox.take() else { return };
        paint_listeners(self.ctl.clone(), self.target.clone(), hitbox, self.pixels, window);
    }
}

/// Advances a glide or autoscroll by one frame. Returns whether to keep
/// animating.
fn step(ctl: &Ctl, t: &dyn ScrollTarget, window: &Window) -> bool {
    let now = Instant::now();
    let max = f32::from(t.max_y()).max(0.0);
    let mut more = false;
    if let Some(a) = ctl.anim.get() {
        let (y, done) = a.at(now);
        t.set_y(px(y.clamp(-max, 0.0)));
        if done {
            ctl.anim.set(None);
        } else {
            more = true;
        }
    }
    if let Some(mut auto) = ctl.auto.get() {
        let dt = auto.last.map(|l| (now - l).as_secs_f32().min(0.05)).unwrap_or(0.0);
        auto.last = Some(now);
        ctl.auto.set(Some(auto));
        let v = autoscroll_speed(f32::from(window.mouse_position().y - auto.origin.y));
        if v != 0.0 && dt > 0.0 {
            let y = (f32::from(t.offset_y()) - v * dt).clamp(-max, 0.0);
            t.set_y(px(y));
        }
        more = true;
    }
    more
}

fn paint_listeners(ctl: ScrollCtl, target: Rc<dyn ScrollTarget>, hitbox: Hitbox, pixels: bool, window: &mut Window) {
    let id = ctl.id();
    let area = f32::from(hitbox.size.width) * f32::from(hitbox.size.height);

    // Wheel.
    window.on_mouse_event({
        let ctl = ctl.clone();
        let target = target.clone();
        let hitbox = hitbox.clone();
        move |ev: &ScrollEvent, phase, window, cx| {
            let lines = match ev.delta {
                ScrollDelta::Lines(p) => p.y,
                ScrollDelta::Pixels(p) => {
                    // Touchpads and touch are already smooth: GPUI applies
                    // them; just don't fight them with a glide. One it
                    // doesn't scroll gives way to a container inside it.
                    let dy = f32::from(p.y);
                    let key = event_key(ev.position, dy, 3.0);
                    let (at, max) = (f32::from(target.offset_y()), f32::from(target.max_y()).max(0.0));
                    match phase {
                        DispatchPhase::Capture if hitbox.should_handle_scroll(window) => {
                            ctl.cancel();
                            if (dy > 0.0 && at < -0.5) || (dy < 0.0 && at > -max + 0.5) {
                                claim(key, id, area);
                            }
                        }
                        // GPUI moves the others itself; the claim goes either way, as the next
                        // event may well be this one's double.
                        DispatchPhase::Bubble if take_claim(key, id) && pixels => {
                            target.set_y(px((at + dy).clamp(-max, 0.0)));
                            cx.stop_propagation();
                            ctl.notify(cx);
                        }
                        _ => {}
                    }
                    return;
                }
            };
            if lines == 0.0 {
                return;
            }
            let key = event_key(ev.position, lines, 1.0);
            match phase {
                DispatchPhase::Capture => {
                    if !hitbox.should_handle_scroll(window) {
                        return;
                    }
                    let max = f32::from(target.max_y());
                    let at = ctl.0.anim.get().map(|a| a.to).unwrap_or(f32::from(target.offset_y()));
                    let can = if lines > 0.0 { at < -0.5 } else { at > -max + 0.5 };
                    if can {
                        claim(key, id, area);
                    }
                }
                DispatchPhase::Bubble => {
                    if !take_claim(key, id) {
                        return;
                    }
                    REDUCE_MOTION.with(|r| r.set(cx.reduce_motion()));
                    let page = page_px(f32::from(target.viewport().size.height));
                    let (dy, notch) = wheel_px(lines, wheel_lines_setting(), page);
                    if notch || ctl.0.anim.get().is_some() {
                        ctl.scroll_by(dy, WHEEL_ANIM);
                    } else {
                        let max = f32::from(target.max_y()).max(0.0);
                        target.set_y(px((f32::from(target.offset_y()) + dy).clamp(-max, 0.0)));
                    }
                    cx.stop_propagation();
                    ctl.notify(cx);
                }
            }
        }
    });

    // Middle press: start autoscroll; any press while it runs ends it.
    window.on_mouse_event({
        let ctl = ctl.clone();
        let target = target.clone();
        let hitbox = hitbox.clone();
        move |ev: &MouseDownEvent, phase, window, cx| {
            let key = event_key(ev.position, ev.click_count as f32, 2.0);
            match phase {
                DispatchPhase::Capture => {
                    if active_is(&ctl.0) && ctl.0.auto.get().is_some_and(|a| !a.held) {
                        end_autoscroll(&ctl.0);
                        ctl.0.swallow_up.set(Some(ev.button));
                        cx.stop_propagation();
                        ctl.notify(cx);
                        return;
                    }
                    if ev.button == MouseButton::Middle
                        && target.max_y() > px(0.5)
                        && hitbox.is_hovered_at(ev.position, window)
                    {
                        claim(key, id, area);
                    }
                }
                DispatchPhase::Bubble => {
                    if ev.button != MouseButton::Middle || !take_claim(key, id) {
                        return;
                    }
                    if let Some(prev) = ACTIVE.with(|a| a.borrow().upgrade()) {
                        end_autoscroll(&prev);
                    }
                    ctl.cancel();
                    ctl.0.auto.set(Some(Auto { origin: ev.position, held: true, moved: false, last: None }));
                    ACTIVE.with(|a| *a.borrow_mut() = Rc::downgrade(&ctl.0));
                    cx.stop_propagation();
                    ctl.notify(cx);
                }
            }
        }
    });

    window.on_mouse_event({
        let ctl = ctl.clone();
        move |ev: &MouseMoveEvent, phase, _window, cx| {
            if phase != DispatchPhase::Capture || !active_is(&ctl.0) {
                return;
            }
            let Some(mut auto) = ctl.0.auto.get() else { return };
            if auto.held {
                if ev.pressed_button == Some(MouseButton::Middle) {
                    let d = ev.position - auto.origin;
                    if !auto.moved && f32::from(d.x).hypot(f32::from(d.y)) > DRAG_THRESHOLD {
                        auto.moved = true;
                    }
                } else if auto.moved {
                    // The release went missing (outside the window): stop.
                    end_autoscroll(&ctl.0);
                    ctl.notify(cx);
                    return;
                } else {
                    auto.held = false;
                }
                ctl.0.auto.set(Some(auto));
            }
            ctl.notify(cx);
        }
    });

    window.on_mouse_event({
        let ctl = ctl.clone();
        move |ev: &MouseUpEvent, phase, _window, cx| {
            if phase != DispatchPhase::Capture {
                return;
            }
            if ctl.0.swallow_up.get() == Some(ev.button) {
                ctl.0.swallow_up.set(None);
                cx.stop_propagation();
                return;
            }
            if ev.button != MouseButton::Middle || !active_is(&ctl.0) {
                return;
            }
            let Some(mut auto) = ctl.0.auto.get() else { return };
            if !auto.held {
                return;
            }
            if auto.moved {
                end_autoscroll(&ctl.0);
            } else {
                auto.held = false;
                ctl.0.auto.set(Some(auto));
            }
            cx.stop_propagation();
            ctl.notify(cx);
        }
    });
}

/// The autoscroll origin marker: a disc with a centre dot and arrows for
/// the directions the content can still move. Also sets the cursor.
fn autoscroll_marker(origin: Point<Pixels>, t: Rc<dyn ScrollTarget>) -> impl IntoElement {
    let d = MARKER_R * 2.0;
    canvas(
        |_, _, _| {},
        move |b, _, window, _| {
            let y = f32::from(t.offset_y());
            let max = f32::from(t.max_y());
            let can_up = y < -0.5;
            let can_down = y > -max + 0.5;
            let dy = f32::from(window.mouse_position().y - origin.y);
            let cursor = if dy < -AUTOSCROLL_DEAD_ZONE && can_up {
                CursorStyle::ResizeUp
            } else if dy > AUTOSCROLL_DEAD_ZONE && can_down {
                CursorStyle::ResizeDown
            } else {
                CursorStyle::ResizeUpDown
            };
            window.set_window_cursor_style(cursor);

            let r = px(MARKER_R);
            // A bright 2px ring around a near-black face, so the disc stands
            // out on both the dark transcript and light content under it.
            let ring = crate::theme::tint(colors::TEXT_PRIMARY(), 0.62);
            window.paint_quad(fill(b, ring).corner_radii(r));
            let inner = Bounds::new(b.origin + point(px(2.), px(2.)), b.size - size(px(4.), px(4.)));
            window.paint_quad(fill(inner, colors::BG_POPOVER()).corner_radii(r - px(2.)));
            let c = b.center();
            let dot = Bounds::new(c - point(px(2.5), px(2.5)), size(px(5.), px(5.)));
            window.paint_quad(fill(dot, colors::TEXT_PRIMARY()).corner_radii(px(2.5)));
            let on = colors::TEXT_PRIMARY();
            let off = crate::theme::tint(colors::TEXT_SECONDARY(), 0.35);
            for (up, live) in [(true, can_up), (false, can_down)] {
                let s = if up { -1.0 } else { 1.0 };
                let tip = c + point(px(0.), px(s * 13.0));
                let base = c + point(px(0.), px(s * 7.0));
                let mut pb = PathBuilder::fill();
                pb.move_to(tip);
                pb.line_to(base + point(px(5.5), px(0.)));
                pb.line_to(base - point(px(5.5), px(0.)));
                pb.close();
                if let Ok(path) = pb.build() {
                    window.paint_path(path, if live { on } else { off.into() });
                }
            }
        },
    )
    .w(px(d))
    .h(px(d))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ease_out_is_monotonic_and_lands() {
        assert_eq!(ease_out(0.0), 0.0);
        assert_eq!(ease_out(1.0), 1.0);
        let mut prev = 0.0;
        for i in 1..=100 {
            let v = ease_out(i as f32 / 100.0);
            assert!(v >= prev);
            prev = v;
        }
        // Front-loaded: most of the distance in the first half.
        assert!(ease_out(0.5) > 0.85);
    }

    #[test]
    fn autoscroll_has_dead_zone_and_grows() {
        assert_eq!(autoscroll_speed(0.0), 0.0);
        assert_eq!(autoscroll_speed(AUTOSCROLL_DEAD_ZONE), 0.0);
        assert_eq!(autoscroll_speed(-AUTOSCROLL_DEAD_ZONE + 1.0), 0.0);
        let a = autoscroll_speed(40.0);
        let b = autoscroll_speed(120.0);
        assert!(a > 0.0 && b > a * 3.0);
        assert_eq!(autoscroll_speed(-120.0), -b);
    }

    #[test]
    fn wheel_notch_distance_follows_setting() {
        // GPUI reports one notch as `lines_per_notch` lines.
        let (d, notch) = wheel_px(3.0, 3, 500.0);
        assert!((d - 100.0).abs() < 0.01 && notch);
        let (d, notch) = wheel_px(-5.0, 5, 500.0);
        assert!((d + 500.0 / 3.0).abs() < 0.01 && notch);
        // A high-resolution wheel's fraction of a notch moves at once.
        let (_, notch) = wheel_px(0.75, 3, 500.0);
        assert!(!notch);
        // WHEEL_PAGESCROLL: a page per notch.
        let (d, notch) = wheel_px(-(u32::MAX as f32), u32::MAX, 480.0);
        assert!(notch && d == -480.0);
    }

    #[test]
    fn page_keeps_overlap() {
        assert_eq!(page_px(600.0), 560.0);
        assert_eq!(page_px(60.0), 40.0);
    }

    #[test]
    fn glide_accumulates_toward_target() {
        let start = Instant::now();
        let a = Anim { from: 0.0, to: -100.0, start, dur: 0.2 };
        let (mid, done) = a.at(start + Duration::from_millis(100));
        assert!(!done && mid < -80.0 && mid > -100.0);
        let (end, done) = a.at(start + Duration::from_millis(250));
        assert!(done && end == -100.0);
    }

    #[test]
    fn claims_prefer_innermost() {
        claim(7, 1, 1000.0);
        claim(7, 2, 100.0);
        claim(7, 3, 5000.0);
        assert!(!take_claim(7, 1));
        assert!(take_claim(7, 2));
        // A new event replaces a stale claim.
        claim(7, 1, 1000.0);
        claim(8, 3, 5000.0);
        assert!(take_claim(8, 3));
    }
}
