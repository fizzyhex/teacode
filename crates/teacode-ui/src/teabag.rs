//! The file drag-and-drop overlay: a teabag dangles over a mug while files are
//! dragged over the window, and drops in when they are released.
//!
//! The scene is stacked single-colour SVG layers (see `assets/teabag/`), so each
//! part takes a theme colour and moves on the GPU with a `Transformation`.

use std::f32::consts::{PI, TAU};
use std::time::{Duration, Instant};

use gpui::{div, prelude::*, px, radians, size, svg, AnyElement, Rgba, Svg, Transformation};

use crate::theme::{colors, ease_out, mix, tint};

/// How long the drop plays before the overlay is gone.
pub const DROP_DUR: Duration = Duration::from_millis(1300);
const FADE_IN: Duration = Duration::from_millis(160);
const DANGLE_IN: Duration = Duration::from_millis(420);

/// Canvas the layers share (matches the mug SVGs' viewBox).
const W: f32 = 160.;
const H: f32 = 200.;
/// The bag layer's size; its centre is where the tag is held, so it swings from there.
const BAG_W: f32 = 48.;
const BAG_H: f32 = 128.;
const MUG_X: f32 = 72.;
/// Canvas units to logical pixels.
const SCALE: f32 = 1.35;
const TEA_Y: f32 = 130.;
const HOVER_Y: f32 = 52.;
const SUNK_Y: f32 = 134.;

#[derive(Clone, Copy, Debug)]
pub enum TeabagPhase {
    /// Files are over the window.
    Hover { since: Instant },
    /// Files were dropped; the bag falls from where it was hanging.
    Dropped { at: Instant, from_y: f32, from_angle: f32 },
}

impl TeabagPhase {
    pub fn hover() -> Self {
        Self::Hover { since: Instant::now() }
    }

    /// Starts the drop from the bag's current pose.
    pub fn dropped(self) -> Self {
        let (from_y, from_angle) = match self {
            Self::Hover { since } => hover_pose(since.elapsed()),
            Self::Dropped { .. } => return self,
        };
        Self::Dropped { at: Instant::now(), from_y, from_angle }
    }

    pub fn is_hover(&self) -> bool {
        matches!(self, Self::Hover { .. })
    }

    pub fn finished(&self) -> bool {
        matches!(self, Self::Dropped { at, .. } if at.elapsed() >= DROP_DUR || crate::theme::reduce_motion())
    }
}

/// Where the tag is held (canvas y) and the swing angle, `t` after the drag entered.
fn hover_pose(t: Duration) -> (f32, f32) {
    let s = t.as_secs_f32();
    let enter = ease_out(s / DANGLE_IN.as_secs_f32());
    let y = -40. + (HOVER_Y + 40.) * enter + 3. * (s * TAU / 1.3).sin();
    // Swings wide as it arrives, then settles into a gentle sway.
    let swing = 0.10 + 0.22 * (1. - enter);
    (y, swing * (s * TAU / 1.8).sin())
}

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

/// Progress through `[from, to]` of the drop, clamped to 0..1.
fn span(p: f32, from: f32, to: f32) -> f32 {
    ((p - from) / (to - from)).clamp(0., 1.)
}

/// Canvas units to pixels.
fn u(v: f32) -> gpui::Pixels {
    px(v * SCALE)
}

fn layer(path: &'static str, w: f32, h: f32, color: Rgba) -> Svg {
    svg().path(path).absolute().w(u(w)).h(u(h)).text_color(color)
}

/// Flat cel tones for one material, lit from the upper left.
struct Tones {
    spec: Rgba,
    light: Rgba,
    base: Rgba,
    shade: Rgba,
    deep: Rgba,
}

impl Tones {
    fn from(c: Rgba) -> Self {
        let void = colors::BG_VOID();
        Self {
            spec: mix(c, colors::TEXT_PRIMARY(), 0.7),
            light: mix(c, colors::TEXT_PRIMARY(), 0.2),
            base: mix(c, void, 0.3),
            shade: mix(c, void, 0.5),
            deep: mix(c, void, 0.66),
        }
    }
}

pub fn teabag_overlay(phase: TeabagPhase) -> AnyElement {
    let mug = Tones::from(mix(colors::ACCENT_LEAF(), colors::TEXT_SECONDARY(), 0.35));
    let paper = Tones::from(mix(colors::ACCENT_AMBER(), colors::TEXT_PRIMARY(), 0.55));
    let tea = mix(colors::ACCENT_AMBER(), colors::BG_VOID(), 0.3);

    let (pivot_y, angle, bag_alpha, overlay_alpha, p) = match phase {
        TeabagPhase::Hover { since } => {
            let still = crate::theme::reduce_motion();
            let t = if still { Duration::ZERO } else { since.elapsed() };
            let (y, a) = hover_pose(t);
            (y, a, 1., if still { 1. } else { (t.as_secs_f32() / FADE_IN.as_secs_f32()).min(1.) }, None)
        }
        TeabagPhase::Dropped { at, from_y, from_angle } => {
            let p = (at.elapsed().as_secs_f32() / DROP_DUR.as_secs_f32()).min(1.);
            let fall = span(p, 0., 0.3);
            let y = lerp(from_y, SUNK_Y, fall * fall);
            let a = from_angle * (1. - ease_out(fall));
            let sink = ((y - 112.) / (SUNK_Y - 112.)).clamp(0., 1.);
            (y, a, 1. - sink, 1. - ease_out(span(p, 0.72, 1.)), Some(p))
        }
    };

    let bag_left = MUG_X - BAG_W / 2.;
    let bag_top = pivot_y - BAG_H / 2.;
    let swing = Transformation::rotate(radians(angle)).with_alpha(bag_alpha);

    let bag = |path, color| {
        layer(path, BAG_W, BAG_H, color)
            .left(u(bag_left))
            .top(u(bag_top))
            .with_transformation(swing)
    };
    let full = |path, color| layer(path, W, H, color);

    let mut scene = div()
        .relative()
        .w(u(W))
        .h(u(H))
        .child(full("teabag/mug-shadow.svg", tint(gpui::black().into(), 0.45)))
        // The rim and the inside sit behind the bag; the tea and the mug's front go over it.
        .child(full("teabag/mug-rim.svg", mug.light))
        .child(full("teabag/mug-inside.svg", mug.deep))
        .child(full("teabag/mug-inside-lit.svg", mug.shade))
        .child(bag("teabag/bag.svg", paper.light))
        .child(bag("teabag/bag-shade.svg", paper.base))
        .child(bag("teabag/bag-light.svg", paper.spec))
        .child(bag("teabag/tag.svg", colors::ACCENT_LEAF()))
        .child(bag("teabag/tag-shade.svg", mix(colors::ACCENT_LEAF(), colors::BG_VOID(), 0.35)))
        .child(full("teabag/tea.svg", tea))
        .child(full("teabag/tea-shade.svg", mix(tea, colors::BG_VOID(), 0.45)))
        .child(full("teabag/tea-gleam.svg", mix(tea, colors::TEXT_PRIMARY(), 0.6)))
        .child(full("teabag/mug-body.svg", mug.base))
        .child(full("teabag/mug-light.svg", mug.light))
        .child(full("teabag/mug-shade.svg", mug.shade))
        .child(full("teabag/mug-deep.svg", mug.deep))
        .child(full("teabag/mug-lip.svg", mug.spec))
        .child(full("teabag/mug-spec.svg", mug.spec));

    if let Some(p) = p {
        // A ripple spreads across the tea where the bag went in.
        let r = span(p, 0.26, 0.66);
        if r > 0. && r < 1. {
            let s = lerp(0.25, 1.0, ease_out(r));
            scene = scene.child(
                layer("teabag/ripple.svg", 72., 12., mix(tea, colors::TEXT_PRIMARY(), 0.35))
                    .left(u(MUG_X - 36.))
                    .top(u(TEA_Y - 6.))
                    .with_transformation(Transformation::scale(size(s, s)).with_alpha(1. - r)),
            );
        }
        // A few splashes leap out and fall back.
        let d = span(p, 0.26, 0.56);
        if d > 0. && d < 1. {
            for (dx, lift) in [(-22., 26.), (-8., 36.), (18., 30.)] {
                let x = MUG_X + dx * d;
                let y = TEA_Y - 4. - lift * 4. * d * (1. - d);
                scene = scene.child(
                    layer("teabag/drop.svg", 5., 5., tea)
                        .left(u(x - 2.5))
                        .top(u(y - 2.5))
                        .with_transformation(Transformation::alpha(1. - d * d)),
                );
            }
        }
        // Steam rises once it is brewing.
        for (i, x) in [MUG_X - 16., MUG_X, MUG_X + 16.].into_iter().enumerate() {
            let s = span(p, 0.38 + 0.07 * i as f32, 0.9 + 0.05 * i as f32);
            if s > 0. && s < 1. {
                scene = scene.child(
                    layer("teabag/steam.svg", 14., 35., colors::TEXT_MUTED())
                        .left(u(x - 7.))
                        .top(u(TEA_Y - 52. - 16. * s))
                        .with_transformation(Transformation::alpha(0.8 * (s * PI).sin())),
                );
            }
        }
    }

    div()
        .absolute()
        .inset_0()
        .opacity(overlay_alpha)
        .bg(tint(colors::BG_VOID(), 0.62))
        .p(px(14.))
        .child(
            div()
                .size_full()
                .rounded(px(16.))
                .border_2()
                .border_dashed()
                .border_color(tint(colors::ACCENT_LEAF(), if phase.is_hover() { 0.55 } else { 0.25 }))
                .flex()
                .flex_col()
                .items_center()
                .justify_center()
                .gap(px(10.))
                .child(scene)
                .child(
                    div()
                        .text_size(px(13.))
                        .text_color(colors::TEXT_SECONDARY())
                        .child("Drop files"),
                ),
        )
        .into_any_element()
}
