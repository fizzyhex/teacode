//! Where the home view's recent pictures lie: tucked behind the pane's bottom edge, a little of
//! each showing, and in a loose row over the timeline once the page is scrolled. Only the layout.

/// A picture's height in the row, when the row has the room.
pub(super) const TALL: f32 = 124.0;
/// How much of the tallest one shows over the pane's edge at rest.
const PEEK: f32 = 54.0;
/// The pocket needs this much free room under the composer besides.
const CLEAR: f32 = 26.0;
/// Between two in the row, and from the hero to the row.
const GAP: f32 = 22.0;
const ROW_AIR: f32 = 30.0;
/// From the row to what follows: a caption goes there.
const UNDER: f32 = 58.0;
/// They have reached the row after this much scrolling.
const SPREAD: f32 = 190.0;
/// How much closer together they are in the pocket.
const CLOSE: f32 = 0.62;
/// How they lie, one after the other: the tilt in tenths of a degree, the share of [`PEEK`] that
/// shows, and how far out of line it is in the row.
const LIES: [(i32, f32, f32); 5] = [(-42, 0.8, 3.0), (24, 1.0, -5.0), (-15, 0.72, 4.0), (48, 0.94, -2.0), (-30, 0.66, 5.0)];
pub(super) const MOST: usize = LIES.len();

/// Very wide and very tall ones are cropped to these shapes (width over height).
pub(super) fn shape(aspect: f32) -> f32 {
    aspect.clamp(0.72, 1.62)
}

pub(super) fn tilt(i: usize) -> i32 {
    LIES[i % MOST].0
}

/// How far they look out of the pocket with `room` under the composer: none without enough.
pub(super) fn peek(room: f32) -> f32 {
    (room - CLEAR).clamp(0.0, PEEK)
}

/// The row's own scale: smaller pictures where the column is too narrow for them.
fn fit(shapes: &[f32], column: f32) -> f32 {
    let gaps = GAP * shapes.len().saturating_sub(1) as f32;
    let wide: f32 = shapes.iter().map(|s| s * TALL).sum();
    ((column - gaps) / wide.max(1.0)).clamp(0.3, 1.0)
}

/// The height the pictures take below the hero.
pub(super) fn height(shapes: &[f32], column: f32) -> f32 {
    if shapes.is_empty() { 0.0 } else { ROW_AIR + TALL * fit(shapes, column) + UNDER }
}

/// A picture's middle, from the column's middle and from the hero's bottom edge, and its size.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Spot {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

/// How far they are from the pocket (0) to the row (1) with the page scrolled this far.
pub(super) fn risen(at: f32) -> f32 {
    let t = (at / SPREAD).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Where each lies. `peek` is how much looks out, `risen` how far they are on their way.
pub(super) fn spots(shapes: &[f32], column: f32, peek: f32, risen: f32) -> Vec<Spot> {
    let k = fit(shapes, column);
    let h = TALL * k;
    let all: f32 = shapes.iter().map(|s| s * h).sum::<f32>() + GAP * shapes.len().saturating_sub(1) as f32;
    let mut left = -all / 2.0;
    shapes
        .iter()
        .zip(LIES.iter().cycle())
        .map(|(shape, (_, share, off))| {
            let w = shape * h;
            let x = left + w / 2.0;
            left += w + GAP;
            // Fully down, not even a corner of a tilted one shows.
            let hidden = 12.0 * (1.0 - (peek / PEEK).min(1.0));
            let (down, up) = (h / 2.0 - peek * share + hidden, ROW_AIR + h / 2.0 + off);
            Spot { x: x * (CLOSE + (1.0 - CLOSE) * risen), y: down + (up - down) * risen, w, h }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHAPES: [f32; 5] = [1.62, 0.72, 1.33, 1.0, 1.62];

    #[test]
    fn at_rest_only_their_tops_show() {
        for n in 1..=5 {
            for s in spots(&SHAPES[..n], 760.0, peek(200.0), 0.0) {
                let shows = -(s.y - s.h / 2.0);
                assert!((30.0..=PEEK).contains(&shows), "{shows}");
            }
        }
        // Without room for them they are wholly behind the edge.
        assert_eq!(peek(20.0), 0.0);
        assert!(spots(&SHAPES, 760.0, 0.0, 0.0).iter().all(|s| s.y - s.h / 2.0 >= 10.0));
    }

    #[test]
    fn they_overlap_in_the_pocket_and_not_in_the_row() {
        let gaps = |risen: f32| -> Vec<f32> {
            spots(&SHAPES, 760.0, PEEK, risen).windows(2).map(|w| (w[1].x - w[1].w / 2.0) - (w[0].x + w[0].w / 2.0)).collect()
        };
        assert!(gaps(0.0).iter().all(|g| *g < -8.0), "{:?}", gaps(0.0));
        assert!(gaps(1.0).iter().all(|g| *g > 15.0));
    }

    #[test]
    fn the_row_fits_the_column_and_keeps_clear_of_what_follows() {
        for column in [340.0, 520.0, 760.0] {
            let row = spots(&SHAPES, column, PEEK, 1.0);
            assert!(row.iter().all(|s| s.x.abs() + s.w / 2.0 <= column / 2.0 + 0.1), "{column}");
            let bottom = height(&SHAPES, column);
            assert!(row.iter().all(|s| s.y + s.h / 2.0 <= bottom - 40.0));
        }
        assert_eq!(height(&[], 760.0), 0.0);
    }

    #[test]
    fn scrolling_only_ever_brings_them_up() {
        let mut last = f32::MAX;
        for at in 0..400 {
            let at = at as f32;
            let y = spots(&SHAPES, 760.0, PEEK, risen(at))[1].y - at;
            assert!(y < last, "at {at}");
            last = y;
        }
    }
}
