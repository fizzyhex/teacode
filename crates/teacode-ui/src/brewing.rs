//! The brewing throbber: a tiny cup whose tea deepens and lightens as it
//! steeps while two wisps of steam rise from it in turn. teacode's loading
//! glyph for small inline spots (for now, a tip being run).
//!
//! Three single-colour SVG layers on a 16-unit canvas (`assets/brew/`): the
//! cup in a muted tone, the tea in the leaf accent and a wisp of steam drawn
//! twice. One loop is `BREW_MS`: the tea goes from faint to full and back
//! (a cosine), and each wisp rises 2.5 units while fading in and out (a sine),
//! the second half a loop behind. With reduced motion it is a still, brewed
//! cup. The PWA's Brewing.tsx draws the same paths with the same timing.

use std::f32::consts::{PI, TAU};
use std::time::Duration;

use gpui::{div, point, prelude::*, px, svg, Animation, AnimationExt, AnyElement, Rgba, SharedString, Transformation};

use crate::theme::{colors, reduce_motion, tint};

/// One loop.
pub const BREW_MS: u64 = 2000;
/// How far a wisp rises in a loop, in canvas units (of 16).
const RISE: f32 = 2.5;
/// Where the second wisp sits, right of the first, in canvas units.
const SECOND_WISP_X: f32 = 3.3;

/// The tea's opacity `t` of the way through a loop: faint, full, faint.
pub fn tea_alpha(t: f32) -> f32 {
    0.35 + 0.55 * (0.5 - 0.5 * (TAU * t).cos())
}

/// A wisp `q` of the way through its rise: how far up (canvas units) and how visible.
pub fn wisp(q: f32) -> (f32, f32) {
    (RISE * q, 0.8 * (PI * q).sin())
}

/// The throbber, `size` logical pixels square. `id` keys its animations.
pub fn brewing(id: impl Into<SharedString>, size: f32) -> AnyElement {
    let id: SharedString = id.into();
    let unit = size / 16.0;
    let leaf = colors::ACCENT_LEAF();
    let muted = colors::TEXT_MUTED();
    let layer = |path: &'static str, color: Rgba| svg().path(path).absolute().top_0().left_0().size(px(size)).text_color(color);
    let base = div().relative().flex_shrink_0().size(px(size)).child(layer("brew/cup.svg", muted));

    if reduce_motion() {
        // Brewed: full tea, the steam at rest.
        let (up, a) = wisp(0.4);
        let still = |x: f32| {
            layer("brew/steam.svg", tint(muted, a)).with_transformation(Transformation::translate(point(px(x * unit), px(-up * unit))))
        };
        return base
            .child(layer("brew/tea.svg", tint(leaf, tea_alpha(0.5))))
            .child(still(0.0))
            .child(still(SECOND_WISP_X))
            .into_any_element();
    }

    let looped = || Animation::new(Duration::from_millis(BREW_MS)).repeat();
    let steam_id = id.clone();
    let steam = move |n: usize| {
        let id = &steam_id;
        let x = if n == 0 { 0.0 } else { SECOND_WISP_X };
        let offset = n as f32 * 0.5;
        layer("brew/steam.svg", tint(muted, 0.0)).with_animation(
            SharedString::from(format!("{id}-steam-{n}")),
            looped(),
            move |s, t| {
                let (up, a) = wisp((t + offset).fract());
                s.text_color(tint(muted, a)).with_transformation(Transformation::translate(point(px(x * unit), px(-up * unit))))
            },
        )
    };
    let tea = layer("brew/tea.svg", leaf).with_animation(SharedString::from(format!("{id}-tea")), looped(), move |s, t| {
        s.text_color(tint(leaf, tea_alpha(t)))
    });
    base.child(tea).child(steam(0)).child(steam(1)).into_any_element()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_loop_breathes_and_rises() {
        assert!((tea_alpha(0.0) - 0.35).abs() < 1e-4);
        assert!((tea_alpha(0.5) - 0.9).abs() < 1e-4);
        assert!((tea_alpha(1.0) - 0.35).abs() < 1e-4);
        assert_eq!(wisp(0.0), (0.0, 0.0));
        let (up, a) = wisp(0.5);
        assert!((up - 1.25).abs() < 1e-4 && (a - 0.8).abs() < 1e-4);
        assert!(wisp(1.0).1.abs() < 1e-4);
    }
}
