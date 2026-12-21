//! Which rows of the sidebar's session list are drawn: those near the
//! viewport. The sidebar redraws with every change to the app (a keystroke in
//! the composer, a hovered row), and laying out hundreds of rows each time took
//! longer than a frame.

use std::ops::Range;

use gpui::{px, AnyElement, IntoElement, Styled};

/// A session row's height; rows set it, so rows that aren't drawn are counted exactly.
pub(super) const ROW_H: f32 = 58.0;
/// The gap between rows.
pub(super) const ROW_GAP: f32 = 2.0;
/// Rows drawn past each edge of the viewport: covers what sits above the first
/// row (the New session row) and a fast scroll's next frame.
const OVERSCAN: usize = 6;

/// The rows drawn when the list is scrolled down by `scrolled` px in a viewport `height` px tall.
pub(super) fn near_viewport(scrolled: f32, height: f32, rows: usize) -> Range<usize> {
    let pitch = ROW_H + ROW_GAP;
    let first = (scrolled.max(0.0) / pitch).floor() as usize;
    let last = ((scrolled.max(0.0) + height.max(0.0)) / pitch).ceil() as usize;
    let end = last.saturating_add(OVERSCAN).min(rows);
    first.saturating_sub(OVERSCAN).min(end)..end
}

/// The list's children: `row` for each item `keep` accepts, and one spacer as
/// tall as the rows it stands for between them.
pub(super) fn windowed<T>(items: &[T], keep: impl Fn(usize, &T) -> bool, mut row: impl FnMut(&T) -> AnyElement) -> Vec<AnyElement> {
    let mut out = Vec::new();
    let mut skipped = 0;
    let spacer = |n: usize| gpui::div().flex_shrink_0().w_full().h(px(spacer_height(n))).into_any_element();
    for (ix, item) in items.iter().enumerate() {
        if !keep(ix, item) {
            skipped += 1;
            continue;
        }
        if skipped > 0 {
            out.push(spacer(std::mem::take(&mut skipped)));
        }
        out.push(row(item));
    }
    if skipped > 0 {
        out.push(spacer(skipped));
    }
    out
}

/// `n` rows and the gaps between them; the list adds the gaps around the spacer itself.
fn spacer_height(n: usize) -> f32 {
    n as f32 * (ROW_H + ROW_GAP) - ROW_GAP
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn draws_the_rows_in_view_and_a_few_around_them() {
        assert_eq!(near_viewport(0.0, 600.0, 200), 0..16);
        assert_eq!(near_viewport(6000.0, 600.0, 200), 94..116);
        // The end of the list, and past it (it just got shorter).
        assert_eq!(near_viewport(11_400.0, 600.0, 200), 184..200);
        assert_eq!(near_viewport(50_000.0, 600.0, 200), 200..200);
        assert_eq!(near_viewport(0.0, 600.0, 3), 0..3);
        assert_eq!(near_viewport(0.0, 600.0, 0), 0..0);
    }

    #[test]
    fn spacers_keep_the_height_of_the_rows_they_stand_for() {
        // Ten rows with a gap after each but the last, however they're split.
        let all = 10.0 * ROW_H + 9.0 * ROW_GAP;
        assert_eq!(spacer_height(10), all);
        assert_eq!(spacer_height(4) + ROW_GAP + ROW_H + ROW_GAP + spacer_height(5), all);
        let kept = windowed(&[0; 10], |ix, _| ix == 4, |_| gpui::div().into_any_element());
        assert_eq!(kept.len(), 3);
    }
}
