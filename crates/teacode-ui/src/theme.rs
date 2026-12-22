use std::cell::Cell;
use std::rc::Rc;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use image::{Frame, ImageBuffer};
use smallvec::SmallVec;

use gpui::{
    canvas, deferred, div, hsla, linear_color_stop, linear_gradient, point, px, size, Animation,
    AnimationExt, BoxShadow, Bounds, DispatchPhase, ElementId, HighlightStyle, Hsla, IntoElement,
    MouseMoveEvent, PaintQuad, ParentElement, Pixels, Point, RenderImage, Rgba, SharedString,
    Render, Context, Styled, StyledText, Window,
};

/// The app's colours, as functions because most follow the user's scheme and the hour (crate::palette).
pub mod colors {
    use crate::palette::{live, pigment, Ink, VOID};
    use gpui::{rgb, Rgba};

    use super::tint;

    pub const BG_VOID: fn() -> Rgba = || rgb(VOID);
    pub const BG_SURFACE: fn() -> Rgba = || live(Ink::Surface);
    pub const BG_ELEVATED: fn() -> Rgba = || live(Ink::Elevated);
    pub const BG_HOVER: fn() -> Rgba = || live(Ink::Hover);
    pub const BG_ACTIVE: fn() -> Rgba = || live(Ink::Active);

    pub const BORDER_SUBTLE: fn() -> Rgba = || tint(live(Ink::Primary), 0.075);
    pub const BORDER_STRONG: fn() -> Rgba = || tint(live(Ink::Primary), 0.15);

    pub const TEXT_PRIMARY: fn() -> Rgba = || live(Ink::Primary);
    pub const TEXT_SECONDARY: fn() -> Rgba = || live(Ink::Secondary);
    pub const TEXT_MUTED: fn() -> Rgba = || live(Ink::Muted);
    /// Code and names set in chips: a little under the primary text.
    pub const TEXT_CODE: fn() -> Rgba = || live(Ink::Code);

    // Status: these mean something, so they are the same in every scheme at every hour. Green is
    // done, live or online; the highlight below never says so.
    pub const ACCENT_GREEN: fn() -> Rgba = || rgb(pigment::GREEN);
    pub const ACCENT_AMBER: fn() -> Rgba = || rgb(pigment::AMBER);
    pub const ACCENT_BLUE: fn() -> Rgba = || rgb(pigment::BLUE);
    pub const ACCENT_RED: fn() -> Rgba = || rgb(pigment::RED);
    pub const ACCENT_PURPLE: fn() -> Rgba = || rgb(pigment::PURPLE);

    /// The highlight: the light of the hour's landscape (once always matcha leaf). Used as light,
    /// not paint: glows, rims, the odd live edge, and what is chosen.
    pub const ACCENT_LEAF: fn() -> Rgba = || live(Ink::Light);

    pub const SELECTION: fn() -> Rgba = || tint(rgb(pigment::BLUE), 0.36);
    pub const BG_POPOVER: fn() -> Rgba = || live(Ink::Popover);
}

/// The one set of sizes every control, surface and glyph picks from, so the
/// same component looks the same wherever it appears.
pub mod scale {
    /// Control heights: inline actions in cards and bubbles, toolbar controls
    /// (composer row, title bar, chips), and field-sized controls (search, New).
    pub const CONTROL_SM: f32 = 24.0;
    pub const CONTROL: f32 = 28.0;
    pub const CONTROL_LG: f32 = 32.0;

    /// Corner radii: pills and badges, controls and list rows, cards,
    /// floating surfaces (menus, pickers, popovers), and the composer and sheets.
    pub const RADIUS_SM: f32 = 4.0;
    pub const RADIUS: f32 = 6.0;
    pub const RADIUS_CARD: f32 = 8.0;
    pub const RADIUS_FLOAT: f32 = 10.0;
    pub const RADIUS_LG: f32 = 12.0;

    /// Glyph sizes: inside small controls and pills, in toolbar controls and
    /// rows, and for headings and the brand mark.
    pub const ICON_SM: f32 = 12.0;
    pub const ICON: f32 = 14.0;
    pub const ICON_LG: f32 = 16.0;

    /// Gap between a control and the floating surface it opens.
    pub const FLOAT_GAP: f32 = 6.0;
    /// Width shared by the composer's pickers (@, $ and /) and its popovers.
    pub const PICKER_W: f32 = 360.0;
    /// Width and height cap shared by the modal sheets (Remote, Devices).
    pub const SHEET_W: f32 = 500.0;
    pub const SHEET_MAX_H: f32 = 640.0;
}

#[cfg(target_os = "windows")]
pub const MONO_FONT: &str = "Consolas";
#[cfg(target_os = "macos")]
pub const MONO_FONT: &str = "Menlo";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub const MONO_FONT: &str = "DejaVu Sans Mono";

/// Same hue as `color` at an arbitrary alpha (for tinted fills and borders).
pub fn tint(color: Rgba, a: f32) -> Rgba {
    Rgba { a, ..color }
}

/// Renders a soft vertical fade-to-void with subtle monochrome grain along the
/// bottom edge of the chat scroll viewport so scrolling content dissolves
/// gracefully as it approaches the top of the chat bar. Click-through (no hitbox).
pub fn chat_bottom_fade() -> impl IntoElement {
    canvas(
        |_bounds, _window, _cx| {},
        |bounds: Bounds<Pixels>, _, window: &mut Window, _cx| {
            let width = f32::from(bounds.size.width);
            let height = f32::from(bounds.size.height);
            if width <= 0.0 || height <= 0.0 {
                return;
            }
            let origin_x = f32::from(bounds.origin.x);
            let origin_y = f32::from(bounds.origin.y);

            // Soft full-height veil + stronger lower-half ease-in toward BG_VOID
            let upper_fade = linear_gradient(
                180.0,
                linear_color_stop(tint(colors::BG_VOID(), 0.0), 0.0),
                linear_color_stop(tint(colors::BG_VOID(), 0.72), 1.0),
            );
            window.paint_quad(PaintQuad {
                bounds,
                corner_radii: Default::default(),
                background: upper_fade,
                border_widths: Default::default(),
                border_color: gpui::transparent_black(),
                border_style: Default::default(),
            });

            let lower_h = height * 0.58;
            let lower_bounds = Bounds::new(
                point(px(origin_x), px(origin_y + height - lower_h)),
                size(bounds.size.width, px(lower_h)),
            );
            let lower_fade = linear_gradient(
                180.0,
                linear_color_stop(tint(colors::BG_VOID(), 0.0), 0.0),
                linear_color_stop(colors::BG_VOID(), 1.0),
            );
            window.paint_quad(PaintQuad {
                bounds: lower_bounds,
                corner_radii: Default::default(),
                background: lower_fade,
                border_widths: Default::default(),
                border_color: gpui::transparent_black(),
                border_style: Default::default(),
            });

            // Subtle deterministic monochrome grain that thickens gently toward the chatbar
            let mut seed: u32 = 0x517c_c1b7;
            let count = ((width * height) / 420.0).clamp(48.0, 260.0) as usize;
            for _ in 0..count {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let nx = (seed & 0xffff) as f32 / 65535.0 * width;
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                // Bias vertical distribution toward the bottom of the fade
                let u = (seed & 0xffff) as f32 / 65535.0;
                let t = u.sqrt();
                let ny = t * height;
                let alpha = 0.036 * t;
                window.paint_quad(PaintQuad {
                    bounds: Bounds::new(
                        point(px(origin_x + nx), px(origin_y + ny)),
                        size(px(1.5), px(1.5)),
                    ),
                    corner_radii: Default::default(),
                    background: hsla(0.0, 0.0, 1.0, alpha).into(),
                    border_widths: Default::default(),
                    border_color: gpui::transparent_black(),
                    border_style: Default::default(),
                });
            }
        },
    )
    .absolute()
    .left_0()
    .right_0()
    .bottom_0()
    .h(px(44.0))
}

/// The fill and edge of a sent message's bubble; notes sit on the same surface.
pub fn sent_bubble_bg() -> Rgba {
    tint(colors::ACCENT_BLUE(), 0.08)
}

pub fn sent_bubble_border() -> Rgba {
    tint(colors::ACCENT_BLUE(), 0.22)
}

pub fn pill_bg(color: Rgba) -> Rgba {
    Rgba {
        r: color.r,
        g: color.g,
        b: color.b,
        a: 0.14,
    }
}

// ---------------------------------------------------------------------------
// Light, glow and motion
// ---------------------------------------------------------------------------

/// Linear blend of two colours, `t` in 0..1 (alpha included).
pub fn mix(a: Rgba, b: Rgba, t: f32) -> Rgba {
    let t = t.clamp(0.0, 1.0);
    Rgba {
        r: a.r + (b.r - a.r) * t,
        g: a.g + (b.g - a.g) * t,
        b: a.b + (b.b - a.b) * t,
        a: a.a + (b.a - a.a) * t,
    }
}

/// Cubic ease-out: fast in, settles softly.
/// Whether to hold still: the OS "Animation effects" setting is off, or
/// `TEACODE_REDUCE_MOTION=1` asks for it. Every hand-timed transition reads
/// this; `with_animation` and springs read GPUI's copy, kept in step by
/// [`sync_reduce_motion`]. Repeating effects (pulse, waves, shimmer) render
/// one calm frame; one-shot transitions jump to their end.
pub fn reduce_motion() -> bool {
    REDUCE_MOTION.load(std::sync::atomic::Ordering::Relaxed)
}

static REDUCE_MOTION: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Reads the OS setting and pushes it to GPUI. Called at start and every few
/// seconds after, so flipping the setting applies without a restart.
pub fn sync_reduce_motion(cx: &mut gpui::App) {
    let reduce = match std::env::var("TEACODE_REDUCE_MOTION").ok().as_deref() {
        Some("1") | Some("true") => true,
        Some("0") | Some("false") => false,
        _ => os_reduce_motion(),
    };
    REDUCE_MOTION.store(reduce, std::sync::atomic::Ordering::Relaxed);
    cx.set_reduce_motion(reduce);
}

#[cfg(target_os = "windows")]
fn os_reduce_motion() -> bool {
    const SPI_GETCLIENTAREAANIMATION: u32 = 0x1042;
    #[link(name = "user32")]
    extern "system" {
        fn SystemParametersInfoW(action: u32, param: u32, pv: *mut std::ffi::c_void, winini: u32) -> i32;
    }
    let mut enabled: i32 = 1;
    // SAFETY: SPI_GETCLIENTAREAANIMATION writes one BOOL through the pointer.
    let ok = unsafe { SystemParametersInfoW(SPI_GETCLIENTAREAANIMATION, 0, (&mut enabled as *mut i32).cast(), 0) };
    ok != 0 && enabled == 0
}

#[cfg(not(target_os = "windows"))]
fn os_reduce_motion() -> bool {
    false
}

pub fn ease_out(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    1.0 - (1.0 - t).powi(3)
}

fn quad(bounds: Bounds<Pixels>, background: impl Into<gpui::Background>, radius: f32) -> PaintQuad {
    PaintQuad {
        bounds,
        corner_radii: px(radius).into(),
        background: background.into(),
        border_widths: Default::default(),
        border_color: gpui::transparent_black(),
        border_style: Default::default(),
    }
}

/// A soft halo of the highlight's light around an element.
pub fn leaf_glow(alpha: f32, blur: f32, spread: f32) -> BoxShadow {
    BoxShadow {
        color: tint(colors::ACCENT_LEAF(), alpha).into(),
        offset: point(px(0.), px(0.)),
        blur_radius: px(blur),
        spread_radius: px(spread),
        inset: false,
    }
}

/// Layered drop shadow for anything floating over the void (menus, popovers,
/// the composer): a wide ambient falloff and a tight contact shadow. Purely
/// dark: the highlight is reserved for glows.
pub fn float_shadow() -> Vec<BoxShadow> {
    vec![
        BoxShadow {
            color: hsla(0., 0., 0., 0.62),
            offset: point(px(0.), px(14.)),
            blur_radius: px(32.),
            spread_radius: px(-6.),
            inset: false,
        },
        BoxShadow {
            color: hsla(0., 0., 0., 0.45),
            offset: point(px(0.), px(2.)),
            blur_radius: px(6.),
            spread_radius: px(0.),
            inset: false,
        },
    ]
}

/// A 1px rim of light along the top edge of a surface, brightest at its
/// centre, as if lit from above. Place inside a `relative()` parent.
pub fn rim_light(alpha: f32) -> impl IntoElement {
    let lit = tint(colors::TEXT_PRIMARY(), alpha);
    let dark = tint(lit, 0.0);
    div()
        .absolute()
        .top_0()
        .left(px(10.))
        .right(px(10.))
        .h(px(1.))
        .flex()
        .child(div().flex_1().h_full().bg(linear_gradient(90., linear_color_stop(dark, 0.), linear_color_stop(lit, 1.))))
        .child(div().flex_1().h_full().bg(linear_gradient(90., linear_color_stop(lit, 0.), linear_color_stop(dark, 1.))))
}

/// Text with a slow band of the highlight's light sweeping across it on loop. Replaces
/// status lights: the words themselves show the work is alive.
pub fn shimmer_text(id: impl Into<ElementId>, text: impl Into<SharedString>, base: Rgba) -> impl IntoElement {
    let text: SharedString = text.into();
    let hi = mix(colors::TEXT_PRIMARY(), colors::ACCENT_LEAF(), 0.55);
    div().with_animation(
        id,
        Animation::new(Duration::from_millis(2600)).repeat_synced(),
        move |d, t| {
            let n = text.chars().count().max(1) as f32;
            // Sweep for the first ~75% of the cycle, then rest in the dark.
            let sweep = (t / 0.75).min(1.0);
            let resting = t > 0.75;
            let sigma = (2.6 / n).clamp(0.05, 0.22);
            let p = -2.0 * sigma + sweep * (1.0 + 4.0 * sigma);
            // A barely-there breath of the whole label in time with the sweep.
            let breath = 0.5 - 0.5 * (t * std::f32::consts::TAU).cos();
            let base_now = mix(base, colors::TEXT_SECONDARY(), 0.18 * breath);
            let mut highlights = Vec::with_capacity(text.len());
            for (i, (bi, ch)) in text.char_indices().enumerate() {
                let x = (i as f32 + 0.5) / n;
                let w = if resting { 0.0 } else { (-((x - p) / sigma).powi(2)).exp() };
                let c: Hsla = mix(base_now, hi, w).into();
                highlights.push((bi..bi + ch.len_utf8(), HighlightStyle { color: Some(c), ..Default::default() }));
            }
            d.child(StyledText::new(text.clone()).with_highlights(highlights))
        },
    )
}

/// Where the pointer last lit the grid; shared with the backdrop canvas so it
/// can ask for a repaint only when the light actually moves.
#[derive(Clone, Default)]
pub struct GridLight(Rc<Cell<Option<Point<Pixels>>>>);

/// Spacing of the backdrop grid, shared by the grid and its pointer light.
const GRID_STEP: f32 = 32.0;

/// The void backdrop: a hairline grid lit softly from above, plus sparse
/// monochrome grain. It depends only on its size, so it lives in its own
/// cached view ([`BackdropGrid`]) and is redrawn only on resize; the light
/// the pointer casts on it is a separate layer ([`PointerGlow`]).
pub fn backdrop_grid() -> impl IntoElement {
    canvas(|_, _, _| {}, |bounds: Bounds<Pixels>, _, window: &mut Window, _| paint_backdrop_grid(bounds, 1.0, window))
        .absolute()
        .size_full()
}

/// The grid on its own, `strength` (0..=1) of it: a new session's scene covers it and hands back
/// to it as it fades.
pub fn paint_backdrop_grid(bounds: Bounds<Pixels>, strength: f32, window: &mut Window) {
    let width = f32::from(bounds.size.width);
    let height = f32::from(bounds.size.height);
    let ox = f32::from(bounds.origin.x);
    let oy = f32::from(bounds.origin.y);
    let white = colors::TEXT_PRIMARY();

    // Key light from above: lines are brighter near the top and sink
    // into the void toward the bottom.
    let v_grad = linear_gradient(
        180.,
        linear_color_stop(tint(white, 0.042 * strength), 0.),
        linear_color_stop(tint(white, 0.012 * strength), 1.),
    );
    let mut x = 0.0_f32;
    while x < width {
        window.paint_quad(quad(
            Bounds::new(point(px(ox + x), px(oy)), size(px(1.), bounds.size.height)),
            v_grad,
            0.,
        ));
        x += GRID_STEP;
    }
    let mut y = 0.0_f32;
    while y < height {
        let a = 0.040 - 0.028 * (y / height.max(1.));
        window.paint_quad(quad(
            Bounds::new(point(px(ox), px(oy + y)), size(bounds.size.width, px(1.))),
            tint(white, a * strength),
            0.,
        ));
        y += GRID_STEP;
    }

    // Grain.
    let mut seed: u32 = 0x9e37_79b9;
    let count = ((width * height) / 14_000.0).min(180.0) as usize;
    for _ in 0..count {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let nx = (seed & 0xffff) as f32 / 65535.0 * width;
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let ny = (seed & 0xffff) as f32 / 65535.0 * height;
        window.paint_quad(quad(
            Bounds::new(point(px(ox + nx), px(oy + ny)), size(px(1.5), px(1.5))),
            tint(white, 0.022 * strength),
            0.,
        ));
    }
}

/// The pointer's light, in the highlight's colour, on the backdrop grid: nearby lines catch it
/// and nodes glint. `lit_from` is the top-left corner of the area where the
/// grid is visible (panels cover the rest); the pointer only lights the grid
/// inside it. Paint it in its own view ([`PointerGlow`]): pointer movement
/// then repaints just this layer.
pub fn pointer_glow(light: GridLight, lit_from: Point<Pixels>) -> impl IntoElement {
    canvas(
        |_bounds, _window, _cx| {},
        move |bounds: Bounds<Pixels>, _, window: &mut Window, _cx| {
            const STEP: f32 = GRID_STEP;
            const RADIUS: f32 = 320.0;
            const LINE_PEAK: f32 = 0.045;
            const NODE_PEAK: f32 = 0.1;
            let width = f32::from(bounds.size.width);
            let height = f32::from(bounds.size.height);
            let ox = f32::from(bounds.origin.x);
            let oy = f32::from(bounds.origin.y);
            let leaf = colors::ACCENT_LEAF();

            // Pointer light: nearby grid lines catch it, brightest at the
            // pointer and falling off with distance; nodes glint.
            let mouse = window.mouse_position();
            let in_region = mouse.x >= lit_from.x && mouse.y >= lit_from.y && bounds.contains(&mouse);
            if in_region {
                let (cx, cy) = (f32::from(mouse.x) - ox, f32::from(mouse.y) - oy);
                let clear = tint(leaf, 0.0);
                let first_x = ((cx - RADIUS) / STEP).ceil().max(0.0) as i32;
                let last_x = ((cx + RADIUS) / STEP).floor() as i32;
                for i in first_x..=last_x {
                    let gx = i as f32 * STEP;
                    let dx = (gx - cx).abs();
                    if dx >= RADIUS || gx >= width {
                        continue;
                    }
                    let k = smooth_falloff(dx / RADIUS) * LINE_PEAK;
                    let half = (RADIUS * RADIUS - dx * dx).sqrt();
                    let lit = tint(leaf, k);
                    let top = (cy - half).max(0.0);
                    let bottom = (cy + half).min(height);
                    if cy > top {
                        window.paint_quad(quad(
                            Bounds::new(point(px(ox + gx), px(oy + top)), size(px(1.), px(cy - top))),
                            linear_gradient(180., linear_color_stop(clear, 0.), linear_color_stop(lit, 1.)),
                            0.,
                        ));
                    }
                    if bottom > cy {
                        window.paint_quad(quad(
                            Bounds::new(point(px(ox + gx), px(oy + cy)), size(px(1.), px(bottom - cy))),
                            linear_gradient(180., linear_color_stop(lit, 0.), linear_color_stop(clear, 1.)),
                            0.,
                        ));
                    }
                }
                let first_y = ((cy - RADIUS) / STEP).ceil().max(0.0) as i32;
                let last_y = ((cy + RADIUS) / STEP).floor() as i32;
                for j in first_y..=last_y {
                    let gy = j as f32 * STEP;
                    let dy = (gy - cy).abs();
                    if dy >= RADIUS || gy >= height {
                        continue;
                    }
                    let k = smooth_falloff(dy / RADIUS) * LINE_PEAK;
                    let half = (RADIUS * RADIUS - dy * dy).sqrt();
                    let lit = tint(leaf, k);
                    let left = (cx - half).max(0.0);
                    let right = (cx + half).min(width);
                    if cx > left {
                        window.paint_quad(quad(
                            Bounds::new(point(px(ox + left), px(oy + gy)), size(px(cx - left), px(1.))),
                            linear_gradient(90., linear_color_stop(clear, 0.), linear_color_stop(lit, 1.)),
                            0.,
                        ));
                    }
                    if right > cx {
                        window.paint_quad(quad(
                            Bounds::new(point(px(ox + cx), px(oy + gy)), size(px(right - cx), px(1.))),
                            linear_gradient(90., linear_color_stop(lit, 0.), linear_color_stop(clear, 1.)),
                            0.,
                        ));
                    }
                }
                for i in first_x..=last_x {
                    for j in first_y..=last_y {
                        let (gx, gy) = (i as f32 * STEP, j as f32 * STEP);
                        let d = ((gx - cx).powi(2) + (gy - cy).powi(2)).sqrt();
                        if d >= RADIUS * 0.7 {
                            continue;
                        }
                        let k = smooth_falloff(d / (RADIUS * 0.7)).powf(1.6);
                        let r = 1.0 + 0.9 * k;
                        window.paint_quad(quad(
                            Bounds::new(point(px(ox + gx + 0.5 - r), px(oy + gy + 0.5 - r)), size(px(2. * r), px(2. * r))),
                            tint(leaf, NODE_PEAK * k),
                            r,
                        ));
                    }
                }
            }

            // Repaint (this view only) as the pointer moves through the lit area
            // (and once as it leaves), throttled to meaningful movement.
            let view = window.current_view();
            window.on_mouse_event(move |ev: &MouseMoveEvent, phase, _window, cx| {
                if phase != DispatchPhase::Bubble {
                    return;
                }
                let inside = ev.position.x >= lit_from.x && ev.position.y >= lit_from.y;
                let last = light.0.get();
                let moved = match last {
                    Some(p) => (p.x - ev.position.x).abs() + (p.y - ev.position.y).abs() >= px(3.),
                    None => true,
                };
                if inside && moved {
                    light.0.set(Some(ev.position));
                    cx.notify(view);
                } else if !inside && last.is_some() {
                    light.0.set(None);
                    cx.notify(view);
                }
            });
        },
    )
    .absolute()
    .size_full()
}

/// Cached view around [`backdrop_grid`].
pub struct BackdropGrid;

impl Render for BackdropGrid {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(backdrop_grid())
    }
}

/// Cached view around [`pointer_glow`]: it repaints itself as the pointer
/// moves, leaving every other view's cached frame alone.
pub struct PointerGlow {
    pub light: GridLight,
    /// Set by the app each frame (it moves with the sidebar).
    pub lit_from: Rc<Cell<Point<Pixels>>>,
}

impl Render for PointerGlow {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div().size_full().child(pointer_glow(self.light.clone(), self.lit_from.get()))
    }
}

/// Film grain scattered across the sidebar, with a faint light falling from
/// its top edge. Deterministic so it never crawls between frames.
pub fn sidebar_grain() -> impl IntoElement {
    canvas(
        |_bounds, _window, _cx| {},
        |bounds: Bounds<Pixels>, _, window: &mut Window, _cx| {
            let width = f32::from(bounds.size.width);
            let height = f32::from(bounds.size.height);
            if width <= 0.0 || height <= 0.0 {
                return;
            }
            let ox = f32::from(bounds.origin.x);
            let oy = f32::from(bounds.origin.y);
            let white = colors::TEXT_PRIMARY();
            let glow_h = height.min(220.);
            window.paint_quad(quad(
                Bounds::new(bounds.origin, size(bounds.size.width, px(glow_h))),
                linear_gradient(180., linear_color_stop(tint(white, 0.028), 0.), linear_color_stop(tint(white, 0.0), 1.)),
                0.,
            ));
            let mut seed: u32 = 0x2545_f491;
            let count = ((width * height) / 150.0).min(2400.0) as usize;
            for _ in 0..count {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let nx = (seed >> 8 & 0xffff) as f32 / 65535.0 * width;
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let ny = (seed >> 8 & 0xffff) as f32 / 65535.0 * height;
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let r = (seed >> 8 & 0xff) as f32 / 255.0;
                let (color, s) = if r > 0.985 {
                    (tint(colors::ACCENT_LEAF(), 0.07), 1.0)
                } else if r > 0.8 {
                    (tint(white, 0.055), 1.0)
                } else if r > 0.35 {
                    (tint(white, 0.032), 1.0)
                } else {
                    (hsla(0., 0., 0., 0.35).into(), 1.0)
                };
                window.paint_quad(quad(
                    Bounds::new(point(px(ox + nx), px(oy + ny)), size(px(s), px(s))),
                    color,
                    0.,
                ));
            }
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

/// A light that eases on and off. Retargeting mid-fade carries on from the
/// current level, so rapid flips never jump.
#[derive(Clone, Copy)]
pub struct Fade {
    on: bool,
    from: f32,
    at: std::time::Instant,
    fade_in: Duration,
    fade_out: Duration,
}

impl Fade {
    pub fn new(fade_in: Duration, fade_out: Duration) -> Self {
        Self { on: false, from: 0.0, at: std::time::Instant::now(), fade_in, fade_out }
    }

    /// Already at rest in `on`, so a first appearance does not fade in from the other end.
    pub fn settled(on: bool, fade_in: Duration, fade_out: Duration) -> Self {
        let base = Self::new(fade_in, fade_out);
        let at = base.at.checked_sub(fade_in.max(fade_out)).unwrap_or(base.at);
        Self { on, from: if on { 1.0 } else { 0.0 }, at, ..base }
    }

    /// The eased 0→1 level now, and whether it is still moving.
    pub fn sample(&self) -> (f32, bool) {
        if reduce_motion() {
            return (if self.on { 1.0 } else { 0.0 }, false);
        }
        let dur = if self.on { self.fade_in } else { self.fade_out };
        let t = (self.at.elapsed().as_secs_f32() / dur.as_secs_f32()).min(1.0);
        let to = if self.on { 1.0 } else { 0.0 };
        (self.from + (to - self.from) * ease_out(t), t < 1.0)
    }

    pub fn set(&mut self, on: bool) {
        if on != self.on {
            self.from = self.sample().0;
            self.on = on;
            self.at = std::time::Instant::now();
        }
    }
}

/// Smooth 1→0 falloff over x in 0..1 (zero slope at both ends, so the edge
/// of a light has no visible rim).
fn smooth_falloff(x: f32) -> f32 {
    let t = (1.0 - x).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

const DITHER_SIZE: u32 = 128;
/// Peak noise in 8-bit steps. Gradients on near-black only span a handful of
/// levels, so ±~2 steps is enough to break the bands without reading as grain.
const DITHER_AMPLITUDE: f32 = 2.6;

/// A tile of triangular-distributed noise: each texel is white or black at an
/// alpha of a few 8-bit steps. Straight (not premultiplied) alpha: GPUI
/// premultiplies image texels itself, so premultiplied data would square the
/// strength and the dither would vanish.
fn dither_texture() -> Arc<RenderImage> {
    static TEX: OnceLock<Arc<RenderImage>> = OnceLock::new();
    TEX.get_or_init(|| {
        let mut bytes = Vec::with_capacity((DITHER_SIZE * DITHER_SIZE * 4) as usize);
        let mut state: u64 = 0x853c_49e6_748f_ea9b;
        let mut next = || {
            // PCG-ish LCG + xorshift; uniform in 0..1
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let x = ((state >> 33) ^ state) as u32;
            (x >> 8) as f32 / (1u32 << 24) as f32
        };
        for _ in 0..DITHER_SIZE * DITHER_SIZE {
            let r = next() + next() - 1.0; // triangular in -1..1
            let a = (r.abs() * DITHER_AMPLITUDE).round().min(255.0) as u8;
            let v = if r > 0.0 { 255 } else { 0 }; // white lifts, black sinks
            bytes.extend_from_slice(&[v, v, v, a]);
        }
        let buffer = ImageBuffer::from_raw(DITHER_SIZE, DITHER_SIZE, bytes).expect("dither buffer");
        Arc::new(RenderImage::new(SmallVec::from_elem(Frame::new(buffer), 1)))
    })
    .clone()
}

/// Full-window noise laid over everything (menus and shadows included) so
/// soft glows and drop shadows dither smoothly instead of stepping into
/// visible bands. Tiles map 1:1 to device pixels so the noise stays crisp.
pub fn dither_overlay() -> impl IntoElement {
    deferred(
        canvas(
            |_, _, _| {},
            |bounds: Bounds<Pixels>, _, window: &mut Window, _cx| {
                let tex = dither_texture();
                let tile = DITHER_SIZE as f32 / window.scale_factor();
                let w = f32::from(bounds.size.width);
                let h = f32::from(bounds.size.height);
                let mut y = 0.0;
                while y < h {
                    let mut x = 0.0;
                    while x < w {
                        let b = Bounds::new(
                            point(bounds.origin.x + px(x), bounds.origin.y + px(y)),
                            size(px(tile), px(tile)),
                        );
                        let _ = window.paint_image(b, b, Default::default(), tex.clone(), 0, false);
                        x += tile;
                    }
                    y += tile;
                }
            },
        )
        .absolute()
        .top_0()
        .left_0()
        .size_full(),
    )
    .with_priority(100)
}
